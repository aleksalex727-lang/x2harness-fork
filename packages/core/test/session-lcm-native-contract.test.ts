import { expect } from "bun:test"
import { TestAI } from "@opencode/ai/testing"
import { AIError, Message, ProviderID, StreamEvent, TextPart, ToolDefinition, type LLMRequest } from "@opencode/ai/effect"
import { ChatCompletions } from "@opencode/ai/apis"
import { openai } from "@opencode/ai/providers"
import { Agent } from "@opencode/core/agent"
import { Bus } from "@opencode/core/bus"
import { Database } from "@opencode/core/database/database"
import { AppNodeBuilder } from "@opencode/core/effect/app-node-builder"
import { aiClient } from "@opencode/core/effect/app-node-platform"
import { EventTable } from "@opencode/core/event/sql"
import { Instructions } from "@opencode/core/instructions/index"
import { PluginHooks } from "@opencode/core/plugin/hooks"
import { Location } from "@opencode/core/location"
import { Project } from "@opencode/core/project"
import { ProjectTable } from "@opencode/core/project/sql"
import { AbsolutePath } from "@opencode/core/schema"
import { Money } from "@opencode/schema/money"
import { SessionCompaction } from "@opencode/core/session/compaction"
import { SessionEvent } from "@opencode/core/session/event"
import { SessionHistory } from "@opencode/core/session/history"
import { SessionInbox } from "@opencode/core/session/inbox"
import { InstructionState } from "@opencode/core/session/instruction-state"
import { Session } from "@opencode/core/session"
import { SessionMessage } from "@opencode/core/session/message"
import { SessionHookMessage } from "@opencode/core/session/hook-message"
import { SessionModelRequest } from "@opencode/core/session/model-request"
import { SessionProjector } from "@opencode/core/session/projector"
import { SessionRunnerModel } from "@opencode/core/session/runner/model"
import { toLLMMessages } from "@opencode/core/session/runner/to-llm-message"
import { SessionMessageTable, SessionTable } from "@opencode/core/session/sql"
import { SessionStore } from "@opencode/core/session/store"
import { SessionSystemPrompt } from "@opencode/core/session/system-prompt"
import { Token } from "@opencode/core/util/token"
import { LayerNode } from "@opencode/util/effect/layer-node"
import { asc, eq } from "drizzle-orm"
import { DateTime, Effect, Fiber, Option, Schema, Stream } from "effect"
import { testEffect } from "./lib/effect"
import { languageModel } from "../../ai/test/lib/model"

const SUMMARY_TEXT = "## Objective\n- golden summary"
const SUMMARY_USAGE = {
  input: 10,
  output: 4,
  reasoning: 2,
  cache: { read: 3, write: 2 },
}
const SUMMARY_COST = 0.0000233
const READ_TOOL = ToolDefinition.make({ name: "read", description: "Read files", inputSchema: { type: "object" } })

let requests: LLMRequest[] = []
let beforeResponse: Effect.Effect<void> = Effect.void
let reject: ((request: LLMRequest) => boolean) | undefined

const summaryModel = languageModel({
  id: "golden-summary-model",
  provider: "test",
  api: ChatCompletions.with({ baseURL: "https://api.openai.com/v1", metadataKey: "openai" }),
})
const summaryResolved = SessionRunnerModel.resolved(summaryModel, {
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
const summaryClient = TestAI.layer({
  stream: (request: LLMRequest) => {
    requests.push(request)
    if (reject?.(request)) {
      return Stream.fail(new AIError({ reason: new AIError.ContextOverflow({ message: "prompt too long" }) }))
    }
    return Stream.fromEffect(beforeResponse).pipe(
      Stream.drain,
      Stream.concat(
        Stream.make(
          StreamEvent.textDelta({ id: "summary", text: SUMMARY_TEXT }),
          StreamEvent.finish({
            reason: "stop",
            usage: {
              inputTokens: 15,
              outputTokens: 6,
              nonCachedInputTokens: 10,
              cacheReadInputTokens: 3,
              cacheWriteInputTokens: 2,
              reasoningTokens: 2,
            },
          }),
        ),
      ),
    )
  },
  generate: () => Effect.die("unused"),
})

const summaryLayer = AppNodeBuilder.build(
  LayerNode.group([
    Database.node,
    Bus.node,
    SessionProjector.node,
    SessionInbox.node,
    SessionStore.node,
    SessionCompaction.node,
    SessionModelRequest.node,
    PluginHooks.node,
  ]),
  [
    Bus.node.replace(Bus.configured({ persist: true })),
    aiClient.replace(summaryClient),
    Location.node.replace(Location.boundNode({ directory: AbsolutePath.make("/project") })),
  ],
)
const it = testEffect(summaryLayer)

const nativeLayer = AppNodeBuilder.build(
  LayerNode.group([
    Database.node,
    Bus.node,
    SessionProjector.node,
    SessionInbox.node,
    SessionStore.node,
    SessionCompaction.node,
    SessionModelRequest.node,
    PluginHooks.node,
  ]),
  [
    Bus.node.replace(Bus.configured({ persist: true })),
    Location.node.replace(Location.boundNode({ directory: AbsolutePath.make("/project") })),
  ],
)
const nativeIt = testEffect(nativeLayer)

const textUser = (text: string) =>
  SessionMessage.User.make({
    id: SessionMessage.ID.create(),
    type: "user",
    text,
    time: { created: DateTime.makeUnsafe(0) },
  })

const textAssistant = (text: string, input: number) =>
  Schema.decodeUnknownSync(SessionMessage.Assistant)({
    id: SessionMessage.ID.create(),
    type: "assistant",
    agent: Agent.defaultID,
    model: { id: "golden-summary-model", providerID: "test" },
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

const loaded = (
  session: Session.Info,
  messages: readonly SessionMessage.Info[],
  model = summaryResolved,
) => ({
  session,
  messages,
  model,
  agent: { id: Agent.defaultID, info: Agent.Info.default(Agent.defaultID) },
  initial: [{ key: Instructions.Key.make("test/session"), text: "Session instructions" }],
  tools: { definitions: [READ_TOOL], execute: () => Effect.die("Compaction must not execute tools") },
})

const compactManually = (
  session: Session.Info,
  messages: readonly SessionMessage.Info[],
  inputID = SessionMessage.ID.create(),
) =>
  Effect.gen(function* () {
    const bus = yield* Bus.Service
    const compaction = yield* SessionCompaction.Service
    yield* bus.publish(SessionEvent.Compaction.Started, { sessionID: session.id, reason: "manual", inputID })
    return yield* compaction.compact({ reason: "manual", context: loaded(session, messages), inputID })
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

const eventsData = (rows: readonly { readonly type: string; readonly data: Record<string, unknown> }[]) =>
  rows
    .filter(
      (row) =>
        row.type.startsWith("session.compaction.") ||
        row.type === Bus.versionedType(SessionEvent.UsageRecorded.type, 1),
    )
    .map((row) => ({ type: row.type, data: row.data }))

it.effect("native manual compaction keeps a summary boundary", () =>
  Effect.gen(function* () {
    requests = []
    const sessionID = Session.ID.make("ses_golden_manual")
    const inputID = SessionMessage.ID.make("msg_golden_manual")
    const session = yield* insertSession(sessionID)
    const messages = [
      textUser("Golden first request"),
      SessionMessage.Synthetic.make({
        id: SessionMessage.ID.create(),
        type: "synthetic",
        text: "Golden synthetic context",
        time: { created: DateTime.makeUnsafe(1) },
      }),
    ]
    yield* storeMessages(sessionID, messages)
    const hooks = yield* PluginHooks.Service
    const hookMessages: unknown[] = []
    yield* hooks.register("session", "compaction", (event) =>
      Effect.sync(() => {
        hookMessages.push(event.messages)
      }),
    )
    const delta = yield* Bus.Service.use((bus) =>
      bus
        .subscribe(SessionEvent.Compaction.Delta)
        .pipe(Stream.take(1), Stream.runCollect, Effect.forkScoped),
    )
    yield* Effect.yieldNow

    expect(yield* compactManually(session, messages, inputID)).toEqual({ status: "completed" })
    expect(Array.from(yield* Fiber.join(delta)).map((event) => event.data.text)).toEqual([SUMMARY_TEXT])
    const transcript = toLLMMessages(messages, summaryResolved.ref)
    expect(hookMessages).toEqual([transcript.map((message) => SessionHookMessage.toHook(message))])

    // Golden LLMRequest: exact system, tools and messages for the native summary transport.
    expect(requests).toHaveLength(1)
    expect(requests[0]).toMatchObject({
      affinity: sessionID,
      maxTokens: 30_000,
      http: {
        headers: {
          "User-Agent": "opencode/unknown/unknown/opencode",
          "X-Session-Id": sessionID,
          "x-opencode-client": "opencode",
          "x-opencode-project": "global",
          "x-opencode-session": sessionID,
          "x-opencode-session-id": sessionID,
          "x-session-affinity": sessionID,
        },
      },
      system: [
        { type: "text", text: SessionSystemPrompt.make([]) },
        {
          type: "text",
          text: "Session instructions",
          metadata: {
            experimental: { instructions: [{ key: "test/session", text: "Session instructions" }] },
          },
        },
      ],
      tools: [READ_TOOL],
      messages: [...transcript, Message.user(SessionCompaction.buildPrompt(false))],
    })

    expect(eventsData(yield* durableEvents(sessionID))).toEqual([
      {
        type: Bus.versionedType(SessionEvent.Compaction.Started.type, 1),
        data: { sessionID, reason: "manual", inputID },
      },
      {
        type: Bus.versionedType(SessionEvent.UsageRecorded.type, 1),
        data: { sessionID, source: "compaction", tokens: SUMMARY_USAGE, cost: SUMMARY_COST },
      },
      {
        type: Bus.versionedType(SessionEvent.Compaction.Ended.type, 1),
        data: {
          sessionID,
          reason: "manual",
          model: { id: "golden-summary-model", providerID: "test" },
          text: SUMMARY_TEXT,
          tokens: SUMMARY_USAGE,
          cost: SUMMARY_COST,
        },
      },
    ])

    const store = yield* SessionStore.Service
    const active = yield* store.context(sessionID)
    expect(active).toHaveLength(1)
    expect(active[0]).toMatchObject({
      id: inputID,
      type: "compaction",
      status: "completed",
      reason: "manual",
      model: { id: "golden-summary-model", providerID: "test" },
      summary: SUMMARY_TEXT,
      cost: SUMMARY_COST,
      tokens: SUMMARY_USAGE,
    })
    expect(yield* SessionHistory.load((yield* Database.Service).db, sessionID, "latest")).toHaveLength(1)
    expect(yield* store.get(sessionID)).toMatchObject({ cost: SUMMARY_COST, tokens: SUMMARY_USAGE })

    // Originals remain in the database, and the boundary holds when new messages arrive.
    const db = (yield* Database.Service).db
    expect(
      yield* db
        .select({ id: SessionMessageTable.id })
        .from(SessionMessageTable)
        .where(eq(SessionMessageTable.session_id, sessionID))
        .all()
        .pipe(Effect.orDie),
    ).toHaveLength(3)
    const followUp = textUser("Golden follow-up")
    yield* storeMessages(sessionID, [followUp])
    expect((yield* store.context(sessionID)).map((message) => message.id)).toEqual([active[0]!.id, followUp.id])
  }),
)

it.effect("native auto compaction triggers at ceiling", () =>
  Effect.gen(function* () {
    requests = []
    const sessionID = Session.ID.make("ses_golden_auto")
    const session = yield* insertSession(sessionID)
    const compaction = yield* SessionCompaction.Service
    const contextAt = (input: number) =>
      loaded(session, [textAssistant("Golden ceiling answer", input)], {
        ...summaryResolved,
        limit: { context: 100_000, output: 10_000 },
      })

    // The 100k window with a 16k summary output limit sets the ceiling at 84k tokens.
    expect(yield* compaction.compact({ reason: "auto", context: contextAt(83_999) })).toEqual({ status: "skipped" })
    expect(requests).toHaveLength(0)
    expect(yield* durableEvents(sessionID)).toEqual([])

    const due = contextAt(84_000)
    expect(yield* compaction.compact({ reason: "auto", context: due })).toEqual({ status: "completed" })
    const [assistant] = toLLMMessages(due.messages, summaryResolved.ref)
    expect(requests).toHaveLength(1)
    expect(requests[0]).toMatchObject({
      affinity: sessionID,
      maxTokens: 10_000,
      system: [
        { type: "text", text: SessionSystemPrompt.make([]) },
        {
          type: "text",
          text: "Session instructions",
          metadata: {
            experimental: { instructions: [{ key: "test/session", text: "Session instructions" }] },
          },
        },
      ],
      tools: [READ_TOOL],
      messages: [assistant, Message.user(SessionCompaction.buildPrompt(false))],
    })
    expect(eventsData(yield* durableEvents(sessionID))).toEqual([
      { type: Bus.versionedType(SessionEvent.Compaction.Started.type, 1), data: { sessionID, reason: "auto" } },
      {
        type: Bus.versionedType(SessionEvent.UsageRecorded.type, 1),
        data: { sessionID, source: "compaction", tokens: SUMMARY_USAGE, cost: SUMMARY_COST },
      },
      {
        type: Bus.versionedType(SessionEvent.Compaction.Ended.type, 1),
        data: {
          sessionID,
          reason: "auto",
          model: { id: "golden-summary-model", providerID: "test" },
          text: SUMMARY_TEXT,
          tokens: SUMMARY_USAGE,
          cost: SUMMARY_COST,
        },
      },
    ])
    const store = yield* SessionStore.Service
    const active = yield* store.context(sessionID)
    expect(active).toHaveLength(1)
    expect(active[0]).toMatchObject({
      type: "compaction",
      status: "completed",
      reason: "auto",
      model: { id: "golden-summary-model", providerID: "test" },
      summary: SUMMARY_TEXT,
      cost: SUMMARY_COST,
      tokens: SUMMARY_USAGE,
    })
  }),
)

it.effect("native overflow retries with SHRINK_STEPS", () =>
  Effect.gen(function* () {
    requests = []
    const sessionID = Session.ID.make("ses_golden_overflow")
    const session = yield* insertSession(sessionID)
    const messages = [textUser(tokenText(80_000)), textAssistant("Overflow latest answer", 170_000)]
    const context = loaded(session, messages)
    reject = () => true
    yield* Effect.addFinalizer(() =>
      Effect.sync(() => {
        reject = undefined
      }),
    )

    const outcome = yield* SessionCompaction.Service.use((compaction) =>
      compaction.compact({ reason: "overflow", context, estimate: { measured: 170_000, estimated: 0 } }),
    )
    expect(outcome.status).toBe("failed")
    if (outcome.status !== "failed") return yield* Effect.die("expected overflow failure")
    expect(outcome.error).toEqual({ type: "provider.invalid-request", message: "prompt too long" })

    // Initial request plus the four SHRINK_STEPS targets (0.85, 0.7, 0.5, 0.35) before giving up.
    expect(requests).toHaveLength(5)
    expect(requests.map((request) => request.tools.length)).toEqual([0, 0, 0, 0, 0])
    expect(requests.map((request) => request.messages.length)).toEqual([2, 2, 2, 2, 2])
    // The initial request carries the full transcript; all four SHRINK_STEPS targets land on the clipped level,
    // and the fifth rejection gives up with the provider's error instead of retrying forever.
    expect(requests.map((request) => JSON.stringify(request.messages).length)).toEqual([
      322903, 4938, 4938, 4938, 4938,
    ])
    expect(JSON.stringify(requests[0]?.messages)).not.toContain("characters omitted")
    for (const request of requests.slice(1)) expect(JSON.stringify(request.messages)).toContain("characters omitted")

    expect(eventsData(yield* durableEvents(sessionID))).toEqual([
      { type: Bus.versionedType(SessionEvent.Compaction.Started.type, 1), data: { sessionID, reason: "auto" } },
      {
        type: Bus.versionedType(SessionEvent.Compaction.Failed.type, 1),
        data: {
          sessionID,
          reason: "auto",
          error: { type: "provider.invalid-request", message: "prompt too long" },
        },
      },
    ])
    const store = yield* SessionStore.Service
    expect(yield* store.context(sessionID)).toMatchObject([
      {
        type: "compaction",
        status: "failed",
        reason: "auto",
        error: { type: "provider.invalid-request", message: "prompt too long" },
      },
    ])
    // Nothing was stored as durable originals in this fixture; only the failed compaction row exists.
    expect(
      yield* (yield* Database.Service).db
        .select({ id: SessionMessageTable.id })
        .from(SessionMessageTable)
        .where(eq(SessionMessageTable.session_id, sessionID))
        .all()
        .pipe(Effect.orDie),
    ).toHaveLength(1)
  }),
)

nativeIt.live("native provider model stores native.messages", () =>
  Effect.gen(function* () {
    const bodies: Record<string, unknown>[] = []
    const headers: Headers[] = []
    const server = yield* Effect.acquireRelease(
      Effect.sync(() =>
        Bun.serve({
          hostname: "127.0.0.1",
          port: 0,
          async fetch(request) {
            headers.push(request.headers)
            bodies.push(
              Schema.decodeUnknownSync(Schema.fromJsonString(Schema.Record(Schema.String, Schema.Unknown)))(
                await request.text(),
              ),
            )
            return new Response(
              `data: ${JSON.stringify({
                type: "response.completed",
                response: {
                  id: "resp_golden_1",
                  status: "completed",
                  output: [{ type: "compaction", id: "cmp_golden_1", encrypted_content: "encrypted_golden_1" }],
                  usage: { input_tokens: 20, output_tokens: 4, total_tokens: 24 },
                },
              })}\n\n`,
              { headers: { "content-type": "text/event-stream" } },
            )
          },
        }),
      ),
      (instance) => Effect.sync(() => void instance.stop(true)),
    )
    const nativeModel = SessionRunnerModel.resolved(
      openai({ apiKey: "fixture", baseURL: server.url.toString() }).model("gpt-5.4-mini"),
      {
        capabilities: { tools: true, input: ["text", "image"], output: ["text"] },
        cost: [],
        limit: { context: 200_000, output: 32_000 },
        compaction: { type: "native" },
      },
    )
    const db = (yield* Database.Service).db
    const bus = yield* Bus.Service
    const inbox = yield* SessionInbox.Service
    const store = yield* SessionStore.Service
    const compaction = yield* SessionCompaction.Service
    const sessionID = Session.ID.make("ses_golden_native")
    const inputID = SessionMessage.ID.make("msg_golden_native")
    yield* db
      .insert(ProjectTable)
      .values({ id: Project.ID.global, worktree: AbsolutePath.make("/project"), sandboxes: [] })
      .onConflictDoNothing()
      .run()
      .pipe(Effect.orDie)
    yield* bus.publish(SessionEvent.Created, {
      sessionID,
      projectID: Project.ID.global,
      location: { directory: AbsolutePath.make("/project") },
      slug: "golden-native",
      version: "test",
    })
    const session = yield* store.get(sessionID)
    if (!session) return yield* Effect.die("Missing fixture session")
    const instructions = Instructions.make({
      key: Instructions.Key.make("test/golden-native"),
      codec: Schema.toCodecJson(Schema.String),
      read: Effect.succeed("Current instructions"),
      render: { initial: String, changed: (_previous, value) => value, removed: () => "removed" },
    })
    yield* InstructionState.prepare(db, bus, instructions, sessionID)
    const promptID = SessionMessage.ID.create()
    yield* inbox.admit({
      id: promptID,
      sessionID,
      item: {
        type: "synthetic",
        payload: { text: "Native golden request", metadata: { source: "automation" } },
        delivery: "steer",
      },
    })
    yield* bus.publish(SessionEvent.InboxDelivered, { sessionID, inboxID: promptID })

    const before = yield* Effect.gen(function* () {
      const history = yield* SessionHistory.preview(db, sessionID, instructions, nativeModel)
      return {
        session,
        model: nativeModel,
        initial: history.initial,
        messages: history.messages,
        agent: { id: Agent.defaultID, info: Agent.Info.default(Agent.defaultID) },
        tools: { definitions: [READ_TOOL], execute: () => Effect.die("Compaction must not dispatch tools") },
      }
    })
    yield* bus.publish(SessionEvent.Compaction.Started, { sessionID, reason: "manual", inputID })
    expect(yield* compaction.compact({ reason: "manual", context: before, inputID })).toEqual({
      status: "completed",
    })

    // Golden provider request: the trigger is appended to the native transcript, with tools and instructions intact.
    expect(bodies).toHaveLength(1)
    expect(headers[0]?.get("x-opencode-session-id")).toBe(sessionID)
    expect(bodies[0]).toMatchObject({
      model: "gpt-5.4-mini",
      stream: true,
      store: false,
      max_output_tokens: 30_000,
      prompt_cache_key: sessionID,
      reasoning: { effort: "medium", summary: "auto" },
      include: ["reasoning.encrypted_content"],
      tools: [expect.objectContaining({ name: "read" })],
      input: [
        {
          type: "message",
          role: "developer",
          content: `${SessionSystemPrompt.make([])}\nCurrent instructions`,
        },
        { type: "message", role: "user", content: [{ type: "input_text", text: "Native golden request" }] },
        { type: "compaction_trigger" },
      ],
    })

    const active = yield* store.context(sessionID)
    expect(active).toHaveLength(1)
    const checkpoint = active[0]
    if (!checkpoint || !SessionHistory.isNativeCompaction(checkpoint))
      return yield* Effect.die("Missing native checkpoint")
    expect(checkpoint).toMatchObject({
      id: inputID,
      type: "compaction",
      status: "completed",
      reason: "manual",
      model: { id: "gpt-5.4-mini", providerID: "openai" },
      summary: "",
      tokens: { input: 20, output: 4 },
      cost: 0,
    })
    expect(checkpoint.metadata?.recent).toBeUndefined()
    const window = Schema.decodeUnknownSync(SessionHistory.NativeWindow)(checkpoint.native.messages)
    expect(window).toHaveLength(2)
    expect(window).toMatchObject([
      { role: "user", id: promptID, content: [TextPart.make("Native golden request")] },
      {
        role: "assistant",
        content: [
          {
            type: "compaction",
            provider: ProviderID.make("openai"),
            id: "cmp_golden_1",
            encrypted: "encrypted_golden_1",
          },
        ],
      },
    ])
    expect(eventsData(yield* durableEvents(sessionID))).toEqual([
      {
        type: Bus.versionedType(SessionEvent.Compaction.Started.type, 1),
        data: { sessionID, reason: "manual", inputID },
      },
      {
        type: Bus.versionedType(SessionEvent.UsageRecorded.type, 1),
        data: {
          sessionID,
          source: "compaction",
          tokens: {
            input: 20,
            output: 4,
            reasoning: 0,
            cache: { read: 0, write: 0 },
          },
          cost: 0,
        },
      },
      {
        type: Bus.versionedType(SessionEvent.Compaction.Ended.type, 1),
        data: {
          sessionID,
          reason: "manual",
          model: { id: "gpt-5.4-mini", providerID: "openai" },
          native: checkpoint.native,
          text: "",
          tokens: {
            input: 20,
            output: 4,
            reasoning: 0,
            cache: { read: 0, write: 0 },
          },
          cost: 0,
        },
      },
    ])
    expect(yield* store.get(sessionID)).toMatchObject({ tokens: { input: 20, output: 4 } })
    expect(yield* SessionHistory.load(db, sessionID, "latest")).toHaveLength(1)
  }),
)

it.effect("plugin context sees only post-compaction messages and compaction hook still creates a boundary", () =>
  Effect.gen(function* () {
    requests = []
    const sessionID = Session.ID.make("ses_golden_plugin_boundary")
    const session = yield* insertSession(sessionID)
    const earlier = textUser("Earlier plugin-visible request")
    yield* storeMessages(sessionID, [earlier])
    expect(yield* compactManually(session, [earlier])).toEqual({ status: "completed" })
    const firstBoundary = (yield* SessionStore.Service.use((store) => store.context(sessionID)))[0]
    if (!firstBoundary) return yield* Effect.die("Missing first boundary")
    requests = []

    const followUp = textUser("After boundary request")
    yield* storeMessages(sessionID, [followUp])
    const hooks = yield* PluginHooks.Service
    const contextMessages: unknown[] = []
    const compactionMessages: unknown[] = []
    yield* hooks.register("session", "context", (event) =>
      Effect.sync(() => {
        contextMessages.push(event.messages)
      }),
    )
    yield* hooks.register("session", "compaction", (event) =>
      Effect.sync(() => {
        compactionMessages.push(event.messages)
        event.result = {
          summary: "## Objective\n- plugin supplied summary",
          native: { responseId: "plugin" },
          metadata: { plugin: "golden" },
          tokens: { input: 10, output: 5, reasoning: 0, cache: { read: 0, write: 0 } },
        }
      }),
    )

    const active = yield* SessionStore.Service.use((store) => store.context(sessionID))
    const primary = yield* SessionModelRequest.Service.use((builder) =>
      builder.primary({
        ...loaded(session, active),
        agent: Agent.defaultID,
        ...SessionModelRequest.baseTranscript({
          ...loaded(session, active),
          agent: Agent.Info.default(Agent.defaultID),
        }),
      }),
    )
    expect(contextMessages).toEqual([primary.request.messages])
    expect(JSON.stringify(contextMessages)).not.toContain("Earlier plugin-visible request")
    expect(JSON.stringify(contextMessages)).toContain("After boundary request")
    expect(requests).toHaveLength(0)

    const ended = yield* Bus.Service.use((bus) =>
      bus
        .subscribe(SessionEvent.Compaction.Ended)
        .pipe(Stream.runHead, Effect.forkScoped({ startImmediately: true })),
    )
    expect(yield* compactManually(session, active)).toEqual({ status: "completed" })
    expect(requests).toHaveLength(0)
    expect(compactionMessages).toEqual([primary.request.messages])
    expect(JSON.stringify(compactionMessages)).not.toContain("Earlier plugin-visible request")

    const store = yield* SessionStore.Service
    const activeAfter = yield* store.context(sessionID)
    expect(activeAfter).toHaveLength(1)
    expect(activeAfter[0]).toMatchObject({
      type: "compaction",
      status: "completed",
      reason: "manual",
      summary: "## Objective\n- plugin supplied summary",
      native: { responseId: "plugin" },
      metadata: { plugin: "golden" },
      tokens: { input: 10, output: 5 },
    })
    const published = Option.getOrThrow(yield* Fiber.join(ended))
    expect(published).toMatchObject({
      data: {
        sessionID,
        reason: "manual",
        text: "## Objective\n- plugin supplied summary",
        native: { responseId: "plugin" },
        tokens: { input: 10, output: 5, reasoning: 0, cache: { read: 0, write: 0 } },
        cost: 0.00002,
      },
      metadata: { plugin: "golden" },
    })
    expect(
      yield* (yield* Database.Service).db
        .select({ id: SessionMessageTable.id })
        .from(SessionMessageTable)
        .where(eq(SessionMessageTable.session_id, sessionID))
        .all()
        .pipe(Effect.orDie),
    ).toHaveLength(4)
  }),
)
