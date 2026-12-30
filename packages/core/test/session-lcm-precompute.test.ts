import { describe, expect } from "bun:test"
import { asc, like, sql } from "drizzle-orm"
import { DateTime, Effect, Option, Schema, Stream } from "effect"
import { Agent } from "@opencode/core/agent"
import { Bus } from "@opencode/core/bus"
import { Database } from "@opencode/core/database/database"
import { KV } from "@opencode/core/kv"
import { KVTable } from "@opencode/core/kv/sql"
import { SessionEvent } from "@opencode/core/session/event"
import { SessionLcm } from "@opencode/core/session/lcm"
import { SessionMessage } from "@opencode/core/session/message"
import { SessionMessageTable, SessionTable } from "@opencode/core/session/sql"
import { ProjectTable } from "@opencode/core/project/sql"
import { LayerNode } from "@opencode/util/effect/layer-node"
import { AbsolutePath } from "@opencode/core/schema"
import { ConfigCompaction } from "@opencode/schema/config/compaction"
import { Model } from "@opencode/schema/model"
import { Project } from "@opencode/schema/project"
import { Provider } from "@opencode/schema/provider"
import { Session } from "@opencode/schema/session"
import { testEffect } from "./lib/effect"

const it = testEffect(LayerNode.compile(LayerNode.group([SessionLcm.node, Database.node, KV.node, Bus.node])))

const created = DateTime.makeUnsafe(1_700_000_000_000)
const model = { providerID: Provider.ID.make("test-provider"), id: Model.ID.make("test-model") }
const sessionID = Session.ID.make("ses_lcm_precompute")
const key = (name: string) => `idem-${name}`

const seedSession = () =>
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
        id: sessionID,
        project_id: Project.ID.global,
        slug: sessionID,
        directory: "/project",
        title: sessionID,
        version: "test",
      })
      .onConflictDoNothing()
      .run()
      .pipe(Effect.orDie)
  })

const seedMessages = (count: number) =>
  Effect.gen(function* () {
    yield* seedSession()
    const db = (yield* Database.Service).db
    yield* db
      .insert(SessionMessageTable)
      .values(
        Array.from({ length: count }, (_, index) => {
          const message =
            index % 2 === 0
              ? SessionMessage.User.make({
                  id: SessionMessage.ID.make(`msg_${String(index + 1).padStart(3, "0")}`),
                  type: "user",
                  text: `Question body number ${index + 1} `.repeat(12),
                  time: { created },
                })
              : SessionMessage.Assistant.make({
                  id: SessionMessage.ID.make(`msg_${String(index + 1).padStart(3, "0")}`),
                  type: "assistant",
                  agent: Agent.defaultID,
                  model,
                  content: [SessionMessage.AssistantText.make({ type: "text", text: `Answer body number ${index + 1} `.repeat(12) })],
                  time: { created },
                })
          const { id, type, ...data } = Schema.encodeSync(SessionMessage.Info)(message)
          return { id: SessionMessage.ID.make(id), session_id: sessionID, type, seq: index + 1, time_created: 0, data }
        }),
      )
      .run()
      .pipe(Effect.orDie)
  })

const configure = (settings: Partial<SessionLcm.Settings> = {}) =>
  Effect.gen(function* () {
    const lcm = yield* SessionLcm.Service
    yield* lcm.transform((editor) =>
      editor.configure({
        engine: "lcm",
        chunkTokens: 300,
        summaryTokens: 100,
        condenseFanIn: 4,
        ...settings,
      }),
    )
    return lcm
  })

const usage = (input: number) => ({ input, cacheRead: 0, cacheWrite: 0, output: 10, reasoning: 0 })
const okSummary = (): SessionLcm.SummaryOutcome => ({
  ok: true,
  text: "Summary of the chunk",
  usage: usage(100),
})

const readLedger = () =>
  Effect.gen(function* () {
    const db = (yield* Database.Service).db
    return yield* db
      .select({ key: KVTable.key, value: sql<string>`${KVTable.value}` })
      .from(KVTable)
      .where(like(KVTable.key, `${SessionLcm.lcmPrecomputeKey(sessionID, "")}%`))
      .orderBy(asc(KVTable.key))
      .all()
      .pipe(Effect.orDie)
  })

const captureCompactionEvents = () =>
  Effect.gen(function* () {
    const bus = yield* Bus.Service
    const events: Array<{ type: string; data: Record<string, unknown>; metadata?: Record<string, unknown> }> = []
    yield* bus
      .subscribe([SessionEvent.Compaction.Started, SessionEvent.Compaction.Ended, SessionEvent.Compaction.Failed])
      .pipe(
        Stream.runForEach((event) =>
          Effect.sync(() =>
            events.push({ type: event.type, data: event.data as Record<string, unknown>, metadata: event.metadata }),
          ),
        ),
        Effect.forkScoped,
      )
    yield* Effect.yieldNow
    return events
  })

const assertNoContent = (
  events: ReadonlyArray<{ data: Record<string, unknown>; metadata?: Record<string, unknown> }>,
) => {
  for (const event of events) {
    for (const bag of [event.data, event.metadata]) {
      if (!bag) continue
      expect(bag.summary).toBeUndefined()
      expect(bag.messages).toBeUndefined()
      expect(bag.idempotencyKey).toBeUndefined()
      if (typeof bag.text === "string") expect(bag.text).not.toContain("Question body")
    }
  }
}

describe("LCM precompute double-billing gate (Q18)", () => {
  it.effect("flag compaction.lcm.precompute is optional boolean defaulting to false", () =>
    Effect.gen(function* () {
      expect(SessionLcm.DEFAULT_SETTINGS.precompute).toBe(false)
      const resolved = SessionLcm.resolveConfig(SessionLcm.DEFAULT_SETTINGS, undefined, undefined)
      expect(resolved.ok && resolved.config.precompute).toBe(false)
      expect(Option.isSome(Schema.decodeUnknownOption(ConfigCompaction.Lcm)({ precompute: true }))).toBe(true)
      expect(Option.isSome(Schema.decodeUnknownOption(ConfigCompaction.Lcm)({ precompute: false }))).toBe(true)
      expect(Option.isNone(Schema.decodeUnknownOption(ConfigCompaction.Lcm)({ precompute: "yes" }))).toBe(true)
      const lcm = yield* configure()
      const disabled = yield* lcm.precompute({
        sessionID,
        idempotencyKey: key("disabled"),
        reason: "auto",
        keepTokens: 100,
        summarize: () => Effect.die("summarize must not run when precompute is disabled"),
      })
      expect(disabled.status).toBe("skipped")
    }),
  )

  it.effect("parallel precompute with the same idempotencyKey bills exactly one summary call", () =>
    Effect.gen(function* () {
      yield* seedMessages(24)
      const lcm = yield* configure({ precompute: true })
      const events = yield* captureCompactionEvents()
      let billed = 0
      const summarize: SessionLcm.SummaryCall = () =>
        Effect.sync(() => {
          billed++
          return okSummary()
        })
      const input: SessionLcm.PrecomputeInput = {
        sessionID,
        idempotencyKey: key("parallel"),
        reason: "auto",
        keepTokens: 100,
        summarize,
        maxOutputTokens: 100,
      }
      const results = yield* Effect.all([lcm.precompute(input), lcm.precompute(input)], { concurrency: 2 })
      const statuses = results.map((result) => result.status).sort()
      expect(statuses).toEqual(["completed", "deferred"])
      const completed = results.find((result) => result.status === "completed")!
      expect(billed).toBe(completed.attempts)
      expect(billed).toBeGreaterThan(0)
      const deferred = results.find((result) => result.status === "deferred")!
      expect(deferred.billedTokensSpent).toBe(0)
      expect(deferred.attempts).toBe(0)
      const ledger = yield* readLedger()
      expect(ledger.length).toBe(1)
      const record = JSON.parse(ledger[0]!.value) as { attempts: number; billedTokensSpent: number; status: string }
      expect(record.attempts).toBe(billed)
      expect(record.billedTokensSpent).toBe(completed.billedTokensSpent)
      expect(record.billedTokensSpent).toBe(billed * 110)
      expect(record.status).toBe("completed")
      // A repeat with the same key never starts another billed compaction.
      const repeat = yield* lcm.precompute(input)
      expect(repeat.status).toBe("deferred")
      expect(billed).toBe(completed.attempts)
      expect((yield* readLedger()).length).toBe(1)
      // No message text, summary or digest in the metadata-only precompute result.
      expect(Object.keys(completed)).toEqual([
        "status",
        "idempotencyKey",
        "billedTokensSpent",
        "attempts",
        ...(completed.reason === undefined ? [] : ["reason"]),
      ])
      const metrics = yield* lcm.lastCompactionMetrics(sessionID)
      expect(metrics?.attempts).toBe(completed.attempts)
      expect(metrics?.billedTokensSpent).toBe(completed.billedTokensSpent)
      assertNoContent(events)
    }),
  )

  it.effect("retry after a paid failure does not duplicate the already-paid attempt", () =>
    Effect.gen(function* () {
      yield* seedMessages(24)
      const lcm = yield* configure({ precompute: true, maxBilledTokens: 175_000 })
      const events = yield* captureCompactionEvents()
      let billed = 0
      const summarize: SessionLcm.SummaryCall = () =>
        Effect.sync(() => {
          billed++
          return { ok: true as const, text: "Summary of the chunk", usage: usage(100_000) }
        })
      const input: SessionLcm.PrecomputeInput = {
        sessionID,
        idempotencyKey: key("retry"),
        reason: "auto",
        keepTokens: 100,
        summarize,
        maxOutputTokens: 100,
      }
      const first = yield* lcm.precompute(input)
      expect(first.status).toBe("failed")
      expect(first.reason).toBe("budget-exceeded")
      expect(first.billedTokensSpent).toBeGreaterThan(0)
      const retry = yield* lcm.precompute(input)
      expect(retry.status).toBe("deferred")
      expect(billed).toBe(first.attempts)
      expect(first.billedTokensSpent).toBe(billed * 100_010)
      const ledger = yield* readLedger()
      expect(ledger.length).toBe(1)
      const record = JSON.parse(ledger[0]!.value) as { attempts: number; billedTokensSpent: number; status: string }
      expect(record.attempts).toBe(first.attempts)
      expect(record.billedTokensSpent).toBe(first.billedTokensSpent)
      expect(record.status).toBe("failed")
      assertNoContent(events)
    }),
  )

  it.effect("default A behavior is preserved: cap stops compaction without native fallback or background retry", () =>
    Effect.gen(function* () {
      yield* seedMessages(24)
      const lcm = yield* configure({ precompute: false, maxBilledTokens: 175_000 })
      const events = yield* captureCompactionEvents()
      let billed = 0
      const summarize: SessionLcm.SummaryCall = () =>
        Effect.sync(() => {
          billed++
          return { ok: true as const, text: "Summary of the chunk", usage: usage(500_000) }
        })
      const result = yield* lcm.compact({
        sessionID,
        reason: "auto",
        keepTokens: 100,
        summarize,
        maxOutputTokens: 100,
      })
      expect(result.status).toBe("failed")
      expect(result.reason).toBe("budget-exceeded")
      expect(billed).toBe(1)
      expect((yield* readLedger()).length).toBe(0)
      assertNoContent(events)
    }),
  )
})
