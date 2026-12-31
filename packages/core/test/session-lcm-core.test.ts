import { describe, expect, test } from "bun:test"
import { SessionLcm } from "@opencode/core/session/lcm"
import { SessionMessage } from "@opencode/core/session/message"
import { SessionRecentText } from "@opencode/core/session/recent-text"
import { Agent } from "@opencode/core/agent"
import { Model } from "@opencode/schema/model"
import { Provider } from "@opencode/schema/provider"
import { SessionLcmState } from "@opencode/schema/session-lcm"
import { Token } from "@opencode/core/util/token"
import { DateTime, Duration, Effect, Schema } from "effect"

const created = DateTime.makeUnsafe(1_700_000_000_000)
const model = { providerID: Provider.ID.make("test-provider"), id: Model.ID.make("test-model") }
const messageID = (i: number) => SessionMessage.ID.make(`msg_${String(i).padStart(3, "0")}`)
const char = (i: number) => String.fromCharCode(97 + (i % 26))

const user = (i: number, text: string): SessionMessage.User =>
  SessionMessage.User.make({ id: messageID(i), type: "user", text, time: { created } })

const synthetic = (i: number, text: string): SessionMessage.Synthetic =>
  SessionMessage.Synthetic.make({ id: messageID(i), type: "synthetic", text, time: { created } })

const system = (i: number, text: string): SessionMessage.System =>
  SessionMessage.System.make({ id: messageID(i), type: "system", text, time: { created } })

const idle = (i: number): SessionMessage.Idle =>
  SessionMessage.Idle.make({ id: messageID(i), type: "idle", outcome: "succeeded", time: { created } })

const textPart = (text: string): SessionMessage.AssistantText =>
  SessionMessage.AssistantText.make({ type: "text", text })

const toolPart = (
  callID: string,
  name: string,
  input: Record<string, unknown>,
  output: string,
  native?: Record<string, unknown>,
): SessionMessage.AssistantTool =>
  SessionMessage.AssistantTool.make({
    type: "tool",
    id: callID,
    name,
    state: SessionMessage.ToolStateCompleted.make({
      status: "completed",
      input,
      content: [{ type: "text", text: output }],
    }),
    time: { created },
    ...(native === undefined ? {} : { native }),
  })

const assistant = (
  i: number,
  content: SessionMessage.AssistantContent[],
  native?: Record<string, unknown>,
): SessionMessage.Assistant =>
  SessionMessage.Assistant.make({
    id: messageID(i),
    type: "assistant",
    agent: Agent.defaultID,
    model,
    content,
    time: { created },
    ...(native === undefined ? {} : { native }),
  })

const node = (
  messageIds: string[],
  partial: Partial<SessionLcmState.Node> = {},
): SessionLcmState.Node =>
  SessionLcmState.Node.make({
    kind: "leaf",
    messageIds,
    childIds: [],
    summary: `Summary of ${messageIds.length} messages`,
    tokens: Math.max(1, messageIds.length),
    level: 1,
    degraded: false,
    createdAt: 1_700_000_000_000,
    ...partial,
  })

const document = (
  nodes: Record<string, SessionLcmState.Node>,
  roots: string[],
  nextId: number,
): SessionLcmState.Document =>
  SessionLcmState.Document.make({ version: 1, rev: 1, nextId, nodes, roots })

const control = (partial: Partial<SessionLcmState.Control> = {}): SessionLcmState.Control =>
  SessionLcmState.Control.make({ version: 1, maxNodeId: 0, ...partial })

const numericID = (id: string) => Number(id.slice(1))
const displayed = (messages: ReadonlyArray<SessionMessage.Info>) => messages.filter(SessionLcm.isDisplayed)

const mulberry32 = (seed: number) => {
  let state = seed >>> 0
  return () => {
    state = (state + 0x6d2b79f5) >>> 0
    let t = state
    t = Math.imul(t ^ (t >>> 15), t | 1)
    t ^= t + Math.imul(t ^ (t >>> 7), t | 61)
    return ((t ^ (t >>> 14)) >>> 0) / 4294967296
  }
}

describe("SessionLcm pure core", () => {
  test("condenseRoots folds the oldest roots and deterministicCondensedSummary stays text-free", async () => {
    const summarizeUnit = SessionLcm.makeSummarizer(() => Effect.succeed({ ok: false, reason: "error" }), {
      summaryTokens: 60,
      summarizeTimeoutMs: 100,
      summaryMaxOutputTokens: 4_096,
    })
    const messages: SessionMessage.Info[] = [
      user(1, "ALPHA-TEXT-SECRET"),
      assistant(2, [textPart("BETA-TEXT-SECRET")]),
      user(3, "GAMMA-TEXT-SECRET"),
      assistant(4, [textPart("DELTA-TEXT-SECRET")]),
      user(5, "EPSILON-TEXT-SECRET"),
      assistant(6, [textPart("ZETA-TEXT-SECRET")]),
    ]
    const applied = SessionLcm.applyLeafNodes(
      SessionLcm.emptyDocument(),
      [
        { messageIds: [messageID(1), messageID(2)], summary: "First leaf summary", tokens: 4, level: 1, degraded: false },
        { messageIds: [messageID(3), messageID(4)], summary: "Second leaf summary", tokens: 4, level: 1, degraded: false },
        { messageIds: [messageID(5), messageID(6)], summary: "Third leaf summary", tokens: 4, level: 1, degraded: false },
      ],
      SessionLcm.emptyControl(),
    )
    const result = await Effect.runPromise(
      SessionLcm.condenseRoots(applied.doc, applied.control, summarizeUnit, {
        condenseFanIn: 2,
        summaryTokens: 60,
        summarizeTimeoutMs: 100,
        summaryMaxOutputTokens: 4_096,
      }),
    )
    expect(result.condensed).toBe(true)
    expect(result.prefixRewritten).toBe(true)
    expect(result.doc.roots).toEqual(["s4", "s3"])
    const condensed = result.doc.nodes["s4"]!
    expect(condensed.kind).toBe("condensed")
    expect(condensed.childIds).toEqual(["s1", "s2"])
    expect(condensed.messageIds).toEqual([messageID(1), messageID(2), messageID(3), messageID(4)])
    expect(condensed.level).toBe(2)
    expect(result.doc.nextId).toBe(5)
    expect(result.control.maxNodeId).toBe(4)
    expect(SessionLcm.validateDocument(result.doc, new Set(messages.map((message) => message.id))).ok).toBe(true)
    const deterministic = SessionLcm.deterministicCondensedSummary(
      condensed.childIds.map((id) => ({ id, node: result.doc.nodes[id] })),
      60,
    )
    expect(deterministic).toBe(condensed.summary)
    expect(deterministic).not.toContain("ALPHA-TEXT-SECRET")
    expect(deterministic).toContain("s1")
    expect(deterministic).toContain("s2")
    expect(deterministic).toContain(messageID(1))
    expect(deterministic).toContain(messageID(4))

    const expanded = SessionLcm.expandOriginals(messages, result.doc, { nodeId: "s4", limitChars: 32_000 }, 32_000)
    const expected = SessionLcm.expandOriginals(messages, result.doc, { messageIds: condensed.messageIds }, 32_000)
    expect(expanded.text).toBe(expected.text)
    expect(expanded.text).toContain("ALPHA-TEXT-SECRET")
    expect(expanded.text).toContain("DELTA-TEXT-SECRET")
    expect(expanded.text).not.toContain("EPSILON-TEXT-SECRET")
  })

  test("property: 100 random DAGs with condensation validate, expand to originals and keep stable ids", async () => {
    const rand = mulberry32(20261231)
    const summarizeUnit = SessionLcm.makeSummarizer(() => Effect.succeed({ ok: true, text: "Deterministic condensing summary" }), {
      summaryTokens: 60,
      summarizeTimeoutMs: 100,
      summaryMaxOutputTokens: 4_096,
    })
    for (let iteration = 0; iteration < 100; iteration++) {
      const messages: SessionMessage.Info[] = []
      const pairs = 4 + Math.floor(rand() * 7)
      let id = 1
      for (let turn = 0; turn < pairs; turn++) {
        messages.push(user(id++, `DAG-${iteration}-${turn}-USER`))
        messages.push(assistant(id++, [textPart(`DAG-${iteration}-${turn}-ASSISTANT`)]))
      }
      const validIds = new Set(messages.map((message) => message.id))
      const fanIn = 2 + Math.floor(rand() * 3)
      const config = { condenseFanIn: fanIn, summaryTokens: 60, summarizeTimeoutMs: 100, summaryMaxOutputTokens: 4_096 }
      const { chunks } = SessionLcm.planLeaves(messages, [], {}, 1, 4)
      const leaves = await Effect.runPromise(
        SessionLcm.buildLeaves(chunks, new Map(messages.map((message) => [message.id, message])), summarizeUnit, config),
      )
      let { doc, control } = SessionLcm.applyLeafNodes(SessionLcm.emptyDocument(), leaves, SessionLcm.emptyControl())
      const startIds = new Set(Object.keys(doc.nodes))
      const startNextId = doc.nextId
      let condensedAny = false
      for (let round = 0; round < 6; round++) {
        const outcome = await Effect.runPromise(SessionLcm.condenseRoots(doc, control, summarizeUnit, config))
        doc = outcome.doc
        control = outcome.control
        condensedAny = condensedAny || outcome.condensed
        const checked = SessionLcm.validateDocument(doc, validIds)
        expect(checked.errors).toEqual([])
        expect(checked.ok).toBe(true)
        if (!outcome.condensed) break
      }
      expect(condensedAny).toBe(true)
      expect(doc.nextId).toBeGreaterThanOrEqual(startNextId)
      for (const id of startIds) expect(doc.nodes[id]).toBeDefined()
      for (const root of doc.roots) {
        const node = doc.nodes[root]!
        const expected = SessionLcm.expandOriginals(messages, doc, { messageIds: node.messageIds }, 32_000)
        const full = SessionLcm.expandOriginals(messages, doc, { nodeId: root }, 32_000)
        expect(full.text).toBe(expected.text)
        const pages: string[] = []
        let offset = 0
        for (let page = 0; page < 20; page++) {
          const slice = SessionLcm.expandOriginals(messages, doc, { nodeId: root, offset, limitChars: 50 }, 32_000)
          pages.push(slice.text)
          if (slice.nextOffset === undefined) break
          offset = slice.nextOffset
        }
        expect(pages.join("")).toBe(full.text)
      }
      expect(doc.roots.flatMap((root) => doc.nodes[root]!.messageIds)).toEqual(
        messages.slice(0, messages.length - 2).map((message) => message.id),
      )
    }
  })

  test("property: 200 random histories keep a valid contiguous DAG with stable ids", () => {
    const rand = mulberry32(20261230)
    for (let iteration = 0; iteration < 200; iteration++) {
      const messages: SessionMessage.Info[] = []
      const turns = 2 + Math.floor(rand() * 10)
      let id = 1
      for (let turn = 0; turn < turns; turn++) {
        if (rand() < 0.15) messages.push(system(id++, "Instruction"))
        if (rand() < 0.15) messages.push(idle(id++))
        const start = rand() < 0.8 ? "user" : "synthetic"
        const size = 20 + Math.floor(rand() * 240)
        const text = char(turn).repeat(size)
        messages.push(start === "user" ? user(id++, text) : synthetic(id++, text))
        const steps = 1 + Math.floor(rand() * 3)
        for (let step = 0; step < steps; step++) {
          messages.push(
            assistant(id++, [
              textPart(char(turn + step) + `-${iteration}-${step} `.repeat(1 + Math.floor(rand() * 4))),
            ]),
          )
        }
      }

      const validIds = new Set(displayed(messages).map((message) => message.id))
      const keepTokens = 5 + Math.floor(rand() * 300)
      const chunkTokens = 10 + Math.floor(rand() * 80)
      const nodes: Record<string, SessionLcmState.Node> = {}
      let roots: string[] = []
      let nextId = 1

      const appendChunks = (chunks: ReadonlyArray<SessionLcm.Chunk>) => {
        for (const chunk of chunks) {
          const nodeID = `s${nextId++}`
          nodes[nodeID] = node(chunk.messageIds, {
            summary: `Summary ${nodeID}`,
            tokens: Token.estimate(chunk.text),
          })
          roots.push(nodeID)
        }
      }

      const first = SessionLcm.planLeaves(messages, roots, nodes, keepTokens, chunkTokens)
      appendChunks(first.chunks)
      let result = SessionLcm.validateDocument(document(nodes, roots, nextId), validIds)
      expect(result.errors).toEqual([])
      expect(result.ok).toBe(true)

      if (roots.length >= 2 && rand() < 0.6) {
        const count = Math.min(roots.length, 2 + Math.floor(rand() * Math.min(3, roots.length)))
        const merged = roots.slice(-count)
        const childIds = [...merged]
        const nodeID = `s${nextId++}`
        nodes[nodeID] = node(childIds.flatMap((child) => nodes[child].messageIds), {
          kind: "condensed",
          childIds,
          level: 2,
          summary: `Condensed ${nodeID}`,
        })
        roots = [...roots.slice(0, roots.length - count), nodeID]
        result = SessionLcm.validateDocument(document(nodes, roots, nextId), validIds)
        expect(result.errors).toEqual([])
        expect(result.ok).toBe(true)
      }

      if (roots.length >= 2 && rand() < 0.4) {
        const drop = 1 + Math.floor(rand() * (roots.length - 1))
        const removed = roots.slice(roots.length - drop)
        roots = roots.slice(0, roots.length - drop)
        for (const removedRoot of removed) delete nodes[removedRoot]
        const reachable = new Set<string>()
        const collect = (id: string) => {
          if (reachable.has(id)) return
          reachable.add(id)
          for (const child of nodes[id].childIds) if (child in nodes) collect(child)
        }
        for (const root of roots) if (root in nodes) collect(root)
        for (const key of Object.keys(nodes)) if (!reachable.has(key)) delete nodes[key]
      }

      const doc = document(nodes, roots, nextId)
      const checked = SessionLcm.validateDocument(doc, validIds)
      expect(checked.errors).toEqual([])
      expect(checked.ok).toBe(true)
      expect(SessionLcm.validateDocument(doc, validIds)).toEqual(checked)

      const covered = roots.flatMap((root) => nodes[root].messageIds)
      expect(covered).toEqual(displayed(messages).map((message) => message.id).slice(0, covered.length))
      for (const [id, current] of Object.entries(nodes)) {
        expect(numericID(id)).toBeLessThan(nextId)
        if (current.kind === "condensed") {
          expect(current.messageIds).toEqual(current.childIds.flatMap((child) => nodes[child].messageIds))
        } else {
          expect(current.childIds).toEqual([])
        }
      }

      const before = nextId
      const next = SessionLcm.planLeaves(messages, roots, nodes, keepTokens, chunkTokens)
      appendChunks(next.chunks)
      expect(nextId).toBeGreaterThanOrEqual(before)
      const final = SessionLcm.validateDocument(document(nodes, roots, nextId), validIds)
      expect(final.ok).toBe(true)
      expect(final.errors).toEqual([])
    }
  })

  test("planTail respects token budget, turn boundaries, last turn and giant messages", () => {
    const messages: SessionMessage.Info[] = [
      user(1, "a".repeat(40)),
      assistant(2, [textPart("b".repeat(40))]),
      user(3, "c".repeat(40)),
      assistant(4, [textPart("d".repeat(40))]),
      user(5, "e".repeat(40)),
      assistant(6, [textPart("f".repeat(40))]),
    ]
    expect(SessionLcm.planTail(messages, 25)).toEqual({
      tailStartIndex: 2,
      tailMessageIds: [messageID(3), messageID(4), messageID(5), messageID(6)],
    })
    expect(SessionLcm.planTail(messages, 40)).toEqual({
      tailStartIndex: 2,
      tailMessageIds: [messageID(3), messageID(4), messageID(5), messageID(6)],
    })
    expect(SessionLcm.planTail(messages, 1).tailStartIndex).toBe(4)
    expect(SessionLcm.planTail(messages, 1000).tailStartIndex).toBe(0)

    const giant: SessionMessage.Info[] = [
      user(1, "x".repeat(40)),
      assistant(2, [textPart("y".repeat(40))]),
      user(3, "z".repeat(4000)),
      assistant(4, [textPart("w".repeat(40))]),
    ]
    expect(SessionLcm.planTail(giant, 100)).toEqual({
      tailStartIndex: 2,
      tailMessageIds: [messageID(3), messageID(4)],
    })
    expect(SessionLcm.planTail([], 100)).toEqual({ tailStartIndex: 0, tailMessageIds: [] })
  })

  test("splitTextSlices is lossless, within budget and never splits surrogate pairs", () => {
    const text = "a😀b".repeat(20)
    const slices = SessionLcm.splitTextSlices(text, 5)
    expect(slices.join("")).toBe(text)
    expect(slices.length).toBeGreaterThan(1)
    for (const slice of slices) {
      expect(Token.estimate(slice)).toBeLessThanOrEqual(5)
      expect(/\p{Cs}/u.test(slice)).toBe(false)
    }
    expect(SessionLcm.splitTextSlices("", 10)).toEqual([])
    expect(SessionLcm.splitTextSlices("short", 10)).toEqual(["short"])
  })

  test("planLeaves chunks uncovered displayed messages and isolates long messages", () => {
    const messages: SessionMessage.Info[] = [
      system(1, "Instruction"),
      user(2, "a".repeat(40)),
      assistant(3, [textPart("b".repeat(40))]),
      idle(4),
      user(5, "c".repeat(4000)),
      assistant(6, [textPart("d".repeat(40))]),
      user(7, "e".repeat(40)),
      assistant(8, [textPart("f".repeat(40))]),
    ]
    const plan = SessionLcm.planLeaves(messages, [], {}, 10, 25)
    expect(plan.tailStartIndex).toBe(6)
    expect(plan.chunks.map((chunk) => chunk.messageIds)).toEqual([
      [messageID(2), messageID(3)],
      [messageID(5)],
      [messageID(6)],
    ])
    expect(plan.chunks[0].range).toBe(`${messageID(2)}..${messageID(3)}`)
    expect(plan.chunks[0].longMessage).toBe(false)
    expect(plan.chunks[1].longMessage).toBe(true)
    expect(plan.chunks[1].slices).toBeDefined()
    expect(plan.chunks[1].slices!.join("")).toBe(plan.chunks[1].text)
    for (const slice of plan.chunks[1].slices!) {
      expect(Token.estimate(slice)).toBeLessThanOrEqual(25)
    }
  })

  test("validateDocument catches broken invariants and validateControl validates fields", () => {
    const s1 = node([messageID(1), messageID(2)])
    const s2 = node([messageID(3), messageID(4)], { kind: "condensed", childIds: ["s1", "s99"] })
    const broken = document({ s1, s2: node([messageID(3), messageID(4)], { kind: "condensed", childIds: ["s1"] }) }, ["s2"], 3)
    expect(SessionLcm.validateDocument(broken).ok).toBe(false)
    expect(SessionLcm.validateDocument(document({ s1, s2 }, ["s2"], 1)).ok).toBe(false)
    expect(SessionLcm.validateDocument(document({ s1 }, ["s1"], 2), new Set([messageID(1)])).ok).toBe(false)
    expect(SessionLcm.validateDocument(document({ s1: node([messageID(1)], { childIds: ["s1"] }) }, ["s1"], 2)).ok).toBe(
      false,
    )
    expect(SessionLcm.validateDocument(document({}, [], 1)).ok).toBe(true)
    expect(SessionLcm.validateDocument(document({ s1 }, ["s1"], 2)).ok).toBe(true)
    expect(
      SessionLcm.validateDocument(
        document({ s1: node([messageID(1)]), s2: node([messageID(2)]) }, ["s2", "s1"], 3),
      ).ok,
    ).toBe(false)
    expect(SessionLcm.validateControl(control({ mode: "active", degradedAckSeq: 1, maxNodeId: 3 })).ok).toBe(true)
    expect(
      SessionLcm.validateControl({ version: 1, maxNodeId: 0, mode: "bogus" } as unknown as SessionLcmState.Control).ok,
    ).toBe(false)
    expect(SessionLcm.validateControl(control({ degradedAckSeq: 5, maxNodeId: 2 })).ok).toBe(false)
  })

  test("deterministicSummary is byte-identical and keeps role, id and tool fields", () => {
    const messages: SessionMessage.Info[] = [
      user(1, "Fix the failing test"),
      assistant(2, [
        toolPart("call_42", "bash", { command: "bun test test/session-lcm-core.test.ts" }, "all green", {
          provider: "native-signature",
        }),
        textPart("Done"),
      ]),
    ]
    const first = SessionLcm.deterministicSummary(messages, 120)
    const second = SessionLcm.deterministicSummary(messages, 120)
    expect(Buffer.from(first).equals(Buffer.from(second))).toBe(true)
    expect(first).toContain("user")
    expect(first).toContain(messageID(1))
    expect(first).toContain("Fix the failing test")
    expect(first).toContain("assistant")
    expect(first).toContain("bash")
    expect(first).toContain("call_42")
    expect(first).toContain("completed")
    expect(first).toContain("all green")
    expect(Token.estimate(first)).toBeLessThanOrEqual(120)
  })

  test("degradedDecision uses ack window, consecutive and share rules", () => {
    const cfg = { degradedWindow: 20, degradedStopShare: 0.25, degradedStopConsecutive: 2 }
    const nodes: Record<string, SessionLcmState.Node> = {
      s1: node([messageID(1)], { degraded: true }),
    }
    expect(SessionLcm.degradedDecision(document(nodes, ["s1"], 2), control(), cfg)).toMatchObject({
      stop: false,
      consecutive: false,
      share: false,
      windowSize: 1,
      degradedCount: 1,
    })
    nodes.s2 = node([messageID(2)], { degraded: true })
    expect(SessionLcm.degradedDecision(document(nodes, ["s1", "s2"], 3), control(), cfg).stop).toBe(true)
    nodes.s3 = node([messageID(3)], { degraded: false })
    expect(
      SessionLcm.degradedDecision(document(nodes, ["s1", "s2", "s3"], 4), control(), {
        ...cfg,
        degradedStopConsecutive: 5,
      }),
    ).toMatchObject({ stop: false, windowSize: 3, degradedCount: 2 })
    nodes.s4 = node([messageID(4)], { degraded: true })
    expect(
      SessionLcm.degradedDecision(document(nodes, ["s1", "s2", "s3", "s4"], 5), control(), {
        ...cfg,
        degradedStopConsecutive: 5,
      }),
    ).toMatchObject({ stop: true, share: true, consecutive: false })
    expect(
      SessionLcm.degradedDecision(document(nodes, ["s1", "s2", "s3", "s4"], 5), control({ degradedAckSeq: 4 }), cfg),
    ).toMatchObject({ stop: false, windowSize: 0, degradedCount: 0 })
    expect(
      SessionLcm.degradedDecision(document(nodes, ["s1", "s2", "s3", "s4"], 5), control({ degradedAckSeq: 2 }), {
        ...cfg,
        degradedStopConsecutive: 5,
      }),
    ).toMatchObject({ stop: false, windowSize: 2, degradedCount: 1 })
  })

  test("degradedDecision warns at >=15% share with min denominator 4 and dedups via warnSeq", () => {
    const cfg = {
      degradedWindow: 20,
      degradedStopShare: 0.25,
      degradedStopConsecutive: 2,
      degradedWarnShare: 0.15,
    }
    const flagsDoc = (flags: boolean[]) => {
      const nodes: Record<string, SessionLcmState.Node> = {}
      const roots: string[] = []
      flags.forEach((degraded, i) => {
        const id = `s${i + 1}`
        nodes[id] = node([messageID(i + 1)], { degraded })
        roots.push(id)
      })
      return document(nodes, roots, flags.length + 1)
    }
    const mixed = (total: number, degradedCount: number) =>
      flagsDoc(Array.from({ length: total }, (_, i) => i < degradedCount * 2 && i % 2 === 0))

    expect(SessionLcm.degradedDecision(mixed(20, 3), control(), cfg)).toMatchObject({
      stop: false,
      warning: true,
      windowSize: 20,
      degradedCount: 3,
    })
    expect(SessionLcm.degradedDecision(mixed(10, 2), control(), cfg)).toMatchObject({
      stop: false,
      warning: true,
      windowSize: 10,
      degradedCount: 2,
    })
    expect(SessionLcm.degradedDecision(mixed(17, 4), control(), cfg)).toMatchObject({
      stop: false,
      warning: true,
      windowSize: 17,
      degradedCount: 4,
    })
    expect(
      SessionLcm.degradedDecision(flagsDoc([true, false, true]), control(), { ...cfg, degradedStopConsecutive: 5 }),
    ).toMatchObject({
      stop: false,
      warning: false,
      windowSize: 3,
      degradedCount: 2,
    })
    expect(SessionLcm.degradedDecision(flagsDoc([true, true, false, false]), control(), cfg)).toMatchObject({
      stop: true,
      warning: false,
    })
    expect(SessionLcm.degradedDecision(flagsDoc([true, false, true, false, true, false]), control(), cfg)).toMatchObject({
      stop: true,
      share: true,
      warning: false,
    })
    expect(SessionLcm.degradedDecision(mixed(20, 3), control(), { ...cfg, degradedWarnShare: 0.2 })).toMatchObject({
      stop: false,
      warning: false,
    })
    const acked = control({ degradedWarnSeq: 20, maxNodeId: 20 })
    expect(SessionLcm.degradedDecision(mixed(20, 3), acked, cfg)).toMatchObject({ warning: false })
    expect(SessionLcm.degradedDecision(mixed(20, 3), control({ degradedAckSeq: 20, maxNodeId: 20 }), cfg)).toMatchObject({
      windowSize: 0,
      warning: false,
    })
    const nextDoc = flagsDoc(Array.from({ length: 21 }, (_, i) => i >= 2 && i <= 6 && i % 2 === 0))
    expect(
      SessionLcm.degradedDecision(nextDoc, control({ degradedWarnSeq: 20, maxNodeId: 20 }), cfg),
    ).toMatchObject({ stop: false, warning: true, windowSize: 20, degradedCount: 3 })
  })

  test("renderContext renders stable block, degraded marker, hint and untouched tail", () => {
    const messages: SessionMessage.Info[] = [
      user(1, "First unique body alpha"),
      assistant(2, [textPart("Second unique body beta")]),
      user(3, "Third unique body gamma"),
      assistant(4, [
        toolPart("call_7", "bash", { command: "echo delta" }, "unique tool result delta", {
          provider: "signature-7",
        }),
      ]),
      system(5, "Secret instruction"),
      idle(6),
      user(7, "Tail unique body epsilon"),
      assistant(8, [toolPart("call_8", "bash", { command: "echo tail" }, "tail tool result", { provider: "signature-8" })], {
        provider: "signature-8",
      }),
    ]
    const roots: SessionLcmState.Node[] = [
      node([messageID(1), messageID(2)], { summary: "Root one summary" }),
      node([messageID(3), messageID(4)], { summary: "Root two degraded summary", degraded: true, level: 2 }),
    ]
    const nodes: Record<string, SessionLcmState.Node> = { s1: roots[0], s2: roots[1] }
    const doc = document(nodes, ["s1", "s2"], 3)
    const rendered = SessionLcm.renderContext(messages, doc, 15)
    expect(rendered.rootIds).toEqual(["s1", "s2"])
    expect(rendered.block).toContain("LCM context (lossless)\nTools: lcm_describe/lcm_grep/lcm_expand\n")
    expect(rendered.block).not.toContain("2 roots")
    expect(rendered.block).not.toContain("4 original messages")
    expect(rendered.block).toContain("[s1 leaf 1")
    expect(rendered.block).toContain(`${messageID(1)}..${messageID(2)}] Root one summary`)
    expect(rendered.block).toContain("degraded")
    expect(SessionLcm.renderContext(messages, doc, 15).block).toBe(rendered.block)
    expect(SessionLcm.lcmBlockText(["s1", "s2"].map((id) => ({ id, node: nodes[id] })))).toBe(rendered.block)

    const syntheticBlock = rendered.messages[0]
    expect(syntheticBlock.type).toBe("synthetic")
    expect(syntheticBlock.id).toBe(SessionMessage.ID.make("msg_lcm_context"))
    expect(syntheticBlock.type === "synthetic" && syntheticBlock.text).toBe(rendered.block)
    expect(syntheticBlock.time.created).toEqual(created)
    const transcript = rendered.messages.map((message) =>
      message.type === "synthetic" ? message.text : JSON.stringify(message),
    )
    for (const covered of ["First unique body alpha", "Second unique body beta", "Third unique body gamma", "unique tool result delta", "Secret instruction"]) {
      expect(transcript.some((part) => part.includes(covered))).toBe(false)
    }
    expect(rendered.messages.slice(1)).toEqual(displayed(messages).slice(4))
    expect(JSON.stringify(rendered.messages)).toContain("tail tool result")
    expect(JSON.stringify(rendered.messages)).toContain("signature-8")
    expect(SessionLcm.renderContext(messages, document({}, [], 1), 15)).toEqual({
      messages,
      block: "",
      rootIds: [],
    })
  })

  test("renderContext block is append-only when roots grow and tail shifts", () => {
    const messages: SessionMessage.Info[] = [
      user(1, "First body"),
      assistant(2, [textPart("Second body")]),
      user(3, "Third body"),
      assistant(3, [toolPart("call_9", "bash", { command: "echo nine" }, "nine output")]),
      user(4, "Fourth body"),
    ]
    const s1 = node([messageID(1), messageID(2)], { summary: "Root one" })
    const s2 = node([messageID(3), messageID(4)], { summary: "Root two" })
    const before = SessionLcm.renderContext(messages, document({ s1 }, ["s1"], 2), 2)
    const after = SessionLcm.renderContext(messages, document({ s1, s2 }, ["s1", "s2"], 3), 1)
    expect(before.rootIds).toEqual(["s1"])
    expect(after.rootIds).toEqual(["s1", "s2"])
    expect(after.block.startsWith(before.block)).toBe(true)
    expect(after.block.split("\n")[0]).toBe("LCM context (lossless)")
    expect(after.messages[0]!.type === "synthetic" && after.messages[0]!.text).toBe(after.block)
  })

  test("property: incremental roots and shifted tails keep the block append-only", () => {
    const messages: SessionMessage.Info[] = Array.from({ length: 16 }, (_, index) =>
      index % 2 === 0
        ? user(index + 1, `User body ${index}`)
        : assistant(index + 1, [textPart(`Assistant body ${index}`)]),
    )
    const nodes: Record<string, SessionLcmState.Node> = {}
    const roots: string[] = []
    let previousBlock = ""
    for (let covered = 2; covered <= 14; covered += 2) {
      const id = `s${roots.length + 1}`
      nodes[id] = node([messageID(covered - 1), messageID(covered)], { summary: `Summary ${covered}` })
      roots.push(id)
      const rendered = SessionLcm.renderContext(messages, document(nodes, roots, roots.length + 1), covered * 3)
      expect(rendered.block.startsWith(previousBlock)).toBe(true)
      expect(rendered.rootIds).toEqual(roots)
      expect(rendered.messages.slice(1).map((message) => message.id)).toEqual(
        messages.slice(covered).map((message) => message.id),
      )
      previousBlock = rendered.block
    }
  })

  test("renderContext falls back to full context on corrupted document or coverage holes", () => {
    const messages: SessionMessage.Info[] = [
      user(1, "alpha"),
      assistant(2, [textPart("beta")]),
      user(3, "gamma"),
      assistant(4, [textPart("delta")]),
      user(5, "epsilon"),
    ]
    const validIds = new Set(messages.map((message) => message.id))
    const fallback = { messages, block: "", rootIds: [] }

    const holed = document({ s1: node([messageID(1)]), s2: node([messageID(3)]) }, ["s1", "s2"], 3)
    expect(SessionLcm.validateDocument(holed, validIds).ok).toBe(true)
    expect(SessionLcm.renderContext(messages, holed, 2)).toEqual(fallback)

    const unordered = document(
      { s1: node([messageID(1)]), s2: node([messageID(2)]) },
      ["s2", "s1"],
      3,
    )
    expect(SessionLcm.validateDocument(unordered, validIds).ok).toBe(false)
    expect(SessionLcm.renderContext(messages, unordered, 2)).toEqual(fallback)

    const unknownMessage = document({ s1: node([messageID(1), messageID(99)]) }, ["s1"], 2)
    expect(SessionLcm.validateDocument(unknownMessage, validIds).ok).toBe(false)
    expect(SessionLcm.renderContext(messages, unknownMessage, 2)).toEqual(fallback)

    const brokenNextId = document({ s1: node([messageID(1)]) }, ["s1"], 1)
    expect(SessionLcm.validateDocument(brokenNextId, validIds).ok).toBe(false)
    expect(SessionLcm.renderContext(messages, brokenNextId, 2)).toEqual(fallback)

    const missingRoot = document({ s1: node([messageID(1)]) }, ["s1", "s99"], 2)
    expect(SessionLcm.validateDocument(missingRoot, validIds).ok).toBe(false)
    expect(SessionLcm.renderContext(messages, missingRoot, 2)).toEqual(fallback)

    const cycle = document(
      {
        s1: node([messageID(1), messageID(2)], { kind: "condensed", childIds: ["s2"] }),
        s2: node([messageID(2), messageID(1)], { kind: "condensed", childIds: ["s1"] }),
      },
      ["s1"],
      3,
    )
    expect(SessionLcm.validateDocument(cycle, validIds).ok).toBe(false)
    expect(SessionLcm.renderContext(messages, cycle, 2)).toEqual(fallback)
  })

  test("reconcileHistory invalidates the earliest changed suffix and keeps a valid prefix", () => {
    const messages: SessionMessage.Info[] = [
      user(1, "one"),
      assistant(2, [textPart("two")]),
      user(3, "three"),
      assistant(4, [textPart("four")]),
      user(5, "five"),
      assistant(6, [textPart("six")]),
    ]
    const ids = displayed(messages).map((message) => message.id)
    const nodes: Record<string, SessionLcmState.Node> = {
      s1: node(ids.slice(0, 2), { summary: "first" }),
      s2: node(ids.slice(2, 4), { summary: "second" }),
      s3: node(ids.slice(0, 4), { kind: "condensed", childIds: ["s1", "s2"], summary: "merged" }),
      s4: node(ids.slice(4, 6), { summary: "third" }),
    }
    const doc = document(nodes, ["s3", "s4"], 5)
    expect(SessionLcm.validateDocument(doc, new Set(ids)).ok).toBe(true)
    expect(SessionLcm.reconcileHistory(doc, messages)).toEqual({ doc, removed: [] })

    const changed = [...messages]
    changed[4] = user(50, "five changed")
    const removed = SessionLcm.reconcileHistory(doc, changed)
    expect(removed.removed).toEqual(["s4"])
    expect(removed.doc.roots).toEqual(["s3"])
    expect(Object.keys(removed.doc.nodes).sort()).toEqual(["s1", "s2", "s3"])
    expect(removed.doc.nextId).toBe(5)
    expect(removed.doc.rev).toBe(2)
    expect(SessionLcm.validateDocument(removed.doc, new Set(displayed(changed).map((message) => message.id))).ok).toBe(
      true,
    )

    const changedInside = [...messages]
    changedInside[2] = user(30, "three changed")
    const cleared = SessionLcm.reconcileHistory(doc, changedInside)
    expect(cleared.removed.sort()).toEqual(["s1", "s2", "s3", "s4"])
    expect(cleared.doc.roots).toEqual([])
    expect(cleared.doc.nodes).toEqual({})
    expect(cleared.doc.nextId).toBe(5)

    const shorter = messages.slice(0, 5)
    const pruned = SessionLcm.reconcileHistory(doc, shorter)
    expect(pruned.removed).toEqual(["s4"])
    expect(pruned.doc.roots).toEqual(["s3"])
    expect(SessionLcm.validateDocument(pruned.doc, new Set(displayed(shorter).map((message) => message.id))).ok).toBe(
      true,
    )
  })

  test("validateSummary classifies empty, garbage and valid summaries", () => {
    expect(SessionLcm.validateSummary(1, undefined, 100)).toEqual({ ok: false, reason: "empty" })
    expect(SessionLcm.validateSummary(1, null, 100)).toEqual({ ok: false, reason: "empty" })
    expect(SessionLcm.validateSummary(2, "  \n\t ", 100)).toEqual({ ok: false, reason: "empty" })
    expect(SessionLcm.validateSummary(1, "!!! ... ---", 100)).toEqual({ ok: false, reason: "invalid" })
    expect(SessionLcm.validateSummary(1, "x".repeat(2000), 100).ok).toBe(false)
    expect(SessionLcm.validateSummary(1, "Summary with exact ids msg_001", 100)).toEqual({
      ok: true,
      text: "Summary with exact ids msg_001",
    })
  })

  test("summaryPrompt and overflowKeepTokens follow level and last-turn constraints", () => {
    const l1 = SessionLcm.summaryPrompt(1, {
      messageIds: [messageID(1), messageID(3)],
      text: "Transcript text",
      summaryTokens: 1200,
    })
    expect(l1).toContain("msg_001..msg_003")
    expect(l1).toContain("1200")
    expect(l1).toContain("Не выдумывай")
    expect(l1).toContain("Transcript text")
    const l2 = SessionLcm.summaryPrompt(2, {
      messageIds: [messageID(1)],
      text: "Transcript text",
      summaryTokens: 400,
    })
    expect(l2).toContain("8")
    expect(l2).not.toBe(l1)

    const small: SessionMessage.Info[] = [user(1, "question"), assistant(2, [textPart("answer")])]
    expect(SessionLcm.overflowKeepTokens(small, 1000)).toBeCloseTo(8.085, 8)
    const big: SessionMessage.Info[] = [
      user(1, "a".repeat(4000)),
      assistant(2, [textPart("b".repeat(4000))]),
      user(3, "c".repeat(4000)),
      assistant(4, [textPart("d".repeat(4000))]),
      user(5, "e".repeat(40)),
      assistant(6, [textPart("f".repeat(40))]),
    ]
    expect(SessionLcm.overflowKeepTokens(big, 200)).toBe(100)
    expect(SessionLcm.overflowKeepTokens(big, 5000)).toBeCloseTo(23.331, 8)
  })
})

describe("SessionLcm context model and breakdown", () => {
  const reasoningPart = (text: string): SessionMessage.AssistantReasoning =>
    SessionMessage.AssistantReasoning.make({ type: "reasoning", text })

  const assistantWithUsage = (
    i: number,
    content: SessionMessage.AssistantContent[],
    tokens: { input: number; cacheRead: number; cacheWrite: number },
  ): SessionMessage.Assistant =>
    SessionMessage.Assistant.make({
      id: messageID(i),
      type: "assistant",
      agent: Agent.defaultID,
      model,
      content,
      tokens: {
        input: tokens.input,
        output: 0,
        reasoning: 0,
        cache: { read: tokens.cacheRead, write: tokens.cacheWrite },
      },
      time: { created },
    })

  test("context weights: estimateTextTokensModel and estimateMessageTokensModel use 0.672/0.231 and full outgoing content", () => {
    expect(SessionLcm.CONTEXT_WEIGHTS_VERSION).toBe("g0-v1")
    expect(SessionLcm.estimateTextTokensModel("Привет")).toBeCloseTo(6 * 0.672, 10)
    expect(SessionLcm.estimateTextTokensModel("hello")).toBeCloseTo(5 * 0.231, 10)
    expect(SessionLcm.estimateTextTokensModel("")).toBe(0)

    const shortTool = assistant(1, [toolPart("call_1", "bash", { command: "echo" }, "а".repeat(1_251))])
    const longTool = assistant(1, [toolPart("call_1", "bash", { command: "echo" }, "а".repeat(2_000))])
    expect(SessionLcm.estimateMessageTokensModel(longTool) - SessionLcm.estimateMessageTokensModel(shortTool)).toBeCloseTo(
      (2_000 - 1_251) * 0.672,
      8,
    )
    expect(SessionLcm.estimateMessageTokensModel(longTool)).toBeGreaterThan(
      SessionLcm.estimateTextTokensModel(SessionRecentText.messageToText(longTool)),
    )

    const withoutReasoning = assistant(2, [textPart("answer")])
    const withReasoning = assistant(2, [reasoningPart("б".repeat(1_000)), textPart("answer")])
    expect(SessionLcm.estimateMessageTokensModel(withReasoning) - SessionLcm.estimateMessageTokensModel(withoutReasoning)).toBeCloseTo(
      SessionLcm.estimateTextTokensModel(reasoningPart("б".repeat(1_000)).text) +
        SessionLcm.estimateTextTokensModel("[Assistant reasoning]: \n"),
      8,
    )
  })

  test("context usage: lastContextTokensActual is null without usage and sums input plus cache read/write", () => {
    expect(SessionLcm.lastContextTokensActual([user(1, "hello"), assistant(2, [textPart("answer")])])).toBeNull()
    const messages: SessionMessage.Info[] = [
      user(1, "hello"),
      assistantWithUsage(2, [textPart("first")], { input: 100, cacheRead: 10, cacheWrite: 5 }),
      user(3, "again"),
      assistantWithUsage(4, [textPart("second")], { input: 200, cacheRead: 30, cacheWrite: 7 }),
      user(5, "later"),
    ]
    expect(SessionLcm.lastContextTokensActual(messages)).toEqual({
      input: 200,
      cacheRead: 30,
      cacheWrite: 7,
      total: 237,
    })
  })

  test("context breakdown: modelDrift flags relative error above 10 percent", () => {
    const first = user(1, "Привет")
    const tail = assistant(2, [textPart("Ответ на хвосте")])
    const doc = document({ s1: node([first.id]) }, ["s1"], 2)
    const exactModel = SessionLcm.contextBreakdown([first, tail], doc, 100, 1_000)
    expect(exactModel.graph).toBeGreaterThan(0)
    expect(exactModel.tail).toBeGreaterThan(0)
    expect(exactModel.scaffold).toBe(1_000)
    expect(exactModel.model).toBeCloseTo(1_000 + exactModel.graph + exactModel.tail, 8)
    expect(exactModel.estimated).toBeGreaterThan(0)
    expect(exactModel.weightsVersion).toBe("g0-v1")
    expect(exactModel.actual).toBeNull()
    expect(exactModel.modelDrift).toBe(false)

    const withUsage = (input: number): SessionMessage.Info[] => [
      first,
      assistantWithUsage(2, [textPart("Ответ на хвосте")], { input, cacheRead: 0, cacheWrite: 0 }),
    ]
    const withinTolerance = SessionLcm.contextBreakdown(withUsage(Math.round(exactModel.model)), doc, 100, 1_000)
    expect(withinTolerance.modelDrift).toBe(false)
    const drifting = SessionLcm.contextBreakdown(withUsage(Math.round(exactModel.model / 2)), doc, 100, 1_000)
    expect(drifting.actual).toBe(Math.round(exactModel.model / 2))
    expect(drifting.modelDrift).toBe(true)
  })

  test("context breakdown aligns model with the answered request and ignores trailing turns", () => {
    const first = user(1, "Привет")
    const usageInput = 1_050
    const answered = assistantWithUsage(2, [textPart("Ответ")], {
      input: usageInput,
      cacheRead: 0,
      cacheWrite: 0,
    })
    const trailing = user(3, "Длинный неотвеченный вопрос " + "ж".repeat(3_000))
    const doc = document({ s1: node([first.id]) }, ["s1"], 2)
    const withTrailing = SessionLcm.contextBreakdown([first, answered, trailing], doc, 100, 1_000)
    const withoutTrailing = SessionLcm.contextBreakdown([first, answered], doc, 100, 1_000)
    expect(withTrailing.actual).toBe(usageInput)
    expect(withTrailing.actual).toBe(withoutTrailing.actual)
    expect(withTrailing.model).toBeCloseTo(withoutTrailing.model, 8)
    expect(withTrailing.modelDrift).toBe(false)
    expect(withoutTrailing.modelDrift).toBe(false)

    // Without provider usage (actual=null) the model estimates the whole current history.
    const noUsage = SessionLcm.contextBreakdown([first, assistant(2, [textPart("Ответ")]), trailing], doc, 100, 1_000)
    expect(noUsage.actual).toBeNull()
    expect(noUsage.model).toBeGreaterThan(withTrailing.model)
  })

  test("planTail budgets a long tool output in full model tokens rather than truncated messageToText", () => {
    const longTool = assistant(4, [toolPart("call_ctx", "bash", { command: "cat" }, "а".repeat(4_000))])
    const messages: SessionMessage.Info[] = [
      user(1, "question one"),
      assistant(2, [textPart("answer one")]),
      user(3, "question two"),
      longTool,
      user(5, "question three"),
      assistant(6, [textPart("answer three")]),
    ]
    expect(SessionRecentText.messageToText(longTool).length).toBeLessThan(4_000)
    const planned = SessionLcm.planTail(messages, 500)
    expect(planned.tailStartIndex).toBe(2)
    expect(planned.tailMessageIds).toEqual([messageID(3), messageID(4), messageID(5), messageID(6)])
    const tailModelTokens = messages
      .slice(planned.tailStartIndex)
      .reduce((sum, message) => sum + SessionLcm.estimateMessageTokensModel(message), 0)
    expect(tailModelTokens).toBeGreaterThan(500)
  })

  test("property: 100 random texts give non-negative additive estimates per char and per message", () => {
    const rand = mulberry32(20261230)
    const alphabet = Array.from("абвгдеёжзиАБВГДЕЁЖЗИabcdefghij0123456789 !?{}[]😀")
    for (let i = 0; i < 100; i++) {
      const length = Math.floor(rand() * 300)
      const a = Array.from({ length }, () => alphabet[Math.floor(rand() * alphabet.length)]!).join("")
      const b = Array.from({ length: Math.floor(rand() * 300) }, () => alphabet[Math.floor(rand() * alphabet.length)]!).join("")
      const estimateA = SessionLcm.estimateTextTokensModel(a)
      const estimateB = SessionLcm.estimateTextTokensModel(b)
      expect(estimateA).toBeGreaterThanOrEqual(0)
      expect(estimateB).toBeGreaterThanOrEqual(0)
      expect(SessionLcm.estimateTextTokensModel(a + b)).toBeCloseTo(estimateA + estimateB, 8)
      const msgA = user(1, a)
      const msgB = assistant(2, [textPart(b)])
      expect(SessionLcm.estimateMessageTokensModel(msgA)).toBeGreaterThanOrEqual(0)
      expect(SessionLcm.estimateMessageTokensModel(msgB)).toBeGreaterThanOrEqual(0)
      // Message-level additivity: sum of messages equals the estimate of their concatenated outgoing texts.
      expect(SessionLcm.estimateMessageTokensModel(msgA) + SessionLcm.estimateMessageTokensModel(msgB)).toBeCloseTo(
        SessionLcm.estimateTextTokensModel(`[User]: ${a}[Assistant]: ${b}`),
        8,
      )
      expect(SessionLcm.estimateMessageTokensModel(assistant(4, [textPart(a), textPart(b)]))).toBeCloseTo(
        SessionLcm.estimateMessageTokensModel(assistant(4, [textPart(a)])) +
          SessionLcm.estimateMessageTokensModel(assistant(4, [textPart(b)])) +
          SessionLcm.estimateTextTokensModel("\n"),
        8,
      )
      const charSum = [...a].reduce(
        (sum, value) => sum + (/[\u0400-\u04FF]/u.test(value) ? 0.672 : 0.231),
        0,
      )
      expect(estimateA).toBeCloseTo(charSum, 8)
    }
  })

  test("property: 200 random reserve/fact/in-flight sequences stay within cap and fail closed without usage", () => {
    const rand = mulberry32(20261230)
    for (let iteration = 0; iteration < 200; iteration++) {
      const limit = 1_000 + Math.floor(rand() * 8_000)
      const budget = SessionLcm.createBudget(limit, (prompt) => Number(prompt))
      const inFlight: Array<{
        readonly id: number
        readonly reserve: number
        readonly usage?: SessionLcm.SummaryUsage
      }> = []
      const oracleReserved = new Map<number, number>()
      let oracleActual = 0
      let nextID = 0
      let launched = 0
      let stopped = false

      const accounted = () => oracleActual + [...oracleReserved.values()].reduce((sum, value) => sum + value, 0)

      for (let step = 0; step < 12; step++) {
        const need = 100 + Math.floor(rand() * 2_000)
        stopped = stopped || accounted() > limit
        const reserved = budget.reserve(String(need))
        stopped = stopped || reserved === undefined
        const allowed = !stopped && accounted() + need <= limit
        expect(reserved === undefined).toBe(!allowed)
        if (allowed) {
          expect(reserved).toBe(need)
          const id = nextID++
          launched++
          oracleReserved.set(id, reserved!)
          const usage =
            rand() < 0.3
              ? undefined
              : {
                  input: Math.floor(rand() * 700),
                  cacheRead: Math.floor(rand() * 200),
                  cacheWrite: Math.floor(rand() * 200),
                  output: Math.floor(rand() * 300),
                  reasoning: Math.floor(rand() * 300),
                }
          inFlight.push({ id, reserve: reserved!, usage })
        }
        expect(budget.snapshot().billedTokensSpent).toBe(accounted())
        expect(budget.snapshot().attempts).toBe(launched)

        if (inFlight.length > 0 && rand() < 0.7) {
          const index = Math.floor(rand() * inFlight.length)
          const pending = inFlight.splice(index, 1)[0]!
          budget.settle(pending.reserve, pending.usage)
          oracleReserved.delete(pending.id)
          const fact =
            pending.usage === undefined
              ? pending.reserve
              : pending.usage.input +
                pending.usage.cacheRead +
                pending.usage.cacheWrite +
                pending.usage.output +
                pending.usage.reasoning
          oracleActual += fact
          const after = budget.snapshot()
          expect(after.spentActual).toBe(oracleActual)
          expect(after.billedTokensSpent).toBe(accounted())
          expect(after.exceeded).toBe(stopped || accounted() > limit)
        }
      }
      for (const pending of inFlight) budget.settle(pending.reserve, pending.usage)
      const final = budget.snapshot()
      expect(final.attempts).toBe(launched)
    }
  })
})

describe("SessionLcm L3 failure telemetry", () => {
  const usage: SessionLcm.SummaryUsage = { input: 7, cacheRead: 1, cacheWrite: 2, output: 3, reasoning: 4 }
  const config = { summaryTokens: 120, summarizeTimeoutMs: 15, summaryMaxOutputTokens: 4_096 }
  const failureReasons = SessionLcmState.FailureReason.literals

  const summarizeUnitFor = (
    reason: SessionLcmState.FailureReason,
    deadline?: SessionLcm.CompactionDeadline,
  ): SessionLcm.SummaryCall => {
    if (reason === "timeout" || reason === "budget-time")
      return () =>
        Effect.sleep(Duration.millis(60)).pipe(Effect.as<SessionLcm.SummaryOutcome>({ ok: true, text: "SECRET-SLOW" }))
    if (reason === "empty") return () => Effect.succeed({ ok: false, reason: "empty", usage })
    if (reason === "model-error") return () => Effect.succeed({ ok: false, reason: "error", usage })
    if (reason === "invalid") return () => Effect.succeed({ ok: true, text: "!!! ??? ---", usage })
    return () => Effect.succeed({ ok: true, text: "Valid summary" })
  }

  test("maps timeout, empty, invalid, model-error and budget-time to closed-set failure metadata without text", async () => {
    const chunk: SessionLcm.Chunk = {
      messageIds: [messageID(1), messageID(2)],
      text: "SECRET-CONTENT-ALPHA\n\nSECRET-CONTENT-BETA",
      range: `${messageID(1)}..${messageID(2)}`,
      longMessage: false,
    }
    const originals = [user(1, "SECRET-CONTENT-ALPHA"), user(2, "SECRET-CONTENT-BETA")]
    const messageById = new Map<string, SessionMessage.Info>(originals.map((message) => [message.id, message]))
    for (const reason of ["timeout", "empty", "invalid", "model-error", "budget-time"] as const) {
      const deadline: SessionLcm.CompactionDeadline | undefined =
        reason === "budget-time" ? { endsAt: 0 } : undefined
      const unit = SessionLcm.makeSummarizer(summarizeUnitFor(reason, deadline), config, deadline)
      const leaves = await Effect.runPromise(SessionLcm.buildLeaves([chunk], messageById, unit, config))
      expect(leaves).toHaveLength(1)
      const leaf = leaves[0]!
      expect(leaf.level).toBe(3)
      expect(leaf.degraded).toBe(true)
      expect(leaf.failure).toBeDefined()
      expect(leaf.failure!.reason).toBe(reason)
      expect(leaf.failure!.chunkMessages).toBe(2)
      expect(leaf.failure!.chunkChars).toBe(chunk.text.length)
      expect(Number.isInteger(leaf.failure!.durationMs)).toBe(true)
      expect(leaf.failure!.durationMs).toBeGreaterThanOrEqual(0)
      expect(leaf.failure!.tokens).toBe(reason === "timeout" || reason === "budget-time" ? 0 : 34)
      const serialized = JSON.stringify(leaf.failure)
      expect(serialized).not.toContain("SECRET")
      expect(failureReasons).toContain(leaf.failure!.reason)
    }
  })

  test("successful L1/L2 leaves carry no failure field and legacy documents decode without migration", async () => {
    const chunk: SessionLcm.Chunk = {
      messageIds: [messageID(1)],
      text: "SECRET-OK-CONTENT",
      range: `${messageID(1)}..${messageID(1)}`,
      longMessage: false,
    }
    const originals = [user(1, "SECRET-OK-CONTENT")]
    const messageById = new Map<string, SessionMessage.Info>(originals.map((message) => [message.id, message]))
    const unit = SessionLcm.makeSummarizer(() => Effect.succeed({ ok: true, text: "Valid summary", usage }), config)
    const leaves = await Effect.runPromise(SessionLcm.buildLeaves([chunk], messageById, unit, config))
    expect(leaves[0]!.level).toBe(1)
    expect(leaves[0]!.degraded).toBe(false)
    expect(leaves[0]!.failure).toBeUndefined()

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
          summary: "Legacy summary",
          tokens: 3,
          level: 3,
          degraded: true,
          createdAt: 1_700_000_000_000,
        },
      },
    }
    const decoded = Schema.decodeUnknownSync(SessionLcmState.Document)(legacy)
    expect(decoded.nodes["s1"]!.failure).toBeUndefined()
    expect(SessionLcm.validateDocument(decoded).ok).toBe(true)

    const failure: SessionLcmState.NodeFailure = {
      reason: "model-error",
      chunkMessages: 1,
      chunkChars: 17,
      durationMs: 5,
      tokens: 17,
    }
    const applied = SessionLcm.applyLeafNodes(
      decoded,
      [
        {
          messageIds: [messageID(2)],
          summary: "L3 summary",
          tokens: 3,
          level: 3,
          degraded: true,
          failure,
        },
      ],
      SessionLcm.emptyControl(),
    )
    expect(applied.doc.nodes["s2"]!.failure).toEqual(failure)
    expect(SessionLcm.validateDocument(applied.doc).ok).toBe(true)
    expect(Schema.encodeSync(SessionLcmState.Document)(applied.doc).nodes["s1"]).not.toHaveProperty("failure")
  })

  test("condenseRoots records closed-set failure metadata on degraded level-3 condensed nodes", async () => {
    const unit = SessionLcm.makeSummarizer(
      () => Effect.succeed({ ok: false, reason: "empty", usage }),
      config,
    )
    const messages = [
      user(1, "SECRET-ONE"),
      user(2, "SECRET-TWO"),
      user(3, "SECRET-THREE"),
      user(4, "SECRET-FOUR"),
      user(5, "SECRET-FIVE"),
      user(6, "SECRET-SIX"),
    ]
    const applied = SessionLcm.applyLeafNodes(
      SessionLcm.emptyDocument(),
      [
        { messageIds: [messageID(1), messageID(2)], summary: "First", tokens: 2, level: 2, degraded: false },
        { messageIds: [messageID(3), messageID(4)], summary: "Second", tokens: 2, level: 2, degraded: false },
        { messageIds: [messageID(5), messageID(6)], summary: "Third", tokens: 2, level: 1, degraded: false },
      ],
      SessionLcm.emptyControl(),
    )
    const result = await Effect.runPromise(
      SessionLcm.condenseRoots(applied.doc, applied.control, unit, {
        condenseFanIn: 2,
        summaryTokens: 120,
        summarizeTimeoutMs: 15,
        summaryMaxOutputTokens: 4_096,
      }),
    )
    const condensed = result.doc.nodes[result.doc.roots[0]!]!
    expect(condensed.level).toBe(3)
    expect(condensed.degraded).toBe(true)
    expect(condensed.failure).toBeDefined()
    expect(condensed.failure!.reason).toBe("empty")
    expect(condensed.failure!.chunkMessages).toBe(4)
    expect(condensed.failure!.chunkChars).toBe("First\nSecond".length)
    expect(condensed.failure!.tokens).toBe(34)
    expect(JSON.stringify(condensed.failure)).not.toContain("SECRET")
    expect(SessionLcm.validateDocument(result.doc, new Set(messages.map((message) => message.id))).ok).toBe(true)
  })

  test("countFailureReasons aggregates the closed dictionary and rejects unknown reasons", async () => {
    const failure: SessionLcmState.NodeFailure = {
      reason: "empty",
      chunkMessages: 1,
      chunkChars: 4,
      durationMs: 1,
      tokens: 0,
    }
    const reasons = SessionLcm.countFailureReasons([{ failure }, { failure: { ...failure, reason: "model-error" } }])
    expect(reasons).toEqual({
      timeout: 0,
      empty: 1,
      invalid: 0,
      template: 0,
      "model-error": 1,
      "budget-time": 0,
    })
    expect(
      Schema.decodeUnknownSync(SessionLcmState.Status.fields.metrics.fields.failureReasons)({
        ...reasons,
        "unknown-reason": 1,
      }),
    ).toEqual(reasons)
    expect(
      Schema.decodeUnknownOption(SessionLcmState.NodeFailure)({
        ...failure,
        reason: "not-a-reason",
      })._tag,
    ).toBe("None")
  })

  test("property: countFailureReasons sums only closed-set keys and carries no text", () => {
    const rand = mulberry32(20261230)
    const keys = [...failureReasons]
    for (let iteration = 0; iteration < 100; iteration++) {
      const nodes = Array.from({ length: 1 + Math.floor(rand() * 20) }, () => ({
        failure: {
          reason: keys[Math.floor(rand() * keys.length)]!,
          chunkMessages: 2,
          chunkChars: 100,
          durationMs: 5,
          tokens: 17,
        } satisfies SessionLcmState.NodeFailure,
      }))
      const counts = SessionLcm.countFailureReasons(nodes)
      expect(Object.keys(counts).sort()).toEqual([...keys].sort())
      expect(Object.values(counts).reduce((sum, value) => sum + value, 0)).toBe(nodes.length)
      for (const key of keys) expect(counts[key]).toBe(nodes.filter((node) => node.failure.reason === key).length)
      expect(JSON.stringify(counts)).not.toContain("SECRET")
    }
  })

  test("default chunkTokens is 30_000 and yields fewer leaves with chronological provenance", () => {
    expect(SessionLcm.DEFAULT_SETTINGS.chunkTokens).toBe(30_000)
    const messages: SessionMessage.Info[] = Array.from({ length: 40 }, (_, index) =>
      user(index + 1, `m${index} `.repeat(1600)),
    )
    const expectedIds = messages.slice(0, 39).map((message) => message.id)
    const old = SessionLcm.planLeaves(messages, [], {}, 100, 10_000)
    const current = SessionLcm.planLeaves(messages, [], {}, 100, SessionLcm.DEFAULT_SETTINGS.chunkTokens)
    expect(old.chunks.length).toBeGreaterThan(current.chunks.length)
    expect(current.chunks.length).toBeLessThanOrEqual(2)
    expect(old.chunks.flatMap((chunk) => chunk.messageIds)).toEqual(expectedIds)
    expect(current.chunks.flatMap((chunk) => chunk.messageIds)).toEqual(expectedIds)
    expect(SessionLcm.planShadowLeaves(messages, SessionLcm.DEFAULT_SETTINGS.chunkTokens).length).toBeLessThan(
      SessionLcm.planShadowLeaves(messages, 10_000).length,
    )
    expect(
      SessionLcm.planShadowLeaves(messages, SessionLcm.DEFAULT_SETTINGS.chunkTokens).flatMap(
        (chunk) => chunk.messageIds,
      ),
    ).toEqual(messages.map((message) => message.id))
  })

  test("expandOriginals honors EXPAND_MAX_CHARS and keeps maxExpandChars as the default page size", () => {
    expect(SessionLcm.EXPAND_MAX_CHARS).toBe(128_000)
    const messages = [user(1, "A".repeat(130_000))]
    const { doc } = SessionLcm.applyLeafNodes(
      SessionLcm.emptyDocument(),
      [{ messageIds: [messageID(1)], summary: "summary", tokens: 1, level: 1, degraded: false }],
      SessionLcm.emptyControl(),
    )
    const full = SessionLcm.expandOriginals(messages, doc, { nodeId: "s1", limitChars: 128_000 }, 8_000)
    expect(full.text.length).toBe(128_000)
    expect(full.nextOffset).toBe(128_000)
    const tail = SessionLcm.expandOriginals(
      messages,
      doc,
      { nodeId: "s1", offset: full.nextOffset!, limitChars: 128_000 },
      8_000,
    )
    expect(tail.text.length).toBeGreaterThan(0)
    expect(tail.nextOffset).toBeUndefined()
    const firstById = SessionLcm.expandOriginals(
      messages,
      doc,
      { messageIds: [messageID(1)], limitChars: 128_000 },
      8_000,
    )
    const secondById = SessionLcm.expandOriginals(
      messages,
      doc,
      { messageIds: [messageID(1)], offset: firstById.nextOffset!, limitChars: 128_000 },
      8_000,
    )
    expect(full.text + tail.text).toBe(firstById.text + secondById.text)
    const fallback = SessionLcm.expandOriginals(messages, doc, { nodeId: "s1" }, 8_000)
    expect(fallback.text.length).toBe(8_000)
    expect(fallback.nextOffset).toBe(8_000)
  })
})
