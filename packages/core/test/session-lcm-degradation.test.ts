import { describe, expect } from "bun:test"
import { TestAI } from "@opencode/ai/testing"
import { ChatCompletions } from "@opencode/ai/apis"
import {
  AIError,
  CompactionCheckpointResponse,
  ProviderID,
  StreamEvent,
  ToolDefinition,
  type LLMRequest,
} from "@opencode/ai/effect"
import { Automation } from "@opencode/schema/automation"
import { SessionLcmState } from "@opencode/schema/session-lcm"
import type { SessionMetadata } from "@opencode/schema/session-metadata"
import { Form } from "@opencode/core/form"
import { Money } from "@opencode/schema/money"
import { Model } from "@opencode/schema/model"
import { Provider } from "@opencode/schema/provider"
import { Agent } from "@opencode/core/agent"
import { Bus } from "@opencode/core/bus"
import { Database } from "@opencode/core/database/database"
import { AppNodeBuilder } from "@opencode/core/effect/app-node-builder"
import { aiClient } from "@opencode/core/effect/app-node-platform"
import { Instance } from "@opencode/core/instance/service"
import { Instructions } from "@opencode/core/instructions/index"
import { Location } from "@opencode/core/location"
import { PluginHooks } from "@opencode/core/plugin/hooks"
import { Project } from "@opencode/core/project"
import { ProjectTable } from "@opencode/core/project/sql"
import { AbsolutePath } from "@opencode/core/schema"
import { CodeModeRepl } from "@opencode/core/codemode/repl"
import { CodeModeSnapshots } from "@opencode/core/codemode/snapshots"
import { Job } from "@opencode/core/job"
import { SessionCompaction } from "@opencode/core/session/compaction"
import { SessionContext } from "@opencode/core/session/context"
import { SessionExecution } from "@opencode/core/session/execution"
import { SubagentReport } from "@opencode/core/session/execution/subagent-report"
import { SessionRestart } from "@opencode/core/session/execution/restart"
import { SessionEvent } from "@opencode/core/session/event"
import { SessionInbox } from "@opencode/core/session/inbox"
import { InstructionState } from "@opencode/core/session/instruction-state"
import { SessionLcm } from "@opencode/core/session/lcm"
import { SessionMessage } from "@opencode/core/session/message"
import { SessionModelRequest } from "@opencode/core/session/model-request"
import { SessionProjector } from "@opencode/core/session/projector"
import { SessionRecentText } from "@opencode/core/session/recent-text"
import { SessionRunnerModel } from "@opencode/core/session/runner/model"
import { SessionMessageTable, SessionTable } from "@opencode/core/session/sql"
import { SubagentCompletion } from "@opencode/core/session/subagent-completion"
import { SessionStore } from "@opencode/core/session/store"
import { Session } from "@opencode/core/session"
import { Token } from "@opencode/core/util/token"
import { LayerNode } from "@opencode/util/effect/layer-node"
import { asc, eq } from "drizzle-orm"
import { DateTime, Duration, Effect, Layer, Schedule, Schema, Stream } from "effect"
import { testEffect } from "./lib/effect"
import { languageModel } from "../../ai/test/lib/model"

const READ_TOOL = ToolDefinition.make({ name: "read", description: "Read files", inputSchema: { type: "object" } })
const testInstructions = Instructions.make({
  key: Instructions.Key.make("test/lcm-degradation"),
  codec: Schema.toCodecJson(Schema.String),
  read: Effect.succeed("LCM degradation test instructions"),
  render: { initial: String, changed: (_previous, value) => value, removed: () => "removed" },
})

let requests: LLMRequest[] = []
let summaryReply: ((request: LLMRequest, call: number) => string | { fail: true } | { delay: number }) | undefined
let compactCalls = 0

const summaryModel = languageModel({
  id: "lcm-degradation-model",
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
    const call = requests.push(request)
    const reply = summaryReply?.(request, call - 1)
    if (reply === undefined || reply === "") {
      return Stream.make(StreamEvent.textDelta({ id: "summary", text: "" }), StreamEvent.finish({ reason: "stop" }))
    }
    if (typeof reply === "object" && "fail" in reply) {
      return Stream.fail(
        new AIError({ reason: new AIError.Provider({ message: "summary unavailable", problem: "unknown" }) }),
      )
    }
    const text =
      typeof reply === "string"
        ? reply
        : `L${request.messages.at(-1)?.content.some((part) => part.type === "text" && part.text.startsWith("L2:")) ? 2 : 1} summary for call ${call}`
    const finish = Stream.make(
      StreamEvent.textDelta({ id: "summary", text }),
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
    return typeof reply === "object" && "delay" in reply
      ? Stream.fromEffect(Effect.sleep(Duration.millis(reply.delay))).pipe(Stream.drain, Stream.concat(finish))
      : finish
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
    Form.node,
    Instance.node,
    Job.node,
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
            info: Model.Info.default(Provider.ID.make("test"), Model.ID.make("lcm-degradation-model")),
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
    summaryReply = undefined
    compactCalls = 0
  })

const configureLcm = (settings: Partial<SessionLcm.Settings> = {}) =>
  Effect.gen(function* () {
    const lcm = yield* SessionLcm.Service
    yield* lcm.transform((editor) => editor.configure({ engine: "lcm", ...settings }))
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
    model: { id: "lcm-degradation-model", providerID: "test" },
    content: [{ type: "text", text }],
    tokens: { input, output: 0, reasoning: 0, cache: { read: 0, write: 0 } },
    time: { created: 0, completed: 1 },
  })

const tokenText = (tokens: number) => "text".repeat(Math.ceil(tokens / Token.estimate("text")))

const insertSession = (id: Session.ID, options?: { parentID?: Session.ID; metadata?: SessionMetadata }) =>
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
        ...(options?.parentID ? { parent_id: options.parentID } : {}),
        ...(options?.metadata ? { metadata: options.metadata } : {}),
      })
      .onConflictDoNothing()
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

const captureCompactionEvents = () =>
  Effect.gen(function* () {
    const bus = yield* Bus.Service
    const events: Array<{ type: string; data: Record<string, unknown>; metadata?: Record<string, unknown> }> = []
    yield* bus
      .subscribe([SessionEvent.Compaction.Ended, SessionEvent.Compaction.Failed, SessionEvent.Synthetic])
      .pipe(
        Stream.runForEach((event) =>
          Effect.sync(() =>
            events.push({
              type: event.type,
              data: event.data as Record<string, unknown>,
              metadata: event.metadata,
            }),
          ),
        ),
        Effect.forkScoped,
      )
    yield* Effect.yieldNow
    return events
  })

const scripted = (
  outcomes: ReadonlyArray<SessionLcm.SummaryOutcome>,
  calls: Array<{ level: 1 | 2; prompt: string }>,
): SessionLcm.SummaryCall =>
  (input) =>
    Effect.sync(() => {
      calls.push({ level: input.level, prompt: input.prompt })
      return outcomes[calls.length - 1] ?? { ok: true, text: "OK summary" }
    })

const seedMessages = (sessionID: Session.ID, count: number, tokens = 40) => {
  const messages = Array.from({ length: count }, (_, index) =>
    index % 2 === 0
      ? textUser(tokenText(tokens) + ` DEGRADATION-BODY-${index}`)
      : textAssistant(tokenText(tokens) + ` DEGRADATION-BODY-${index}`),
  )
  return Effect.gen(function* () {
    yield* storeMessages(sessionID, messages)
    return messages
  })
}

const degradeChild = (childID: Session.ID) =>
  Effect.gen(function* () {
    yield* seedMessages(childID, 3)
    yield* SessionLcm.Service.use((lcm) =>
      lcm.compact({
        sessionID: childID,
        reason: "manual",
        keepTokens: 40,
        summarize: scripted(
          [
            { ok: false, reason: "empty" },
            { ok: false, reason: "error" },
          ],
          [],
        ),
      }),
    )
  })

describe("SessionLcm degradation machine", () => {
  for (const reason of ["empty", "error", "invalid", "timeout"] as const) {
    it.effect(`escalates L1 -> L2 -> L3 on ${reason} with no L3 LLM call`, () =>
      Effect.gen(function* () {
        yield* resetFake()
        const lcm = yield* configureLcm({ chunkTokens: 130, summaryTokens: 120 })
        const sessionID = Session.ID.make(`ses_lcm_escalate_${reason}`)
        yield* insertSession(sessionID)
        const messages = yield* seedMessages(sessionID, 3)
        const calls: Array<{ level: 1 | 2; prompt: string }> = []
        const result = yield* lcm.compact({
          sessionID,
          reason: "manual",
          keepTokens: 40,
          summarize: scripted(
            [
              { ok: false, reason },
              { ok: false, reason },
            ],
            calls,
          ),
        })
        expect(calls.map((call) => call.level)).toEqual([1, 2])
        expect(calls[0]?.prompt).toContain("L1:")
        expect(calls[1]?.prompt).toContain("L2:")
        expect(result.status).toBe("completed")
        expect(result.degraded).toBe(true)
        expect(result.degradedCount).toBe(1)
        const status = yield* lcm.status(sessionID, messages, 40)
        expect(status.roots).toHaveLength(1)
        expect(status.degraded.total).toBe(1)
        expect(status.roots[0]!.level).toBe(3)
        expect(status.roots[0]!.degraded).toBe(true)
        expect(status.roots[0]!.summary).toBeTruthy()
        expect(status.roots[0]!.summary).not.toContain("OK summary")
        expect(status.tokensEstimated).toBeGreaterThan(0)
      }),
    )
  }

  it.effect("recovers at L2 and produces deterministic L3 summaries", () =>
    Effect.gen(function* () {
      yield* resetFake()
      const lcm = yield* configureLcm({ chunkTokens: 130, summaryTokens: 120 })
      const recovered = Session.ID.make("ses_lcm_l2_ok")
      yield* insertSession(recovered)
      const recoveredMessages = yield* seedMessages(recovered, 3)
      const calls: Array<{ level: 1 | 2; prompt: string }> = []
      const first = yield* lcm.compact({
        sessionID: recovered,
        reason: "manual",
        keepTokens: 40,
        summarize: scripted([{ ok: false, reason: "invalid" }, { ok: true, text: "L2 recovered summary" }], calls),
      })
      expect(calls.map((call) => call.level)).toEqual([1, 2])
      expect(first.degradedCount).toBe(0)
      const status = yield* lcm.status(recovered, recoveredMessages, 40)
      expect(status.roots[0]!.level).toBe(2)
      expect(status.roots[0]!.degraded).toBe(false)

      const deterministic = Session.ID.make("ses_lcm_l3_deterministic")
      yield* insertSession(deterministic)
      const deterministicMessages = yield* seedMessages(deterministic, 3)
      const callsA: Array<{ level: 1 | 2; prompt: string }> = []
      const callsB: Array<{ level: 1 | 2; prompt: string }> = []
      const fail = scripted([{ ok: false, reason: "error" }, { ok: false, reason: "empty" }], callsA)
      yield* lcm.compact({ sessionID: deterministic, reason: "manual", keepTokens: 40, summarize: fail })
      const expected = deterministicSummaryText(deterministicMessages.slice(0, 2), 120)
      const statusA = yield* lcm.status(deterministic, deterministicMessages, 40)
      expect(statusA.roots[0]!.summary).toBe(expected)
      expect(callsA).toHaveLength(2)

      yield* lcm.reset(deterministic)
      const failAgain = scripted([{ ok: false, reason: "error" }, { ok: false, reason: "empty" }], callsB)
      yield* lcm.compact({ sessionID: deterministic, reason: "manual", keepTokens: 40, summarize: failAgain })
      const statusB = yield* lcm.status(deterministic, deterministicMessages, 40)
      expect(statusB.roots[0]!.summary).toBe(statusA.roots[0]!.summary)
      expect(callsB).toHaveLength(2)
    }),
  )

  it.live("escalates real summary timeout through L2 to L3", () =>
    Effect.gen(function* () {
      yield* resetFake()
      const lcm = yield* configureLcm({ chunkTokens: 130, summaryTokens: 120, summarizeTimeoutMs: 390 })
      const sessionID = Session.ID.make("ses_lcm_real_timeout")
      yield* insertSession(sessionID)
      const messages = yield* seedMessages(sessionID, 3)
      const calls: Array<{ level: 1 | 2; prompt: string }> = []
      const summarize: SessionLcm.SummaryCall = (input) =>
        Effect.sync(() => {
          calls.push({ level: input.level, prompt: input.prompt })
        }).pipe(
          Effect.andThen(Effect.sleep(Duration.millis(500))),
          Effect.as<SessionLcm.SummaryOutcome>({ ok: true, text: "too slow" }),
        )
      const result = yield* lcm.compact({ sessionID, reason: "manual", keepTokens: 40, summarize })
      expect(calls.map((call) => call.level)).toEqual([1, 2])
      expect(result.degradedCount).toBe(1)
      const status = yield* lcm.status(sessionID, messages, 40)
      expect(status.roots[0]!.level).toBe(3)
      expect(status.roots[0]!.degraded).toBe(true)
    }),
  )

  it.effect("summarizes long message slices by level into one degraded leaf", () =>
    Effect.gen(function* () {
      yield* resetFake()
      const lcm = yield* configureLcm({ chunkTokens: 25, summaryTokens: 120 })
      const sessionID = Session.ID.make("ses_lcm_long_slice")
      yield* insertSession(sessionID)
      const message = textUser("slice-ALPHA " + tokenText(60) + " slice-BETA")
      const tail = textUser(tokenText(45))
      const messages = [message, tail]
      yield* storeMessages(sessionID, messages)
      const calls: Array<{ level: 1 | 2; prompt: string }> = []
      let index = 0
      const summarize: SessionLcm.SummaryCall = (input) =>
        Effect.sync(() => {
          const nth = index++
          calls.push({ level: input.level, prompt: input.prompt })
          if (nth === 0) return { ok: false, reason: "empty" } as const
          if (nth === 1) return { ok: false, reason: "invalid" } as const
          return { ok: true, text: `Slice ${nth} L${input.level} summary` } as const
        })
      const result = yield* lcm.compact({ sessionID, reason: "manual", keepTokens: 40, summarize })
      expect(result.degradedCount).toBe(1)
      const status = yield* lcm.status(sessionID, messages, 40)
      expect(status.roots).toHaveLength(1)
      expect(status.roots[0]!.messageIds).toEqual([message.id])
      expect(status.roots[0]!.level).toBe(3)
      expect(status.roots[0]!.degraded).toBe(true)
      expect(status.roots[0]!.summary).toContain(`[user ${message.id}]`)
      expect(calls.some((call) => call.level === 2)).toBe(true)
    }),
  )

  it.effect("long assistant message slices keep the assistant role in the L3 summary", () =>
    Effect.gen(function* () {
      yield* resetFake()
      const lcm = yield* configureLcm({ chunkTokens: 25, summaryTokens: 120, maxBilledTokens: 500_000 })
      const sessionID = Session.ID.make("ses_lcm_long_assistant_slice")
      yield* insertSession(sessionID)
      const message = textAssistant("slice-ALPHA " + tokenText(60) + " slice-BETA")
      const tail = textUser(tokenText(45))
      const messages = [message, tail]
      yield* storeMessages(sessionID, messages)
      const summarize: SessionLcm.SummaryCall = () => Effect.succeed({ ok: false, reason: "error" })
      const result = yield* lcm.compact({ sessionID, reason: "manual", keepTokens: 40, summarize })
      expect(result.degradedCount).toBe(1)
      const status = yield* lcm.status(sessionID, messages, 40)
      expect(status.roots).toHaveLength(1)
      expect(status.roots[0]!.messageIds).toEqual([message.id])
      expect(status.roots[0]!.level).toBe(3)
      expect(status.roots[0]!.degraded).toBe(true)
      expect(status.roots[0]!.summary).toContain(`[assistant ${message.id}]`)
      expect(status.roots[0]!.summary).not.toContain(`[user ${message.id}]`)
    }),
  )

  it.effect("degraded decision stops on two consecutive or high share, and ack resets window", () => {
    const config = { degradedWindow: 20, degradedStopShare: 0.25, degradedStopConsecutive: 2 }
    const node = (id: string, degraded: boolean) => ({
      kind: "leaf" as const,
      messageIds: [`msg_${id}`],
      childIds: [],
      summary: `summary ${id}`,
      tokens: 5,
      level: degraded ? (3 as const) : (1 as const),
      degraded,
      createdAt: 0,
    })
    const doc = (flags: boolean[], ack = 0) => {
      const nodes = Object.fromEntries(flags.map((degraded, i) => [`s${i + 1}`, node(`s${i + 1}`, degraded)]))
      return {
        version: 1 as const,
        rev: 1,
        nextId: flags.length + 1,
        nodes,
        roots: flags.map((_, i) => `s${i + 1}`),
      }
    }
    expect(SessionLcm.degradedDecision(doc([true]), SessionLcm.emptyControl(), config).stop).toBe(false)
    expect(SessionLcm.degradedDecision(doc([true, true]), SessionLcm.emptyControl(), config).stop).toBe(true)
    expect(
      SessionLcm.degradedDecision(doc([true, false, true, false]), SessionLcm.emptyControl(), config),
    ).toMatchObject({ share: true, stop: true })
    expect(
      SessionLcm.degradedDecision(
        doc([true, true, false, false], 2),
        { ...SessionLcm.emptyControl(), degradedAckSeq: 2, maxNodeId: 4 },
        config,
      ).stop,
    ).toBe(false)
    return Effect.void
  })

  it.effect("warns once with counts/share/threshold at 15% without tripping stop or headless", () =>
    Effect.gen(function* () {
      yield* resetFake()
      const lcm = yield* configureLcm({
        chunkTokens: 130,
        summaryTokens: 120,
        condenseFanIn: 25,
        headlessOnDegraded: "fail",
      })
      const sessionID = Session.ID.make("ses_lcm_degraded_warn")
      yield* insertSession(sessionID, { metadata: { codemodeAgent: { childID: sessionID, structured: false, kind: "worker" } } })
      const messages = yield* seedMessages(sessionID, 21, 40)
      const seeded: Record<string, SessionLcmState.Node> = {}
      for (let i = 1; i <= 19; i++) {
        seeded[`s${i}`] = {
          kind: "leaf",
          messageIds: [messages[i - 1]!.id],
          childIds: [],
          summary: `seeded ${i}`,
          tokens: 10,
          level: i === 5 || i === 7 ? (3 as const) : (1 as const),
          degraded: i === 5 || i === 7,
          createdAt: 0,
        }
      }
      yield* SessionLcm.compareAndSetDocument(sessionID, undefined, {
        version: 1,
        rev: 1,
        nextId: 20,
        nodes: seeded,
        roots: Object.keys(seeded),
      })
      const events = yield* captureCompactionEvents()
      const summarize = scripted(
        [
          { ok: false, reason: "empty" },
          { ok: false, reason: "error" },
        ],
        [],
      )
      const outcome = yield* lcm.compact({ sessionID, reason: "manual", keepTokens: 1, summarize })
      expect(outcome.status).toBe("completed")
      expect(outcome.degradedCount).toBe(3)
      const warnings = events.filter((event) => event.metadata?.degradedWarning === true)
      expect(warnings).toHaveLength(1)
      expect(warnings[0]?.metadata).toMatchObject({
        degradedWarning: true,
        degradedCount: 3,
        windowSize: 20,
        share: 0.15,
        warnShare: 0.15,
        warnSeq: 20,
      })
      expect((yield* SessionLcm.readControl(sessionID)).degradedWarnSeq).toBe(20)
      const status = yield* lcm.status(sessionID, messages, 1)
      expect(status.degraded).toMatchObject({ total: 3, window: 20, share: 0.15, stop: false, warning: true })
      yield* lcm.compact({ sessionID, reason: "manual", keepTokens: 1, summarize })
      expect(events.filter((event) => event.metadata?.degradedWarning === true).map((event) => event.metadata?.warnSeq)).toEqual([
        20,
        21,
      ])
      expect((yield* SessionLcm.readControl(sessionID)).degradedWarnSeq).toBe(21)
    }),
  )

  it.effect("does not advance warnSeq when warning event publish fails, so a later compaction can retry", () =>
    Effect.gen(function* () {
      yield* resetFake()
      const lcm = yield* configureLcm({
        chunkTokens: 130,
        summaryTokens: 120,
        condenseFanIn: 25,
        headlessOnDegraded: "fail",
      })
      const sessionID = Session.ID.make("ses_lcm_degraded_warn_bus_failure")
      yield* insertSession(sessionID, { metadata: { codemodeAgent: { childID: sessionID, structured: false, kind: "worker" } } })
      const messages = yield* seedMessages(sessionID, 21, 40)
      const seeded: Record<string, SessionLcmState.Node> = {}
      for (let i = 1; i <= 19; i++) {
        seeded[`s${i}`] = {
          kind: "leaf",
          messageIds: [messages[i - 1]!.id],
          childIds: [],
          summary: `seeded ${i}`,
          tokens: 10,
          level: i === 5 || i === 7 ? (3 as const) : (1 as const),
          degraded: i === 5 || i === 7,
          createdAt: 0,
        }
      }
      yield* SessionLcm.compareAndSetDocument(sessionID, undefined, {
        version: 1,
        rev: 1,
        nextId: 20,
        nodes: seeded,
        roots: Object.keys(seeded),
      })
      const bus = yield* Bus.Service
      const events = yield* captureCompactionEvents()
      const failWarning = yield* bus.project(SessionEvent.Synthetic, (event) =>
        event.metadata?.degradedWarning === true ? Effect.die("bus-warning-down") : Effect.void,
      )
      const summarize = scripted(
        [
          { ok: false, reason: "empty" },
          { ok: false, reason: "error" },
        ],
        [],
      )
      const failed = yield* lcm.compact({ sessionID, reason: "manual", keepTokens: 1, summarize })
      expect(failed.status).toBe("completed")
      expect(failed.degradedCount).toBe(3)
      expect((yield* SessionLcm.readControl(sessionID)).degradedWarnSeq).toBeUndefined()
      expect(events.filter((event) => event.metadata?.degradedWarning === true)).toHaveLength(0)
      yield* failWarning
      yield* storeMessages(sessionID, [textUser(tokenText(40) + " RETRY-BODY")])
      yield* lcm.compact({ sessionID, reason: "manual", keepTokens: 1, summarize })
      expect(events.filter((event) => event.metadata?.degradedWarning === true)).toHaveLength(1)
      expect((yield* SessionLcm.readControl(sessionID)).degradedWarnSeq).toBe(21)
    }),
  )

  it.effect("condensedMeta derives level and degraded from children", () => {
    expect(SessionLcm.condensedMeta([{ level: 1, degraded: false }, { level: 2, degraded: false }])).toEqual({
      level: 3,
      degraded: true,
    })
    expect(SessionLcm.condensedMeta([{ level: 1, degraded: false }, { level: 1, degraded: false }])).toEqual({
      level: 2,
      degraded: false,
    })
    expect(SessionLcm.condensedMeta([{ level: 1, degraded: false }, { level: 2, degraded: true }])).toEqual({
      level: 3,
      degraded: true,
    })
    return Effect.void
  })

  it.effect("degraded compact publishes marker in block and event metadata with digest", () =>
    Effect.gen(function* () {
      yield* resetFake()
      yield* configureLcm({ chunkTokens: 130, summaryTokens: 120 })
      const sessionID = Session.ID.make("ses_lcm_degraded_event")
      const inputID = SessionMessage.ID.create()
      const session = yield* insertSession(sessionID)
      summaryReply = () => ({ fail: true })
      const events = yield* captureCompactionEvents()
      const messages = yield* seedMessages(sessionID, 3)
      yield* Effect.yieldNow
      yield* Bus.Service.use((bus) =>
        bus.publish(SessionEvent.Compaction.Started, { sessionID, reason: "manual", inputID }),
      )
      const outcome = yield* SessionCompaction.Service.use((compaction) =>
        compaction.compact({ reason: "manual", context: loaded(session, messages), inputID }),
      )
      expect(outcome.status).toBe("completed")
      expect(compactCalls).toBe(0)
      const ended = events.find((event) => event.type === SessionEvent.Compaction.Ended.type)!
      expect(ended).toBeDefined()
      expect(events.some((event) => event.type === SessionEvent.Compaction.Failed.type)).toBe(false)
      expect(ended.metadata).toMatchObject({
        lcm: {
          degraded: true,
          degradedCount: 1,
          nodes: expect.any(Array),
          roots: expect.any(Array),
          messageIds: expect.any(Array),
          tokensWas: expect.any(Number),
          tokensBecame: expect.any(Number),
        },
        degraded: true,
        degradedCount: 1,
        tokensWas: expect.any(Number),
        tokensBecame: expect.any(Number),
      })
      expect(ended.metadata?.lcmDetails).toBeUndefined()
      expect(ended.data.text).toMatch(/^LCM: \d+ сообщений → \d+ сводок, \d+ → \d+ токена/)
      expect(ended.data.text).not.toContain("DEGRADATION-BODY")
      const status = yield* SessionLcm.Service.use((lcm) => lcm.status(sessionID, messages, 40))
      expect(status.roots[0]!.degraded).toBe(true)
      const context = yield* SessionContext.Service
      const rendered = yield* context.load(yield* context.select(sessionID))
      expect(SessionRecentText.messageToText(rendered.messages[0]!)).toContain("[degraded]")
    }),
  )

  it.effect("headless child Q11=B continues L3 with degraded block and ends completed", () =>
    Effect.gen(function* () {
      yield* resetFake()
      const lcm = yield* configureLcm({ chunkTokens: 60, summaryTokens: 120, headlessOnDegraded: "continue" })
      const parentID = Session.ID.make("ses_lcm_parent")
      const childID = Session.ID.make("ses_lcm_headless_child")
      yield* insertSession(parentID)
      const session = yield* insertSession(childID, { parentID })
      summaryReply = () => ({ fail: true })
      const events = yield* captureCompactionEvents()
      const messages = yield* seedMessages(childID, 4)
      const outcome = yield* SessionCompaction.Service.use((compaction) =>
        compaction.compact({ reason: "auto", context: loaded(session, messages), estimate: { measured: 0, estimated: 200_000 } }),
      )
      expect(outcome.status).toBe("completed")
      expect(compactCalls).toBe(0)
      const ended = events.find((event) => event.type === SessionEvent.Compaction.Ended.type)!
      expect(ended.metadata).toMatchObject({ degraded: true, degradedCount: 2 })
      expect(yield* SessionLcm.readControl(childID)).toMatchObject({ mode: "active" })
      const status = yield* lcm.status(childID, messages, 40)
      expect(status.degraded.total).toBe(2)
      const rendered = yield* SessionLcm.Service.use((service) => service.render(childID, messages, 40))
      expect(rendered.block).toContain("[degraded]")
    }),
  )

  it.effect("headless fail mode returns compaction.degraded without native fallback", () =>
    Effect.gen(function* () {
      yield* resetFake()
      const lcm = yield* configureLcm({ chunkTokens: 60, summaryTokens: 120, headlessOnDegraded: "fail" })
      const runID = Automation.runSessionID(Automation.ID.make("aut_lcm_degraded"), 1)
      const session = yield* insertSession(runID)
      summaryReply = () => ({ fail: true })
      const events = yield* captureCompactionEvents()
      const messages = yield* seedMessages(runID, 4)
      const outcome = yield* SessionCompaction.Service.use((compaction) =>
        compaction.compact({ reason: "auto", context: loaded(session, messages), estimate: { measured: 0, estimated: 200_000 } }),
      )
      expect(outcome).toEqual({
        status: "failed",
        error: { type: "compaction.degraded", message: "LCM degraded threshold reached" },
      })
      expect(compactCalls).toBe(0)
      const failed = events.find((event) => event.type === SessionEvent.Compaction.Failed.type)!
      expect(failed.data.error).toEqual({ type: "compaction.degraded", message: "LCM degraded threshold reached" })
      expect(failed.metadata).toMatchObject({
        lcm: {
          degraded: true,
          degradedCount: 2,
          nodes: expect.any(Array),
          roots: expect.any(Array),
          messageIds: expect.any(Array),
          tokensWas: expect.any(Number),
          tokensBecame: expect.any(Number),
        },
        degraded: true,
        degradedCount: 2,
      })
      expect(events.some((event) => event.type === SessionEvent.Compaction.Ended.type)).toBe(false)
      expect((yield* lcm.status(runID, messages, 40)).degraded.total).toBe(2)
    }),
  )

  it.effect("CodeMode marker session is treated as headless", () =>
    Effect.gen(function* () {
      yield* resetFake()
      yield* configureLcm({ chunkTokens: 60, summaryTokens: 120, headlessOnDegraded: "fail" })
      const sessionID = Session.ID.make("ses_lcm_codemode_child")
      const session = yield* insertSession(sessionID, {
        metadata: { codemodeAgent: { childID: sessionID, structured: false, kind: "worker" } },
      })
      summaryReply = () => ({ fail: true })
      const messages = yield* seedMessages(sessionID, 4)
      const outcome = yield* SessionCompaction.Service.use((compaction) =>
        compaction.compact({ reason: "auto", context: loaded(session, messages), estimate: { measured: 0, estimated: 200_000 } }),
      )
      expect(outcome.status).toBe("failed")
      expect(outcome).toMatchObject({ error: { type: "compaction.degraded" } })
      expect(compactCalls).toBe(0)
    }),
  )

  for (const choice of ["continue", "native", "manual"] as const) {
    it.effect(`interactive degraded stop offers Form choice and applies ${choice}`, () =>
      Effect.gen(function* () {
        yield* resetFake()
        yield* configureLcm({ chunkTokens: 60, summaryTokens: 120, headlessOnDegraded: "fail" })
        const sessionID = Session.ID.make(`ses_lcm_interactive_${choice}`)
        const session = yield* insertSession(sessionID)
        summaryReply = () => ({ fail: true })
        const events = yield* captureCompactionEvents()
        const forms = yield* Form.Service
        const created = yield* captureForms()
        const messages = yield* seedMessages(sessionID, 4)
        const outcome = yield* SessionCompaction.Service.use((compaction) =>
          compaction.compact({ reason: "auto", context: loaded(session, messages), estimate: { measured: 0, estimated: 200_000 } }),
        )
        expect(outcome.status).toBe("completed")
        expect(compactCalls).toBe(0)
        expect((yield* SessionLcm.readControl(sessionID)).mode).toBe("manual")
        const choiceEvent = events.find(
          (event) => event.type === SessionEvent.Synthetic.type && event.metadata?.degraded === true,
        )
        expect(choiceEvent?.data.text).toContain("LCM degraded threshold reached")
        expect(created.forms).toHaveLength(1)
        const form = created.forms[0]!
        expect(form.sessionID).toBe(sessionID)
        expect(form.metadata?.kind).toBe("lcm-degraded")
        expect(form.fields[0]?.type === "string" && form.fields[0].options?.map((option) => option.value)).toEqual([
          "continue",
          "native",
          "manual",
        ])
        yield* forms.reply({ id: form.id, answer: { action: choice } })
        yield* awaitControl(sessionID, choice === "continue" ? "active" : choice)
        const control = yield* SessionLcm.readControl(sessionID)
        if (choice === "continue") expect(control.degradedAckSeq).toBe(control.maxNodeId)
      }),
    )
  }

  it.effect("unavailable Form.Service falls back to headless Q11 branch", () =>
    Effect.gen(function* () {
      yield* resetFake()
      yield* configureLcm({ chunkTokens: 60, summaryTokens: 120, headlessOnDegraded: "fail" })
      const sessionID = Session.ID.make("ses_lcm_no_form")
      const session = yield* insertSession(sessionID)
      summaryReply = () => ({ fail: true })
      const messages = yield* seedMessages(sessionID, 4)
      const brokenForm = Layer.succeed(Form.Service, {
        close: Effect.void,
        create: () => Effect.fail(new Form.InvalidFormError({ message: "form unavailable" })),
        ask: () => Effect.die("unused"),
        get: () => Effect.die("unused"),
        list: () => Effect.die("unused"),
        state: () => Effect.die("unused"),
        reply: () => Effect.die("unused"),
        cancel: () => Effect.die("unused"),
      })
      const outcome = yield* SessionCompaction.Service.use((compaction) =>
        compaction.compact({ reason: "auto", context: loaded(session, messages), estimate: { measured: 0, estimated: 200_000 } }),
      ).pipe(Effect.provide(brokenForm))
      expect(outcome).toMatchObject({ status: "failed", error: { type: "compaction.degraded" } })
      expect(compactCalls).toBe(0)
    }),
  )

  it.effect("manual reset stops auto LCM and keeps manual compaction available", () =>
    Effect.gen(function* () {
      yield* resetFake()
      const lcm = yield* configureLcm({ chunkTokens: 130, summaryTokens: 120 })
      const sessionID = Session.ID.make("ses_lcm_manual_reset")
      const session = yield* insertSession(sessionID)
      summaryReply = () => "Manual valid summary"
      const messages = yield* seedMessages(sessionID, 3)
      yield* lcm.reset(sessionID)
      expect((yield* SessionLcm.readControl(sessionID)).mode).toBe("manual")
      const auto = yield* SessionCompaction.Service.use((compaction) =>
        compaction.compact({ reason: "auto", context: loaded(session, messages), estimate: { measured: 0, estimated: 200_000 } }),
      )
      expect(auto.status).toBe("skipped")
      expect(requests).toHaveLength(0)
      const manual = yield* SessionCompaction.Service.use((compaction) =>
        compaction.compact({ reason: "manual", context: loaded(session, messages), inputID: SessionMessage.ID.create() }),
      )
      expect(manual.status).toBe("completed")
      expect(requests).toHaveLength(1)
      expect((yield* SessionLcm.readControl(sessionID)).mode).toBe("manual")
    }),
  )

  it.effect("SubagentCompletion propagates child LCM degradation marker to parent", () =>
    Effect.gen(function* () {
      yield* resetFake()
      yield* configureLcm({ chunkTokens: 130, summaryTokens: 120 })
      const parentID = Session.ID.make("ses_lcm_marker_parent")
      const childID = Session.ID.make("ses_lcm_marker_child")
      const cleanID = Session.ID.make("ses_lcm_marker_clean")
      yield* insertSession(parentID)
      yield* insertSession(childID, { parentID })
      yield* insertSession(cleanID, { parentID })
      summaryReply = () => ({ fail: true })
      const childMessages = yield* seedMessages(childID, 3)
      yield* SessionLcm.Service.use((lcm) =>
        lcm.compact({
          sessionID: childID,
          reason: "manual",
          keepTokens: 40,
          summarize: scripted(
            [
              { ok: false, reason: "empty" },
              { ok: false, reason: "error" },
            ],
            [],
          ),
        }),
      )
      yield* SessionLcm.Service.use((lcm) =>
        lcm.compact({
          sessionID: cleanID,
          reason: "manual",
          keepTokens: 40,
          summarize: scripted([{ ok: true, text: "clean summary" }], []),
        }),
      )
      expect((yield* SessionLcm.Service.use((lcm) => lcm.status(childID, childMessages, 40))).degraded.total).toBe(1)
      expect(yield* SubagentCompletion.childDegraded(childID)).toBe(true)
      expect(yield* SubagentCompletion.childDegraded(cleanID)).toBe(false)

      const sent: Array<Parameters<SubagentCompletion.SyntheticSession["synthetic"]>[0]> = []
      const sessions: SubagentCompletion.SyntheticSession = {
        synthetic: (input) =>
          Effect.sync(() => {
            sent.push(input)
            return input
          }),
      }
      const jobs = { completeBackground: () => Effect.void } satisfies Pick<Job.Interface, "completeBackground">
      const recovery = {
        kind: "subagent" as const,
        parentSessionID: parentID,
        childSessionID: childID,
        agent: "explore",
        description: "Degraded audit",
      }
      yield* SubagentCompletion.deliver(sessions, jobs, { status: "completed", output: "Report", recovery }, {
        degraded: yield* SubagentCompletion.childDegraded(childID),
      })
      expect(sent).toHaveLength(1)
      expect(sent[0]?.sessionID).toBe(parentID)
      expect(sent[0]?.text).toContain(`degraded="true"`)
      expect(sent[0]?.metadata?.degraded).toBe(true)

      sent.length = 0
      yield* SubagentCompletion.deliver(sessions, jobs, { status: "completed", output: "Report", recovery }, {
        degraded: yield* SubagentCompletion.childDegraded(cleanID),
      })
      expect(sent[0]?.text).not.toContain("degraded=")
      expect(sent[0]?.metadata?.degraded).toBeUndefined()
    }),
  )

  it.effect("SubagentReport delivers degraded child marker to the parent inbox", () =>
    Effect.gen(function* () {
      yield* resetFake()
      yield* configureLcm({ chunkTokens: 130, summaryTokens: 120 })
      const parentID = Session.ID.make("ses_report_marker_parent")
      const childID = Session.ID.make("ses_report_marker_child")
      yield* insertSession(parentID)
      yield* insertSession(childID, { parentID })
      yield* degradeChild(childID)
      expect(yield* SubagentCompletion.childDegraded(childID)).toBe(true)

      const db = (yield* Database.Service).db
      const store = yield* SessionStore.Service
      const jobs = yield* Job.Service
      const inbox = yield* SessionInbox.Service
      const report = SubagentReport.make({
        store,
        jobs,
        inbox,
        draining: Effect.succeed(new Set()),
        isActive: () => Effect.succeed(false),
        poke: () => Effect.void,
      })
      yield* store.claim(childID)
      yield* jobs.start({
        id: childID,
        type: "subagent",
        recovery: {
          kind: "subagent",
          parentSessionID: parentID,
          childSessionID: childID,
          agent: "explore",
          description: "Degraded audit",
        },
        background: true,
        run: Effect.never,
      })
      const settlement = yield* report.prepare(childID, { type: "succeeded" })
      yield* settlement.commit()
      yield* settlement.deliver

      const notices = yield* SessionInbox.list(db, parentID)
      expect(notices).toHaveLength(1)
      expect(notices[0]?.type).toBe("synthetic")
      if (notices[0]?.type === "synthetic") {
        expect(notices[0].payload.text).toContain(`degraded="true"`)
        expect(notices[0].payload.metadata?.degraded).toBe(true)
      }
    }),
  )

  it.effect("SessionRestart delivers degraded child marker to the parent inbox", () =>
    Effect.gen(function* () {
      yield* resetFake()
      yield* configureLcm({ chunkTokens: 130, summaryTokens: 120 })
      const parentID = Session.ID.make("ses_restart_marker_parent")
      const childID = Session.ID.make("ses_restart_marker_child")
      yield* insertSession(parentID)
      yield* insertSession(childID, { parentID })
      yield* degradeChild(childID)
      const jobs = yield* Job.Service
      const notificationID = SessionMessage.ID.create()
      yield* jobs.recordSubagentReport({
        notificationID,
        status: "completed",
        output: "Degraded report",
        recovery: {
          kind: "subagent",
          parentSessionID: parentID,
          childSessionID: childID,
          agent: "explore",
          description: "Degraded audit",
        },
      })

      yield* SessionRestart.Service.use((restart) => restart.resumeSuspendedSessions).pipe(
        Effect.provide(restartLayer),
      )

      const db = (yield* Database.Service).db
      const notices = yield* SessionInbox.list(db, parentID)
      expect(notices).toHaveLength(1)
      expect(notices[0]?.id).toBe(notificationID)
      expect(notices[0]?.type).toBe("synthetic")
      if (notices[0]?.type === "synthetic") {
        expect(notices[0].payload.text).toContain(`degraded="true"`)
        expect(notices[0].payload.metadata?.degraded).toBe(true)
      }
    }),
  )
})

const deterministicSummaryText = (messages: readonly SessionMessage.Info[], summaryTokens: number) =>
  SessionLcm.deterministicSummary(messages, summaryTokens)

const captureForms = () =>
  Effect.gen(function* () {
    const bus = yield* Bus.Service
    const forms: Array<Form.Info> = []
    yield* bus.subscribe(Form.Event.Created).pipe(
      Stream.runForEach((event) =>
        Effect.sync(() => {
          forms.push((event.data as { readonly form: Form.Info }).form)
        }),
      ),
      Effect.forkScoped,
    )
    yield* Effect.yieldNow
    return { forms }
  })

const awaitControl = (sessionID: Session.ID, mode: string) =>
  Effect.yieldNow.pipe(
    Effect.andThen(SessionLcm.readControl(sessionID)),
    Effect.flatMap((control) => (control.mode === mode ? Effect.succeed(true) : Effect.fail(new Error("not yet")))),
    Effect.retry(Schedule.recurs(30)),
  )

const restartLayer = SessionRestart.layer().pipe(
  Layer.provideMerge(
    Layer.mergeAll(
      Layer.succeed(SessionExecution.Service, {
        active: Effect.succeed(new Set<Session.ID>()),
        isActive: () => Effect.succeed(false),
        resume: () => Effect.void,
        wake: () => Effect.void,
        poke: () => Effect.void,
        interrupt: () => Effect.succeed(false),
        awaitIdle: () => Effect.void,
      }),
      Layer.succeed(CodeModeSnapshots.Service, CodeModeSnapshots.memory()),
      Layer.succeed(CodeModeRepl.Service, {
        program: () => ({ run: () => Effect.die("unused"), suspend: () => Effect.die("unused") }),
        resume: () => ({ run: () => Effect.die("unused"), suspend: () => Effect.die("unused") }),
        dropResumed: () => Effect.void,
        isEmpty: () => Effect.succeed(true),
        forget: () => {},
        forgetLocation: () => 0,
        releaseSession: () => Effect.void,
        releaseFrom: () => Effect.void,
        fork: () => Effect.void,
        markBackground: () => {},
        unmarkBackground: () => {},
        backgroundRuns: () => [],
        activeRuns: () => [],
        sweepIdle: () => 0,
        isWarm: () => false,
      }),
    ),
  ),
)
