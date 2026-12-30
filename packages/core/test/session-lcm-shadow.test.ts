import { describe, expect, test } from "bun:test"
import FastCheck from "fast-check"
import { TestAI } from "@opencode/ai/testing"
import { ChatCompletions } from "@opencode/ai/apis"
import { openai } from "@opencode/ai/providers"
import {
  CompactionCheckpointResponse,
  ProviderID,
  StreamEvent,
  ToolDefinition,
  type LLMRequest,
} from "@opencode/ai/effect"
import { Money } from "@opencode/schema/money"
import { Model } from "@opencode/schema/model"
import { Provider } from "@opencode/schema/provider"
import { Agent } from "@opencode/core/agent"
import { Bus } from "@opencode/core/bus"
import { Database } from "@opencode/core/database/database"
import { AppNodeBuilder } from "@opencode/core/effect/app-node-builder"
import { aiClient } from "@opencode/core/effect/app-node-platform"
import { EventTable } from "@opencode/core/event/sql"
import { Instructions } from "@opencode/core/instructions/index"
import { Location } from "@opencode/core/location"
import { PluginHooks } from "@opencode/core/plugin/hooks"
import { Project } from "@opencode/core/project"
import { ProjectTable } from "@opencode/core/project/sql"
import { AbsolutePath } from "@opencode/core/schema"
import { SessionCompaction } from "@opencode/core/session/compaction"
import { SessionContext } from "@opencode/core/session/context"
import { SessionEvent } from "@opencode/core/session/event"
import { SessionInbox } from "@opencode/core/session/inbox"
import { InstructionState } from "@opencode/core/session/instruction-state"
import { SessionLcm } from "@opencode/core/session/lcm"
import { SessionMessage } from "@opencode/core/session/message"
import { SessionModelRequest } from "@opencode/core/session/model-request"
import { SessionProjector } from "@opencode/core/session/projector"
import { SessionRunnerModel } from "@opencode/core/session/runner/model"
import { SessionMessageTable, SessionTable } from "@opencode/core/session/sql"
import { SessionStore } from "@opencode/core/session/store"
import { Session } from "@opencode/core/session"
import { Token } from "@opencode/core/util/token"
import { LayerNode } from "@opencode/util/effect/layer-node"
import { asc, eq } from "drizzle-orm"
import { Context, DateTime, Effect, Layer, Logger, Schema, Stream } from "effect"
import { testEffect } from "./lib/effect"
import { languageModel } from "../../ai/test/lib/model"

const READ_TOOL = ToolDefinition.make({ name: "read", description: "Read files", inputSchema: { type: "object" } })
const testInstructions = Instructions.make({
  key: Instructions.Key.make("test/lcm-shadow"),
  codec: Schema.toCodecJson(Schema.String),
  read: Effect.succeed("LCM shadow test instructions"),
  render: { initial: String, changed: (_previous, value) => value, removed: () => "removed" },
})

let requests: LLMRequest[] = []
let compactCalls = 0
let crashSummary = false

const summaryModel = languageModel({
  id: "lcm-shadow-model",
  provider: "test",
  api: ChatCompletions.with({ baseURL: "https://api.openai.com/v1", metadataKey: "openai" }),
})
const resolvedSummary = SessionRunnerModel.resolved(summaryModel, {
  capabilities: { tools: true, input: ["text", "image"], output: ["text"] },
  cost: [
    {
      input: Money.USDPerMillionTokens.make(1),
      output: Money.USDPerMillionTokens.make(2),
      cache: {
        read: Money.USDPerMillionTokens.make(0.1),
        write: Money.USDPerMillionTokens.make(0.5),
      },
    },
  ],
  limit: { context: 200_000, output: 32_000 },
})

const fakeClient = TestAI.layer({
  stream: (request: LLMRequest) => {
    requests.push(request)
    const text = request.messages.at(-1)?.content
      .flatMap((part) => (part.type === "text" ? [part.text] : []))
      .join("\n") ?? ""
    const lcm = text.includes("Диапазон исходных id сообщений:")
    if (crashSummary && lcm) return Stream.fromEffect(Effect.die("shadow summarizer crashed"))
    const range = text.match(/Диапазон исходных id сообщений: (\S+)/)?.[1]
    const reply = lcm
      ? `L1 shadow summary for ${range ?? "unknown"}`
      : "## Objective\n- Native compaction summary"
    return Stream.make(
      StreamEvent.textDelta({ id: "summary", text: reply }),
      StreamEvent.finish({
        reason: "stop",
        usage: {
          inputTokens: 10,
          outputTokens: 4,
          nonCachedInputTokens: 10,
          cacheReadInputTokens: 2,
          cacheWriteInputTokens: 1,
          reasoningTokens: 0,
        },
      }),
    )
  },
  generate: () => Effect.die("unused"),
  compact: (() => {
    compactCalls++
    return Effect.succeed(
      new CompactionCheckpointResponse({
        checkpoint: {
          type: "compaction",
          provider: ProviderID.make("test"),
          encrypted: "native-encrypted-checkpoint",
        },
        responseID: "resp_native",
        usage: {
          inputTokens: 20,
          outputTokens: 4,
          nonCachedInputTokens: 18,
          cacheReadInputTokens: 2,
          cacheWriteInputTokens: 0,
          reasoningTokens: 0,
        },
      }),
    )
  }) as unknown as TestAI.Implementation["compact"],
})

const layer = AppNodeBuilder.build(
  LayerNode.group([
    Agent.node,
    Database.node,
    Bus.node,
    SessionProjector.node,
    SessionInbox.node,
    SessionStore.node,
    SessionCompaction.node,
    SessionContext.node,
    SessionLcm.node,
    SessionModelRequest.node,
    PluginHooks.node,
    Session.node,
  ]),
  [
    Bus.node.replace(Bus.configured({ persist: true })),
    aiClient.replace(fakeClient),
    SessionRunnerModel.node.replace(
      Layer.succeed(SessionRunnerModel.Service, {
        select: () =>
          Effect.succeed({
            info: Model.Info.default(Provider.ID.make("test"), Model.ID.make("lcm-shadow-model")),
            variant: undefined,
          }),
        resolve: () => Effect.succeed(resolvedSummary),
      }),
    ),
    Location.node.replace(Location.boundNode({ directory: AbsolutePath.make("/project") })),
  ],
)

const it = testEffect(layer)

const resetFake = () =>
  Effect.sync(() => {
    requests = []
    compactCalls = 0
    crashSummary = false
  })

const configureLcm = (settings: Partial<SessionLcm.Settings> = {}) =>
  Effect.gen(function* () {
    const lcm = yield* SessionLcm.Service
    yield* lcm.transform((editor) => editor.configure({ ...settings }))
    yield* SessionCompaction.Service.use((compaction) =>
      compaction.transform((editor) => editor.configure({ keep: 40 })),
    )
    yield* Agent.Service.use((agent) =>
      agent.transform((editor) => editor.update(Agent.defaultID, () => {})),
    )
    return lcm
  })

const textUser = (text: string) =>
  SessionMessage.User.make({
    id: SessionMessage.ID.create(),
    type: "user",
    text,
    time: { created: DateTime.makeUnsafe(0) },
  })

const textAssistant = (text: string, input = 10) =>
  Schema.decodeUnknownSync(SessionMessage.Assistant)({
    id: SessionMessage.ID.create(),
    type: "assistant",
    agent: Agent.defaultID,
    model: { id: "lcm-shadow-model", providerID: "test" },
    content: [{ type: "text", text }],
    tokens: { input, output: 0, reasoning: 0, cache: { read: 0, write: 0 } },
    time: { created: 0, completed: 1 },
  })

const tokenText = (tokens: number) => "text".repeat(Math.ceil(tokens / Token.estimate("text")))

const insertSession = (id: Session.ID) =>
  Effect.gen(function* () {
    const db = (yield* Database.Service).db
    yield* db
      .insert(ProjectTable)
      .values({ id: Project.ID.global, worktree: AbsolutePath.make("/project"), sandboxes: [] })
      .onConflictDoNothing()
      .run()
      .pipe(Effect.orDie)
    yield* db
      .insert(SessionTable)
      .values({
        id,
        project_id: Project.ID.global,
        slug: id,
        directory: "/project",
        title: id,
        version: "test",
      })
      .run()
      .pipe(Effect.orDie)
    const bus = yield* Bus.Service
    yield* InstructionState.prepare(db, bus, testInstructions, id)
    const store = yield* SessionStore.Service
    return yield* store
      .get(id)
      .pipe(Effect.flatMap((session) => (session ? Effect.succeed(session) : Effect.die(`session missing: ${id}`))))
  })

const storeMessages = (sessionID: Session.ID, messages: readonly SessionMessage.Info[]) =>
  Effect.gen(function* () {
    const db = (yield* Database.Service).db
    const last = yield* db
      .select({ seq: SessionMessageTable.seq })
      .from(SessionMessageTable)
      .where(eq(SessionMessageTable.session_id, sessionID))
      .orderBy(asc(SessionMessageTable.seq))
      .all()
      .pipe(Effect.orDie)
    const base = last.at(-1)?.seq ?? 0
    yield* db
      .insert(SessionMessageTable)
      .values(
        messages.map((message, index) => {
          const { id, type, ...data } = Schema.encodeSync(SessionMessage.Info)(message)
          return {
            id: SessionMessage.ID.make(id),
            session_id: sessionID,
            type,
            seq: base + index + 1,
            time_created: 0,
            data,
          }
        }),
      )
      .run()
      .pipe(Effect.orDie)
    yield* Bus.reserveSequence(db, sessionID, messages.length)
  })

const loaded = (session: Session.Info, messages: readonly SessionMessage.Info[]) => ({
  session,
  messages,
  model: resolvedSummary,
  agent: { id: Agent.defaultID, info: Agent.Info.default(Agent.defaultID) },
  initial: [{ key: Instructions.Key.make("test/session"), text: "Session instructions" }],
  tools: { definitions: [READ_TOOL], execute: () => Effect.die("Compaction must not execute tools") },
})

const durableEvents = (sessionID: Session.ID) =>
  Effect.gen(function* () {
    const db = (yield* Database.Service).db
    return yield* db
      .select()
      .from(EventTable)
      .where(eq(EventTable.aggregate_id, sessionID))
      .orderBy(asc(EventTable.seq))
      .all()
      .pipe(Effect.orDie)
  })

const ENDED_TYPE = Bus.versionedType(SessionEvent.Compaction.Ended.type, 1)

const captureCompactionEvents = () =>
  Effect.gen(function* () {
    const bus = yield* Bus.Service
    const events: Array<{ type: string; metadata?: Record<string, unknown> }> = []
    yield* bus
      .subscribe([SessionEvent.Compaction.Ended, SessionEvent.Compaction.Failed])
      .pipe(
        Stream.runForEach((event) =>
          Effect.sync(() => events.push({ type: event.type, metadata: event.metadata })),
        ),
        Effect.forkScoped,
      )
    yield* Effect.yieldNow
    return events
  })

const warnings = () =>
  Effect.gen(function* () {
    const output = new Array<string>()
    const logger = Logger.map(Logger.formatStructured, (entry) => {
      if (entry.level === "WARN") output.push(JSON.stringify(entry.message))
    })
    return { output, logger }
  })

const seed = (sessionID: Session.ID, tokens = 40) => {
  const messages = [
    textUser(tokenText(tokens) + " Older question with unique body ALPHA-OLD-BODY"),
    textAssistant(tokenText(tokens) + " Older answer with unique body BETA-OLD-BODY"),
    textUser(tokenText(40) + " Newest visible turn GAMMA-TAIL-BODY"),
  ]
  return Effect.gen(function* () {
    yield* storeMessages(sessionID, messages)
    return messages
  })
}

const okSummary: SessionLcm.SummaryCall = (input) => Effect.succeed({ ok: true, text: `Shadow ${input.level}` })

describe("SessionLcm shadow sidecar and metrics", () => {
  it.effect("shadow after native compaction builds leaves without changing primary context or emitting LCM Compaction.Ended", () =>
    Effect.gen(function* () {
      yield* resetFake()
      const lcm = yield* configureLcm({ engine: "shadow", chunkTokens: 200, summaryTokens: 120 })
      const sessionID = Session.ID.make("ses_shadow_sidecar")
      const inputID = SessionMessage.ID.make("msg_shadow_sidecar")
      const session = yield* insertSession(sessionID)
      const messages = yield* seed(sessionID)
      const compaction = yield* SessionCompaction.Service
      const observed = yield* captureCompactionEvents()

      expect(
        yield* compaction.compact({ reason: "manual", context: loaded(session, messages), inputID }),
      ).toEqual({ status: "completed" })

      const status = yield* lcm.status(sessionID, messages, 40)
      expect(status.roots).toHaveLength(1)
      expect(status.roots[0]!.messageIds).toEqual(messages.map((message) => message.id))
      expect(status.metrics.shadowTokensUsed).toBeGreaterThan(0)
      const shadowCalls = requests.filter((request) =>
        request.messages.some((message) =>
          message.content.some((part) => part.type === "text" && part.text.includes("Диапазон исходных id сообщений:")),
        ),
      )
      expect(shadowCalls.length).toBeGreaterThanOrEqual(1)
      expect(JSON.stringify(shadowCalls[0]!.messages)).toContain("ALPHA-OLD-BODY")

      const events = yield* durableEvents(sessionID)
      const ended = events.filter((row) => row.type === ENDED_TYPE)
      expect(ended).toHaveLength(1)
      expect(observed.filter((event) => event.type === SessionEvent.Compaction.Ended.type)).toHaveLength(1)
      expect(observed[0]?.metadata?.lcm).toBeUndefined()
      expect(ended[0]!.data.native ?? ended[0]!.data.text).toBeTruthy()

      const primaryTexts = (target: Session.ID) =>
        Effect.gen(function* () {
          const contextService = yield* SessionContext.Service
          const selection = yield* contextService.select(target)
          const rendered = yield* contextService.load(selection)
          const primary = yield* SessionModelRequest.Service.use((service) =>
            service.primary({
              session: rendered.session,
              agent: rendered.agent.id,
              model: rendered.model,
              tools: rendered.tools,
              ...SessionModelRequest.baseTranscript({ ...rendered, agent: rendered.agent.info }),
            }),
          )
          return primary.request.messages.flatMap((message) =>
            message.content.flatMap((part) => (part.type === "text" ? [part.text] : [])),
          )
        })
      const texts = yield* primaryTexts(sessionID)
      expect(texts.some((text) => text.includes("LCM context (lossless)"))).toBe(false)
      const shadowRender = yield* lcm.render(sessionID, messages, 40)
      expect(shadowRender.block).toBe("")
      expect(shadowRender.messages).toEqual(messages)

      const baselineID = Session.ID.make("ses_shadow_baseline")
      const baselineInputID = SessionMessage.ID.make("msg_shadow_baseline")
      yield* lcm.transform((editor) => editor.configure({ engine: "native" }))
      const baselineSession = yield* insertSession(baselineID)
      const baselineMessages = yield* seed(baselineID)
      expect(
        yield* compaction.compact({ reason: "manual", context: loaded(baselineSession, baselineMessages), inputID: baselineInputID }),
      ).toEqual({ status: "completed" })
      expect(yield* primaryTexts(baselineID)).toEqual(texts)
    }),
  )

  it.effect("budget ceiling skips the next shadow with budget-exceeded and a warning", () =>
    Effect.gen(function* () {
      yield* resetFake()
      const { output, logger } = yield* warnings()
      const program = Effect.gen(function* () {
        const lcm = yield* configureLcm({ engine: "shadow", chunkTokens: 200, summaryTokens: 120, shadowBudgetTokens: 200 })
        const sessionID = Session.ID.make("ses_shadow_budget")
        yield* insertSession(sessionID)
        const messages = yield* seed(sessionID)
        const first = yield* lcm.shadow({ sessionID, messages, summarize: okSummary })
        expect(first.status).toBe("built")
        expect(first.nodes).toBe(1)
        expect(first.tokensUsed).toBeGreaterThan(0)
        const used = first.tokensUsed
        expect((yield* lcm.status(sessionID, messages, 40)).metrics.shadowTokensUsed).toBe(used)

        const second = yield* lcm.shadow({ sessionID, messages, summarize: okSummary })
        expect(second).toEqual({ status: "budget-exceeded", nodes: 0, tokensUsed: 0, reason: "budget" })
        expect((yield* lcm.status(sessionID, messages, 40)).metrics.shadowTokensUsed).toBe(used)
        expect(output.some((line) => line.includes("budget"))).toBe(true)
      })
      yield* program.pipe(Effect.provide(Logger.layer([logger])))
    }),
  )

  it.effect("shadowTokensUsed survives service recreation and is cleared by reset", () =>
    Effect.gen(function* () {
      yield* resetFake()
      const lcm = yield* configureLcm({ engine: "shadow", chunkTokens: 200, summaryTokens: 120, shadowBudgetTokens: 200 })
      const sessionID = Session.ID.make("ses_shadow_restart")
      yield* insertSession(sessionID)
      const messages = yield* seed(sessionID)
      const first = yield* lcm.shadow({ sessionID, messages, summarize: okSummary })
      expect(first.status).toBe("built")
      const used = first.tokensUsed

      const db = (yield* Database.Service).db
      const freshContext = yield* Layer.build(
        SessionLcm.layer.pipe(Layer.provideMerge(Layer.succeed(Database.Service, { db }))),
      )
      const fresh = Context.get(freshContext, SessionLcm.Service)
      expect((yield* fresh.status(sessionID, messages, 40)).metrics.shadowTokensUsed).toBe(used)
      expect(yield* fresh.shadow({ sessionID, messages, summarize: okSummary })).toEqual({
        status: "budget-exceeded",
        nodes: 0,
        tokensUsed: 0,
        reason: "budget",
      })

      yield* lcm.reset(sessionID)
      expect((yield* lcm.status(sessionID, messages, 40)).metrics.shadowTokensUsed).toBe(0)
      const previous = process.env.X2_LCM_ENGINE
      process.env.X2_LCM_ENGINE = "shadow"
      yield* Effect.ensuring(
        Effect.gen(function* () {
          const rebuilt = yield* lcm.shadow({ sessionID, messages, summarize: okSummary })
          expect(rebuilt.status).toBe("built")
          expect((yield* lcm.status(sessionID, messages, 40)).metrics.shadowTokensUsed).toBe(used)
        }),
        Effect.sync(() => {
          if (previous === undefined) delete process.env.X2_LCM_ENGINE
          else process.env.X2_LCM_ENGINE = previous
        }),
      )
    }),
  )

  it.effect("shadow summarization failure warns and does not change native Outcome", () =>
    Effect.gen(function* () {
      yield* resetFake()
      const { output, logger } = yield* warnings()
      const program = Effect.gen(function* () {
        crashSummary = true
        const lcm = yield* configureLcm({ engine: "shadow", chunkTokens: 200, summaryTokens: 120 })
        const sessionID = Session.ID.make("ses_shadow_crash")
        const inputID = SessionMessage.ID.make("msg_shadow_crash")
        const session = yield* insertSession(sessionID)
        const messages = yield* seed(sessionID)
        expect(
          yield* SessionCompaction.Service.use((compaction) =>
            compaction.compact({ reason: "manual", context: loaded(session, messages), inputID }),
          ),
        ).toEqual({ status: "completed" })
        expect((yield* lcm.status(sessionID, messages, 40)).metrics.shadowTokensUsed).toBe(0)
        expect(output.some((line) => line.includes("shadow"))).toBe(true)
      }).pipe(Effect.ensuring(Effect.sync(() => { crashSummary = false })))
      yield* program.pipe(Effect.provide(Logger.layer([logger])))
    }),
  )

  it.effect("status metrics count actual lcm_expand calls and hits", () =>
    Effect.gen(function* () {
      yield* resetFake()
      const lcm = yield* configureLcm({ engine: "lcm", chunkTokens: 200, summaryTokens: 120 })
      const sessionID = Session.ID.make("ses_shadow_expand_metrics")
      yield* insertSession(sessionID)
      const messages = yield* seed(sessionID)
      yield* lcm.compact({ sessionID, reason: "manual", keepTokens: 40, summarize: okSummary })
      const root = (yield* lcm.status(sessionID, messages, 40)).roots[0]!
      expect(root.messageIds).toEqual([messages[0]!.id, messages[1]!.id])
      const first = yield* lcm.expand(sessionID, { nodeId: root.id })
      expect(first.text.length).toBeGreaterThan(0)
      const pastEnd = yield* lcm.expand(sessionID, { nodeId: root.id, offset: 100_000 })
      expect(pastEnd.text).toBe("")
      expect(pastEnd.nextOffset).toBeUndefined()
      expect((yield* lcm.status(sessionID, messages, 40)).metrics).toMatchObject({
        expandCalls: 2,
        expandHits: 1,
        shadowTokensUsed: 0,
      })
      yield* lcm.reset(sessionID)
      expect((yield* lcm.status(sessionID, messages, 40)).metrics).toMatchObject({
        expandCalls: 0,
        expandHits: 0,
      })
    }),
  )

  it.effect("provider-native model skips shadow sidecar and writes no LCM document", () =>
    Effect.gen(function* () {
      yield* resetFake()
      const lcm = yield* configureLcm({ engine: "shadow", chunkTokens: 130, summaryTokens: 120 })
      const sessionID = Session.ID.make("ses_shadow_provider_native")
      const inputID = SessionMessage.ID.make("msg_shadow_provider_native")
      const session = yield* insertSession(sessionID)
      const messages = yield* seed(sessionID)
      const nativeModel = SessionRunnerModel.resolved(
        openai({ apiKey: "fixture", baseURL: "https://api.openai.com/v1" }).model("gpt-5.4-mini"),
        {
          capabilities: { tools: true, input: ["text", "image"], output: ["text"] },
          cost: [],
          limit: { context: 200_000, output: 32_000 },
          compaction: { type: "native" },
        },
      )
      expect(
        yield* SessionCompaction.Service.use((compaction) =>
          compaction.compact({
            reason: "manual",
            context: { ...loaded(session, messages), model: nativeModel },
            inputID,
          }),
        ),
      ).toEqual({ status: "completed" })
      expect(compactCalls).toBe(1)
      expect(
        requests.some((request) =>
          request.messages.some((message) =>
            message.content.some((part) => part.type === "text" && part.text.includes("Диапазон исходных id сообщений:")),
          ),
        ),
      ).toBe(false)
      const status = yield* lcm.status(sessionID, messages, 40)
      expect(status.roots).toEqual([])
      expect(status.nodes).toEqual([])
      expect(status.metrics.shadowTokensUsed).toBe(0)
      const db = (yield* Database.Service).db
      const stored = yield* SessionLcm.readDocument(sessionID).pipe(
        Effect.provideService(Database.Service, { db }),
      )
      expect(stored.doc.roots).toEqual([])
    }),
  )

  it.effect("compact and shadow build identical leaves through buildLeaves on the same inputs", () =>
    Effect.gen(function* () {
      yield* resetFake()
      const lcm = yield* configureLcm({ engine: "shadow", chunkTokens: 130, summaryTokens: 120 })
      const compactID = Session.ID.make("ses_leaves_compact")
      const shadowID = Session.ID.make("ses_leaves_shadow")
      yield* insertSession(compactID)
      yield* insertSession(shadowID)
      const longText = ("LEAVES-LONG " + "a".repeat(30)).repeat(16)
      const freshMessages = () => [
        textUser(longText),
        textAssistant(tokenText(120) + "LEAVES-NORMAL"),
        textUser(tokenText(40) + "LEAVES-TAIL"),
      ]
      const compactMessages = freshMessages()
      const shadowMessages = freshMessages()
      yield* storeMessages(compactID, compactMessages)
      yield* storeMessages(shadowID, shadowMessages)
      const summarize: SessionLcm.SummaryCall = (input) =>
        Effect.succeed(
          input.prompt.includes("LEAVES-LONG")
            ? { ok: false, reason: "invalid" }
            : { ok: true, text: `NORMAL-${input.level}` },
        )
      expect((yield* lcm.compact({ sessionID: compactID, reason: "manual", keepTokens: 1, summarize })).status).toBe(
        "completed",
      )
      expect((yield* lcm.shadow({ sessionID: shadowID, messages: shadowMessages, summarize }))).toMatchObject({
        status: "built",
        nodes: 3,
      })
      const db = (yield* Database.Service).db
      const readNodes = (sessionID: Session.ID) =>
        SessionLcm.readDocument(sessionID)
          .pipe(Effect.provideService(Database.Service, { db }))
          .pipe(Effect.map(({ doc }) =>
            Object.values(doc.nodes).map((node) => ({
              messageIds: node.messageIds,
              summary: node.summary,
              tokens: node.tokens,
              level: node.level,
              degraded: node.degraded,
            })),
          ))
      const canonical = (
        nodes: ReadonlyArray<{
          readonly messageIds: ReadonlyArray<string>
          readonly summary: string
          readonly tokens: number
          readonly level: number
          readonly degraded: boolean
        }>,
        messages: ReadonlyArray<SessionMessage.Info>,
      ) => {
        const labels = new Map<string, string>(messages.map((message, index) => [message.id, `M${index}`]))
        return nodes.map((node) => ({
          messageIds: node.messageIds.map((id) => labels.get(id) ?? id),
          summary: node.summary.replaceAll(/msg_[A-Za-z0-9]+/g, "MSG"),
          tokens: node.tokens,
          level: node.level,
          degraded: node.degraded,
        }))
      }
      const compactNodes = yield* readNodes(compactID)
      const shadowNodes = yield* readNodes(shadowID)
      expect(canonical(compactNodes, compactMessages)).toEqual(
        canonical(shadowNodes, shadowMessages).slice(0, compactNodes.length),
      )
      expect(compactNodes[0]).toMatchObject({ level: 3, degraded: true })
      expect(compactNodes[0]!.summary.length).toBe(120 * 4 + "...[truncated]".length)
      expect(compactNodes[0]!.summary.endsWith("...[truncated]")).toBe(true)
      expect(compactNodes[1]).toMatchObject({ summary: "NORMAL-1", level: 1, degraded: false })

      const summarizeUnit = SessionLcm.makeSummarizer(summarize, {
        summaryTokens: 120,
        summarizeTimeoutMs: 30_000,
        summaryMaxOutputTokens: 4_096,
      })
      const leaves = yield* SessionLcm.buildLeaves(
        SessionLcm.planShadowLeaves(shadowMessages, 130),
        new Map(shadowMessages.map((message) => [message.id, message])),
        summarizeUnit,
        { summaryTokens: 120 },
      )
      expect(canonical(leaves, shadowMessages)).toEqual(canonical(shadowNodes, shadowMessages))
    }),
  )

  for (const engine of ["native", "lcm"] as const) {
    it.effect(`engine=${engine} does not run shadow or spend shadowTokensUsed`, () =>
      Effect.gen(function* () {
        yield* resetFake()
        const lcm = yield* configureLcm({ engine, chunkTokens: 130, summaryTokens: 120 })
        const sessionID = Session.ID.make(`ses_shadow_disabled_${engine}`)
        const inputID = SessionMessage.ID.make(`msg_shadow_disabled_${engine}`)
        const session = yield* insertSession(sessionID)
        const messages = yield* seed(sessionID)
        expect(
          yield* SessionCompaction.Service.use((compaction) =>
            compaction.compact({ reason: "manual", context: loaded(session, messages), inputID }),
          ),
        ).toEqual({ status: "completed" })
        expect(yield* lcm.shadow({ sessionID, messages, summarize: okSummary })).toEqual({
          status: "skipped",
          nodes: 0,
          tokensUsed: 0,
        })
        expect((yield* lcm.status(sessionID, messages, 40)).metrics.shadowTokensUsed).toBe(0)
      }),
    )
  }
})

describe("buildMetricsReport", () => {
  const entry = (values: Partial<SessionLcm.LcmMetricsEntry> = {}): SessionLcm.LcmMetricsEntry => ({
    tokensBefore: 1000,
    tokensAfter: 600,
    degraded: false,
    level: 1,
    expandCalls: 10,
    expandHits: 7,
    nativeCost: 1,
    lcmCost: 1.05,
    latencyMs: 100,
    ...values,
  })

  test("returns zeros and undefined for empty input without NaN", () => {
    expect(SessionLcm.buildMetricsReport([])).toEqual({
      sessions: 0,
      degradedShare: 0,
      expandHitRate: 0,
      medianContextRatio: 0,
      medianCostRatio: 0,
      p95LatencyDeltaRatio: undefined,
      cacheHitDrop: undefined,
      modelDriftCount: 0,
      prefixRewriteCount: 0,
    })
  })

  test("computes deterministic G10/Q10 formulas within fixed thresholds and carries no text", () => {
    const entries = [
      entry({ cachedTokens: 95, promptTokens: 100, nativeCachedTokens: 100, nativePromptTokens: 100, nativeLatencyMs: 100 }),
      entry({ tokensBefore: 2000, tokensAfter: 1200, nativeCost: 2, lcmCost: 2.2, expandHits: 5, cachedTokens: 190, promptTokens: 200, nativeCachedTokens: 200, nativePromptTokens: 200, nativeLatencyMs: 100 }),
      entry({ degraded: true, level: 3, tokensAfter: 800, nativeCost: 1, lcmCost: 1.3, expandCalls: 0, expandHits: 0, cachedTokens: 85, promptTokens: 100, nativeCachedTokens: 100, nativePromptTokens: 100, nativeLatencyMs: 100 }),
      entry({ level: 2, tokensAfter: 700, nativeCost: 1, lcmCost: 1.1, expandCalls: 0, expandHits: 0, cachedTokens: 95, promptTokens: 100, nativeCachedTokens: 100, nativePromptTokens: 100, nativeLatencyMs: 100 }),
    ]
    const report = SessionLcm.buildMetricsReport(entries)
    expect(report).toEqual(SessionLcm.buildMetricsReport([...entries].reverse()))
    expect(report.sessions).toBe(4)
    expect(report.degradedShare).toBeCloseTo(0.25, 10)
    expect(report.expandHitRate).toBeCloseTo(0.6, 10)
    expect(report.medianContextRatio).toBeCloseTo(0.65, 10)
    expect(report.medianCostRatio).toBeCloseTo(1.1, 10)
    expect(report.p95LatencyDeltaRatio).toBe(0)
    expect(report.cacheHitDrop).toBeCloseTo(0.07, 10)
    expect(report.degradedShare).toBeLessThanOrEqual(0.25)
    expect(report.expandHitRate).toBeGreaterThanOrEqual(0.5)
    expect(report.medianContextRatio).toBeLessThanOrEqual(0.7)
    expect(report.medianCostRatio).toBeLessThanOrEqual(1.15)
    expect(report.p95LatencyDeltaRatio).toBeLessThanOrEqual(0.15)
    expect(report.cacheHitDrop).toBeLessThanOrEqual(0.1)
    expect(Object.values(report).every((value) => typeof value === "number" || value === undefined)).toBe(true)
    expect(Object.keys(report).sort()).toEqual([
      "cacheHitDrop",
      "degradedShare",
      "expandHitRate",
      "medianContextRatio",
      "medianCostRatio",
      "modelDriftCount",
      "p95LatencyDeltaRatio",
      "prefixRewriteCount",
      "sessions",
    ])
    expect(SessionLcm.buildMetricsReport(entries.map((item) => ({ ...item, modelDrift: true }))).modelDriftCount).toBe(
      entries.length,
    )
    expect(
      SessionLcm.buildMetricsReport(
        entries.map((item, index) => ({ ...item, prefixRewrittenAtCompaction: index === 1 })),
      ).prefixRewriteCount,
    ).toBe(1)
  })

  test("detects slow tail relative to native baseline and zero denominators without NaN", () => {
    const slow = SessionLcm.buildMetricsReport(
      Array.from({ length: 20 }, (_, index) =>
        entry({ latencyMs: index === 19 ? 130 : 100, nativeLatencyMs: 100, tokensBefore: 0, nativeCost: 0, expandCalls: 0, expandHits: 0 }),
      ),
    )
    expect(slow.medianContextRatio).toBe(0)
    expect(slow.medianCostRatio).toBe(0)
    expect(slow.expandHitRate).toBe(0)
    expect(slow.p95LatencyDeltaRatio).toBeCloseTo(0.015, 10)
    expect(Number.isFinite(slow.p95LatencyDeltaRatio)).toBe(true)
    expect(slow.cacheHitDrop).toBeUndefined()
  })

  test("compares p95 latency and cache hit rate against native baseline", () => {
    const uniform = Array.from({ length: 20 }, () =>
      entry({ latencyMs: 200, nativeLatencyMs: 200, cachedTokens: 50, promptTokens: 100, nativeCachedTokens: 50, nativePromptTokens: 100 }),
    )
    const equal = SessionLcm.buildMetricsReport(uniform)
    expect(equal.p95LatencyDeltaRatio).toBe(0)
    expect(equal.cacheHitDrop).toBe(0)

    const slower = SessionLcm.buildMetricsReport(
      Array.from({ length: 20 }, () =>
        entry({ latencyMs: 200, nativeLatencyMs: 100, cachedTokens: 40, promptTokens: 100, nativeCachedTokens: 50, nativePromptTokens: 100 }),
      ),
    )
    expect(slower.p95LatencyDeltaRatio).toBeCloseTo(1, 10)
    expect(slower.p95LatencyDeltaRatio).toBeGreaterThan(0.15)
    expect(slower.cacheHitDrop).toBeCloseTo(0.2, 10)
    expect(slower.cacheHitDrop).toBeGreaterThan(0.1)
  })

  test("returns undefined (never 0 or NaN) without native baseline", () => {
    const noNative = SessionLcm.buildMetricsReport([
      entry({ latencyMs: 200, cachedTokens: 40, promptTokens: 100 }),
    ])
    expect(noNative.p95LatencyDeltaRatio).toBeUndefined()
    expect(noNative.cacheHitDrop).toBeUndefined()

    const nativeTokensMissing = SessionLcm.buildMetricsReport([
      entry({ latencyMs: 100, nativeLatencyMs: 100, cachedTokens: 40, promptTokens: 100 }),
    ])
    expect(nativeTokensMissing.p95LatencyDeltaRatio).toBe(0)
    expect(nativeTokensMissing.cacheHitDrop).toBeUndefined()

    const degenerate = SessionLcm.buildMetricsReport([
      entry({ latencyMs: 200, nativeLatencyMs: 0, cachedTokens: 40, promptTokens: 100, nativeCachedTokens: 50, nativePromptTokens: 0 }),
    ])
    expect(degenerate.p95LatencyDeltaRatio).toBeUndefined()
    expect(degenerate.cacheHitDrop).toBeUndefined()
    for (const value of Object.values({ ...noNative, ...degenerate })) {
      if (value !== undefined) expect(Number.isFinite(value)).toBe(true)
    }
  })

  test("property: finite, bounded, deterministic and text-free across random entries", () => {
    const Arb = FastCheck.record({
      tokensBefore: FastCheck.integer({ min: 0, max: 10_000 }),
      tokensAfter: FastCheck.integer({ min: 0, max: 10_000 }),
      degraded: FastCheck.boolean(),
      level: FastCheck.integer({ min: 1, max: 3 }),
      expandCalls: FastCheck.integer({ min: 0, max: 50 }),
      expandHits: FastCheck.integer({ min: 0, max: 50 }),
      nativeCost: FastCheck.double({ min: 0, max: 100, noNaN: true }),
      lcmCost: FastCheck.double({ min: 0, max: 100, noNaN: true }),
      latencyMs: FastCheck.double({ min: 0, max: 10_000, noNaN: true }),
      nativeLatencyMs: FastCheck.oneof(FastCheck.constant(undefined), FastCheck.double({ min: 0, max: 10_000, noNaN: true })),
      cachedTokens: FastCheck.oneof(FastCheck.constant(undefined), FastCheck.integer({ min: 0, max: 10_000 })),
      promptTokens: FastCheck.oneof(FastCheck.constant(undefined), FastCheck.integer({ min: 1, max: 10_000 })),
      nativeCachedTokens: FastCheck.oneof(FastCheck.constant(undefined), FastCheck.integer({ min: 0, max: 10_000 })),
      nativePromptTokens: FastCheck.oneof(FastCheck.constant(undefined), FastCheck.integer({ min: 1, max: 10_000 })),
    })
    FastCheck.assert(
      FastCheck.property(FastCheck.array(Arb, { maxLength: 20 }), (entries) => {
        const report = SessionLcm.buildMetricsReport(entries)
        expect(report).toEqual(SessionLcm.buildMetricsReport([...entries].reverse()))
        expect(report.sessions).toBe(entries.length)
        for (const value of Object.values(report)) {
          if (value !== undefined) expect(Number.isFinite(value)).toBe(true)
        }
        expect(report.degradedShare).toBeGreaterThanOrEqual(0)
        expect(report.degradedShare).toBeLessThanOrEqual(1)
        expect(report.expandHitRate).toBeGreaterThanOrEqual(0)
        expect(report.expandHitRate).toBeLessThanOrEqual(1)
        if (!entries.some((item) => item.nativeLatencyMs !== undefined && item.nativeLatencyMs > 0))
          expect(report.p95LatencyDeltaRatio).toBeUndefined()
        if (!entries.some((item) => item.nativeCachedTokens !== undefined && item.nativePromptTokens !== undefined && item.nativePromptTokens > 0 && item.cachedTokens !== undefined && item.promptTokens !== undefined))
          expect(report.cacheHitDrop).toBeUndefined()
      }),
      { numRuns: 100 },
    )
  })
})
