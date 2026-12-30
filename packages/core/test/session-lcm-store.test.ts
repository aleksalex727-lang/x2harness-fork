import { describe, expect } from "bun:test"
import { sql } from "drizzle-orm"
import { Clock, DateTime, Deferred, Effect, Fiber, Logger, Schema } from "effect"
import { TestClock } from "effect/testing"
import { Agent } from "@opencode/core/agent"
import { Database } from "@opencode/core/database/database"
import { KV } from "@opencode/core/kv"
import { KVTable } from "@opencode/core/kv/sql"
import { SessionLcm } from "@opencode/core/session/lcm"
import { SessionMessage } from "@opencode/core/session/message"
import { SessionRecentText } from "@opencode/core/session/recent-text"
import { Token } from "@opencode/core/util/token"
import { LayerNode } from "@opencode/util/effect/layer-node"
import { Model } from "@opencode/schema/model"
import { Provider } from "@opencode/schema/provider"
import { Session } from "@opencode/schema/session"
import { SessionLcmState } from "@opencode/schema/session-lcm"
import { testEffect } from "./lib/effect"

const it = testEffect(LayerNode.compile(LayerNode.group([SessionLcm.node, Database.node, KV.node])))

const created = DateTime.makeUnsafe(1_700_000_000_000)
const model = { providerID: Provider.ID.make("test-provider"), id: Model.ID.make("test-model") }
const sessionID = (name: string) => Session.ID.make(`ses_lcm_${name}`)
const messageID = (i: number) => SessionMessage.ID.make(`msg_${String(i).padStart(3, "0")}`)
const user = (i: number, text: string): SessionMessage.User =>
  SessionMessage.User.make({ id: messageID(i), type: "user", text, time: { created } })
const assistant = (i: number, text: string): SessionMessage.Assistant =>
  SessionMessage.Assistant.make({
    id: messageID(i),
    type: "assistant",
    agent: Agent.defaultID,
    model,
    content: [SessionMessage.AssistantText.make({ type: "text", text })],
    time: { created },
  })

const messages = (count: number): SessionMessage.Info[] =>
  Array.from({ length: count }, (_, index) =>
    index % 2 === 0 ? user(index + 1, `Question body number ${index + 1}`) : assistant(index + 1, `Answer body number ${index + 1}`),
  )

const leaf = (messageIds: string[], partial: Partial<SessionLcmState.Node> = {}): SessionLcmState.Node => ({
  kind: "leaf",
  messageIds,
  childIds: [],
  summary: `Summary for ${messageIds.join(",")}`,
  tokens: 10,
  level: 1,
  degraded: false,
  createdAt: 1_700_000_000_000,
  ...partial,
})

const putRaw = (key: string, raw: string) =>
  Effect.gen(function* () {
    const db = (yield* Database.Service).db
    yield* db
      .run(
        sql`INSERT INTO kv (key, value, time_created, time_updated) VALUES (${key}, ${raw}, 0, 0)
            ON CONFLICT(key) DO UPDATE SET value = excluded.value`,
      )
      .pipe(Effect.orDie)
  })

const captureLogs = <A, E, R>(effect: Effect.Effect<A, E, R>) =>
  Effect.gen(function* () {
    const entries: string[] = []
    const logger = Logger.make<unknown, void>(({ message }) => {
      entries.push(
        Array.isArray(message)
          ? message
              .map((part: unknown) => (typeof part === "object" && part !== null ? JSON.stringify(part) : String(part)))
              .join(" ")
          : String(message),
      )
    })
    const result = yield* effect.pipe(Effect.provide(Logger.layer([logger])))
    return { result, entries }
  })

describe("SessionLcm store, CAS, control and service", () => {
  it.effect("roundtrips document and control under their exact keys", () =>
    Effect.gen(function* () {
      const sid = sessionID("roundtrip")
      expect(SessionLcm.lcmDocumentKey(sid)).toBe(`session:lcm:${sid}`)
      expect(SessionLcm.lcmControlKey(sid)).toBe(`session:lcm:${sid}:control`)
      const control: SessionLcmState.Control = {
        version: 1,
        mode: "active",
        maxNodeId: 3,
        degradedAckSeq: 1,
        shadowTokensUsed: 42,
      }
      yield* SessionLcm.writeControl(sid, control)
      expect(yield* SessionLcm.readControl(sid)).toEqual(control)

      const initial = SessionLcm.emptyDocument()
      const inserted = yield* SessionLcm.compareAndSetDocument(sid, undefined, initial)
      expect(inserted).toEqual({ ok: true, doc: { ...initial, rev: 1 } })
      if (!inserted.ok) return
      const applied = SessionLcm.applyLeafNodes(
        inserted.doc,
        [leaf([messageID(1), messageID(2)]), leaf([messageID(3)])],
        control,
      )
      const saved = yield* SessionLcm.compareAndSetDocument(sid, inserted.doc.rev, applied.doc)
      expect(saved.ok).toBe(true)
      if (!saved.ok) return
      expect(saved.doc.rev).toBe(2)
      expect(yield* SessionLcm.readDocument(sid)).toEqual({ doc: saved.doc })
      expect(yield* SessionLcm.readControl(sid)).toEqual(control)
    }),
  )

  it.effect("CAS bumps rev and rejects a stale writer without losing or duplicating nodes", () =>
    Effect.gen(function* () {
      const sid = sessionID("cas")
      const first = yield* SessionLcm.compareAndSetDocument(sid, undefined, SessionLcm.emptyDocument())
      expect(first.ok).toBe(true)
      if (!first.ok) return

      const writerA = SessionLcm.applyLeafNodes(first.doc, [leaf([messageID(1)])], SessionLcm.emptyControl())
      const writerB = SessionLcm.applyLeafNodes(first.doc, [leaf([messageID(2)])], SessionLcm.emptyControl())
      const a = yield* SessionLcm.compareAndSetDocument(sid, first.doc.rev, writerA.doc)
      expect(a).toEqual({ ok: true, doc: { ...writerA.doc, rev: 2 } })
      if (!a.ok) return
      const b = yield* SessionLcm.compareAndSetDocument(sid, first.doc.rev, writerB.doc)
      expect(b).toEqual({ ok: false, conflict: true })

      const reread = yield* SessionLcm.readDocument(sid)
      expect(reread.doc).toEqual(a.doc)
      const retry = SessionLcm.applyLeafNodes(reread.doc, [leaf([messageID(2)])], SessionLcm.emptyControl())
      const saved = yield* SessionLcm.compareAndSetDocument(sid, reread.doc.rev, retry.doc)
      expect(saved.ok).toBe(true)
      if (!saved.ok) return
      expect(saved.doc.rev).toBe(3)
      expect(saved.doc.nextId).toBe(3)
      expect(Object.keys(saved.doc.nodes)).toEqual(["s1", "s2"])
      expect(saved.doc.roots).toEqual(["s1", "s2"])
      expect(SessionLcm.validateDocument(saved.doc).ok).toBe(true)
      expect(yield* SessionLcm.compareAndSetDocument(sid, undefined, SessionLcm.emptyDocument())).toEqual({
        ok: false,
        conflict: true,
      })
    }),
  )

  it.effect("applyLeafNodes assigns ascending ids and keeps roots in chronological order", () =>
    Effect.gen(function* () {
      const sid = sessionID("leaves")
      let state = yield* SessionLcm.compareAndSetDocument(sid, undefined, SessionLcm.emptyDocument())
      expect(state.ok).toBe(true)
      if (!state.ok) return
      let control = SessionLcm.emptyControl()
      let doc = state.doc

      for (const batch of [
        [leaf([messageID(1)]), leaf([messageID(2)])],
        [leaf([messageID(3)], { degraded: true, level: 3 })],
      ]) {
        const applied = SessionLcm.applyLeafNodes(doc, batch, control)
        doc = applied.doc
        control = applied.control
        const saved = yield* SessionLcm.compareAndSetDocument(sid, doc.rev, doc)
        expect(saved.ok).toBe(true)
        if (!saved.ok) return
        doc = saved.doc
        expect(SessionLcm.validateDocument(doc).ok).toBe(true)
      }
      expect(Object.keys(doc.nodes)).toEqual(["s1", "s2", "s3"])
      expect(doc.roots).toEqual(["s1", "s2", "s3"])
      expect(doc.nextId).toBe(4)
      expect(control.maxNodeId).toBe(3)
      expect(yield* SessionLcm.readControl(sid)).toEqual({ version: 1, maxNodeId: 3 })
    }),
  )

  it.effect("corrupted JSON and invalid invariants warn without content and recover maxNodeId", () =>
    Effect.gen(function* () {
      const sid = sessionID("corrupted")
      const control: SessionLcmState.Control = { version: 1, mode: "active", maxNodeId: 7 }
      yield* SessionLcm.writeControl(sid, control)

      const secret = "TOP_SECRET_MESSAGE_BODY_DO_NOT_LOG"
      const { result: brokenJson, entries: jsonLogs } = yield* captureLogs(
        SessionLcm.readDocument(sid).pipe(
          Effect.andThen(() => putRaw(SessionLcm.lcmDocumentKey(sid), `{${secret}`)),
          Effect.andThen(SessionLcm.readDocument(sid)),
        ),
      )
      expect(brokenJson).toEqual({ doc: SessionLcm.emptyDocument(8), corrupted: "kv-invalid" })
      expect(jsonLogs.some((line) => line.includes("kv-invalid"))).toBe(true)
      expect(jsonLogs.some((line) => line.includes("TOP_SECRET"))).toBe(false)

      const { result: brokenSchema, entries: schemaLogs } = yield* captureLogs(
        putRaw(SessionLcm.lcmDocumentKey(sid), JSON.stringify({ version: 99, rev: 1, nextId: 2 })).pipe(
          Effect.andThen(SessionLcm.readDocument(sid)),
        ),
      )
      expect(brokenSchema).toEqual({ doc: SessionLcm.emptyDocument(8), corrupted: "schema-invalid" })
      expect(schemaLogs.some((line) => line.includes("schema-invalid"))).toBe(true)

      const badNode = leaf([messageID(1)])
      const badDoc = {
        version: 1,
        rev: 1,
        nextId: 11,
        nodes: {
          s9: badNode,
          s10: { ...badNode, kind: "condensed", childIds: ["s9"], messageIds: [messageID(1)] },
        },
        roots: ["s10"],
      }
      const { result: badInvariant, entries: invariantLogs } = yield* captureLogs(
        putRaw(SessionLcm.lcmDocumentKey(sid), JSON.stringify(badDoc)).pipe(
          Effect.andThen(SessionLcm.readDocument(sid)),
        ),
      )
      expect(badInvariant.corrupted).toBe("invariant-invalid")
      expect(badInvariant.doc).toEqual(SessionLcm.emptyDocument(11))
      expect(invariantLogs.some((line) => line.includes("invariant-invalid"))).toBe(true)
      expect(invariantLogs.some((line) => line.includes("TOP_SECRET"))).toBe(false)
      expect(yield* SessionLcm.readControl(sid)).toEqual({ version: 1, mode: "active", maxNodeId: 10 })
    }),
  )

  it.effect("reset removes DAG, sets manual mode, clears counters and keeps maxNodeId", () =>
    Effect.gen(function* () {
      const sid = sessionID("reset")
      yield* SessionLcm.writeControl(sid, {
        version: 1,
        mode: "active",
        maxNodeId: 5,
        degradedAckSeq: 2,
        shadowTokensUsed: 120,
      })
      const doc = {
        ...SessionLcm.emptyDocument(6),
        nodes: { s5: leaf([messageID(1)]) },
        roots: ["s5"],
      }
      const saved = yield* SessionLcm.compareAndSetDocument(sid, undefined, doc)
      expect(saved.ok).toBe(true)

      const lcm = yield* SessionLcm.Service
      yield* lcm.reset(sid)

      const db = (yield* Database.Service).db
      expect(
        yield* db
          .select({ key: sql<string>`key` })
          .from(KVTable)
          .where(sql`key = ${SessionLcm.lcmDocumentKey(sid)}`)
          .get()
          .pipe(Effect.orDie),
      ).toBeUndefined()
      expect(yield* SessionLcm.readControl(sid)).toEqual({ version: 1, mode: "manual", maxNodeId: 5 })
      expect(yield* SessionLcm.readDocument(sid)).toEqual({ doc: SessionLcm.emptyDocument(6) })
      const status = yield* lcm.status(sid, messages(4))
      expect(status.roots).toEqual([])
      expect(status.nodes).toEqual([])
      expect(status.tokensEstimated).toBe(0)
    }),
  )

  it.effect("reset preserves document maxNodeId when control is corrupted", () =>
    Effect.gen(function* () {
      const sid = sessionID("reset-corrupt-control")
      const doc = {
        ...SessionLcm.emptyDocument(8),
        nodes: { s3: leaf([messageID(1)]), s7: leaf([messageID(2)]) },
        roots: ["s3", "s7"],
      }
      const saved = yield* SessionLcm.compareAndSetDocument(sid, undefined, doc)
      expect(saved.ok).toBe(true)
      yield* putRaw(SessionLcm.lcmControlKey(sid), "{corrupted-control")

      const lcm = yield* SessionLcm.Service
      yield* lcm.reset(sid)

      expect(yield* SessionLcm.readControl(sid)).toEqual({ version: 1, mode: "manual", maxNodeId: 7 })
      const afterReset = yield* SessionLcm.readDocument(sid)
      expect(afterReset).toEqual({ doc: SessionLcm.emptyDocument(8) })
      const applied = SessionLcm.applyLeafNodes(afterReset.doc, [leaf([messageID(3)])], yield* SessionLcm.readControl(sid))
      expect(Object.keys(applied.doc.nodes)).toEqual(["s8"])
      expect(applied.doc.roots).toEqual(["s8"])
      expect(applied.control.maxNodeId).toBe(8)
    }),
  )

  it.effect("render uses stored roots on unchanged history and stays read-only on changed or shortened history", () =>
    Effect.gen(function* () {
      const sid = sessionID("reconcile")
      const original = messages(6)
      const applied = SessionLcm.applyLeafNodes(
        SessionLcm.emptyDocument(),
        [leaf(original.slice(0, 2).map((m) => m.id)), leaf(original.slice(2, 4).map((m) => m.id))],
        SessionLcm.emptyControl(),
      )
      const saved = yield* SessionLcm.compareAndSetDocument(sid, undefined, applied.doc)
      expect(saved.ok).toBe(true)
      if (!saved.ok) return
      yield* SessionLcm.writeControl(sid, { version: 1, mode: "active", maxNodeId: 2 })
      const lcm = yield* SessionLcm.Service

      const unchanged = yield* lcm.render(sid, original, 2)
      expect(unchanged.rootIds).toEqual(["s1", "s2"])
      expect(unchanged.block.startsWith("LCM context (lossless)\nTools: lcm_describe/lcm_grep/lcm_expand\n[s1 ")).toBe(true)
      expect(unchanged.messages[0].id).toBe(SessionMessage.ID.make("msg_lcm_context"))
      expect((yield* SessionLcm.readDocument(sid)).doc).toEqual(saved.doc)

      const shortened = original.slice(4)
      const partial = yield* lcm.render(sid, shortened, 2)
      expect(partial.rootIds).toEqual([])
      expect(partial.block).toBe("")
      expect(partial.messages).toEqual(shortened)
      expect((yield* SessionLcm.readDocument(sid)).doc).toEqual(saved.doc)

      const changed = [
        original[0],
        user(99, "Replaced second message"),
        ...original.slice(2),
      ]
      const reconciled = yield* lcm.render(sid, changed, 2)
      expect(reconciled.rootIds).toEqual([])
      expect(reconciled.block).toBe("")
      expect(reconciled.messages).toEqual(changed)
      expect((yield* SessionLcm.readDocument(sid)).doc).toEqual(saved.doc)
    }),
  )

  it.effect("runExclusive serializes one session and runs different sessions concurrently", () =>
    Effect.gen(function* () {
      const sid = sessionID("single-flight")
      const other = sessionID("other-session")
      const gateA = yield* Deferred.make<void>()
      const gateC = yield* Deferred.make<void>()
      const trace: string[] = []
      const lcm = yield* SessionLcm.Service

      const a = yield* Effect.forkScoped(
        lcm.runExclusive(
          sid,
          Effect.gen(function* () {
            trace.push("A-start")
            yield* Deferred.await(gateA)
            yield* SessionLcm.writeControl(sid, { version: 1, maxNodeId: 4 })
            trace.push("A-end")
          }),
        ),
      )
      const b = yield* Effect.forkScoped(
        lcm.runExclusive(
          sid,
          Effect.gen(function* () {
            trace.push("B")
            expect(yield* SessionLcm.readControl(sid)).toEqual({ version: 1, maxNodeId: 4 })
          }),
        ),
      )
      const c = yield* Effect.forkScoped(
        lcm.runExclusive(
          other,
          Effect.gen(function* () {
            trace.push("C-start")
            yield* Deferred.await(gateC)
            trace.push("C-end")
          }),
        ),
      )
      yield* Deferred.succeed(gateC, undefined)
      yield* Fiber.join(c)
      expect(trace).toEqual(["A-start", "C-start", "C-end"])
      yield* Deferred.succeed(gateA, undefined)
      yield* Fiber.join(a)
      yield* Fiber.join(b)
      expect(trace).toEqual(["A-start", "C-start", "C-end", "A-end", "B"])
    }),
  )

  it.effect("status exposes node views with ids, degraded decision, tokens and metrics", () =>
    Effect.gen(function* () {
      const sid = sessionID("status")
      const original = messages(6)
      const applied = SessionLcm.applyLeafNodes(
        SessionLcm.emptyDocument(),
        [
          leaf(original.slice(0, 2).map((m) => m.id), { degraded: true, level: 3 }),
          leaf(original.slice(2, 4).map((m) => m.id)),
        ],
        SessionLcm.emptyControl(),
      )
      const saved = yield* SessionLcm.compareAndSetDocument(sid, undefined, applied.doc)
      expect(saved.ok).toBe(true)
      yield* SessionLcm.writeControl(sid, { version: 1, mode: "active", maxNodeId: 2, shadowTokensUsed: 77 })
      const lcm = yield* SessionLcm.Service

      const status = yield* lcm.status(sid, original, 2)
      expect(Schema.decodeUnknownSync(SessionLcmState.Status)(status)).toEqual(status)
      expect(status.engine).toBe("lcm")
      expect(status.configuredEngine).toBe("native")
      expect(status.roots.map((node) => node.id)).toEqual(["s1", "s2"])
      expect(status.nodes.map((node) => node.id)).toEqual(["s1", "s2"])
      expect(status.nodes[0].degraded).toBe(true)
      expect(status.degraded.total).toBe(1)
      expect(status.degraded.window).toBe(2)
      expect(status.degraded.share).toBe(0.5)
      expect(status.degraded.stop).toBe(false)
      expect(status.metrics.shadowTokensUsed).toBe(77)
      expect(status.metrics.degradedCount).toBe(1)
      expect(status.tokensEstimated).toBeGreaterThan(0)
      const rendered = yield* lcm.render(sid, original, 2)
      expect(status.tokensEstimated).toBe(
        Token.estimate([rendered.block, ...rendered.messages.slice(1).map(SessionRecentText.messageToText)].join("\n")),
      )
    }),
  )

  it.effect("throttles rebuild after corruption within 60s and recovers after cooldown", () =>
    Effect.gen(function* () {
      const sid = sessionID("cooldown")
      const corrupted = "{not-json"
      yield* SessionLcm.writeControl(sid, { version: 1, mode: "active", maxNodeId: 0 })
      const lcm = yield* SessionLcm.Service

      const { result: first, entries: firstLogs } = yield* captureLogs(
        putRaw(SessionLcm.lcmDocumentKey(sid), corrupted).pipe(
          Effect.andThen(lcm.status(sid, messages(4), 2)),
        ),
      )
      expect(first.degraded.stop).toBe(true)
      expect(first.roots).toEqual([])
      expect(firstLogs.some((line) => line.includes("corrupted"))).toBe(true)
      expect(firstLogs.some((line) => line.includes("not-json"))).toBe(false)

      const before = yield* Clock.currentTimeMillis
      const { result: second, entries: secondLogs } = yield* captureLogs(lcm.status(sid, messages(4), 2))
      expect(second.degraded.stop).toBe(true)
      expect(secondLogs.some((line) => line.startsWith("LCM rebuild throttled"))).toBe(true)
      expect(secondLogs.some((line) => line.includes("not-json"))).toBe(false)
      const rendered = yield* lcm.render(sid, messages(4), 2)
      expect(rendered.block).toBe("")

      yield* TestClock.adjust(60_001)
      expect((yield* Clock.currentTimeMillis) - before).toBeGreaterThanOrEqual(60_000)
      const { entries: afterCooldown } = yield* captureLogs(lcm.status(sid, messages(4), 2))
      expect(afterCooldown.some((line) => line.includes("corrupted"))).toBe(true)
      expect(afterCooldown.some((line) => line.startsWith("LCM rebuild throttled"))).toBe(false)

      const applied = SessionLcm.applyLeafNodes(
        SessionLcm.emptyDocument(),
        [leaf([messageID(1), messageID(2)])],
        SessionLcm.emptyControl(),
      )
      yield* putRaw(SessionLcm.lcmDocumentKey(sid), JSON.stringify(SessionLcm.emptyDocument()))
      expect((yield* SessionLcm.compareAndSetDocument(sid, 0, applied.doc)).ok).toBe(true)
      const healed = yield* lcm.status(sid, messages(6), 2)
      expect(healed.roots.map((node) => node.id)).toEqual(["s1"])
      expect(healed.degraded.stop).toBe(false)
    }),
  )

  it.effect("document covering all displayed messages renders the block with an empty tail", () =>
    Effect.gen(function* () {
      const sid = sessionID("tail-coverage")
      const original = messages(4)
      const applied = SessionLcm.applyLeafNodes(
        SessionLcm.emptyDocument(),
        [leaf(original.map((m) => m.id))],
        SessionLcm.emptyControl(),
      )
      expect((yield* SessionLcm.compareAndSetDocument(sid, undefined, applied.doc)).ok).toBe(true)
      yield* SessionLcm.writeControl(sid, { version: 1, mode: "active", maxNodeId: 1 })
      const lcm = yield* SessionLcm.Service
      const rendered = yield* lcm.render(sid, original, 2)
      expect(rendered.rootIds).toEqual(["s1"])
      expect(rendered.block).toContain("LCM context (lossless)")
      expect(rendered.messages).toHaveLength(1)
      expect(SessionLcm.renderContext(original, applied.doc, 2)).toEqual(rendered)
    }),
  )

  it.effect("resolve reads per-session control.mode and passes it to resolveConfig", () =>
    Effect.gen(function* () {
      const sid = sessionID("mode")
      yield* SessionLcm.writeControl(sid, { version: 1, mode: "active", maxNodeId: 0 })
      const lcm = yield* SessionLcm.Service
      expect(yield* lcm.resolve(sid)).toMatchObject({ ok: true, engine: "lcm", manualOnly: false })
      expect(yield* lcm.resolve()).toMatchObject({ ok: true, engine: "native" })
      yield* SessionLcm.writeControl(sid, { version: 1, mode: "native", maxNodeId: 0 })
      expect(yield* lcm.resolve(sid)).toMatchObject({ ok: true, engine: "native" })
      yield* SessionLcm.writeControl(sid, { version: 1, mode: "manual", maxNodeId: 0 })
      expect(yield* lcm.resolve(sid)).toMatchObject({ ok: true, engine: "lcm", manualOnly: true })
    }),
  )

  it.effect("P2.1: legacy document without failure field decodes without migration", () =>
    Effect.gen(function* () {
      const sid = sessionID("legacy-failure")
      const legacy = {
        version: 1,
        rev: 1,
        nextId: 2,
        roots: ["s1"],
        nodes: {
          s1: {
            kind: "leaf",
            messageIds: [messageID(1)],
            childIds: [],
            summary: "Legacy degraded summary",
            tokens: 3,
            level: 3,
            degraded: true,
            createdAt: 1_700_000_000_000,
          },
        },
      }
      yield* putRaw(SessionLcm.lcmDocumentKey(sid), JSON.stringify(legacy))
      const read = yield* SessionLcm.readDocument(sid)
      expect(read.corrupted).toBeUndefined()
      expect(read.doc.nodes["s1"]!.failure).toBeUndefined()
      expect(SessionLcm.validateDocument(read.doc).ok).toBe(true)
      const lcm = yield* SessionLcm.Service
      const status = yield* lcm.status(sid, messages(1), 2)
      expect(status.nodes[0]!.failure).toBeUndefined()
      expect(status.metrics.failureReasons).toEqual({
        timeout: 0,
        empty: 0,
        invalid: 0,
        template: 0,
        "model-error": 0,
        "budget-time": 0,
      })
    }),
  )
})
