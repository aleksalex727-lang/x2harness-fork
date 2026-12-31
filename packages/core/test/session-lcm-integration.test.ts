import { expect } from "bun:test"
import { TestAI } from "@opencode/ai/testing"
import {
  AIError,
  CompactionCheckpointResponse,
  HttpContext,
  ProviderID,
  StreamEvent,
  ToolDefinition,
  type LLMRequest,
} from "@opencode/ai/effect"
import { ChatCompletions } from "@opencode/ai/apis"
import { openai } from "@opencode/ai/providers"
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
import { Money } from "@opencode/schema/money"
import { Service } from "@opencode/core/model"
import { Model } from "@opencode/schema/model"
import { Provider } from "@opencode/schema/provider"
import { SessionCompaction } from "@opencode/core/session/compaction"
import { SessionContext } from "@opencode/core/session/context"
import { SessionContextUsage } from "@opencode/core/session/context-usage"
import { SessionEvent } from "@opencode/core/session/event"
import { SessionHistory } from "@opencode/core/session/history"
import { SessionInbox } from "@opencode/core/session/inbox"
import { InstructionState } from "@opencode/core/session/instruction-state"
import { SessionLcm } from "@opencode/core/session/lcm"
import { SessionMessage } from "@opencode/core/session/message"
import { SessionModelRequest } from "@opencode/core/session/model-request"
import { SessionProjector } from "@opencode/core/session/projector"
import { SessionRecentText } from "@opencode/core/session/recent-text"
import { SessionRunnerModel } from "@opencode/core/session/runner/model"
import { SessionMessageTable, SessionTable } from "@opencode/core/session/sql"
import { SessionStore } from "@opencode/core/session/store"
import { SessionTransfer } from "@opencode/core/session/transfer"
import { Session } from "@opencode/core/session"
import { Token } from "@opencode/core/util/token"
import { LayerNode } from "@opencode/util/effect/layer-node"
import { Global } from "@opencode/util/global"
import { asc, eq } from "drizzle-orm"
import { Cause, DateTime, Deferred, Duration, Effect, Exit, Fiber, Layer, Schema, Stream } from "effect"
import { testEffect } from "./lib/effect"
import { languageModel } from "../../ai/test/lib/model"

const READ_TOOL = ToolDefinition.make({ name: "read", description: "Read files", inputSchema: { type: "object" } })
const testInstructions = Instructions.make({
  key: Instructions.Key.make("test/lcm"),
  codec: Schema.toCodecJson(Schema.String),
  read: Effect.succeed("LCM test instructions"),
  render: { initial: String, changed: (_previous, value) => value, removed: () => "removed" },
})

let requests: LLMRequest[] = []
let summaryText: ((request: LLMRequest) => string) | undefined
let summaryFailure: ((request: LLMRequest) => AIError | undefined) | undefined
let reasoningTokens = 0
let streamDelay = 0
let compactCalls = 0
let summaryUsage: ((request: LLMRequest) => Record<string, number> | undefined) | undefined
let summaryErrorWithUsage: ((request: LLMRequest) => boolean) | undefined
let onSummaryStart: ((request: LLMRequest) => void) | undefined
let onSummaryInterrupt: ((request: LLMRequest) => void) | undefined
let summaryDoubleFinish = false

const summaryModel = languageModel({
  id: "lcm-summary-model",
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

const defaultSummary = (request: LLMRequest) => {
  const text = request.messages.at(-1)?.content
    .flatMap((part) => (part.type === "text" ? [part.text] : []))
    .join("\n") ?? ""
  const range = text.match(/Диапазон исходных id сообщений: (\S+)/)?.[1]
  return `L1 summary for ${range ?? "unknown"}`
}

const fakeClient = TestAI.layer({
  stream: (request: LLMRequest) => {
    requests.push(request)
    onSummaryStart?.(request)
    const failure = summaryFailure?.(request)
    if (failure) return Stream.fail(failure)
    // A reasoning model spends maxTokens before visible text: if the completion budget cannot hold both the
    // hidden reasoning and the summary, the call ends at the output limit without a summary.
    if (reasoningTokens > 0 && (request.maxTokens ?? 0) <= reasoningTokens) {
      return Stream.make(
        StreamEvent.finish({
          reason: "length",
          usage: {
            inputTokens: 10,
            outputTokens: reasoningTokens,
            nonCachedInputTokens: 10,
            cacheReadInputTokens: 0,
            cacheWriteInputTokens: 0,
            reasoningTokens,
          },
        }),
      )
    }
    if (summaryErrorWithUsage?.(request))
      return Stream.make(
        StreamEvent.finish({
          reason: "error",
          usage: summaryUsage?.(request) ?? {
            inputTokens: 10,
            outputTokens: 4,
            nonCachedInputTokens: 10,
            cacheReadInputTokens: 2,
            cacheWriteInputTokens: 1,
            reasoningTokens: 0,
          },
        }),
      )
    const text = summaryText ? summaryText(request) : defaultSummary(request)
    const finish = Stream.make(
      StreamEvent.textDelta({ id: "summary", text }),
      StreamEvent.finish({
        reason: "stop",
        usage: summaryUsage?.(request) ?? {
          inputTokens: 10,
          outputTokens: 4,
          nonCachedInputTokens: 10,
          cacheReadInputTokens: 2,
          cacheWriteInputTokens: 1,
          reasoningTokens: 0,
        },
      }),
      ...(summaryDoubleFinish
        ? [
            StreamEvent.finish({
              reason: "stop",
              usage: {
                inputTokens: 38,
                outputTokens: 11,
                nonCachedInputTokens: 30,
                cacheReadInputTokens: 4,
                cacheWriteInputTokens: 6,
                reasoningTokens: 3,
              },
            }),
          ]
        : []),
    )
    return streamDelay > 0
      ? Stream.fromEffect(
          Effect.sleep(streamDelay).pipe(
            Effect.onInterrupt(() => Effect.sync(() => onSummaryInterrupt?.(request))),
          ),
        ).pipe(Stream.drain, Stream.concat(finish))
      : finish
  },
  generate: () => Effect.die("unused"),
  compact: ((request: LLMRequest) => {
    compactCalls++
    requests.push(request)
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
    SessionTransfer.node,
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
            info: Model.Info.default(Provider.ID.make("test"), Model.ID.make("lcm-summary-model")),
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
    summaryText = undefined
    summaryFailure = undefined
    reasoningTokens = 0
    streamDelay = 0
    compactCalls = 0
    summaryUsage = undefined
    summaryErrorWithUsage = undefined
    onSummaryStart = undefined
    onSummaryInterrupt = undefined
    summaryDoubleFinish = false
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
    model: { id: "lcm-summary-model", providerID: "test" },
    content: [{ type: "text", text }],
    tokens: { input, output: 0, reasoning: 0, cache: { read: 0, write: 0 } },
    time: { created: 0, completed: 1 },
  })

const toolAssistant = (output: string, callID: string) =>
  Schema.decodeUnknownSync(SessionMessage.Assistant)({
    id: SessionMessage.ID.create(),
    type: "assistant",
    agent: Agent.defaultID,
    model: { id: "lcm-summary-model", providerID: "test" },
    content: [
      {
        type: "tool",
        id: callID,
        name: "bash",
        state: {
          status: "completed",
          input: { command: `echo ${callID}` },
          content: [{ type: "text", text: output }],
        },
        time: { created: 0 },
      },
    ],
    tokens: { input: 10, output: 0, reasoning: 0, cache: { read: 0, write: 0 } },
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

const loaded = (session: Session.Info, messages: readonly SessionMessage.Info[], model = resolvedSummary) => ({
  session,
  messages,
  model,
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

const captureCompactionEvents = () =>
  Effect.gen(function* () {
    const bus = yield* Bus.Service
    const events: Array<{ type: string; data: { text?: string }; metadata?: Record<string, unknown> }> = []
    const fiber = yield* bus
      .subscribe([SessionEvent.Compaction.Ended, SessionEvent.Compaction.Failed])
      .pipe(
        Stream.runForEach((event) =>
          Effect.sync(() =>
            events.push({
              type: event.type,
              data: "text" in event.data ? { text: event.data.text } : {},
              metadata: event.metadata,
            }),
          ),
        ),
        Effect.forkScoped,
      )
    return { events, fiber }
  })

const ENDED_TYPE = Bus.versionedType(SessionEvent.Compaction.Ended.type, 1)
const USAGE_TYPE = Bus.versionedType(SessionEvent.UsageRecorded.type, 1)

const lcmEvents = (rows: readonly { readonly type: string; readonly data: Record<string, unknown>; readonly metadata?: Record<string, unknown> }[]) =>
  rows
    .filter(
      (row) =>
        row.type.startsWith("session.compaction.") ||
        row.type === USAGE_TYPE,
    )
    .map((row) => ({
      type: row.type,
      data: row.data,
      ...(row.metadata ? { metadata: row.metadata } : {}),
    }))

const primaryMessages = (context: SessionContext.Loaded) =>
  Effect.gen(function* () {
    const requests = yield* SessionModelRequest.Service
    return yield* requests.primary({
      session: context.session,
      agent: context.agent.id,
      model: context.model,
      tools: context.tools,
      ...SessionModelRequest.baseTranscript({ ...context, agent: context.agent.info }),
    })
  })

it.effect("LCM manual compaction builds leaves, publishes digest and renders block plus tail", () =>
  Effect.gen(function* () {
    yield* resetFake()
    yield* configureLcm({ chunkTokens: 130, summaryTokens: 120 })
    const sessionID = Session.ID.make("ses_lcm_manual")
    const inputID = SessionMessage.ID.make("msg_lcm_manual")
    const session = yield* insertSession(sessionID)
    const messages = [
      textUser(tokenText(40) + " Older question with unique body ALPHA-OLD-BODY"),
      textAssistant(tokenText(40) + " Older answer with unique body BETA-OLD-BODY"),
      textUser(tokenText(40) + " Newest visible turn GAMMA-TAIL-BODY"),
    ]
    yield* storeMessages(sessionID, messages)
    const bus = yield* Bus.Service
    const compaction = yield* SessionCompaction.Service
    const observed = yield* captureCompactionEvents()
    yield* Effect.yieldNow
    yield* bus.publish(SessionEvent.Compaction.Started, { sessionID, reason: "manual", inputID })

    expect(yield* compaction.compact({ reason: "manual", context: loaded(session, messages), inputID })).toEqual({
      status: "completed",
    })

    const contextService = yield* SessionContext.Service
    const db = (yield* Database.Service).db
    const status = yield* SessionLcm.Service.use((lcm) => lcm.status(sessionID, undefined, 40))
    expect(status.roots).toHaveLength(1)
    expect(status.roots[0]!.messageIds).toEqual([messages[0]!.id, messages[1]!.id])
    expect(status.tokensEstimated).toBeGreaterThan(0)
    expect(requests).toHaveLength(1)
    const prompt = requests[0]!.messages.at(-1)!
    expect(prompt.role).toBe("user")
    expect(prompt.content.some((part) => part.type === "text" && part.text.includes("L1:"))).toBe(true)
    expect(prompt.content.some((part) => part.type === "text" && part.text.includes("ALPHA-OLD-BODY"))).toBe(true)

    const live = observed.events
    const endedEvent = live.find((e) => e.type === SessionEvent.Compaction.Ended.type)!
    expect(endedEvent.metadata).toMatchObject({
      lcm: {
        nodes: expect.any(Array),
        roots: [status.roots[0]!.id],
        messageIds: [messages[0]!.id, messages[1]!.id],
        degraded: false,
        degradedCount: 0,
        tokensWas: expect.any(Number),
        tokensBecame: expect.any(Number),
      },
      tokensWas: expect.any(Number),
      tokensBecame: expect.any(Number),
      degraded: false,
      degradedCount: 0,
    })
    expect(endedEvent.metadata?.roots).toEqual([status.roots[0]!.id])
    expect(endedEvent.data.text).toContain("1 roots")
    expect(endedEvent.data.text).not.toContain("ALPHA-OLD-BODY")
    const durableEnded = lcmEvents(yield* durableEvents(sessionID)).find((e) => e.type === ENDED_TYPE)!
    expect(durableEnded.data.text).toBe(endedEvent.data.text)

    // Originals stay intact in the database, and the marker is ignored as a history boundary.
    const rows = yield* db
      .select({ id: SessionMessageTable.id, type: SessionMessageTable.type })
      .from(SessionMessageTable)
      .where(eq(SessionMessageTable.session_id, sessionID))
      .orderBy(asc(SessionMessageTable.seq))
      .all()
      .pipe(Effect.orDie)
    expect(rows.map((row) => row.id)).toEqual([messages[0]!.id, messages[1]!.id, messages[2]!.id, inputID])
    expect(yield* SessionHistory.load(db, sessionID, "full")).toHaveLength(3)
    expect(yield* SessionHistory.load(db, sessionID, "latest")).toHaveLength(3)

    // The next primary request contains the LCM block and the tail, not the old body.
    const selection = yield* contextService.select(sessionID)
    const rendered = yield* contextService.load(selection)
    expect(rendered.messages[0]?.type).toBe("synthetic")
    expect(SessionRecentText.messageToText(rendered.messages[0]!)).toContain("LCM context (lossless)")
    expect(rendered.messages.some((m) => m.type === "user" && m.text.includes("GAMMA-TAIL-BODY"))).toBe(true)
    expect(rendered.messages.some((m) => m.type === "user" && m.text.includes("ALPHA-OLD-BODY"))).toBe(false)
    const prepared = yield* primaryMessages(rendered)
    expect(prepared.request.messages.some((m) => m.content.some((p) => p.type === "text" && p.text.includes("LCM context (lossless)")))).toBe(true)
    expect(prepared.request.messages.some((m) => m.content.some((p) => p.type === "text" && p.text.includes("GAMMA-TAIL-BODY")))).toBe(true)
    expect(prepared.request.messages.some((m) => m.content.some((p) => p.type === "text" && p.text.includes("ALPHA-OLD-BODY")))).toBe(false)
  }),
)

it.effect("R4 tail rule is gated by LCM roots: no truncation before first compaction, applied after", () =>
  Effect.gen(function* () {
    yield* resetFake()
    yield* configureLcm({
      chunkTokens: 130,
      summaryTokens: 120,
      tailToolMaxAgeMessages: 2,
      tailToolMaxTokens: 800,
      tailReasoningMaxTokens: 0,
    })
    const sessionID = Session.ID.make("ses_lcm_tail_roots_gate")
    const inputID = SessionMessage.ID.make("msg_lcm_tail_roots_gate")
    const session = yield* insertSession(sessionID)
    const first = textUser(tokenText(200) + " Older question GATED-ROOTS-ALPHA")
    const oldTool = toolAssistant("x".repeat(5_000), "call_gated_roots")
    const tailUser = textUser(tokenText(60) + " Newest turn GATED-ROOTS-GAMMA")
    const messages = [first, oldTool, tailUser]
    yield* storeMessages(sessionID, messages)
    const contextService = yield* SessionContext.Service
    const selection = yield* contextService.select(sessionID)

    const before = yield* contextService.load(selection)
    expect(before.tailRule).toBeUndefined()
    const preparedBefore = yield* primaryMessages(before)
    expect(JSON.stringify(preparedBefore.request.messages)).toContain("x".repeat(4_000))
    const beforeStatus = yield* SessionLcm.Service.use((lcm) => lcm.status(sessionID, undefined, 40))

    const bus = yield* Bus.Service
    const compaction = yield* SessionCompaction.Service
    expect(yield* SessionLcm.Service.use((lcm) => lcm.resolve(sessionID))).toMatchObject({ ok: true, engine: "lcm" })
    yield* Effect.yieldNow
    yield* bus.publish(SessionEvent.Compaction.Started, { sessionID, reason: "manual", inputID })
    expect(yield* compaction.compact({ reason: "manual", context: loaded(session, messages), inputID })).toEqual({
      status: "completed",
    })

    const postTool = toolAssistant("y".repeat(5_000), "call_gated_roots_post")
    const postUser = textUser("Fresh turn after compaction GATED-ROOTS-POST")
    yield* storeMessages(sessionID, [postTool, postUser])

    const after = yield* contextService.load(selection)
    expect(after.tailRule).toEqual({ toolMaxAgeMessages: 2, toolMaxTokens: 800, reasoningMaxTokens: 0 })
    const preparedAfter = yield* primaryMessages(after)
    const afterPayload = JSON.stringify(preparedAfter.request.messages)
    expect(afterPayload).not.toContain("y".repeat(4_000))
    expect(afterPayload).toContain("Tool result truncated")
    const afterStatus = yield* SessionLcm.Service.use((lcm) => lcm.status(sessionID, undefined, 40))
    expect(afterStatus.context!.tail).toBeLessThan(beforeStatus.context!.tail)
  }),
)

it.effect("auto respects threshold and settings.auto, precompute is a no-op under lcm", () =>
  Effect.gen(function* () {
    yield* resetFake()
    yield* configureLcm({ chunkTokens: 130 })
    const compaction = yield* SessionCompaction.Service
    const session = yield* insertSession(Session.ID.make("ses_lcm_auto"))
    const messages = [
      textUser(tokenText(40) + " Auto subject"),
      textAssistant(tokenText(40) + " Auto reply"),
      textUser(tokenText(40) + " Auto followup"),
    ]
    yield* storeMessages(session.id, messages)

    expect(
      yield* compaction.compact({
        reason: "auto",
        context: loaded(session, messages),
        estimate: { measured: 0, estimated: 100 },
      }),
    ).toEqual({ status: "skipped" })
    expect(requests).toHaveLength(0)

    expect(
      yield* compaction.compact({
        reason: "auto",
        context: loaded(session, messages),
        estimate: { measured: 0, estimated: 200_000 },
      }),
    ).toEqual({ status: "completed" })
    expect(requests).toHaveLength(1)

    yield* compaction.transform((editor) => editor.configure({ auto: false }))
    expect(
      yield* compaction.compact({
        reason: "auto",
        context: loaded(session, messages),
        estimate: { measured: 0, estimated: 200_000 },
      }),
    ).toEqual({ status: "skipped" })

    yield* compaction.transform((editor) => editor.configure({ auto: true }))
    yield* compaction.precompute(Effect.succeed(loaded(session, messages)), {
      measured: 199_000,
      estimated: 0,
    })
    expect(requests).toHaveLength(1)
  }),
)

it.effect("overflow shrinks the kept tail below a regular compaction", () =>
  Effect.gen(function* () {
    yield* resetFake()
    yield* configureLcm({ chunkTokens: 130 })
    const compaction = yield* SessionCompaction.Service
    yield* compaction.transform((editor) => editor.configure({ keep: 80 }))
    const makeMessages = () =>
      Array.from(
        { length: 5 },
        (_, index) =>
          index % 2 === 0 ? textUser(tokenText(40) + ` turn-${index}`) : textAssistant(tokenText(40) + ` turn-${index}`),
      )

    const regular = yield* Effect.gen(function* () {
      const session = yield* insertSession(Session.ID.make("ses_lcm_regular"))
      const messages = makeMessages()
      yield* storeMessages(session.id, messages)
      const observed = yield* captureCompactionEvents()
      yield* Effect.yieldNow
      const outcome = yield* compaction.compact({
        reason: "manual",
        context: loaded(session, messages),
        inputID: SessionMessage.ID.create(),
      })
      return { outcome, metadata: observed.events[0]?.metadata }
    })
    yield* resetFake()
    const overflow = yield* Effect.gen(function* () {
      const session = yield* insertSession(Session.ID.make("ses_lcm_overflow"))
      const messages = makeMessages()
      yield* storeMessages(session.id, messages)
      const observed = yield* captureCompactionEvents()
      yield* Effect.yieldNow
      const outcome = yield* compaction.compact({
        reason: "overflow",
        context: loaded(session, messages),
        estimate: { measured: 0, estimated: 200_000 },
      })
      return { outcome, metadata: observed.events[0]?.metadata }
    })
    expect(regular.outcome.status).toBe("completed")
    expect(overflow.outcome.status).toBe("completed")
    expect(Number(overflow.metadata?.tokensWas)).toBeGreaterThan(Number(overflow.metadata?.tokensBecame))
    expect(Number(overflow.metadata?.tokensBecame)).toBeLessThan(Number(regular.metadata?.tokensBecame))
  }),
)

it.effect("legacy summary compaction and lcm markers are not boundaries or transcript messages", () =>
  Effect.gen(function* () {
    yield* resetFake()
    yield* configureLcm({ chunkTokens: 130, summaryTokens: 120 })
    const sessionID = Session.ID.make("ses_lcm_legacy")
    const session = yield* insertSession(sessionID)
    const first = textUser(tokenText(40) + " Legacy before body OLD-LEGACY-UNIQUE")
    const second = textAssistant(tokenText(40) + " Legacy before reply REPLY-LEGACY-UNIQUE")
    const marker = SessionMessage.CompactionCompleted.make({
      id: SessionMessage.ID.create(),
      type: "compaction",
      status: "completed",
      reason: "manual",
      summary: "LCM compacted: 2 leaves",
      metadata: { lcm: true, roots: ["s1"] },
      time: { created: DateTime.makeUnsafe(1) },
    })
    const third = textUser(tokenText(40) + " After legacy body AFTER-LEGACY-UNIQUE")
    const objectMarker = SessionMessage.CompactionCompleted.make({
      id: SessionMessage.ID.create(),
      type: "compaction",
      status: "completed",
      reason: "manual",
      summary: "LCM object marker MUST-BE-IGNORED",
      metadata: {
        lcm: {
          nodes: [],
          roots: ["s1"],
          messageIds: [first.id, second.id],
          degraded: false,
          degradedCount: 0,
          tokensWas: 10,
          tokensBecame: 5,
        },
      },
      time: { created: DateTime.makeUnsafe(2) },
    })
    const legacy = SessionMessage.CompactionCompleted.make({
      id: SessionMessage.ID.create(),
      type: "compaction",
      status: "completed",
      reason: "manual",
      summary: "LEGACY-SUMMARY-MUST-BE-IGNORED",
      time: { created: DateTime.makeUnsafe(3) },
    })
    const fourth = textAssistant("After legacy reply TAIL-UNIQUE")
    yield* storeMessages(sessionID, [first, second, marker, third, objectMarker, legacy, fourth])

    const db = (yield* Database.Service).db
    expect((yield* SessionHistory.load(db, sessionID, "latest")).map((m) => m.id)).toEqual([
      legacy.id,
      fourth.id,
    ])
    expect((yield* SessionHistory.load(db, sessionID, "full")).map((m) => m.id)).toEqual([
      first.id,
      second.id,
      third.id,
      legacy.id,
      fourth.id,
    ])

    expect(
      yield* SessionCompaction.Service.use((compaction) =>
        compaction.compact({
          reason: "manual",
          context: loaded(session, [first, second, third, fourth]),
          inputID: SessionMessage.ID.create(),
        }),
      ),
    ).toEqual({ status: "completed" })

    const status = yield* SessionLcm.Service.use((lcm) => lcm.status(sessionID, undefined, 40))
    expect(status.roots).toHaveLength(1)
    expect(status.roots[0]!.messageIds).toEqual([first.id, second.id])
    const contextService = yield* SessionContext.Service
    const rendered = yield* contextService.load(yield* contextService.select(sessionID))
    expect(rendered.messages.some((m) => m.type === "compaction")).toBe(false)
    expect(JSON.stringify(rendered.messages)).not.toContain("MUST-BE-IGNORED")
    expect(rendered.messages.some((m) => m.type === "synthetic" && m.text.includes("LCM context"))).toBe(true)
    expect(
      rendered.messages.some(
        (m) =>
          m.type === "assistant" &&
          m.content.some((part) => part.type === "text" && part.text.includes("TAIL-UNIQUE")),
      ),
    ).toBe(true)
  }),
)

it.effect("object LCM marker is excluded by history boundary and context usage SQL filters", () =>
  Effect.gen(function* () {
    yield* resetFake()
    yield* configureLcm({ chunkTokens: 130, summaryTokens: 120 })
    const sessionID = Session.ID.make("ses_lcm_object_sql")
    yield* insertSession(sessionID)
    const first = textUser(tokenText(40) + " SQL-FIRST")
    const objectMarker = SessionMessage.CompactionCompleted.make({
      id: SessionMessage.ID.create(),
      type: "compaction",
      status: "completed",
      reason: "manual",
      summary: "OBJECT-MARKER-MUST-NOT-BE-A-BOUNDARY",
      metadata: {
        lcm: {
          nodes: [],
          roots: [],
          messageIds: [first.id],
          degraded: false,
          degradedCount: 0,
          tokensWas: 10,
          tokensBecame: 5,
        },
      },
      time: { created: DateTime.makeUnsafe(1) },
    })
    yield* storeMessages(sessionID, [first, objectMarker])

    const db = (yield* Database.Service).db
    expect(yield* SessionHistory.compactionBeforeStep(db, sessionID)).toBeUndefined()
    const usage = yield* SessionContextUsage.get({ sessionID })
    expect(usage.compacted).toBe(false)
    expect(usage.compactionCount).toBe(0)
    expect((yield* SessionHistory.load(db, sessionID, "full")).map((m) => m.id)).toEqual([first.id])
    const status = yield* SessionLcm.Service.use((lcm) => lcm.status(sessionID, undefined, 40))
    expect(status.roots).toHaveLength(0)
  }),
)

it.effect("provider-native model uses native compaction even when engine is lcm", () =>
  Effect.gen(function* () {
    yield* resetFake()
    yield* configureLcm({ chunkTokens: 50 })
    const sessionID = Session.ID.make("ses_lcm_provider_native")
    const inputID = SessionMessage.ID.create()
    const session = yield* insertSession(sessionID)
    const messages = [textUser("Native provider question"), textAssistant("Native provider answer")]
    yield* storeMessages(sessionID, messages)
    yield* Bus.Service.use((bus) =>
      bus.publish(SessionEvent.Compaction.Started, { sessionID, reason: "manual", inputID }),
    )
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
        compaction.compact({ reason: "manual", context: loaded(session, messages, nativeModel), inputID }),
      ),
    ).toEqual({ status: "completed" })
    expect(compactCalls).toBe(1)

    const ended = lcmEvents(yield* durableEvents(sessionID)).find((e) => e.type === ENDED_TYPE)!
    expect(ended.data.native).toBeDefined()
    expect(ended.metadata?.lcm).toBeUndefined()
    expect(
      yield* SessionLcm.Service.use((lcm) => lcm.status(sessionID, undefined, 40)).pipe(Effect.map((s) => s.roots)),
    ).toEqual([])
    const store = yield* SessionStore.Service
    const active = yield* store.context(sessionID)
    expect(active[0]).toMatchObject({
      id: inputID,
      type: "compaction",
      status: "completed",
      native: expect.any(Object),
    })
  }),
)

it.effect("provider-native model under engine=lcm keeps native context and usage", () =>
  Effect.gen(function* () {
    yield* resetFake()
    yield* configureLcm({ chunkTokens: 50, summaryTokens: 120 })
    const sessionID = Session.ID.make("ses_lcm_provider_native_context")
    const inputID = SessionMessage.ID.create()
    const session = yield* insertSession(sessionID)
    const messages = [
      textUser(tokenText(60) + " ORIGINAL-FIRST"),
      textAssistant(tokenText(60) + " ORIGINAL-SECOND"),
      textUser(tokenText(60) + " ORIGINAL-TAIL"),
    ]
    yield* storeMessages(sessionID, messages)
    const nativeModel = SessionRunnerModel.resolved(
      openai({ apiKey: "fixture", baseURL: "https://api.openai.com/v1" }).model("gpt-5.4-mini"),
      {
        capabilities: { tools: true, input: ["text", "image"], output: ["text"] },
        cost: [],
        limit: { context: 200_000, output: 32_000 },
        compaction: { type: "native" },
      },
    )
    yield* Bus.Service.use((bus) =>
      bus.publish(SessionEvent.Compaction.Started, { sessionID, reason: "manual", inputID }),
    )
    expect(
      yield* SessionCompaction.Service.use((compaction) =>
        compaction.compact({ reason: "manual", context: loaded(session, messages, nativeModel), inputID }),
      ),
    ).toEqual({ status: "completed" })
    const nativeInfo = {
      ...Model.Info.default(Provider.ID.make("test"), Model.ID.make("lcm-summary-model")),
      settings: { compaction: { type: "native" as const } },
    }
    const nativeEnv = Layer.mock(Service, { get: () => Effect.succeed(nativeInfo) })
    const contextMessages = yield* Session.Service.use((sessions) => sessions.context(sessionID)).pipe(
      Effect.provide(nativeEnv),
    )
    expect(contextMessages.map((message) => message.id)).toEqual([inputID])

    const usageID = Session.ID.make("ses_lcm_provider_native_usage")
    yield* insertSession(usageID)
    const usageMessages = [
      textUser(tokenText(60) + " USAGE-FIRST"),
      textAssistant(tokenText(60) + " USAGE-SECOND"),
      textUser(tokenText(60) + " USAGE-TAIL"),
    ]
    yield* storeMessages(usageID, usageMessages)
    const doc = SessionLcm.applyLeafNodes(
      SessionLcm.emptyDocument(),
      [
        {
          messageIds: [usageMessages[0]!.id, usageMessages[1]!.id],
          summary: "LCM summary",
          tokens: 10,
          level: 1,
          degraded: false,
        },
      ],
      SessionLcm.emptyControl(),
    ).doc
    expect((yield* SessionLcm.compareAndSetDocument(usageID, undefined, doc)).ok).toBe(true)
    yield* SessionLcm.writeControl(usageID, { version: 1, mode: "active", maxNodeId: 1 })
    const raw = yield* SessionContextUsage.raw({ sessionID: usageID }).pipe(Effect.provide(nativeEnv))
    expect(raw.parts.some((part) => part.ref?.messageID === usageMessages[0]!.id)).toBe(true)
  }),
)

it.effect("X2_LCM_ENGINE=native overrides config and session.context switches boundary", () =>
  Effect.gen(function* () {
    yield* resetFake()
    yield* configureLcm({ chunkTokens: 50 })
    summaryText = () => "## Objective\n- native fallback summary"
    const sessionID = Session.ID.make("ses_lcm_env_native")
    const inputID = SessionMessage.ID.create()
    const session = yield* insertSession(sessionID)
    const messages = [textUser("Env override body"), textAssistant("Env override answer")]
    yield* storeMessages(sessionID, messages)
    const original = process.env.X2_LCM_ENGINE
    try {
      process.env.X2_LCM_ENGINE = "native"
      yield* Bus.Service.use((bus) =>
        bus.publish(SessionEvent.Compaction.Started, { sessionID, reason: "manual", inputID }),
      )
      expect(
        yield* SessionCompaction.Service.use((compaction) =>
          compaction.compact({ reason: "manual", context: loaded(session, messages), inputID }),
        ),
      ).toEqual({ status: "completed" })
      expect(requests.some((r) => r.messages.some((m) => m.content.some((p) => p.type === "text" && p.text.includes("L1:"))))).toBe(false)
      const nativeContext = yield* Session.Service.use((sessions) => sessions.context(sessionID))
      expect(nativeContext.map((m) => m.id)).toEqual([inputID])
    } finally {
      if (original === undefined) delete process.env.X2_LCM_ENGINE
      else process.env.X2_LCM_ENGINE = original
    }
    const sessionAPI = yield* Session.Service
    const fullContext = yield* sessionAPI.context(sessionID)
    expect(fullContext.map((m) => m.id)).toEqual([messages[0]!.id, messages[1]!.id, inputID])
  }),
)

it.effect("each LCM summary call records usage once and publishes session.usage.updated", () =>
  Effect.gen(function* () {
    yield* resetFake()
    yield* configureLcm({ chunkTokens: 35, summaryTokens: 120 })
    const sessionID = Session.ID.make("ses_lcm_usage")
    const inputID = SessionMessage.ID.create()
    const session = yield* insertSession(sessionID)
    const messages = [
      textUser(tokenText(40) + " usage-1"),
      textAssistant(tokenText(40) + " usage-2"),
      textUser(tokenText(40) + " usage-3"),
      textAssistant(tokenText(40) + " usage-4"),
    ]
    yield* storeMessages(sessionID, messages)
    const bus = yield* Bus.Service
    const updates: Array<unknown> = []
    yield* bus
      .subscribe(SessionEvent.UsageUpdated)
      .pipe(
        Stream.runForEach((event) => Effect.sync(() => updates.push(event))),
        Effect.forkScoped,
      )
    yield* Effect.yieldNow
    yield* bus.publish(SessionEvent.Compaction.Started, { sessionID, reason: "manual", inputID })

    expect(
      yield* SessionCompaction.Service.use((compaction) =>
        compaction.compact({ reason: "manual", context: loaded(session, messages), inputID }),
      ),
    ).toEqual({ status: "completed" })
    expect(requests.length).toBeGreaterThan(1)

    const events = lcmEvents(yield* durableEvents(sessionID))
    const recorded = events.filter((e) => e.type === USAGE_TYPE)
    expect(recorded).toHaveLength(requests.length)
    expect(recorded.every((e) => e.data.source === "compaction")).toBe(true)
    const ended = events.find((e) => e.type === ENDED_TYPE)!
    expect(ended.data.tokens).toMatchObject({ input: 10 * requests.length })
    expect(updates).toHaveLength(requests.length)
  }),
)

it.effect("summary error escalates L1 -> L2 -> L3 and writes a degraded leaf without usage", () =>
  Effect.gen(function* () {
    yield* resetFake()
    yield* configureLcm({ chunkTokens: 130, summaryTokens: 120 })
    const sessionID = Session.ID.make("ses_lcm_error")
    const inputID = SessionMessage.ID.create()
    const session = yield* insertSession(sessionID)
    const messages = [
      textUser(tokenText(40) + " error-1"),
      textAssistant(tokenText(40) + " error-2"),
      textUser(tokenText(40) + " error-3"),
    ]
    yield* storeMessages(sessionID, messages)
    let calls = 0
    summaryFailure = () => {
      calls++
      return new AIError({ reason: new AIError.Provider({ message: "summary unavailable", problem: "unknown" }) })
    }
    const observed = yield* captureCompactionEvents()
    yield* Effect.yieldNow
    yield* Bus.Service.use((bus) =>
      bus.publish(SessionEvent.Compaction.Started, { sessionID, reason: "manual", inputID }),
    )
    const outcome = yield* SessionCompaction.Service.use((compaction) =>
      compaction.compact({ reason: "manual", context: loaded(session, messages), inputID }),
    )
    expect(outcome.status).toBe("completed")
    const events = lcmEvents(yield* durableEvents(sessionID))
    expect(calls).toBe(2)
    expect(events.filter((e) => e.type === USAGE_TYPE)).toHaveLength(0)
    const live = observed.events
    expect(live.find((e) => e.type === SessionEvent.Compaction.Ended.type)?.metadata).toMatchObject({
      lcm: { degraded: true, degradedCount: 1 },
      degraded: true,
      degradedCount: 1,
    })
    expect(events.some((e) => e.type === ENDED_TYPE)).toBe(true)
    expect(yield* SessionLcm.Service.use((lcm) => lcm.status(sessionID, undefined, 40))).toMatchObject({
      degraded: { total: 1 },
      roots: [{ level: 3, degraded: true }],
    })
  }),
)

it.effect("BUG-008: a reasoning model keeps its own budget while the visible summary stays within summaryTokens", () =>
  Effect.gen(function* () {
    yield* resetFake()
    yield* configureLcm({ chunkTokens: 130, summaryTokens: 120 })
    reasoningTokens = 1_000
    const sessionID = Session.ID.make("ses_lcm_reasoning")
    const inputID = SessionMessage.ID.create()
    const session = yield* insertSession(sessionID)
    const messages = [
      textUser(tokenText(40) + " reasoning-1"),
      textAssistant(tokenText(40) + " reasoning-2"),
      textUser(tokenText(40) + " reasoning-3"),
    ]
    yield* storeMessages(sessionID, messages)
    const observed = yield* captureCompactionEvents()
    yield* Effect.yieldNow
    yield* Bus.Service.use((bus) =>
      bus.publish(SessionEvent.Compaction.Started, { sessionID, reason: "manual", inputID }),
    )
    const outcome = yield* SessionCompaction.Service.use((compaction) =>
      compaction.compact({ reason: "manual", context: loaded(session, messages), inputID }),
    )
    expect(outcome.status).toBe("completed")
    expect(requests).toHaveLength(1)
    expect(requests[0]!.maxTokens).toBeGreaterThan(1_000)
    const status = yield* SessionLcm.Service.use((lcm) => lcm.status(sessionID, undefined, 40))
    expect(status.roots).toHaveLength(1)
    expect(status.roots[0]).toMatchObject({ level: 1, degraded: false })
    expect(status.degraded).toMatchObject({ total: 0, stop: false })
    const ended = observed.events.find((e) => e.type === SessionEvent.Compaction.Ended.type)!
    expect(ended.metadata).toMatchObject({ degraded: false, degradedCount: 0 })
  }),
)

it.live("summary timeout escalates L1 -> L2 -> L3 without duplicate usage", () =>
  Effect.gen(function* () {
    yield* resetFake()
    yield* configureLcm({ chunkTokens: 130, summarizeTimeoutMs: 390 })
    streamDelay = 500
    const sessionID = Session.ID.make("ses_lcm_timeout")
    const inputID = SessionMessage.ID.create()
    const session = yield* insertSession(sessionID)
    const messages = [
      textUser(tokenText(40) + " timeout-1"),
      textAssistant(tokenText(40) + " timeout-2"),
      textUser(tokenText(40) + " timeout-3"),
    ]
    yield* storeMessages(sessionID, messages)
    const observed = yield* captureCompactionEvents()
    yield* Effect.yieldNow
    yield* Bus.Service.use((bus) =>
      bus.publish(SessionEvent.Compaction.Started, { sessionID, reason: "manual", inputID }),
    )
    const outcome = yield* SessionCompaction.Service.use((compaction) =>
      compaction.compact({ reason: "manual", context: loaded(session, messages), inputID }),
    )
    expect(outcome.status).toBe("completed")
    const events = lcmEvents(yield* durableEvents(sessionID))
    expect(events.filter((e) => e.type === USAGE_TYPE)).toHaveLength(0)
    const live = observed.events
    expect(live.find((e) => e.type === SessionEvent.Compaction.Ended.type)?.metadata).toMatchObject({
      lcm: { degraded: true, degradedCount: 1 },
      degraded: true,
      degradedCount: 1,
    })
  }),
)

it.effect("history deletion invalidates suffix and the next pass rebuilds contiguous roots", () =>
  Effect.gen(function* () {
    yield* resetFake()
    yield* configureLcm({ chunkTokens: 35 })
    const sessionID = Session.ID.make("ses_lcm_revert")
    const session = yield* insertSession(sessionID)
    const messages = [
      textUser(tokenText(40) + " revert-1"),
      textAssistant(tokenText(40) + " revert-2"),
      textUser(tokenText(40) + " revert-3"),
      textAssistant(tokenText(40) + " revert-4"),
      textUser(tokenText(40) + " revert-5"),
    ]
    yield* storeMessages(sessionID, messages)
    const compaction = yield* SessionCompaction.Service
    expect(
      yield* compaction.compact({
        reason: "manual",
        context: loaded(session, messages),
        inputID: SessionMessage.ID.create(),
      }),
    ).toEqual({ status: "completed" })
    const lcm = yield* SessionLcm.Service
    const before = yield* lcm.status(sessionID, undefined, 40)
    expect(before.roots.length).toBeGreaterThan(1)

    // Simulate a revert that removes a message in the middle of the first root.
    const db = (yield* Database.Service).db
    yield* db
      .delete(SessionMessageTable)
      .where(eq(SessionMessageTable.id, messages[1]!.id))
      .run()
      .pipe(Effect.orDie)
    const remaining = [messages[0]!, messages[2]!, messages[3]!]
    expect(
      yield* compaction.compact({
        reason: "manual",
        context: loaded(session, remaining),
        inputID: SessionMessage.ID.create(),
      }),
    ).toEqual({ status: "completed" })
    const after = yield* lcm.status(sessionID, undefined, 40)
    const covered = after.roots.flatMap((root) => root.messageIds)
    expect(covered).toEqual([messages[0]!.id, messages[2]!.id, messages[3]!.id])
    expect(after.nodes.some((node) => node.messageIds.includes(messages[1]!.id))).toBe(false)
    const rendered = yield* lcm.render(
      sessionID,
      (yield* SessionHistory.entriesForRunner(db, sessionID, undefined, "full")).entries.map((e) => e.message),
      40,
    )
    expect(rendered.block.startsWith("LCM context (lossless)\nTools: lcm_describe/lcm_grep/lcm_expand\n")).toBe(true)
  }),
)

it.effect("fresh session has no LCM state and contextUsage counts rendered context plus tools", () =>
  Effect.gen(function* () {
    yield* resetFake()
    yield* configureLcm({ chunkTokens: 35 })
    const sessionID = Session.ID.make("ses_lcm_usage_view")
    const session = yield* insertSession(sessionID)
    const messages = [
      textUser(tokenText(120) + " usage-view-1"),
      SessionMessage.Assistant.make({
        id: SessionMessage.ID.create(),
        type: "assistant",
        agent: Agent.defaultID,
        model: { providerID: Provider.ID.make("test"), id: Model.ID.make("lcm-summary-model") },
        content: [SessionMessage.AssistantText.make({ type: "text", text: tokenText(120) + " usage-view-2" })],
        time: { created: DateTime.makeUnsafe(0) },
      }),
      textUser(tokenText(60) + " usage-view-tail"),
    ]
    yield* storeMessages(sessionID, messages)
    const lcm = yield* SessionLcm.Service
    expect(yield* lcm.status(sessionID, undefined, 40)).toMatchObject({ roots: [], nodes: [] })
    const store = yield* SessionStore.Service
    expect((yield* store.messages({ sessionID, order: "asc" })).map((m) => m.id)).toEqual(messages.map((m) => m.id))

    expect(
      yield* SessionCompaction.Service.use((compaction) =>
        compaction.compact({
          reason: "manual",
          context: loaded(session, messages),
          inputID: SessionMessage.ID.create(),
        }),
      ),
    ).toEqual({ status: "completed" })

    const mockCtx = Layer.mock(SessionContext.Service, {
      request: {} as SessionContext.Interface["request"],
      select: (id: Session.ID) =>
        Effect.succeed({
          session: { id } as Session.Info,
          agent: {
            id: Agent.ID.make("build"),
            info: { id: Agent.ID.make("build"), name: "build", permissions: [] } as unknown as Agent.Info,
          } as SessionContext.Selection["agent"],
          instructions: [] as Instructions.List,
          tools: {
            definitions: [READ_TOOL],
          } as unknown as SessionContext.Selection["tools"],
        }),
    })
    const env = Layer.mergeAll(
      mockCtx,
      Layer.succeed(Location.Service, Location.Service.of({
        directory: AbsolutePath.make("/project"),
        project: { id: Project.ID.global, directory: AbsolutePath.make("/project"), canonical: AbsolutePath.make("/project") },
      })),
      Layer.succeed(Global.Service, {
        home: "/home/dev",
        config: "/home/dev/.config/opencode",
      } as Global.Interface),
    )
    const [usage, raw] = yield* Effect.all([
      SessionContextUsage.get({ sessionID, includeText: true }),
      SessionContextUsage.raw({ sessionID, includePrompt: true }),
    ]).pipe(Effect.provide(env))
    expect(usage.prompt.tools.map((t) => t.label)).toContain("read")
    expect(raw.parts.some((p) => p.ref?.messageID === messages[0]!.id)).toBe(false)
    expect(raw.parts.some((p) => p.category === "chat" && p.chars > 0)).toBe(true)
    const originalEngine = process.env.X2_LCM_ENGINE
    const nativeUsage = yield* Effect.gen(function* () {
      yield* Effect.sync(() => {
        process.env.X2_LCM_ENGINE = "native"
      })
      return yield* SessionContextUsage.get({ sessionID })
    }).pipe(
      Effect.provide(env),
      Effect.ensuring(
        Effect.sync(() => {
          if (originalEngine === undefined) delete process.env.X2_LCM_ENGINE
          else process.env.X2_LCM_ENGINE = originalEngine
        }),
      ),
    )
    expect(usage.estimatedTotal).toBeLessThan(nativeUsage.estimatedTotal)
    const fullContext = yield* Session.Service.use((sessions) => sessions.context(sessionID))
    expect(fullContext.map((m) => m.id)).toEqual(messages.map((m) => m.id))
  }),
)

it.effect("BUG-010: context usage does not erase the LCM document across a legacy compaction marker", () =>
  Effect.gen(function* () {
    yield* resetFake()
    yield* configureLcm({ chunkTokens: 130, summaryTokens: 120 })
    const sessionID = Session.ID.make("ses_lcm_bug010")
    const session = yield* insertSession(sessionID)
    const first = textUser(tokenText(40) + " BUG010-OLD-USER")
    const second = textAssistant(tokenText(40) + " BUG010-OLD-ASSISTANT")
    const legacy = SessionMessage.CompactionCompleted.make({
      id: SessionMessage.ID.create(),
      type: "compaction",
      status: "completed",
      reason: "manual",
      summary: "Legacy non-LCM checkpoint BUG010-LEGACY",
      time: { created: DateTime.makeUnsafe(1) },
    })
    const third = textUser(tokenText(40) + " BUG010-TAIL-USER")
    const fourth = textAssistant(tokenText(10) + " BUG010-TAIL-ASSISTANT")
    yield* storeMessages(sessionID, [first, second, legacy, third, fourth])
    const inputID = SessionMessage.ID.create()
    yield* Bus.Service.use((bus) =>
      bus.publish(SessionEvent.Compaction.Started, { sessionID, reason: "manual", inputID }),
    )
    expect(
      yield* SessionCompaction.Service.use((compaction) =>
        compaction.compact({
          reason: "manual",
          context: loaded(session, [first, second, third, fourth]),
          inputID,
        }),
      ),
    ).toEqual({ status: "completed" })

    const lcm = yield* SessionLcm.Service
    const before = yield* lcm.status(sessionID, undefined, 40)
    expect(before.roots).toHaveLength(1)
    expect(before.roots[0]!.messageIds).toEqual([first.id, second.id])
    expect(before.tokensEstimated).toBeGreaterThan(0)
    const docBefore = (yield* SessionLcm.readDocument(sessionID)).doc

    const usage = yield* SessionContextUsage.get({ sessionID })
    const raw = yield* SessionContextUsage.raw({ sessionID })

    const docAfter = (yield* SessionLcm.readDocument(sessionID)).doc
    const after = yield* lcm.status(sessionID, undefined, 40)
    expect(docAfter).toEqual(docBefore)
    expect(after.roots).toEqual(before.roots)
    expect(after.nodes).toEqual(before.nodes)
    expect(after.tokensEstimated).toBe(before.tokensEstimated)
    expect(raw.parts.some((p) => p.ref?.messageID === SessionMessage.ID.make("msg_lcm_context"))).toBe(true)
    expect(raw.parts.some((p) => p.ref?.messageID === first.id)).toBe(false)
    expect(usage.buckets.some((b) => b.items.some((i) => i.ref?.messageID === SessionMessage.ID.make("msg_lcm_context")))).toBe(true)
    expect(raw.parts.some((p) => p.ref?.messageID === fourth.id)).toBe(true)
  }),
)

it.effect("BUG-011: tail shifts keep the rendered block append-only instead of falling back to full history", () =>
  Effect.gen(function* () {
    yield* resetFake()
    yield* configureLcm({ chunkTokens: 130, summaryTokens: 120 })
    const sessionID = Session.ID.make("ses_lcm_bug011")
    const session = yield* insertSession(sessionID)
    const first = textUser(tokenText(40) + " BUG011-OLD-USER")
    const second = textAssistant(tokenText(40) + " BUG011-OLD-ASSISTANT")
    const third = textUser(tokenText(40) + " BUG011-TAIL-USER")
    const fourth = textAssistant(tokenText(10) + " BUG011-TAIL-ASSISTANT")
    const initial = [first, second, third, fourth]
    yield* storeMessages(sessionID, initial)
    const inputID = SessionMessage.ID.create()
    yield* Bus.Service.use((bus) =>
      bus.publish(SessionEvent.Compaction.Started, { sessionID, reason: "manual", inputID }),
    )
    expect(
      yield* SessionCompaction.Service.use((compaction) =>
        compaction.compact({ reason: "manual", context: loaded(session, initial), inputID }),
      ),
    ).toEqual({ status: "completed" })

    const lcm = yield* SessionLcm.Service
    const docBefore = (yield* SessionLcm.readDocument(sessionID)).doc
    expect(docBefore.roots).toEqual(["s1"])
    const renderedBefore = yield* lcm.render(sessionID, initial, 40)
    const statusBefore = yield* lcm.status(sessionID, initial, 40)
    expect(renderedBefore.rootIds).toEqual(["s1"])
    expect(renderedBefore.block).toContain("LCM context (lossless)")
    expect(statusBefore.tokensEstimated).toBeGreaterThan(0)

    const followups = [1, 2, 3].flatMap((turn) => [
      textUser(`BUG011-TURN-${turn}-USER`),
      toolAssistant(`BUG011-TURN-${turn}-TOOL-RESULT`, `call_bug011_${turn}`),
    ])
    yield* storeMessages(sessionID, followups)
    const extended = [...initial, ...followups]

    const renderedAfter = yield* lcm.render(sessionID, extended, 40)
    const statusAfter = yield* lcm.status(sessionID, extended, 40)
    expect(renderedAfter.block).not.toBe("")
    expect(renderedAfter.rootIds).toEqual([...docBefore.roots])
    expect(renderedAfter.block).toBe(renderedBefore.block)
    expect(renderedAfter.block.startsWith(renderedBefore.block)).toBe(true)
    expect(statusAfter.tokensEstimated).toBeGreaterThan(0)
    expect((yield* SessionLcm.readDocument(sessionID)).doc).toEqual(docBefore)
    expect(renderedAfter.messages.slice(1).map((message) => message.id)).toEqual([
      third.id,
      fourth.id,
      ...followups.map((message) => message.id),
    ])
    const contextService = yield* SessionContext.Service
    const loadedContext = yield* contextService.load(yield* contextService.select(sessionID))
    expect(SessionRecentText.messageToText(loadedContext.messages[0]!).includes(renderedBefore.block)).toBe(true)

    const inputID2 = SessionMessage.ID.create()
    yield* Bus.Service.use((bus) =>
      bus.publish(SessionEvent.Compaction.Started, { sessionID, reason: "manual", inputID: inputID2 }),
    )
    expect(
      yield* SessionCompaction.Service.use((compaction) =>
        compaction.compact({ reason: "manual", context: loaded(session, extended), inputID: inputID2 }),
      ),
    ).toEqual({ status: "completed" })
    const docAfterCompact = (yield* SessionLcm.readDocument(sessionID)).doc
    expect(docAfterCompact.roots.slice(0, docBefore.roots.length)).toEqual([...docBefore.roots])
    expect(docAfterCompact.roots.length).toBeGreaterThan(docBefore.roots.length)
    const renderedSecond = yield* lcm.render(sessionID, extended, 40)
    expect(renderedSecond.rootIds).toEqual([...docAfterCompact.roots])
    expect(renderedSecond.block.startsWith(renderedAfter.block)).toBe(true)
    expect((yield* SessionLcm.readDocument(sessionID)).doc).toEqual(docAfterCompact)
    const coveredBefore = new Set(docBefore.roots.flatMap((id) => docBefore.nodes[id].messageIds))
    const covered = new Set(docAfterCompact.roots.flatMap((id) => docAfterCompact.nodes[id].messageIds))
    expect([...coveredBefore].every((id) => covered.has(id))).toBe(true)
    expect([third.id, fourth.id, followups[0]!.id].every((id) => covered.has(id))).toBe(true)
    expect(covered.size).toBeGreaterThan(coveredBefore.size)
    expect(renderedSecond.messages.slice(1).some((message) => message.id === third.id)).toBe(false)
    expect(renderedSecond.messages.slice(1).at(-1)!.id).toBe(followups.at(-1)!.id)
    expect((yield* lcm.status(sessionID, extended, 40)).tokensEstimated).toBeGreaterThan(0)
    expect(renderedAfter.messages.some((message) => message.id === third.id)).toBe(true)
    expect(renderedAfter.messages.some((message) => message.id === followups[followups.length - 1]!.id)).toBe(true)
  }),
)

it.effect("fork/import copies originals and markers without LCM state, then compact builds nodes", () =>
  Effect.gen(function* () {
    yield* resetFake()
    yield* configureLcm({ chunkTokens: 130, summaryTokens: 120 })
    const sourceID = Session.ID.make("ses_lcm_fork_source")
    yield* insertSession(sourceID)
    const first = textUser(tokenText(40) + " FORK-ORIGINAL-USER")
    const second = textAssistant(tokenText(40) + " FORK-ORIGINAL-ASSISTANT")
    const lcmMarker = SessionMessage.CompactionCompleted.make({
      id: SessionMessage.ID.create(),
      type: "compaction",
      status: "completed",
      reason: "manual",
      summary: "LCM compacted: 1 leaf",
      metadata: { lcm: true, roots: ["s1"] },
      time: { created: DateTime.makeUnsafe(1) },
    })
    const third = textUser(tokenText(40) + " FORK-TAIL-USER")
    const legacy = SessionMessage.CompactionCompleted.make({
      id: SessionMessage.ID.create(),
      type: "compaction",
      status: "completed",
      reason: "manual",
      summary: "LEGACY-SUMMARY-MUST-BE-IGNORED",
      time: { created: DateTime.makeUnsafe(2) },
    })
    yield* storeMessages(sourceID, [first, second, lcmMarker, third, legacy])
    const sourceDoc = SessionLcm.applyLeafNodes(
      SessionLcm.emptyDocument(),
      [
        {
          messageIds: [first.id, second.id],
          summary: "SOURCE-LCM-SUMMARY-MUST-NOT-LEAK",
          tokens: 10,
          level: 1,
          degraded: false,
        },
      ],
      SessionLcm.emptyControl(),
    ).doc
    expect((yield* SessionLcm.compareAndSetDocument(sourceID, undefined, sourceDoc)).ok).toBe(true)
    yield* SessionLcm.writeControl(sourceID, { version: 1, mode: "active", maxNodeId: 1 })
    const lcm = yield* SessionLcm.Service
    expect((yield* lcm.status(sourceID, undefined, 40)).roots).toHaveLength(1)
    expect(yield* lcm.toolsVisible(sourceID)).toBe(true)

    const exported = yield* SessionTransfer.Service.use((transfer) => transfer.export({ sessionID: sourceID }))
    expect(exported.messages.map((message) => message.id)).toEqual([
      first.id,
      second.id,
      lcmMarker.id,
      third.id,
      legacy.id,
    ])
    expect(JSON.stringify(exported.messages)).not.toContain("SOURCE-LCM-SUMMARY-MUST-NOT-LEAK")

    const targetID = Session.ID.make("ses_lcm_fork_target")
    const cloned = {
      info: { ...exported.info, id: targetID },
      messages: exported.messages.map((message) => ({ ...message, id: SessionMessage.ID.create() })),
    }
    const target = yield* SessionTransfer.Service.use((transfer) =>
      transfer.import({
        data: cloned,
        location: Location.Ref.make({ directory: AbsolutePath.make("/project") }),
      }),
    )
    expect(target.id).toBe(targetID)
    const db = (yield* Database.Service).db
    yield* InstructionState.prepare(db, yield* Bus.Service, testInstructions, targetID)
    const targetDoc = yield* SessionLcm.readDocument(targetID).pipe(
      Effect.provideService(Database.Service, { db }),
    )
    expect(targetDoc.doc.roots).toEqual([])
    expect(targetDoc.doc.nodes).toEqual({})
    expect((yield* lcm.status(targetID, undefined, 40)).roots).toEqual([])
    expect(yield* lcm.toolsVisible(targetID)).toBe(false)

    const contextService = yield* SessionContext.Service
    const loadedTarget = yield* contextService.load(yield* contextService.select(targetID))
    expect(loadedTarget.messages.some((m) => m.type === "synthetic" && m.text.includes("LCM context"))).toBe(false)
    expect(
      loadedTarget.messages
        .filter((m) => m.type === "user" || m.type === "assistant")
        .map((m) => m.id),
    ).toEqual([cloned.messages[0]!.id, cloned.messages[1]!.id, cloned.messages[3]!.id])
    expect(loadedTarget.messages.some((m) => m.type === "compaction")).toBe(false)
    expect(JSON.stringify(loadedTarget.messages)).toContain("FORK-ORIGINAL-USER")
    expect(JSON.stringify(loadedTarget.messages)).not.toContain("LEGACY-SUMMARY-MUST-BE-IGNORED")

    const inputID = SessionMessage.ID.create()
    yield* Bus.Service.use((bus) =>
      bus.publish(SessionEvent.Compaction.Started, { sessionID: targetID, reason: "manual", inputID }),
    )
    expect(
      yield* SessionCompaction.Service.use((compaction) =>
        compaction.compact({ reason: "manual", context: loaded(target, cloned.messages), inputID }),
      ),
    ).toEqual({ status: "completed" })
    const after = yield* lcm.status(targetID, undefined, 40)
    expect(after.roots).toHaveLength(1)
    expect(after.roots[0]!.messageIds).toEqual([cloned.messages[0]!.id, cloned.messages[1]!.id])
    expect(yield* lcm.toolsVisible(targetID)).toBe(true)
  }),
)

const precomputeMessages = () => {
  const now = Date.now()
  const freshAssistant = (text: string, input: number) =>
    Schema.decodeUnknownSync(SessionMessage.Assistant)({
      id: SessionMessage.ID.create(),
      type: "assistant",
      agent: Agent.defaultID,
      model: { id: "lcm-summary-model", providerID: "test" },
      content: [{ type: "text", text }],
      tokens: { input, output: 0, reasoning: 0, cache: { read: 0, write: 0 } },
      time: { created: now, completed: now + 1 },
    })
  return [
    textUser("First question"),
    freshAssistant("First answer", 80_000),
    textUser("Second question"),
    freshAssistant("Second answer", 156_000),
  ]
}

it.live("precompute honours per-session control.mode active over global native", () =>
  Effect.gen(function* () {
    yield* resetFake()
    const session = yield* insertSession(Session.ID.make("ses_lcm_precompute_active"))
    const messages = precomputeMessages()
    yield* storeMessages(session.id, messages)
    yield* SessionLcm.writeControl(session.id, { version: 1, mode: "active", maxNodeId: 0 })
    expect(yield* SessionLcm.Service.use((lcm) => lcm.resolve(session.id))).toMatchObject({ ok: true, engine: "lcm" })
    yield* SessionCompaction.Service.use((compaction) =>
      compaction.precompute(Effect.succeed(loaded(session, messages)), { measured: 156_000, estimated: 0 }),
    )
    yield* Effect.sleep("20 millis")
    expect(requests).toHaveLength(0)
  }),
)

it.live("precompute honours per-session control.mode native over global lcm", () =>
  Effect.gen(function* () {
    yield* resetFake()
    yield* configureLcm()
    summaryText = () => "## Objective\n- background summary"
    const session = yield* insertSession(Session.ID.make("ses_lcm_precompute_native"))
    const messages = precomputeMessages()
    yield* storeMessages(session.id, messages)
    yield* SessionLcm.writeControl(session.id, { version: 1, mode: "native", maxNodeId: 0 })
    expect(yield* SessionLcm.Service.use((lcm) => lcm.resolve(session.id))).toMatchObject({ ok: true, engine: "native" })
    const bus = yield* Bus.Service
    const fired = yield* Deferred.make<void>()
    const listener = yield* bus
      .subscribe(SessionEvent.UsageRecorded)
      .pipe(
        Stream.runForEach((event) =>
          event.data.sessionID === session.id
            ? Deferred.succeed(fired, undefined).pipe(Effect.asVoid)
            : Effect.void,
        ),
        Effect.forkScoped,
      )
    yield* Effect.yieldNow
    yield* SessionCompaction.Service.use((compaction) =>
      compaction.precompute(Effect.succeed(loaded(session, messages)), { measured: 156_000, estimated: 0 }),
    )
    yield* Deferred.await(fired).pipe(Effect.timeout("2 seconds"))
    yield* Fiber.interrupt(listener)
    expect(requests).toHaveLength(1)
    expect(requests[0]!.messages.at(-1)!.content.some((part) => part.type === "text" && part.text.includes("## Objective"))).toBe(true)
  }),
)

it.live("interrupted non-manual LCM compaction keeps lcm metadata and billed usage", () =>
  Effect.gen(function* () {
    yield* resetFake()
    yield* configureLcm({ chunkTokens: 35, summarizeTimeoutMs: 10_000 })
    streamDelay = 30
    const sessionID = Session.ID.make("ses_lcm_interrupted")
    const session = yield* insertSession(sessionID)
    const messages = [
      textUser(tokenText(40) + " interrupt-1"),
      textAssistant(tokenText(40) + " interrupt-2"),
      textUser(tokenText(40) + " interrupt-3"),
      textAssistant(tokenText(40) + " interrupt-4"),
      textUser(tokenText(40) + " interrupt-5"),
    ]
    yield* storeMessages(sessionID, messages)
    const bus = yield* Bus.Service
    const observed = yield* captureCompactionEvents()
    const fired = yield* Deferred.make<void>()
    const listener = yield* bus
      .subscribe(SessionEvent.UsageRecorded)
      .pipe(
        Stream.runForEach((event) =>
          event.data.sessionID === sessionID
            ? Deferred.succeed(fired, undefined).pipe(Effect.asVoid)
            : Effect.void,
        ),
        Effect.forkScoped,
      )
    yield* Effect.yieldNow
    const fiber = yield* SessionCompaction.Service.use((compaction) =>
      compaction
        .compact({ reason: "auto", context: loaded(session, messages), estimate: { measured: 200_000, estimated: 200_000 } })
        .pipe(Effect.forkChild({ startImmediately: true })),
    )
    yield* Deferred.await(fired).pipe(Effect.timeout("2 seconds"))
    const exit = yield* Fiber.interrupt(fiber).pipe(Effect.exit)
    if (Exit.isFailure(exit)) expect(Cause.hasInterruptsOnly(exit.cause)).toBe(true)
    yield* Fiber.interrupt(listener)
    yield* Effect.sleep("20 millis")
    const events = lcmEvents(yield* durableEvents(sessionID))
    const recorded = events.filter((e) => e.type === USAGE_TYPE)
    expect(recorded.length).toBeGreaterThanOrEqual(1)
    expect(observed.events.find((e) => e.type === SessionEvent.Compaction.Failed.type)?.metadata?.lcm).toMatchObject({
      nodes: [],
      roots: [],
      messageIds: [],
      degraded: false,
      degradedCount: 0,
      tokensWas: 0,
      tokensBecame: 0,
    })
    const failed = events.find((e) => e.type === Bus.versionedType(SessionEvent.Compaction.Failed.type, 1))!
    expect(failed.data.error).toMatchObject({ type: "compaction.interrupted" })
    expect(failed.data.tokens).toMatchObject({ input: 10 * recorded.length })
    expect(failed.data.cost).toBeDefined()
    expect(events.some((e) => e.type === ENDED_TYPE)).toBe(false)
  }),
)

it.effect("context breakdown reports model, scaffold, graph, tail and actual usage for long tool output", () =>
  Effect.gen(function* () {
    yield* resetFake()
    yield* configureLcm()
    const sessionID = Session.ID.make("ses_lcm_context_breakdown")
    yield* insertSession(sessionID)
    const first = textUser("Привет, первый вопрос " + "а".repeat(100))
    const longTool = Schema.decodeUnknownSync(SessionMessage.Assistant)({
      id: SessionMessage.ID.create(),
      type: "assistant",
      agent: Agent.defaultID,
      model: { id: "lcm-summary-model", providerID: "test" },
      content: [
        { type: "reasoning", text: "размышление " + "б".repeat(200) },
        {
          type: "tool",
          id: "call_context",
          name: "read",
          state: {
            status: "completed",
            input: { path: "large.txt" },
            content: [{ type: "text", text: "в".repeat(3_000) }],
          },
          time: { created: 0 },
        },
      ],
      time: { created: 0, completed: 1 },
    })
    const answered = Schema.decodeUnknownSync(SessionMessage.Assistant)({
      id: SessionMessage.ID.create(),
      type: "assistant",
      agent: Agent.defaultID,
      model: { id: "lcm-summary-model", providerID: "test" },
      content: [{ type: "text", text: "Ответ после чтения файла" }],
      tokens: { input: 1_234, output: 0, reasoning: 0, cache: { read: 50, write: 10 } },
      time: { created: 0, completed: 1 },
    })
    const tailUser = textUser("Последний вопрос в хвосте " + "г".repeat(100))
    const messages = [first, longTool, answered, tailUser]
    yield* storeMessages(sessionID, messages)
    const doc = SessionLcm.applyLeafNodes(
      SessionLcm.emptyDocument(),
      [{ messageIds: [first.id], summary: "Краткая сводка первого вопроса", tokens: 10, level: 1, degraded: false }],
      SessionLcm.emptyControl(),
    ).doc
    expect((yield* SessionLcm.compareAndSetDocument(sessionID, undefined, doc)).ok).toBe(true)
    yield* SessionLcm.writeControl(sessionID, { version: 1, mode: "active", maxNodeId: 1 })

    const status = yield* SessionLcm.Service.use((lcm) => lcm.status(sessionID, undefined, 40))
    const context = status.context!
    expect(context.weightsVersion).toBe("g0-v1")
    expect(context.scaffold).toBeGreaterThan(0)
    expect(context.graph).toBeGreaterThan(0)
    expect(context.tail).toBeGreaterThan(0)
    expect(context.model).toBeCloseTo(context.scaffold + context.graph + context.tail, 6)
    expect(context.actual).toBe(1_294)
    expect(context.estimated).toBeGreaterThan(0)
    expect(status.metrics.modelDriftCount).toBe(context.modelDrift ? 1 : 0)
    expect(status.tokensEstimated).toBe(context.estimated)
    expect(context.tail).toBeGreaterThan(SessionLcm.estimateTextTokensModel(SessionRecentText.messageToText(longTool)))
  }),
)

it.effect("status context reflects the actually sent prompt under native, shadow and lcm engines", () =>
  Effect.gen(function* () {
    yield* resetFake()
    yield* configureLcm()
    const sessionID = Session.ID.make("ses_lcm_context_engine")
    yield* insertSession(sessionID)
    const first = textUser("Привет, первый вопрос " + "а".repeat(100))
    const usageInput = Math.round(SessionLcm.contextBreakdown([first], SessionLcm.emptyDocument(), 40).model)
    const answered = Schema.decodeUnknownSync(SessionMessage.Assistant)({
      id: SessionMessage.ID.create(),
      type: "assistant",
      agent: Agent.defaultID,
      model: { id: "lcm-summary-model", providerID: "test" },
      content: [{ type: "text", text: "Ответ на первый вопрос" }],
      tokens: { input: usageInput, output: 0, reasoning: 0, cache: { read: 0, write: 0 } },
      time: { created: 0, completed: 1 },
    })
    const trailing = textUser("Ещё не отвеченный вопрос " + "б".repeat(100))
    yield* storeMessages(sessionID, [first, answered, trailing])
    const doc = SessionLcm.applyLeafNodes(
      SessionLcm.emptyDocument(),
      [
        {
          messageIds: [first.id],
          summary: "Краткая сводка первого вопроса " + "с".repeat(300),
          tokens: 10,
          level: 1,
          degraded: false,
        },
      ],
      SessionLcm.emptyControl(),
    ).doc
    expect((yield* SessionLcm.compareAndSetDocument(sessionID, undefined, doc)).ok).toBe(true)
    yield* SessionLcm.writeControl(sessionID, { version: 1, mode: "active", maxNodeId: 1 })

    const statusFor = (engine: SessionLcm.Engine) =>
      SessionLcm.Service.use((lcm) =>
        Effect.gen(function* () {
          const mode = engine === "lcm" ? "active" : engine === "native" ? "native" : undefined
          yield* SessionLcm.writeControl(sessionID, { version: 1, ...(mode ? { mode } : {}), maxNodeId: 1 })
          yield* lcm.transform((editor) => editor.configure({ engine }))
          return yield* lcm.status(sessionID, undefined, 40)
        }),
      )

    for (const engine of ["native", "shadow"] as const) {
      const status = yield* statusFor(engine)
      expect(status.context!.graph).toBe(0)
      expect(status.context!.model).toBeCloseTo(usageInput, 0)
      expect(status.context!.modelDrift).toBe(false)
      expect(status.tokensEstimated).toBe(0)
    }

    const lcmStatus = yield* statusFor("lcm")
    expect(lcmStatus.context!.graph).toBeGreaterThan(0)
    expect(lcmStatus.tokensEstimated).toBeGreaterThan(0)
    expect(lcmStatus.context!.model).toBeGreaterThan(usageInput)
  }),
)

it.effect("P0.1/P0.3: compaction condenses old roots, lcm_expand returns originals and ordinary turns keep byte prefix", () =>
  Effect.gen(function* () {
    yield* resetFake()
    yield* configureLcm({ chunkTokens: 45, summaryTokens: 60, condenseFanIn: 4 })
    yield* SessionCompaction.Service.use((compaction) =>
      compaction.transform((editor) => editor.configure({ keep: 10 })),
    )
    const sessionID = Session.ID.make("ses_lcm_epochs")
    const session = yield* insertSession(sessionID)
    const pair = (index: number) => [
      textUser(`EPOCH-${index}-USER ` + "u".repeat(50)),
      textAssistant(`EPOCH-${index}-ANSWER ` + "a".repeat(50)),
    ]
    const initial = [0, 1, 2].flatMap(pair)
    yield* storeMessages(sessionID, initial)
    const lcm = yield* SessionLcm.Service
    const observed = yield* captureCompactionEvents()
    yield* Effect.yieldNow

    const firstInput = SessionMessage.ID.create()
    yield* Bus.Service.use((bus) =>
      bus.publish(SessionEvent.Compaction.Started, { sessionID, reason: "manual", inputID: firstInput }),
    )
    expect(
      yield* SessionCompaction.Service.use((compaction) =>
        compaction.compact({ reason: "manual", context: loaded(session, initial), inputID: firstInput }),
      ),
    ).toEqual({ status: "completed" })

    const firstDoc = (yield* SessionLcm.readDocument(sessionID)).doc
    expect(firstDoc.roots).toEqual(["s1", "s2"])
    expect(firstDoc.prefixRewrittenAtCompaction).toBe(false)
    const firstStatus = yield* lcm.status(sessionID, initial, 10)
    expect(firstStatus.metrics.prefixRewrittenAtCompaction).toBe(false)
    const renderedBefore = yield* lcm.render(sessionID, initial, 10)
    expect(renderedBefore.block.startsWith("LCM context (lossless)\nTools: lcm_describe/lcm_grep/lcm_expand\n")).toBe(true)
    expect(renderedBefore.rootIds).toEqual(["s1", "s2"])
    const firstEnded = observed.events.find((event) => event.type === SessionEvent.Compaction.Ended.type)!
    expect(firstEnded.metadata?.prefixRewrittenAtCompaction).toBe(false)

    // Ordinary turn inside the epoch: no KV writes, no root line rewrite, no epoch metric flip.
    const turn = pair(3)
    yield* storeMessages(sessionID, turn)
    const extended = [...initial, ...turn]
    const renderedAfterTurn = yield* lcm.render(sessionID, extended, 10)
    expect(renderedAfterTurn.block).toBe(renderedBefore.block)
    expect(renderedAfterTurn.block.startsWith(renderedBefore.block)).toBe(true)
    expect(renderedAfterTurn.rootIds).toEqual(["s1", "s2"])
    expect((yield* SessionLcm.readDocument(sessionID)).doc).toEqual(firstDoc)
    expect((yield* lcm.status(sessionID, extended, 10)).metrics.prefixRewrittenAtCompaction).toBe(false)

    const extra = [...pair(4), ...pair(5)]
    yield* storeMessages(sessionID, extra)
    const finalMessages = [...extended, ...extra]
    const secondInput = SessionMessage.ID.create()
    yield* Bus.Service.use((bus) =>
      bus.publish(SessionEvent.Compaction.Started, { sessionID, reason: "manual", inputID: secondInput }),
    )
    expect(
      yield* SessionCompaction.Service.use((compaction) =>
        compaction.compact({ reason: "manual", context: loaded(session, finalMessages), inputID: secondInput }),
      ),
    ).toEqual({ status: "completed" })

    const secondDoc = (yield* SessionLcm.readDocument(sessionID)).doc
    expect(SessionLcm.validateDocument(secondDoc, new Set(finalMessages.map((message) => message.id))).ok).toBe(true)
    expect(secondDoc.roots).toEqual(["s6", "s5"])
    expect(secondDoc.prefixRewrittenAtCompaction).toBe(true)
    const condensed = secondDoc.nodes["s6"]!
    expect(condensed.kind).toBe("condensed")
    expect(condensed.childIds).toEqual(["s1", "s2", "s3", "s4"])
    expect(condensed.messageIds).toEqual([...initial, ...turn].map((message) => message.id))
    expect(
      SessionLcm.condensedMeta(["s1", "s2", "s3", "s4"].map((id) => secondDoc.nodes[id]!)),
    ).toEqual({
      level: condensed.level,
      degraded: condensed.degraded,
    })
    const secondStatus = yield* lcm.status(sessionID, finalMessages, 10)
    expect(secondStatus.metrics.prefixRewrittenAtCompaction).toBe(true)
    expect(secondStatus.roots.map((node) => node.id)).toEqual(["s6", "s5"])
    expect(secondStatus.nodes.map((node) => node.id)).toEqual(["s1", "s2", "s3", "s4", "s5", "s6"])
    const secondEnded = observed.events.filter((event) => event.type === SessionEvent.Compaction.Ended.type).at(-1)!
    expect(secondEnded.metadata?.prefixRewrittenAtCompaction).toBe(true)

    const expanded = yield* lcm.expand(sessionID, { nodeId: "s6" })
    const expected = SessionLcm.expandOriginals(
      finalMessages,
      secondDoc,
      { messageIds: condensed.messageIds },
      8_000,
    ).text
    expect(expanded.text).toBe(expected)
    for (const index of [0, 1, 2, 3]) {
      expect(expanded.text.indexOf(`EPOCH-${index}-USER`)).toBeLessThan(
        expanded.text.indexOf(`EPOCH-${index}-ANSWER`),
      )
      if (index > 0)
        expect(expanded.text.indexOf(`EPOCH-${index - 1}-ANSWER`)).toBeLessThan(
          expanded.text.indexOf(`EPOCH-${index}-USER`),
        )
    }
    expect(expanded.text).not.toContain("EPOCH-4-USER")
    expect(expanded.nextOffset).toBeUndefined()
    const paged = yield* lcm.expand(sessionID, { nodeId: "s6", limitChars: 60 })
    expect(paged.text.length).toBeGreaterThan(0)
    expect(paged.nextOffset).toBeDefined()
    let pages = paged.text
    let offset = paged.nextOffset!
    while (offset < expected.length) {
      const next = yield* lcm.expand(sessionID, { nodeId: "s6", offset, limitChars: 60 })
      pages += next.text
      if (next.nextOffset === undefined) break
      offset = next.nextOffset
    }
    expect(pages).toBe(expected)
    const largePage = yield* lcm.expand(sessionID, { nodeId: "s6", limitChars: 128_000 })
    expect(largePage.text).toBe(expected)
    expect(largePage.nextOffset).toBeUndefined()
    const oversized = yield* lcm.expand(sessionID, { nodeId: "s6", limitChars: 128_001 }).pipe(Effect.exit)
    expect(Exit.isFailure(oversized)).toBe(true)
    const foreign = yield* lcm.expand(sessionID, { nodeId: "s99" }).pipe(Effect.exit)
    expect(Exit.isFailure(foreign)).toBe(true)
  }),
)

it.effect("P1.1: billed cap sums retries, failed attempts, cache.write and reasoning", () =>
  Effect.gen(function* () {
    yield* resetFake()
    const lcm = yield* configureLcm({ chunkTokens: 130, summaryTokens: 120, maxBilledTokens: 10_000 })
    const sessionID = Session.ID.make("ses_lcm_billed_sum")
    yield* insertSession(sessionID)
    const messages = [
      textUser(tokenText(40) + " sum-1"),
      textAssistant(tokenText(40) + " sum-2"),
      textUser(tokenText(40) + " sum-3"),
    ]
    yield* storeMessages(sessionID, messages)
    const calls: Array<SessionLcm.SummaryCallInput> = []
    const summarize: SessionLcm.SummaryCall = (input) =>
      Effect.sync(() => {
        calls.push(input)
        if (calls.length === 1)
          return {
            ok: false as const,
            reason: "error" as const,
            usage: { input: 100, cacheRead: 50, cacheWrite: 30, output: 10, reasoning: 20 },
          }
        return {
          ok: true as const,
          text: "L2 recovered summary",
          usage: { input: 200, cacheRead: 40, cacheWrite: 60, output: 30, reasoning: 70 },
        }
      })
    const result = yield* lcm.compact({
      sessionID,
      reason: "manual",
      keepTokens: 40,
      summarize,
      maxOutputTokens: 5_000,
    })
    expect(result.status).toBe("completed")
    expect(calls).toHaveLength(2)
    expect(result.billedTokensSpent).toBe(210 + 400)
    expect(result.attempts).toBe(2)
    const status = yield* lcm.status(sessionID, messages, 40)
    expect(status.metrics).toMatchObject({ billedTokensSpent: 610, attempts: 2 })
  }),
)

it.effect("P1.1: pre-flight reserve refuses the call before launch and leaves KV untouched", () =>
  Effect.gen(function* () {
    yield* resetFake()
    const lcm = yield* configureLcm({ chunkTokens: 130, summaryTokens: 120, maxBilledTokens: 500 })
    const sessionID = Session.ID.make("ses_lcm_billed_preflight")
    yield* insertSession(sessionID)
    const messages = [
      textUser(tokenText(40) + " preflight-1"),
      textAssistant(tokenText(40) + " preflight-2"),
      textUser(tokenText(40) + " preflight-3"),
    ]
    yield* storeMessages(sessionID, messages)
    const before = yield* SessionLcm.readDocument(sessionID)
    const controlBefore = yield* SessionLcm.readControl(sessionID)
    let calls = 0
    const summarize: SessionLcm.SummaryCall = () =>
      Effect.sync(() => {
        calls++
        return { ok: true as const, text: "should not run" }
      })
    const result = yield* lcm.compact({
      sessionID,
      reason: "manual",
      keepTokens: 40,
      summarize,
      maxOutputTokens: 1_000,
    })
    expect(result.status).toBe("failed")
    expect(result.reason).toBe("budget-exceeded")
    expect(result.billedTokensSpent).toBe(0)
    expect(result.attempts).toBe(0)
    expect(result.error?.message).toContain("500")
    expect(result.error?.message).toContain("budget-exceeded")
    expect(calls).toBe(0)
    expect(yield* SessionLcm.readDocument(sessionID)).toEqual(before)
    expect(yield* SessionLcm.readControl(sessionID)).toEqual(controlBefore)
    const status = yield* lcm.status(sessionID, messages, 40)
    expect(status.metrics).toMatchObject({ billedTokensSpent: 0, attempts: 0, reason: "budget-exceeded" })
  }),
)

it.effect("P1.1: actual usage over cap aborts after the fact without CAS", () =>
  Effect.gen(function* () {
    yield* resetFake()
    const lcm = yield* configureLcm({ chunkTokens: 130, summaryTokens: 120, maxBilledTokens: 2_000 })
    const sessionID = Session.ID.make("ses_lcm_billed_fact")
    yield* insertSession(sessionID)
    const messages = [
      textUser(tokenText(40) + " fact-1"),
      textAssistant(tokenText(40) + " fact-2"),
      textUser(tokenText(40) + " fact-3"),
    ]
    yield* storeMessages(sessionID, messages)
    const before = yield* SessionLcm.readDocument(sessionID)
    const controlBefore = yield* SessionLcm.readControl(sessionID)
    let calls = 0
    const summarize: SessionLcm.SummaryCall = () =>
      Effect.sync(() => {
        calls++
        return {
          ok: true as const,
          text: "expensive summary",
          usage: { input: 2_000, cacheRead: 300, cacheWrite: 400, output: 200, reasoning: 100 },
        }
      })
    const result = yield* lcm.compact({
      sessionID,
      reason: "manual",
      keepTokens: 40,
      summarize,
      maxOutputTokens: 1_000,
    })
    expect(calls).toBe(1)
    expect(result.status).toBe("failed")
    expect(result.reason).toBe("budget-exceeded")
    expect(result.billedTokensSpent).toBe(3_000)
    expect(result.attempts).toBe(1)
    expect(result.error?.message).toContain("3000")
    expect(result.error?.message).toContain("2000")
    expect(yield* SessionLcm.readDocument(sessionID)).toEqual(before)
    expect(yield* SessionLcm.readControl(sessionID)).toEqual(controlBefore)
    const status = yield* lcm.status(sessionID, messages, 40)
    expect(status.metrics).toMatchObject({ billedTokensSpent: 3_000, attempts: 1, reason: "budget-exceeded" })
  }),
)

it.effect("P1.1: without usage the reserve stays accounted fail-closed", () =>
  Effect.gen(function* () {
    yield* resetFake()
    const lcm = yield* configureLcm({ chunkTokens: 35, summaryTokens: 120, maxBilledTokens: 3_000 })
    const sessionID = Session.ID.make("ses_lcm_billed_no_usage")
    yield* insertSession(sessionID)
    const messages = [
      textUser(tokenText(40) + " nousage-1"),
      textAssistant(tokenText(40) + " nousage-2"),
      textUser(tokenText(40) + " nousage-3"),
      textAssistant(tokenText(40) + " nousage-4"),
    ]
    yield* storeMessages(sessionID, messages)
    const before = yield* SessionLcm.readDocument(sessionID)
    const controlBefore = yield* SessionLcm.readControl(sessionID)
    const calls: Array<SessionLcm.SummaryCallInput> = []
    const summarize: SessionLcm.SummaryCall = (input) =>
      Effect.sync(() => {
        calls.push(input)
        return { ok: false as const, reason: "error" as const }
      })
    const result = yield* lcm.compact({
      sessionID,
      reason: "manual",
      keepTokens: 40,
      summarize,
      maxOutputTokens: 1_000,
    })
    const expected = calls.reduce(
      (sum, call) => sum + Math.ceil(SessionLcm.estimateTextTokensModel(call.prompt)) + 1_000,
      0,
    )
    expect(calls).toHaveLength(2)
    expect(expected).toBeGreaterThan(2_000)
    expect(result.status).toBe("failed")
    expect(result.reason).toBe("budget-exceeded")
    expect(result.attempts).toBe(2)
    expect(result.billedTokensSpent).toBe(expected)
    expect(yield* SessionLcm.readDocument(sessionID)).toEqual(before)
    expect(yield* SessionLcm.readControl(sessionID)).toEqual(controlBefore)
  }),
)

it.effect("P1.1: cap aborts with budget-exceeded event, no native fallback and fresh budget on manual retry", () =>
  Effect.gen(function* () {
    yield* resetFake()
    yield* configureLcm({ chunkTokens: 130, summaryTokens: 120, maxBilledTokens: 40_000 })
    const sessionID = Session.ID.make("ses_lcm_billed_event")
    const inputID = SessionMessage.ID.make("msg_lcm_billed_event")
    const session = yield* insertSession(sessionID)
    const messages = [
      textUser(tokenText(40) + " event-1"),
      textAssistant(tokenText(40) + " event-2"),
      textUser(tokenText(40) + " event-3"),
    ]
    yield* storeMessages(sessionID, messages)
    const before = yield* SessionLcm.readDocument(sessionID)
    summaryUsage = () => ({
      inputTokens: 45_000,
      outputTokens: 5_000,
      nonCachedInputTokens: 25_000,
      cacheReadInputTokens: 5_000,
      cacheWriteInputTokens: 10_000,
      reasoningTokens: 5_000,
    })
    const observed = yield* captureCompactionEvents()
    yield* Effect.yieldNow
    yield* Bus.Service.use((bus) =>
      bus.publish(SessionEvent.Compaction.Started, { sessionID, reason: "manual", inputID }),
    )
    const outcome = yield* SessionCompaction.Service.use((compaction) =>
      compaction.compact({ reason: "manual", context: loaded(session, messages), inputID }),
    )
    expect(outcome.status).toBe("failed")
    if (outcome.status !== "failed") return
    expect(outcome.error.type).toBe("compaction.failed")
    expect(outcome.error.message).toContain("budget-exceeded")
    expect(outcome.error.message).toContain("45000")
    expect(outcome.error.message).toContain("40000")
    expect(compactCalls).toBe(0)
    expect(yield* SessionLcm.readDocument(sessionID)).toEqual(before)
    const failed = observed.events.find((event) => event.type === SessionEvent.Compaction.Failed.type)!
    expect(failed.metadata).toMatchObject({
      reason: "budget-exceeded",
      billedTokens: 45_000,
      billedTokensSpent: 45_000,
      attempts: 1,
      lcm: { billedTokens: 45_000, attempts: 1, reason: "budget-exceeded" },
    })
    expect(failed.metadata?.digest).toBeUndefined()
    const status = yield* SessionLcm.Service.use((lcm) => lcm.status(sessionID, messages, 40))
    expect(status.metrics).toMatchObject({ billedTokensSpent: 45_000, attempts: 1, reason: "budget-exceeded" })

    yield* resetFake()
    const retryInput = SessionMessage.ID.create()
    yield* Bus.Service.use((bus) =>
      bus.publish(SessionEvent.Compaction.Started, { sessionID, reason: "manual", inputID: retryInput }),
    )
    expect(
      yield* SessionCompaction.Service.use((compaction) =>
        compaction.compact({ reason: "manual", context: loaded(session, messages), inputID: retryInput }),
      ),
    ).toEqual({ status: "completed" })
    expect((yield* SessionLcm.readDocument(sessionID)).doc.roots).toHaveLength(1)
  }),
)

it.effect("P1.1: transport usage on retry and failed attempt is billed with cache.write and reasoning", () =>
  Effect.gen(function* () {
    yield* resetFake()
    yield* configureLcm({ chunkTokens: 130, summaryTokens: 120, maxBilledTokens: 100_000 })
    const sessionID = Session.ID.make("ses_lcm_billed_transport")
    const inputID = SessionMessage.ID.create()
    const session = yield* insertSession(sessionID)
    const messages = [
      textUser(tokenText(40) + " transport-1"),
      textAssistant(tokenText(40) + " transport-2"),
      textUser(tokenText(40) + " transport-3"),
    ]
    yield* storeMessages(sessionID, messages)
    let calls = 0
    summaryErrorWithUsage = () => calls === 0
    summaryUsage = (request) => {
      calls++
      if (calls === 1)
        return {
          inputTokens: 500,
          outputTokens: 50,
          nonCachedInputTokens: 300,
          cacheReadInputTokens: 100,
          cacheWriteInputTokens: 80,
          reasoningTokens: 20,
        }
      return {
        inputTokens: 600,
        outputTokens: 80,
        nonCachedInputTokens: 400,
        cacheReadInputTokens: 100,
        cacheWriteInputTokens: 90,
        reasoningTokens: 10,
      }
    }
    const observed = yield* captureCompactionEvents()
    yield* Effect.yieldNow
    yield* Bus.Service.use((bus) =>
      bus.publish(SessionEvent.Compaction.Started, { sessionID, reason: "manual", inputID }),
    )
    expect(
      yield* SessionCompaction.Service.use((compaction) =>
        compaction.compact({ reason: "manual", context: loaded(session, messages), inputID }),
      ),
    ).toEqual({ status: "completed" })
    expect(requests).toHaveLength(2)
    // SessionUsage.tokens subtracts reasoningTokens from outputTokens, then the budget adds reasoningTokens back.
    const first = 300 + 100 + 80 + (50 - 20) + 20
    const second = 400 + 100 + 90 + (80 - 10) + 10
    expect(first + second).toBe(1_200)
    const ended = observed.events.find((event) => event.type === SessionEvent.Compaction.Ended.type)!
    expect(ended.metadata).toMatchObject({
      billedTokens: first + second,
      billedTokensSpent: first + second,
      attempts: 2,
      lcm: { billedTokens: first + second, attempts: 2 },
    })
    expect(ended.metadata?.reason).toBeUndefined()
    expect((ended.metadata as Record<string, unknown>).lcm).not.toHaveProperty("reason")
    expect((ended.metadata as Record<string, unknown>).digest).toBeDefined()
  }),
)

it.effect("T3-M1: empty compaction aligns prefixRewrittenAtCompaction in status and event", () =>
  Effect.gen(function* () {
    yield* resetFake()
    yield* configureLcm({ chunkTokens: 45, summaryTokens: 60, condenseFanIn: 2 })
    yield* SessionCompaction.Service.use((compaction) =>
      compaction.transform((editor) => editor.configure({ keep: 10 })),
    )
    const sessionID = Session.ID.make("ses_lcm_empty_epoch")
    const session = yield* insertSession(sessionID)
    const pair = (index: number) => [
      textUser(`EMPTY-EPOCH-${index}-USER ` + "u".repeat(50)),
      textAssistant(`EMPTY-EPOCH-${index}-ANSWER ` + "a".repeat(50)),
    ]
    const first = [0, 1].flatMap(pair)
    yield* storeMessages(sessionID, first)
    const lcm = yield* SessionLcm.Service
    const observed = yield* captureCompactionEvents()
    yield* Effect.yieldNow

    const firstInput = SessionMessage.ID.create()
    yield* Bus.Service.use((bus) =>
      bus.publish(SessionEvent.Compaction.Started, { sessionID, reason: "manual", inputID: firstInput }),
    )
    expect(
      yield* SessionCompaction.Service.use((compaction) =>
        compaction.compact({ reason: "manual", context: loaded(session, first), inputID: firstInput }),
      ),
    ).toEqual({ status: "completed" })
    expect((yield* SessionLcm.readDocument(sessionID)).doc.prefixRewrittenAtCompaction).toBe(false)

    const extra = [2, 3].flatMap(pair)
    yield* storeMessages(sessionID, extra)
    const secondMessages = [...first, ...extra]
    const secondInput = SessionMessage.ID.create()
    yield* Bus.Service.use((bus) =>
      bus.publish(SessionEvent.Compaction.Started, { sessionID, reason: "manual", inputID: secondInput }),
    )
    expect(
      yield* SessionCompaction.Service.use((compaction) =>
        compaction.compact({ reason: "manual", context: loaded(session, secondMessages), inputID: secondInput }),
      ),
    ).toEqual({ status: "completed" })
    expect((yield* SessionLcm.readDocument(sessionID)).doc.prefixRewrittenAtCompaction).toBe(true)

    const thirdInput = SessionMessage.ID.create()
    yield* Bus.Service.use((bus) =>
      bus.publish(SessionEvent.Compaction.Started, { sessionID, reason: "manual", inputID: thirdInput }),
    )
    expect(
      yield* SessionCompaction.Service.use((compaction) =>
        compaction.compact({ reason: "manual", context: loaded(session, secondMessages), inputID: thirdInput }),
      ),
    ).toEqual({ status: "completed" })
    const thirdEnded = observed.events.filter((event) => event.type === SessionEvent.Compaction.Ended.type).at(-1)!
    expect(thirdEnded.metadata?.prefixRewrittenAtCompaction).toBe(false)
    expect((yield* SessionLcm.readDocument(sessionID)).doc.prefixRewrittenAtCompaction).toBe(false)
    expect((yield* lcm.status(sessionID, secondMessages, 10)).metrics.prefixRewrittenAtCompaction).toBe(false)
  }),
)

it.effect(
  "Important 1: reconciled history is in-memory until the single final CAS, so budget refusal writes nothing",
  () =>
    Effect.gen(function* () {
      yield* resetFake()
      const lcm = yield* configureLcm({ chunkTokens: 35, summaryTokens: 120, maxBilledTokens: 50_000 })
      const sessionID = Session.ID.make("ses_lcm_reconcile_budget")
      yield* insertSession(sessionID)
      const messages = [
        textUser(tokenText(40) + " reconcile-1"),
        textAssistant(tokenText(40) + " reconcile-2"),
        textUser(tokenText(40) + " reconcile-3"),
        textAssistant(tokenText(40) + " reconcile-4"),
      ]
      yield* storeMessages(sessionID, messages)
      const okSummary: SessionLcm.SummaryCall = () =>
        Effect.succeed({
          ok: true as const,
          text: "Reconcile summary",
          usage: { input: 100, cacheRead: 20, cacheWrite: 10, output: 10, reasoning: 0 },
        })
      expect(yield* lcm.compact({ sessionID, reason: "manual", keepTokens: 40, summarize: okSummary })).toMatchObject({
        status: "completed",
      })
      const before = yield* SessionLcm.readDocument(sessionID)
      const controlBefore = yield* SessionLcm.readControl(sessionID)
      expect(before.doc.roots.length).toBeGreaterThan(1)

      // Append an uncovered message, then distort the covered history suffix (as after a branch revert).
      const appended = textUser(tokenText(40) + " reconcile-new")
      yield* storeMessages(sessionID, [appended])
      const db = (yield* Database.Service).db
      yield* db.delete(SessionMessageTable).where(eq(SessionMessageTable.id, messages[1]!.id)).run().pipe(Effect.orDie)
      const remaining = [messages[0]!, messages[2]!, messages[3]!, appended]

      yield* lcm.transform((editor) => editor.configure({ maxBilledTokens: 500 }))
      let calls = 0
      const blocked: SessionLcm.SummaryCall = () =>
        Effect.sync(() => {
          calls++
          return { ok: true as const, text: "should not run" }
        })
      const refused = yield* lcm.compact({
        sessionID,
        reason: "manual",
        keepTokens: 40,
        summarize: blocked,
        maxOutputTokens: 1_000,
      })
      expect(calls).toBe(0)
      expect(refused).toMatchObject({ status: "failed", reason: "budget-exceeded", attempts: 0 })
      expect(yield* SessionLcm.readDocument(sessionID)).toEqual(before)
      expect(yield* SessionLcm.readControl(sessionID)).toEqual(controlBefore)

      // With the cap restored, reconciliation and new leaves land in one CAS (rev + 1).
      yield* lcm.transform((editor) => editor.configure({ maxBilledTokens: 175_000 }))
      const success = yield* lcm.compact({
        sessionID,
        reason: "manual",
        keepTokens: 40,
        summarize: okSummary,
        maxOutputTokens: 1_000,
      })
      expect(success.status).toBe("completed")
      const after = yield* SessionLcm.readDocument(sessionID)
      expect(after.doc.rev).toBe(before.doc.rev + 1)
      const covered = after.doc.roots.flatMap((id) => after.doc.nodes[id]!.messageIds)
      expect(covered).not.toContain(messages[1]!.id)
      expect(covered).toContain(messages[0]!.id)
      expect(remaining).toHaveLength(4)
    }),
)

it.live(
  "Important 2: interrupted compaction publishes fail-closed reserve in event and status without touching KV",
  () =>
    Effect.gen(function* () {
      yield* resetFake()
      yield* configureLcm({ chunkTokens: 35, summaryTokens: 120, maxBilledTokens: 175_000, summaryConcurrency: 1 })
      streamDelay = 200
      const sessionID = Session.ID.make("ses_lcm_interrupt_budget")
      const session = yield* insertSession(sessionID)
      const messages = [
        textUser(tokenText(40) + " interrupt-budget-1"),
        textAssistant(tokenText(40) + " interrupt-budget-2"),
        textUser(tokenText(40) + " interrupt-budget-3"),
        textAssistant(tokenText(40) + " interrupt-budget-4"),
      ]
      yield* storeMessages(sessionID, messages)
      const before = yield* SessionLcm.readDocument(sessionID)
      const controlBefore = yield* SessionLcm.readControl(sessionID)
      const started = yield* Deferred.make<void>()
      onSummaryStart = () => {
        Deferred.doneUnsafe(started, Effect.void)
      }
      const observed = yield* captureCompactionEvents()
      yield* Effect.yieldNow
      const fiber = yield* SessionCompaction.Service.use((compaction) =>
        compaction
          .compact({
            reason: "auto",
            context: loaded(session, messages),
            estimate: { measured: 200_000, estimated: 200_000 },
          })
          .pipe(Effect.forkChild({ startImmediately: true })),
      )
      yield* Deferred.await(started).pipe(Effect.timeout("2 seconds"))
      const exit = yield* Fiber.interrupt(fiber).pipe(Effect.exit)
      if (Exit.isFailure(exit)) expect(Cause.hasInterruptsOnly(exit.cause)).toBe(true)
      yield* Effect.sleep("20 millis")

      const expected =
        Math.ceil(
          SessionLcm.estimateTextTokensModel(
            requests[0]!.messages
              .at(-1)!
              .content.flatMap((part) => (part.type === "text" ? [part.text] : []))
              .join("\n"),
          ),
        ) + SessionLcm.MAX_SUMMARY_OUTPUT_TOKENS
      expect(expected).toBeGreaterThan(SessionLcm.MAX_SUMMARY_OUTPUT_TOKENS)
      const failed = observed.events.find((event) => event.type === SessionEvent.Compaction.Failed.type)!
      expect(failed.metadata).toMatchObject({
        reason: "interrupted",
        billedTokens: expected,
        billedTokensSpent: expected,
        attempts: 1,
        lcm: { billedTokens: expected, attempts: 1, reason: "interrupted" },
      })
      const status = yield* SessionLcm.Service.use((lcm) => lcm.status(sessionID, messages, 40))
      expect(status.metrics).toMatchObject({
        billedTokensSpent: expected,
        attempts: 1,
        reason: "interrupted",
      })
      expect(yield* SessionLcm.readDocument(sessionID)).toEqual(before)
      expect(yield* SessionLcm.readControl(sessionID)).toEqual(controlBefore)
      expect(compactCalls).toBe(0)
    }),
)

it.live(
  "Important 2b: interrupt before first summary call resets stale budget snapshot, after reserve uses current attempt",
  () =>
    Effect.gen(function* () {
      yield* resetFake()
      const lcm = yield* configureLcm({ chunkTokens: 130, summaryTokens: 120, maxBilledTokens: 40_000 })
      const sessionID = Session.ID.make("ses_lcm_interrupt_generation")
      const session = yield* insertSession(sessionID)
      const messages = [
        textUser(tokenText(40) + " generation-1"),
        textAssistant(tokenText(40) + " generation-2"),
        textUser(tokenText(40) + " generation-3"),
      ]
      yield* storeMessages(sessionID, messages)
      summaryUsage = () => ({
        inputTokens: 45_000,
        outputTokens: 5_000,
        nonCachedInputTokens: 25_000,
        cacheReadInputTokens: 5_000,
        cacheWriteInputTokens: 10_000,
        reasoningTokens: 5_000,
      })
      const firstInput = SessionMessage.ID.create()
      yield* Bus.Service.use((bus) =>
        bus.publish(SessionEvent.Compaction.Started, { sessionID, reason: "manual", inputID: firstInput }),
      )
      expect(
        yield* SessionCompaction.Service.use((compaction) =>
          compaction.compact({ reason: "manual", context: loaded(session, messages), inputID: firstInput }),
        ).pipe(Effect.map((outcome) => outcome.status)),
      ).toBe("failed")
      const before = yield* SessionLcm.readDocument(sessionID)
      const controlBefore = yield* SessionLcm.readControl(sessionID)
      const staleStatus = yield* lcm.status(sessionID, messages, 40)
      expect(staleStatus.metrics).toMatchObject({
        billedTokensSpent: 45_000,
        attempts: 1,
        reason: "budget-exceeded",
      })

      // (a) Interrupt the next automatic compaction before its first summary call.
      yield* resetFake()
      const observed = yield* captureCompactionEvents()
      const started = yield* Deferred.make<void>()
      yield* Bus.Service.use((bus) =>
        bus.subscribe(SessionEvent.Compaction.Started).pipe(
          Stream.runForEach(() => Effect.sync(() => Deferred.doneUnsafe(started, Effect.void))),
          Effect.forkScoped,
        ),
      )
      yield* Effect.yieldNow
      const earlyFiber = yield* SessionCompaction.Service.use((compaction) =>
        compaction
          .compact({
            reason: "auto",
            context: loaded(session, messages),
            estimate: { measured: 200_000, estimated: 200_000 },
          })
          .pipe(Effect.forkChild({ startImmediately: true })),
      )
      yield* Deferred.await(started).pipe(Effect.timeout("2 seconds"))
      expect(requests).toHaveLength(0)
      const earlyExit = yield* Fiber.interrupt(earlyFiber).pipe(Effect.exit)
      if (Exit.isFailure(earlyExit)) expect(Cause.hasInterruptsOnly(earlyExit.cause)).toBe(true)
      yield* Effect.sleep("20 millis")
      const earlyFailed = observed.events.find((event) => event.type === SessionEvent.Compaction.Failed.type)!
      expect(earlyFailed.metadata).toMatchObject({
        reason: "interrupted",
        billedTokens: 0,
        billedTokensSpent: 0,
        attempts: 0,
        lcm: { billedTokens: 0, attempts: 0, reason: "interrupted" },
      })
      expect((yield* lcm.status(sessionID, messages, 40)).metrics).toMatchObject({
        billedTokensSpent: 0,
        attempts: 0,
        reason: "interrupted",
      })
      expect(yield* SessionLcm.readDocument(sessionID)).toEqual(before)
      expect(yield* SessionLcm.readControl(sessionID)).toEqual(controlBefore)
      expect(requests).toHaveLength(0)
      expect(compactCalls).toBe(0)

      // (b) Interrupt a later attempt after its reserve: only the current attempt's numbers appear.
      yield* resetFake()
      streamDelay = 200
      const summaryStarted = yield* Deferred.make<void>()
      onSummaryStart = () => {
        Deferred.doneUnsafe(summaryStarted, Effect.void)
      }
      const lateFiber = yield* SessionCompaction.Service.use((compaction) =>
        compaction
          .compact({
            reason: "auto",
            context: loaded(session, messages),
            estimate: { measured: 200_000, estimated: 200_000 },
          })
          .pipe(Effect.forkChild({ startImmediately: true })),
      )
      yield* Deferred.await(summaryStarted).pipe(Effect.timeout("2 seconds"))
      const lateExit = yield* Fiber.interrupt(lateFiber).pipe(Effect.exit)
      if (Exit.isFailure(lateExit)) expect(Cause.hasInterruptsOnly(lateExit.cause)).toBe(true)
      yield* Effect.sleep("20 millis")
      const currentReserve =
        Math.ceil(
          SessionLcm.estimateTextTokensModel(
            requests[0]!.messages
              .at(-1)!
              .content.flatMap((part) => (part.type === "text" ? [part.text] : []))
              .join("\n"),
          ),
        ) + SessionLcm.MAX_SUMMARY_OUTPUT_TOKENS
      expect(currentReserve).toBeGreaterThan(SessionLcm.MAX_SUMMARY_OUTPUT_TOKENS)
      expect(currentReserve).not.toBe(45_000)
      const lateFailed = observed.events.filter((event) => event.type === SessionEvent.Compaction.Failed.type).at(-1)!
      expect(lateFailed.metadata).toMatchObject({
        reason: "interrupted",
        billedTokens: currentReserve,
        billedTokensSpent: currentReserve,
        attempts: 1,
        lcm: { billedTokens: currentReserve, attempts: 1, reason: "interrupted" },
      })
      expect((yield* lcm.status(sessionID, messages, 40)).metrics).toMatchObject({
        billedTokensSpent: currentReserve,
        attempts: 1,
        reason: "interrupted",
      })
      expect(yield* SessionLcm.readDocument(sessionID)).toEqual(before)
      expect(compactCalls).toBe(0)
    }),
)

it.effect(
  "Important 2c: SessionCompaction skip after a real compaction preserves its metrics without interrupted",
  () =>
    Effect.gen(function* () {
      yield* resetFake()
      yield* configureLcm({ chunkTokens: 130, summaryTokens: 120, maxBilledTokens: 175_000 })
      const sessionID = Session.ID.make("ses_lcm_skip_after_real")
      const session = yield* insertSession(sessionID)
      const messages = [
        textUser(tokenText(40) + " preserve-1"),
        textAssistant(tokenText(40) + " preserve-2"),
        textUser(tokenText(40) + " preserve-3"),
      ]
      yield* storeMessages(sessionID, messages)
      summaryUsage = () => ({
        inputTokens: 800,
        outputTokens: 100,
        nonCachedInputTokens: 800,
        cacheReadInputTokens: 100,
        cacheWriteInputTokens: 50,
        reasoningTokens: 0,
      })
      const inputID = SessionMessage.ID.create()
      yield* Bus.Service.use((bus) =>
        bus.publish(SessionEvent.Compaction.Started, { sessionID, reason: "manual", inputID }),
      )
      expect(
        yield* SessionCompaction.Service.use((compaction) =>
          compaction.compact({ reason: "manual", context: loaded(session, messages), inputID }),
        ),
      ).toEqual({ status: "completed" })
      const lcm = yield* SessionLcm.Service
      const before = yield* lcm.status(sessionID, messages, 40)
      expect(before.metrics).toMatchObject({ billedTokensSpent: 1050, attempts: 1 })
      expect(before.metrics.reason).toBeUndefined()

      // Degraded choice parked this session in manual mode: an automatic compaction is skipped.
      yield* SessionLcm.writeControl(sessionID, { version: 1, mode: "manual", maxNodeId: 1 })
      expect(
        yield* SessionCompaction.Service.use((compaction) =>
          compaction.compact({
            reason: "auto",
            context: loaded(session, messages),
            estimate: { measured: 200_000, estimated: 200_000 },
          }),
        ),
      ).toEqual({ status: "skipped" })
      const after = yield* lcm.status(sessionID, messages, 40)
      expect(after.metrics).toMatchObject({ billedTokensSpent: 1050, attempts: 1 })
      expect(after.metrics.reason).toBeUndefined()

      // An automatic compaction below the threshold is skipped before the attempt starts.
      expect(
        yield* SessionCompaction.Service.use((compaction) =>
          compaction.compact({ reason: "auto", context: loaded(session, messages) }),
        ),
      ).toEqual({ status: "skipped" })
      const afterBelow = yield* lcm.status(sessionID, messages, 40)
      expect(afterBelow.metrics).toMatchObject({ billedTokensSpent: 1050, attempts: 1 })
      expect(afterBelow.metrics.reason).toBeUndefined()
    }),
)

it.effect("Minor 1: missing model limit reserves the capped 22980 output budget", () =>
  Effect.gen(function* () {
    yield* resetFake()
    const lcm = yield* configureLcm({ chunkTokens: 130, summaryTokens: 120, maxBilledTokens: 4_000 })
    const sessionID = Session.ID.make("ses_lcm_no_limit_reserve")
    yield* insertSession(sessionID)
    const messages = [
      textUser(tokenText(40) + " limit-1"),
      textAssistant(tokenText(40) + " limit-2"),
      textUser(tokenText(40) + " limit-3"),
    ]
    yield* storeMessages(sessionID, messages)
    let calls = 0
    const summarize: SessionLcm.SummaryCall = () =>
      Effect.sync(() => {
        calls++
        return { ok: true as const, text: "should not run" }
      })
    const result = yield* lcm.compact({ sessionID, reason: "manual", keepTokens: 40, summarize })
    expect(calls).toBe(0)
    expect(result).toMatchObject({ status: "failed", reason: "budget-exceeded", attempts: 0, billedTokensSpent: 0 })
    expect(result.error?.message).toContain("4000")
    const status = yield* lcm.status(sessionID, messages, 40)
    expect(status.metrics).toMatchObject({ attempts: 0, reason: "budget-exceeded" })
  }),
)

it.effect("Minor 2: skipped compaction preserves metrics of the last real compaction", () =>
  Effect.gen(function* () {
    yield* resetFake()
    const lcm = yield* configureLcm({ chunkTokens: 130, summaryTokens: 120, maxBilledTokens: 50_000 })
    const sessionID = Session.ID.make("ses_lcm_skip_metrics")
    yield* insertSession(sessionID)
    const messages = [
      textUser(tokenText(40) + " skip-1"),
      textAssistant(tokenText(40) + " skip-2"),
      textUser(tokenText(40) + " skip-3"),
    ]
    yield* storeMessages(sessionID, messages)
    const summarize: SessionLcm.SummaryCall = () =>
      Effect.succeed({
        ok: true as const,
        text: "Skip metrics summary",
        usage: { input: 100, cacheRead: 20, cacheWrite: 10, output: 30, reasoning: 5 },
      })
    const first = yield* lcm.compact({ sessionID, reason: "manual", keepTokens: 40, summarize, maxOutputTokens: 1_000 })
    expect(first.billedTokensSpent).toBe(165)
    expect(first.attempts).toBe(1)
    const before = yield* lcm.status(sessionID, messages, 40)
    expect(before.metrics).toMatchObject({ billedTokensSpent: 165, attempts: 1 })

    yield* SessionLcm.writeControl(sessionID, { version: 1, mode: "manual", maxNodeId: 1 })
    const skipped = yield* lcm.compact({ sessionID, reason: "auto", keepTokens: 40, summarize })
    expect(skipped).toEqual({ status: "skipped", reason: "manual-only" })
    const after = yield* lcm.status(sessionID, messages, 40)
    expect(after.metrics).toMatchObject({ billedTokensSpent: 165, attempts: 1 })
    expect(after.metrics.reason).toBeUndefined()
  }),
)

it.effect("Minor 3: multiple finish events in one summary call are all billed", () =>
  Effect.gen(function* () {
    yield* resetFake()
    yield* configureLcm({ chunkTokens: 130, summaryTokens: 120, maxBilledTokens: 50_000 })
    const sessionID = Session.ID.make("ses_lcm_multi_finish")
    const inputID = SessionMessage.ID.create()
    const session = yield* insertSession(sessionID)
    const messages = [
      textUser(tokenText(40) + " multifinish-1"),
      textAssistant(tokenText(40) + " multifinish-2"),
      textUser(tokenText(40) + " multifinish-3"),
    ]
    yield* storeMessages(sessionID, messages)
    summaryDoubleFinish = true
    const observed = yield* captureCompactionEvents()
    yield* Effect.yieldNow
    yield* Bus.Service.use((bus) =>
      bus.publish(SessionEvent.Compaction.Started, { sessionID, reason: "manual", inputID }),
    )
    expect(
      yield* SessionCompaction.Service.use((compaction) =>
        compaction.compact({ reason: "manual", context: loaded(session, messages), inputID }),
      ),
    ).toEqual({ status: "completed" })
    const first = 10 + 2 + 1 + 4 + 0
    const second = 30 + 4 + 6 + (11 - 3) + 3
    expect(first + second).toBe(68)
    const ended = observed.events.find((event) => event.type === SessionEvent.Compaction.Ended.type)!
    expect(ended.metadata).toMatchObject({
      billedTokens: first + second,
      billedTokensSpent: first + second,
      attempts: 1,
      lcm: { billedTokens: first + second, attempts: 1 },
    })
    expect(ended.data.text).toBeDefined()
  }),
)

it.live("P1.2: summaryConcurrency=2 overlaps calls and keeps input order on reverse completion", () =>
  Effect.gen(function* () {
    yield* resetFake()
    const lcm = yield* configureLcm({
      chunkTokens: 130,
      summaryTokens: 120,
      summaryConcurrency: 2,
      maxCompactionMs: 10_000,
      maxBilledTokens: 50_000,
    })
    const sessionID = Session.ID.make("ses_lcm_parallel")
    yield* insertSession(sessionID)
    const messages = [
      textUser(tokenText(40) + " par-1"),
      textAssistant(tokenText(40) + " par-2"),
      textUser(tokenText(40) + " par-3"),
      textAssistant(tokenText(40) + " par-4"),
      textUser(tokenText(40) + " par-5"),
      textAssistant(tokenText(40) + " par-6"),
    ]
    yield* storeMessages(sessionID, messages)
    const firstStarted = yield* Deferred.make<void>()
    const secondStarted = yield* Deferred.make<void>()
    const secondDone = yield* Deferred.make<void>()
    let active = 0
    let maxActive = 0
    const tags: string[] = []
    const summarize: SessionLcm.SummaryCall = (input) =>
      Effect.gen(function* () {
        const tag = /par-(\d+)/.exec(input.prompt)?.[1] ?? "?"
        const index = tags.length
        tags.push(tag)
        active++
        maxActive = Math.max(maxActive, active)
        if (index === 0) {
          Deferred.doneUnsafe(firstStarted, Effect.void)
          yield* Deferred.await(secondStarted).pipe(Effect.timeout("500 millis"), Effect.ignore)
          yield* Deferred.await(secondDone).pipe(Effect.timeout("500 millis"), Effect.ignore)
        } else if (index === 1) {
          Deferred.doneUnsafe(secondStarted, Effect.void)
          yield* Deferred.await(firstStarted).pipe(Effect.timeout("500 millis"), Effect.ignore)
          Deferred.doneUnsafe(secondDone, Effect.void)
        }
        active--
        return {
          ok: true as const,
          text: `summary-${tag}`,
          usage: { input: 10, cacheRead: 0, cacheWrite: 0, output: 2, reasoning: 0 },
        }
      })
    const result = yield* lcm.compact({
      sessionID,
      reason: "manual",
      keepTokens: 40,
      summarize,
      maxOutputTokens: 1_000,
    })
    expect(result.status).toBe("completed")
    expect(maxActive).toBe(2)
    const chunks = SessionLcm.planLeaves(messages, [], {}, 40, 130).chunks
    expect(chunks.length).toBeGreaterThanOrEqual(2)
    expect(tags).toHaveLength(chunks.length)
    const doc = (yield* SessionLcm.readDocument(sessionID)).doc
    expect(doc.roots).toEqual(chunks.map((_, index) => `s${index + 1}`))
    // Reverse completion must not change the summary or provenance order of input chunks.
    expect(doc.nodes["s1"]!.summary).toBe(`summary-${tags[0]}`)
    expect(doc.nodes["s2"]!.summary).toBe(`summary-${tags[1]}`)
    expect(doc.nodes["s1"]!.messageIds).toEqual(chunks[0]!.messageIds)
    expect(doc.nodes["s2"]!.messageIds).toEqual(chunks[1]!.messageIds)
    expect(result.attempts).toBe(chunks.length)
    expect(result.billedTokensSpent).toBe(chunks.length * 12)
  }),
)

it.live("P1.2: summaryConcurrency=1 serializes independent summary calls", () =>
  Effect.gen(function* () {
    yield* resetFake()
    const lcm = yield* configureLcm({
      chunkTokens: 130,
      summaryTokens: 120,
      summaryConcurrency: 1,
      maxCompactionMs: 10_000,
      maxBilledTokens: 50_000,
    })
    const sessionID = Session.ID.make("ses_lcm_serial")
    yield* insertSession(sessionID)
    const messages = [
      textUser(tokenText(40) + " ser-1"),
      textAssistant(tokenText(40) + " ser-2"),
      textUser(tokenText(40) + " ser-3"),
      textAssistant(tokenText(40) + " ser-4"),
      textUser(tokenText(40) + " ser-5"),
      textAssistant(tokenText(40) + " ser-6"),
    ]
    yield* storeMessages(sessionID, messages)
    let active = 0
    let maxActive = 0
    const tags: string[] = []
    const summarize: SessionLcm.SummaryCall = (input) =>
      Effect.gen(function* () {
        tags.push(/ser-(\d+)/.exec(input.prompt)?.[1] ?? "?")
        active++
        maxActive = Math.max(maxActive, active)
        yield* Effect.sleep("10 millis")
        active--
        return { ok: true as const, text: "serial summary" }
      })
    const result = yield* lcm.compact({
      sessionID,
      reason: "manual",
      keepTokens: 40,
      summarize,
      maxOutputTokens: 1_000,
    })
    expect(result.status).toBe("completed")
    const chunks = SessionLcm.planLeaves(messages, [], {}, 40, 130).chunks
    expect(chunks.length).toBeGreaterThanOrEqual(2)
    expect(tags).toHaveLength(chunks.length)
    expect(maxActive).toBe(1)
  }),
)

it.live("P1.2: retryable 429/5xx failures use bounded exponential backoff billed to the cap", () =>
  Effect.gen(function* () {
    yield* resetFake()
    const lcm = yield* configureLcm({
      chunkTokens: 130,
      summaryTokens: 120,
      summaryConcurrency: 2,
      maxCompactionMs: 10_000,
      maxBilledTokens: 50_000,
    })
    const sessionID = Session.ID.make("ses_lcm_backoff")
    yield* insertSession(sessionID)
    const messages = [
      textUser(tokenText(40) + " backoff-1"),
      textAssistant(tokenText(40) + " backoff-2"),
      textUser(tokenText(40) + " backoff-3"),
    ]
    yield* storeMessages(sessionID, messages)
    const at: number[] = []
    const summarize: SessionLcm.SummaryCall = () =>
      Effect.sync(() => {
        at.push(Date.now())
        if (at.length <= 2)
          return {
            ok: false as const,
            reason: "error" as const,
            retryable: true,
            usage: { input: 100, cacheRead: 10, cacheWrite: 0, output: 5, reasoning: 0 },
          }
        return {
          ok: true as const,
          text: "recovered summary",
          usage: { input: 200, cacheRead: 0, cacheWrite: 0, output: 10, reasoning: 0 },
        }
      })
    const result = yield* lcm.compact({
      sessionID,
      reason: "manual",
      keepTokens: 40,
      summarize,
      maxOutputTokens: 1_000,
    })
    expect(result.status).toBe("completed")
    expect(at).toHaveLength(3)
    expect(result.attempts).toBe(3)
    expect(result.billedTokensSpent).toBe(115 + 115 + 210)
    expect(at[1]! - at[0]!).toBeGreaterThanOrEqual(200)
    expect(at[2]! - at[1]!).toBeGreaterThanOrEqual(450)
    const status = yield* lcm.status(sessionID, messages, 40)
    expect(status.metrics).toMatchObject({ billedTokensSpent: 440, attempts: 3 })
  }),
)

it.live("P1.2: persistent rate limits stop after two retries per chunk across L1 and L2", () =>
  Effect.gen(function* () {
    yield* resetFake()
    const lcm = yield* configureLcm({
      chunkTokens: 130,
      summaryTokens: 120,
      summaryConcurrency: 2,
      maxCompactionMs: 10_000,
      maxBilledTokens: 50_000,
    })
    const sessionID = Session.ID.make("ses_lcm_backoff_cap")
    yield* insertSession(sessionID)
    const messages = [
      textUser(tokenText(40) + " limit-1"),
      textAssistant(tokenText(40) + " limit-2"),
      textUser(tokenText(40) + " limit-3"),
    ]
    yield* storeMessages(sessionID, messages)
    let calls = 0
    const summarize: SessionLcm.SummaryCall = () =>
      Effect.sync(() => {
        calls++
        return {
          ok: false as const,
          reason: "error" as const,
          retryable: true,
          usage: { input: 100, cacheRead: 0, cacheWrite: 0, output: 5, reasoning: 0 },
        }
      })
    const result = yield* lcm.compact({
      sessionID,
      reason: "manual",
      keepTokens: 40,
      summarize,
      maxOutputTokens: 1_000,
    })
    expect(calls).toBe(4)
    expect(result.attempts).toBe(4)
    expect(result.billedTokensSpent).toBe(420)
    expect(result.degradedCount).toBe(1)
  }),
  { timeout: 15_000 },
)

it.live("P1.2: backoff stays inside the shared deadline and never launches a retry past it", () =>
  Effect.gen(function* () {
    yield* resetFake()
    const lcm = yield* configureLcm({
      chunkTokens: 130,
      summaryTokens: 120,
      summaryConcurrency: 2,
      maxCompactionMs: 400,
      maxBilledTokens: 50_000,
    })
    const sessionID = Session.ID.make("ses_lcm_backoff_deadline")
    yield* insertSession(sessionID)
    const messages = [
      textUser(tokenText(40) + " bdl-1"),
      textAssistant(tokenText(40) + " bdl-2"),
      textUser(tokenText(40) + " bdl-3"),
    ]
    yield* storeMessages(sessionID, messages)
    const startedAt = Date.now()
    let calls = 0
    const summarize: SessionLcm.SummaryCall = () =>
      Effect.sync(() => {
        calls++
        return {
          ok: false as const,
          reason: "error" as const,
          retryable: true,
          usage: { input: 100, cacheRead: 0, cacheWrite: 0, output: 5, reasoning: 0 },
        }
      })
    const result = yield* lcm.compact({
      sessionID,
      reason: "manual",
      keepTokens: 40,
      summarize,
      maxOutputTokens: 1_000,
    })
    const elapsed = Date.now() - startedAt
    expect(result.status).toBe("completed")
    expect(result.reason).not.toBe("timeout")
    expect(calls).toBe(3)
    expect(result.attempts).toBe(3)
    expect(elapsed).toBeLessThan(400)
  }),
  { timeout: 10_000 },
)

it.live("P1.2: maxCompactionMs stops with degraded/timeout, cancels in-flight, keeps KV and skips native", () =>
  Effect.gen(function* () {
    yield* resetFake()
    yield* configureLcm({
      chunkTokens: 130,
      summaryTokens: 120,
      summaryConcurrency: 2,
      maxCompactionMs: 120,
      maxBilledTokens: 175_000,
    })
    streamDelay = 10_000
    const sessionID = Session.ID.make("ses_lcm_deadline")
    const session = yield* insertSession(sessionID)
    const messages = [
      textUser(tokenText(40) + " deadline-1"),
      textAssistant(tokenText(40) + " deadline-2"),
      textUser(tokenText(40) + " deadline-3"),
      textAssistant(tokenText(40) + " deadline-4"),
      textUser(tokenText(40) + " deadline-5"),
      textAssistant(tokenText(40) + " deadline-6"),
    ]
    yield* storeMessages(sessionID, messages)
    const before = yield* SessionLcm.readDocument(sessionID)
    const controlBefore = yield* SessionLcm.readControl(sessionID)
    let interrupted = 0
    onSummaryInterrupt = () => {
      interrupted++
    }
    const observed = yield* captureCompactionEvents()
    yield* Effect.yieldNow
    const outcome = yield* SessionCompaction.Service.use((compaction) =>
      compaction.compact({ reason: "auto", context: loaded(session, messages), estimate: { measured: 200_000, estimated: 200_000 } }),
    )
    expect(outcome.status).toBe("failed")
    if (outcome.status !== "failed") return
    expect(outcome.error.message).toContain("timeout")
    expect(compactCalls).toBe(0)
    expect(requests.length).toBeLessThanOrEqual(2)
    expect(interrupted).toBeGreaterThanOrEqual(1)
    expect(yield* SessionLcm.readDocument(sessionID)).toEqual(before)
    expect(yield* SessionLcm.readControl(sessionID)).toEqual(controlBefore)
    const failed = observed.events.find((event) => event.type === SessionEvent.Compaction.Failed.type)!
    const billed = failed.metadata!.billedTokensSpent as number
    expect(billed).toBeGreaterThan(SessionLcm.MAX_SUMMARY_OUTPUT_TOKENS)
    expect(failed.metadata).toMatchObject({
      reason: "timeout",
      degraded: true,
      billedTokens: billed,
      billedTokensSpent: billed,
      attempts: requests.length,
      lcm: { billedTokens: billed, attempts: requests.length, reason: "timeout", degraded: true },
    })
    const status = yield* SessionLcm.Service.use((lcm) => lcm.status(sessionID, messages, 40))
    expect(status.metrics).toMatchObject({
      billedTokensSpent: billed,
      attempts: requests.length,
      reason: "timeout",
    })
  }),
  { timeout: 15_000 },
)

it.live("P1.2: timeout before any summary call reports 0/0/timeout without stale metrics", () =>
  Effect.gen(function* () {
    yield* resetFake()
    const lcm = yield* configureLcm({ chunkTokens: 130, summaryTokens: 120, maxCompactionMs: 1 })
    const sessionID = Session.ID.make("ses_lcm_deadline_zero")
    const session = yield* insertSession(sessionID)
    const messages = [
      textUser(tokenText(40) + " zero-1"),
      textAssistant(tokenText(40) + " zero-2"),
      textUser(tokenText(40) + " zero-3"),
    ]
    yield* storeMessages(sessionID, messages)
    const before = yield* SessionLcm.readDocument(sessionID)
    const observed = yield* captureCompactionEvents()
    yield* Effect.yieldNow
    const outcome = yield* SessionCompaction.Service.use((compaction) =>
      compaction.compact({ reason: "auto", context: loaded(session, messages), estimate: { measured: 200_000, estimated: 200_000 } }),
    )
    expect(outcome.status).toBe("failed")
    const failed = observed.events.find((event) => event.type === SessionEvent.Compaction.Failed.type)!
    expect(failed.metadata).toMatchObject({
      reason: "timeout",
      billedTokens: 0,
      billedTokensSpent: 0,
      attempts: 0,
      lcm: { billedTokens: 0, attempts: 0, reason: "timeout" },
    })
    expect((yield* lcm.status(sessionID, messages, 40)).metrics).toMatchObject({
      billedTokensSpent: 0,
      attempts: 0,
      reason: "timeout",
    })
    expect(requests).toHaveLength(0)
    expect(compactCalls).toBe(0)
    expect(yield* SessionLcm.readDocument(sessionID)).toEqual(before)
  }),
)

for (const status of [429, 500] as const) {
  it.live(`P1.2: transport AIError ${status} triggers bounded backoff retries with billed accounting`, () =>
    Effect.gen(function* () {
      yield* resetFake()
      const lcm = yield* configureLcm({
        chunkTokens: 130,
        summaryTokens: 120,
        summaryConcurrency: 2,
        maxCompactionMs: 10_000,
        maxBilledTokens: 500_000,
      })
      const sessionID = Session.ID.make(`ses_lcm_transport_${status}`)
      const inputID = SessionMessage.ID.create()
      const session = yield* insertSession(sessionID)
      const messages = [
        textUser(tokenText(40) + ` http-${status}-1`),
        textAssistant(tokenText(40) + ` http-${status}-2`),
        textUser(tokenText(40) + ` http-${status}-3`),
      ]
      yield* storeMessages(sessionID, messages)
      const at: number[] = []
      summaryFailure = () => {
        at.push(Date.now())
        if (at.length <= 2)
          return new AIError({
            reason: new AIError.Provider({
              message: `http ${status}`,
              problem: "internal",
              http: new HttpContext({ url: "https://api.openai.com/v1/chat/completions", status, headers: {} }),
            }),
          })
        return undefined
      }
      const observed = yield* captureCompactionEvents()
      yield* Effect.yieldNow
      expect(
        yield* SessionCompaction.Service.use((compaction) =>
          compaction.compact({ reason: "manual", context: loaded(session, messages), inputID }),
        ),
      ).toEqual({ status: "completed" })
      expect(requests).toHaveLength(3)
      expect(at[1]! - at[0]!).toBeGreaterThanOrEqual(200)
      expect(at[2]! - at[1]!).toBeGreaterThanOrEqual(450)
      expect(compactCalls).toBe(0)
      const prompt = requests[0]!.messages
        .at(-1)!
        .content.flatMap((part) => (part.type === "text" ? [part.text] : []))
        .join("\n")
      const reserve = Math.ceil(SessionLcm.estimateTextTokensModel(prompt)) + 22_980
      // Two failed attempts carry no usage (fail-closed reserve); the successful third bills provider fact 17.
      const billed = reserve * 2 + (10 + 2 + 1 + 4)
      const ended = observed.events.find((event) => event.type === SessionEvent.Compaction.Ended.type)!
      expect(ended.metadata).toMatchObject({
        billedTokens: billed,
        billedTokensSpent: billed,
        attempts: 3,
        lcm: { billedTokens: billed, attempts: 3 },
      })
      expect((yield* lcm.status(sessionID, messages, 40)).metrics).toMatchObject({
        billedTokensSpent: billed,
        attempts: 3,
      })
    }),
    { timeout: 10_000 },
  )
}

it.live("P1.2: transport AIError 401 is not retried (one attempt per level, no backoff)", () =>
  Effect.gen(function* () {
    yield* resetFake()
    const lcm = yield* configureLcm({
      chunkTokens: 130,
      summaryTokens: 120,
      summaryConcurrency: 2,
      maxCompactionMs: 10_000,
      maxBilledTokens: 500_000,
    })
    const sessionID = Session.ID.make("ses_lcm_transport_401")
    const inputID = SessionMessage.ID.create()
    const session = yield* insertSession(sessionID)
    const messages = [
      textUser(tokenText(40) + " http-401-1"),
      textAssistant(tokenText(40) + " http-401-2"),
      textUser(tokenText(40) + " http-401-3"),
    ]
    yield* storeMessages(sessionID, messages)
    const startedAt = Date.now()
    let calls = 0
    let failures = 0
    summaryFailure = () => {
      if (++calls === 1) {
        failures++
        return new AIError({
          reason: new AIError.Authentication({
            message: "unauthorized",
            http: new HttpContext({ url: "https://api.openai.com/v1/chat/completions", status: 401, headers: {} }),
          }),
        })
      }
      return undefined
    }
    const observed = yield* captureCompactionEvents()
    yield* Effect.yieldNow
    expect(
      yield* SessionCompaction.Service.use((compaction) =>
        compaction.compact({ reason: "manual", context: loaded(session, messages), inputID }),
      ),
    ).toEqual({ status: "completed" })
    const elapsed = Date.now() - startedAt
    // L1 fails once with 401 (no retry); the existing L1 -> L2 escalation succeeds without backoff.
    expect(requests).toHaveLength(2)
    expect(failures).toBe(1)
    expect(elapsed).toBeLessThan(200)
    const prompt = requests[0]!.messages
      .at(-1)!
      .content.flatMap((part) => (part.type === "text" ? [part.text] : []))
      .join("\n")
    const reserve = Math.ceil(SessionLcm.estimateTextTokensModel(prompt)) + 22_980
    // The failed 401 keeps its full reserve; the successful L2 call bills provider fact 17.
    const billed = reserve + (10 + 2 + 1 + 4)
    const ended = observed.events.find((event) => event.type === SessionEvent.Compaction.Ended.type)!
    expect(ended.metadata).toMatchObject({
      billedTokens: billed,
      billedTokensSpent: billed,
      attempts: 2,
      lcm: { billedTokens: billed, attempts: 2 },
    })
    expect((yield* lcm.status(sessionID, messages, 40)).metrics).toMatchObject({
      billedTokensSpent: billed,
      attempts: 2,
    })
  }),
  { timeout: 10_000 },
)

it.effect("P2.1: L3 failure telemetry in status, nodes and compaction events carries counters but no content", () =>
  Effect.gen(function* () {
    yield* resetFake()
    const lcm = yield* configureLcm({ chunkTokens: 130, summaryTokens: 120, maxBilledTokens: 500_000 })
    const sessionID = Session.ID.make("ses_lcm_failure_telemetry")
    const inputID = SessionMessage.ID.create()
    const session = yield* insertSession(sessionID)
    const messages = [
      textUser(tokenText(40) + " SECRET-CONTENT-USER"),
      textAssistant(tokenText(40) + " SECRET-CONTENT-ASSISTANT"),
      textUser(tokenText(40) + " SECRET-CONTENT-TAIL"),
    ]
    yield* storeMessages(sessionID, messages)
    summaryFailure = () =>
      new AIError({ reason: new AIError.Provider({ message: "provider down", problem: "unknown" }) })
    const observed = yield* captureCompactionEvents()
    yield* Effect.yieldNow
    expect(
      yield* SessionCompaction.Service.use((compaction) =>
        compaction.compact({ reason: "manual", context: loaded(session, messages), inputID }),
      ),
    ).toEqual({ status: "completed" })

    const status = yield* lcm.status(sessionID, messages, 40)
    expect(status.roots).toHaveLength(1)
    expect(status.roots[0]!.level).toBe(3)
    expect(status.roots[0]!.failure).toBeDefined()
    expect(status.nodes[0]!.failure).toEqual(status.roots[0]!.failure)
    const failure = status.roots[0]!.failure!
    expect(failure.reason).toBe("model-error")
    expect(failure.chunkMessages).toBe(2)
    expect(failure.chunkChars).toBeGreaterThan(0)
    expect(failure.durationMs).toBeGreaterThanOrEqual(0)
    expect(failure.tokens).toBe(0)
    const expectedCounters = {
      timeout: 0,
      empty: 0,
      invalid: 0,
      template: 0,
      "model-error": 1,
      "budget-time": 0,
    }
    expect(status.metrics.failureReasons).toEqual(expectedCounters)
    const ended = observed.events.find((event) => event.type === SessionEvent.Compaction.Ended.type)!
    expect(ended.metadata).toMatchObject({
      failureReasons: expectedCounters,
      lcm: { degraded: true, degradedCount: 1, failureReasons: expectedCounters },
    })
    const durable = lcmEvents(yield* durableEvents(sessionID)).find((event) => event.type === ENDED_TYPE)!
    expect(durable.data.text).toBe(ended.data.text)
    for (const serialized of [
      JSON.stringify(status.roots[0]!.failure),
      JSON.stringify(status.metrics.failureReasons),
      JSON.stringify(ended.metadata),
      JSON.stringify(durable.data),
    ]) {
      expect(serialized).not.toContain("SECRET-CONTENT")
    }
  }),
  { timeout: 10_000 },
)

it.live("P2.1: empty, invalid and call timeout yield distinct closed-set reasons end-to-end", () =>
  Effect.gen(function* () {
    const slow = (): SessionLcm.SummaryCall => () =>
      Effect.sleep(Duration.millis(500)).pipe(Effect.as<SessionLcm.SummaryOutcome>({ ok: true, text: "SECRET-SLOW" }))
    const scenarios = [
      {
        name: "empty",
        reason: "empty",
        settings: {},
        summarize: (): SessionLcm.SummaryCall => () => Effect.succeed({ ok: false, reason: "empty" }),
      },
      {
        name: "invalid",
        reason: "invalid",
        settings: {},
        summarize: (): SessionLcm.SummaryCall => () => Effect.succeed({ ok: true, text: "!!! ??? ---" }),
      },
      {
        name: "timeout",
        reason: "timeout",
        settings: { summarizeTimeoutMs: 390 },
        summarize: slow,
      },
    ] as const
    for (const scenario of scenarios) {
      yield* resetFake()
      const lcm = yield* configureLcm({
        chunkTokens: 130,
        summaryTokens: 120,
        maxBilledTokens: 500_000,
        ...scenario.settings,
      })
      const sessionID = Session.ID.make(`ses_lcm_failure_${scenario.name}`)
      yield* insertSession(sessionID)
      const messages = [
        textUser(tokenText(40) + ` SECRET-${scenario.name}-ONE`),
        textAssistant(tokenText(40) + ` SECRET-${scenario.name}-TWO`),
        textUser(tokenText(40) + " SECRET-TAIL"),
      ]
      yield* storeMessages(sessionID, messages)
      const result = yield* lcm.compact({
        sessionID,
        reason: "manual",
        keepTokens: 40,
        summarize: scenario.summarize(),
      })
      expect(result.status, `${scenario.name}: ${result.reason}`).toBe("completed")
      const expected = SessionLcm.emptyFailureReasons()
      expected[scenario.reason] = 1
      expect(result.failureReasons).toEqual(expected)
      const status = yield* lcm.status(sessionID, messages, 40)
      expect(status.roots).toHaveLength(1)
      expect(status.roots[0]!.failure?.reason).toBe(scenario.reason)
      expect(status.metrics.failureReasons).toMatchObject({ [scenario.reason]: 1 })
      expect(JSON.stringify(status.roots[0]!.failure)).not.toContain(`SECRET-${scenario.name}`)
      expect(JSON.stringify(status.metrics.failureReasons)).not.toContain(`SECRET-${scenario.name}`)
    }
  }),
  { timeout: 10_000 },
)

it.effect("Slim summary requests carry no harness system scaffold or tools and still bill usage", () =>
  Effect.gen(function* () {
    yield* resetFake()
    yield* configureLcm({ chunkTokens: 130, summaryTokens: 120 })
    const sessionID = Session.ID.make("ses_lcm_slim_summary")
    const inputID = SessionMessage.ID.create()
    const session = yield* insertSession(sessionID)
    const messages = [
      textUser(tokenText(40) + " slim-old-1"),
      textAssistant(tokenText(40) + " slim-old-2"),
      textUser(tokenText(40) + " slim-tail"),
    ]
    yield* storeMessages(sessionID, messages)
    const observed = yield* captureCompactionEvents()
    yield* Effect.yieldNow
    const context = loaded(session, messages)
    // The ordinary primary request still carries the full harness system prompt and tools.
    const primary = yield* primaryMessages(context)
    expect(primary.request.system.length).toBeGreaterThan(0)
    expect(primary.request.tools.length).toBeGreaterThan(0)

    expect(
      yield* SessionCompaction.Service.use((compaction) =>
        compaction.compact({ reason: "manual", context, inputID }),
      ),
    ).toEqual({ status: "completed" })

    expect(requests.length).toBeGreaterThan(0)
    for (const request of requests) {
      expect(request.system).toEqual([])
      expect(request.tools).toEqual([])
      expect(request.messages).toHaveLength(1)
      const text = request.messages[0]!
        .content.flatMap((part) => (part.type === "text" ? [part.text] : []))
        .join("\n")
      expect(text).toContain("Диапазон исходных id сообщений")
      expect(text).toContain("slim-old-1")
      expect(text).not.toContain("Session instructions")
      expect(text).not.toContain("LCM test instructions")
      expect(String(request.model.id)).toBe("lcm-summary-model")
      expect(request.maxTokens).toBeGreaterThan(0)
    }
    // Every finish is billed into the compaction; the events carry no summary content.
    const usageEvents = lcmEvents(yield* durableEvents(sessionID)).filter((event) => event.type === USAGE_TYPE)
    expect(usageEvents.length).toBe(requests.length)
    expect(usageEvents.every((event) => !("text" in event.data) && !("summary" in event.data))).toBe(true)
    const ended = observed.events.find((event) => event.type === SessionEvent.Compaction.Ended.type)!
    expect(ended.metadata).toMatchObject({
      billedTokens: requests.length * 17,
      billedTokensSpent: requests.length * 17,
      attempts: requests.length,
    })
  }),
)

it.live("D-038: summary requests use the 22980 default completion cap under a 32k model output limit", () =>
  Effect.gen(function* () {
    yield* resetFake()
    yield* configureLcm({ chunkTokens: 130, summaryTokens: 120 })
    const sessionID = Session.ID.make("ses_lcm_output_cap")
    const inputID = SessionMessage.ID.create()
    const session = yield* insertSession(sessionID)
    const messages = [
      textUser(tokenText(40) + " cap-1"),
      textAssistant(tokenText(40) + " cap-2"),
      textUser(tokenText(40) + " cap-3"),
    ]
    yield* storeMessages(sessionID, messages)
    expect(
      yield* SessionCompaction.Service.use((compaction) =>
        compaction.compact({ reason: "manual", context: loaded(session, messages), inputID }),
      ),
    ).toEqual({ status: "completed" })
    expect(requests.length).toBeGreaterThan(0)
    expect(requests[0]!.maxTokens).toBe(22_980)
    expect(requests.every((request) => request.maxTokens === 22_980)).toBe(true)
  }),
)

it.live("D-037/Q28: summaryMaxOutputTokens overrides the 4096 cap for summary requests", () =>
  Effect.gen(function* () {
    yield* resetFake()
    yield* configureLcm({ chunkTokens: 130, summaryTokens: 120, summaryMaxOutputTokens: 16_384 })
    const sessionID = Session.ID.make("ses_lcm_output_cap_override")
    const inputID = SessionMessage.ID.create()
    const session = yield* insertSession(sessionID)
    const messages = [
      textUser(tokenText(40) + " raise-1"),
      textAssistant(tokenText(40) + " raise-2"),
      textUser(tokenText(40) + " raise-3"),
    ]
    yield* storeMessages(sessionID, messages)
    expect(
      yield* SessionCompaction.Service.use((compaction) =>
        compaction.compact({ reason: "manual", context: loaded(session, messages), inputID }),
      ),
    ).toEqual({ status: "completed" })
    expect(requests.length).toBeGreaterThan(0)
    expect(requests.every((request) => request.maxTokens === 16_384)).toBe(true)
  }),
)

it.live("D-037/Q28: fail-closed reserve uses the configured summaryMaxOutputTokens", () =>
  Effect.gen(function* () {
    yield* resetFake()
    const lcm = yield* configureLcm({
      chunkTokens: 130,
      summaryTokens: 120,
      summaryConcurrency: 1,
      maxCompactionMs: 10_000,
      maxBilledTokens: 1_000_000,
      summaryMaxOutputTokens: 8_000,
    })
    const sessionID = Session.ID.make("ses_lcm_reserve_override")
    yield* insertSession(sessionID)
    const messages = [
      textUser(tokenText(40) + " reserve-1"),
      textAssistant(tokenText(40) + " reserve-2"),
      textUser(tokenText(40) + " reserve-3"),
    ]
    yield* storeMessages(sessionID, messages)
    const prompts: string[] = []
    const summarize: SessionLcm.SummaryCall = (input) =>
      Effect.sync(() => {
        prompts.push(input.prompt)
        return { ok: false as const, reason: "timeout" as const }
      })
    const result = yield* lcm.compact({
      sessionID,
      reason: "manual",
      keepTokens: 40,
      summarize,
      maxOutputTokens: 65_536,
    })
    expect(result.status).toBe("completed")
    expect(result.attempts).toBe(2)
    const expected = prompts.reduce(
      (sum, prompt) => sum + Math.ceil(SessionLcm.estimateTextTokensModel(prompt)) + 8_000,
      0,
    )
    expect(result.billedTokensSpent).toBe(expected)
  }),
)

it.live("BUG-013/D-038: twelve usage-less timeouts cap phantom 65536 output at 22980 per reserve", () =>
  Effect.gen(function* () {
    yield* resetFake()
    const lcm = yield* configureLcm({
      chunkTokens: 10_000,
      summaryTokens: 120,
      summaryConcurrency: 2,
    })
    const sessionID = Session.ID.make("ses_lcm_bug013_reserve")
    yield* insertSession(sessionID)
    const messages = Array.from({ length: 6 }, (_, i) => textUser(tokenText(9_000) + ` timeout-${i}`))
    yield* storeMessages(sessionID, messages)
    const prompts: string[] = []
    const summarize: SessionLcm.SummaryCall = (input) =>
      Effect.sync(() => {
        prompts.push(input.prompt)
        return { ok: false as const, reason: "timeout" as const }
      })
    const result = yield* lcm.compact({
      sessionID,
      reason: "manual",
      keepTokens: 40,
      summarize,
      maxOutputTokens: 65_536,
    })
    expect(result.status).toBe("completed")
    expect(result.attempts).toBe(12)
    expect(result.degradedCount).toBe(6)
    const expected = prompts.reduce(
      (sum, prompt) => sum + Math.ceil(SessionLcm.estimateTextTokensModel(prompt)) + 22_980,
      0,
    )
    expect(result.billedTokensSpent).toBe(expected)
    expect(result.billedTokensSpent).toBeLessThan(SessionLcm.DEFAULT_SETTINGS.maxBilledTokens)
    const status = yield* lcm.status(sessionID, messages, 40)
    expect(status.roots.length).toBeGreaterThan(0)
    expect(status.roots.every((root) => root.degraded)).toBe(true)
  }),
)
