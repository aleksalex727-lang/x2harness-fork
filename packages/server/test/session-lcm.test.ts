import { expect } from "bun:test"
import { Context, DateTime, Effect, Schema, Scope } from "effect"
import { Database } from "@opencode/core/database/database"
import { Instance } from "@opencode/core/instance/service"
import { KVTable } from "@opencode/core/kv/sql"
import { SessionCompaction } from "@opencode/core/session/compaction"
import { SessionContextUsage } from "@opencode/core/session/context-usage"
import { SessionLcm } from "@opencode/core/session/lcm"
import { SessionRecentText } from "@opencode/core/session/recent-text"
import { SessionMessageTable } from "@opencode/core/session/sql"
import { Token } from "@opencode/core/util/token"
import { Session } from "@opencode/schema/session"
import { SessionMessage } from "@opencode/schema/session-message"
import { SessionLcmState } from "@opencode/schema/session-lcm"
import { it } from "../../core/test/lib/effect"
import { ServerFetch } from "../src/fetch"

const StatusResponse = Schema.Struct({ data: SessionLcmState.Status })
const created = DateTime.makeUnsafe(1_700_000_000_000)
const encodeMessage = Schema.encodeSync(SessionMessage.Info)

const userMessage = (n: number, tokens = 10): SessionMessage.User =>
  SessionMessage.User.make({
    id: SessionMessage.ID.make(`msg_lcm_${String(n).padStart(3, "0")}`),
    type: "user",
    text: `LCM history message ${n}: ${"a".repeat(tokens * 4)}`,
    time: { created },
  })

const setup = () =>
  Effect.gen(function* () {
    const { handler, context } = yield* ServerFetch.makeWithContext({
      app: { version: "test" },
      database: { path: ":memory:" },
      fs: { filewatcher: false },
      models: { fetch: false },
    })
    const database = Context.get(context, Database.Service)
    const request = (method: string, path: string) =>
      Effect.promise(() => handler(new Request(`http://opencode.local${path}`, { method })))
    const createSessionWithInfo = (title: string) =>
      Effect.promise(async () => {
        const response = await handler(
          new Request("http://opencode.local/api/session", {
            method: "POST",
            headers: { "content-type": "application/json" },
            body: JSON.stringify({ title }),
          }),
        )
        expect(response.status).toBe(200)
        const body = Schema.decodeUnknownSync(Schema.Struct({ data: Session.Info }))(await response.json())
        return body.data
      })
    const createSession = (title: string) => Effect.map(createSessionWithInfo(title), (info) => info.id)
    return { handler, context, database, request, createSession, createSessionWithInfo }
  })

const addMessages = (database: Database.Interface, sessionID: Session.ID, messages: SessionMessage.Info[]) =>
  Effect.forEach(messages, (message, index) => {
    const { id: _, type, ...data } = encodeMessage(message)
    return database.db
      .insert(SessionMessageTable)
      .values({ id: message.id, session_id: sessionID, type, seq: index + 1, time_created: 1_700_000_000_000, data })
      .run()
      .pipe(Effect.orDie)
  })

const leaf = (messageIds: string[], degraded: boolean): SessionLcmState.Node => ({
  kind: "leaf",
  messageIds,
  childIds: [],
  summary: "Summary of LCM leaf",
  tokens: 20,
  level: 1,
  degraded,
  createdAt: 1_700_000_000_000,
})

const provideDatabase = <A, E>(effect: Effect.Effect<A, E, Database.Service>, database: Database.Interface) =>
  effect.pipe(Effect.provideService(Database.Service, database))

it.live("GET returns empty default status (lcm) and isolates nodes by session", () =>
  Effect.gen(function* () {
    const { database, request, createSession } = yield* setup()
    const owner = yield* createSession("owner")
    const foreign = yield* createSession("foreign")
    const messages = [userMessage(1), userMessage(2)]
    yield* addMessages(database, owner, messages)
    const doc = {
      ...SessionLcm.emptyDocument(4),
      nodes: { s1: leaf([messages[0]!.id], false), s3: leaf([messages[1]!.id], false) },
      roots: ["s1", "s3"],
    }
    expect((yield* provideDatabase(SessionLcm.compareAndSetDocument(owner, undefined, doc), database)).ok).toBe(true)
    yield* provideDatabase(SessionLcm.writeControl(owner, { version: 1, mode: "active", maxNodeId: 3 }), database)

    const response = yield* request("GET", `/api/session/${foreign}/lcm`)
    expect(response.status).toBe(200)
    const status = Schema.decodeUnknownSync(StatusResponse)(yield* Effect.promise(() => response.json())).data
    expect(status.engine).toBe("lcm")
    expect(status.manualOnly).toBe(false)
    expect(status.roots).toEqual([])
    expect(status.nodes).toEqual([])
    expect(status.tokensEstimated).toBe(0)
  }).pipe(Effect.scoped),
)

it.live("GET returns stored roots, nodes, estimated tokens and degraded metrics", () =>
  Effect.gen(function* () {
    const { database, request, createSession } = yield* setup()
    const sessionID = yield* createSession("with-nodes")
    const messages = [userMessage(1, 6_000), userMessage(2, 6_000), userMessage(3, 8_000), userMessage(4, 8_000)]
    yield* addMessages(database, sessionID, messages)
    const doc = {
      ...SessionLcm.emptyDocument(2),
      nodes: {
        s1: leaf(
          messages.slice(0, 2).map((message) => message.id),
          true,
        ),
      },
      roots: ["s1"],
    }
    expect((yield* provideDatabase(SessionLcm.compareAndSetDocument(sessionID, undefined, doc), database)).ok).toBe(
      true,
    )
    yield* provideDatabase(SessionLcm.writeControl(sessionID, { version: 1, mode: "active", maxNodeId: 1 }), database)

    const response = yield* request("GET", `/api/session/${sessionID}/lcm`)
    expect(response.status).toBe(200)
    const status = Schema.decodeUnknownSync(StatusResponse)(yield* Effect.promise(() => response.json())).data
    expect(status.engine).toBe("lcm")
    expect(status.manualOnly).toBe(false)
    expect(status.roots.map((node) => node.id)).toEqual(["s1"])
    expect(status.nodes).toHaveLength(1)
    expect(status.nodes[0]!.summary).toBe("Summary of LCM leaf")
    expect(status.tokensEstimated).toBeGreaterThan(0)
    expect(status.degraded.total).toBe(1)
    expect(status.degraded.consecutive).toBe(1)
    expect(status.metrics.compactions).toBe(0)
  }).pipe(Effect.scoped),
)

it.live("DELETE clears the DAG, sets manual mode, and subsequent GET reflects the reset", () =>
  Effect.gen(function* () {
    const { database, request, createSession } = yield* setup()
    const sessionID = yield* createSession("reset")
    const messages = [userMessage(1), userMessage(2)]
    yield* addMessages(database, sessionID, messages)
    const doc = {
      ...SessionLcm.emptyDocument(2),
      nodes: {
        s1: leaf(
          messages.map((message) => message.id),
          false,
        ),
      },
      roots: ["s1"],
    }
    expect((yield* provideDatabase(SessionLcm.compareAndSetDocument(sessionID, undefined, doc), database)).ok).toBe(
      true,
    )
    yield* provideDatabase(SessionLcm.writeControl(sessionID, { version: 1, mode: "active", maxNodeId: 1 }), database)

    const removed = yield* request("DELETE", `/api/session/${sessionID}/lcm`)
    expect(removed.status).toBe(204)
    expect(yield* Effect.promise(() => removed.text())).toBe("")

    const keys = yield* database.db
      .select({ key: KVTable.key })
      .from(KVTable)
      .all()
      .pipe(
        Effect.map((rows) => rows.map((row) => row.key)),
        Effect.orDie,
      )
    expect(keys).not.toContain(SessionLcm.lcmDocumentKey(sessionID))
    expect(yield* provideDatabase(SessionLcm.readControl(sessionID), database)).toEqual({
      version: 1,
      mode: "manual",
      maxNodeId: 1,
    })

    const after = yield* request("GET", `/api/session/${sessionID}/lcm`)
    expect(after.status).toBe(200)
    const status = Schema.decodeUnknownSync(StatusResponse)(yield* Effect.promise(() => after.json())).data
    expect(status.manualOnly).toBe(true)
    expect(status.roots).toEqual([])
    expect(status.nodes).toEqual([])
    expect(status.tokensEstimated).toBe(0)
  }).pipe(Effect.scoped),
)

it.live("GET and DELETE reject missing sessions without touching other sessions' nodes", () =>
  Effect.gen(function* () {
    const { database, request, createSession } = yield* setup()
    const owner = yield* createSession("owner")
    const messages = [userMessage(1)]
    const doc = {
      ...SessionLcm.emptyDocument(2),
      nodes: {
        s1: leaf(
          messages.map((message) => message.id),
          false,
        ),
      },
      roots: ["s1"],
    }
    expect((yield* provideDatabase(SessionLcm.compareAndSetDocument(owner, undefined, doc), database)).ok).toBe(true)
    const missing = Session.ID.create()

    for (const method of ["GET", "DELETE"]) {
      const response = yield* request(method, `/api/session/${missing}/lcm`)
      expect(response.status).toBe(404)
      expect(yield* Effect.promise(() => response.json())).toMatchObject({
        _tag: "SessionNotFoundError",
        sessionID: missing,
      })
    }
    expect((yield* provideDatabase(SessionLcm.readDocument(owner), database)).doc.roots).toEqual(["s1"])
  }).pipe(Effect.scoped),
)

it.live("GET status estimates tokens with the configured compaction.keep.tokens", () =>
  Effect.gen(function* () {
    const { database, context, request, createSessionWithInfo } = yield* setup()
    const info = yield* createSessionWithInfo("custom-keep")
    const sessionID = info.id
    const instances = Context.get(context, Instance.Service)
    const scope = yield* Scope.Scope
    const inInstance = <A, E, R>(effect: Effect.Effect<A, E, R>) =>
      instances.provide(info)(effect).pipe(
        Effect.provideContext(Context.add(context, Scope.Scope, scope)),
      )
    yield* inInstance(
      SessionCompaction.Service.use((compaction) =>
        compaction.transform((editor) => editor.configure({ keep: 120 })),
      ),
    )
    expect(yield* inInstance(SessionCompaction.Service.use((c) => Effect.succeed(c.keepTokens())))).toBe(120)
    const messages = [1, 2, 3, 4, 5].map((n) => userMessage(n, 100))
    yield* addMessages(database, sessionID, messages)
    const doc = {
      ...SessionLcm.emptyDocument(2),
      nodes: {
        s1: leaf([messages[0]!.id, messages[1]!.id, messages[2]!.id], false),
      },
      roots: ["s1"],
    }
    expect((yield* provideDatabase(SessionLcm.compareAndSetDocument(sessionID, undefined, doc), database)).ok).toBe(
      true,
    )
    yield* provideDatabase(SessionLcm.writeControl(sessionID, { version: 1, mode: "active", maxNodeId: 1 }), database)

    const response = yield* request("GET", `/api/session/${sessionID}/lcm`)
    expect(response.status).toBe(200)
    const status = Schema.decodeUnknownSync(StatusResponse)(yield* Effect.promise(() => response.json())).data
    expect(status.engine).toBe("lcm")
    expect(status.tokensEstimated).toBeGreaterThan(0)

    const rendered = yield* inInstance(SessionLcm.Service.use((lcm) => lcm.render(sessionID, messages, 120)))
    expect(rendered.block).not.toBe("")
    const renderedTokens = Token.estimate(
      [rendered.block, ...rendered.messages.slice(1).map(SessionRecentText.messageToText)].join("\n"),
    )
    expect(status.tokensEstimated).toBe(renderedTokens)
    const raw = yield* inInstance(SessionContextUsage.raw({ sessionID }))
    expect(raw.parts.some((part) => part.ref?.messageID === messages[0]!.id)).toBe(false)
  }).pipe(Effect.scoped),
)
