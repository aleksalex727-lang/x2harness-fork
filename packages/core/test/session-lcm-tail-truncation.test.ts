import { describe, expect, test } from "bun:test"
import { Config } from "@opencode/core/config"
import { ConfigNormalize } from "@opencode/core/config/normalize"
import { ConfigObservers } from "@opencode/core/config/plugin/observers"
import { AppNodeBuilder } from "@opencode/core/effect/app-node-builder"
import { LayerNode } from "@opencode/util/effect/layer-node"
import { SessionLcm } from "@opencode/core/session/lcm"
import { SessionMessage } from "@opencode/core/session/message"
import { SessionRecentText } from "@opencode/core/session/recent-text"
import { toLLMMessages } from "@opencode/core/session/runner/to-llm-message"
import { ConfigCompaction } from "@opencode/schema/config/compaction"
import { Document, Info } from "@opencode/schema/config"
import { Agent } from "@opencode/core/agent"
import { Model } from "@opencode/schema/model"
import { Provider } from "@opencode/schema/provider"
import { SessionLcmState } from "@opencode/schema/session-lcm"
import { DateTime, Effect, Layer, Option, Schema } from "effect"
import { testEffect } from "./lib/effect"
import { host } from "./plugin/host"

type PregradeApi = {
  applyTailRule: (block: string, tailTexts: string[], rule: Record<string, number | string>) => string
  gradeTailRule: (input: {
    facts: Array<{ id: string; keyValues: string[]; sourceMessageIds: string[] }>
    renderedAfter: string
    availableOriginals: Set<string>
  }) => { visible: number; expandOnly: number; partial: number; unavailable: string[]; passes: boolean }
  CANDIDATE_RULES: ReadonlyArray<{ id: string; toolMaxAgeMessages: number; toolMaxTokens: number; reasoningMaxTokens: number }>
  estimateTokensModel: (text: string) => number
}

const pregradePath = "../../../../08_evolution/lcm/tail-pregrade.mjs"
const pregrade: PregradeApi = await import(pregradePath)
const R4 = pregrade.CANDIDATE_RULES.find((rule) => rule.id === "R4")!
const RULE_R4: SessionLcm.TailTruncationRule = {
  toolMaxAgeMessages: R4.toolMaxAgeMessages,
  toolMaxTokens: R4.toolMaxTokens,
  reasoningMaxTokens: R4.reasoningMaxTokens,
}

const config = Config.testLayer()
const it = testEffect(
  Layer.merge(
    config,
    AppNodeBuilder.build(LayerNode.group([SessionLcm.node, Config.node]), [Config.node.replace(config)]),
  ),
)

const document = (compaction: Record<string, unknown>) =>
  new Document({
    type: "document",
    info: Schema.decodeUnknownSync(Info)({ compaction }),
  })

const created = DateTime.makeUnsafe(1_700_000_000_000)
const model = { providerID: Provider.ID.make("test-provider"), id: Model.ID.make("test-model") }
const messageID = (i: number) => SessionMessage.ID.make(`msg_${String(i).padStart(3, "0")}`)
const user = (i: number, text: string): SessionMessage.User =>
  SessionMessage.User.make({ id: messageID(i), type: "user", text, time: { created } })
const reasoningPart = (text: string): SessionMessage.AssistantReasoning =>
  SessionMessage.AssistantReasoning.make({ type: "reasoning", text })
const textPart = (text: string): SessionMessage.AssistantText =>
  SessionMessage.AssistantText.make({ type: "text", text })
const toolPart = (callID: string, name: string, output: string): SessionMessage.AssistantTool =>
  SessionMessage.AssistantTool.make({
    type: "tool",
    id: callID,
    name,
    state: SessionMessage.ToolStateCompleted.make({
      status: "completed",
      input: { path: "/tmp/opencode/example" },
      content: [{ type: "text", text: output }],
    }),
    time: { created },
  })
const assistant = (i: number, content: SessionMessage.AssistantContent[]): SessionMessage.Assistant =>
  SessionMessage.Assistant.make({
    id: messageID(i),
    type: "assistant",
    agent: Agent.defaultID,
    model,
    content,
    time: { created },
  })

const longToolOutput = (tag: string, repeats = 120) =>
  [`ФАКТ_${tag}_НАЧАЛО`, ...Array.from({ length: repeats }, (_, i) => `строка-${tag}-${i}-${"x".repeat(18)}`), `ФАКТ_${tag}_КОНЕЦ`].join("\n")

/** Four displayed tail messages: ages 3, 2, 1, 0 (oldest to newest). */
const tailFixture = () => [
  user(10, "Вопрос пользователя до старого результата"),
  assistant(11, [
    reasoningPart(`РАССУЖДЕНИЕ_ДЛИННОЕ_${"р".repeat(600)}`),
    textPart("Ответ до инструмента"),
    toolPart("call_old", "bash", longToolOutput("СТАРЫЙ")),
  ]),
  user(12, "Уточнение пользователя"),
  assistant(13, [
    toolPart("call_fresh", "read", longToolOutput("СВЕЖИЙ")),
    textPart("Итоговый ответ"),
  ]),
]

const sentText = (messages: ReadonlyArray<SessionMessage.Info>) =>
  toLLMMessages(messages, model, "test-provider", undefined, undefined, RULE_R4)
    .map((message) =>
      message.content
        .map((part) => {
          if (typeof part === "string") return part
          if (part.type === "text" || part.type === "reasoning") return part.text
          if (part.type === "tool-result") return typeof part.result === "string" ? part.result : JSON.stringify(part.result)
          return ""
        })
        .join("\n"),
    )
    .join("\n")

describe("R4 tail truncation config", () => {
  test("additive config fields default to 0 (off) and reject negative or fractional values", () => {
    expect(Schema.decodeUnknownSync(ConfigCompaction.Lcm)({})).toEqual({})
    const full = {
      tailToolMaxAgeMessages: 2,
      tailToolMaxTokens: 800,
      tailReasoningMaxTokens: 0,
    }
    expect(Schema.decodeUnknownSync(ConfigCompaction.Lcm)(full)).toEqual(full)
    expect(Option.isNone(Schema.decodeUnknownOption(ConfigCompaction.Lcm)({ tailToolMaxAgeMessages: -1 }))).toBe(true)
    expect(Option.isNone(Schema.decodeUnknownOption(ConfigCompaction.Lcm)({ tailToolMaxTokens: 1.5 }))).toBe(true)
    expect(Option.isNone(Schema.decodeUnknownOption(ConfigCompaction.Lcm)({ tailReasoningMaxTokens: -2 }))).toBe(true)
    const normalized = ConfigNormalize.normalize({ compaction: { lcm: full } })
    expect(normalized.type === "normalized" ? normalized.encoded.compaction : undefined).toEqual({ lcm: full })

    expect(SessionLcm.DEFAULT_SETTINGS.tailToolMaxAgeMessages).toBe(0)
    expect(SessionLcm.DEFAULT_SETTINGS.tailToolMaxTokens).toBe(0)
    expect(SessionLcm.DEFAULT_SETTINGS.tailReasoningMaxTokens).toBe(0)
    expect(SessionLcm.tailRuleFromSettings(SessionLcm.DEFAULT_SETTINGS)).toEqual(SessionLcm.TAIL_TRUNCATION_OFF)

    const r4 = SessionLcm.resolveConfig(
      { ...SessionLcm.DEFAULT_SETTINGS, engine: "lcm", ...full },
      undefined,
      undefined,
    )
    expect(r4.ok && SessionLcm.tailRuleFromSettings(r4.config)).toEqual(RULE_R4)
    for (const option of ["tailToolMaxAgeMessages", "tailToolMaxTokens", "tailReasoningMaxTokens"] as const) {
      const invalid = SessionLcm.resolveConfig(
        { ...SessionLcm.DEFAULT_SETTINGS, engine: "lcm", [option]: -1 },
        undefined,
        undefined,
      )
      expect(invalid).toEqual({ ok: false, error: "lcm-config-invalid", option })
    }
  })

  it.effect("observers expose the three tail fields on SessionLcm.resolve()", () =>
    Effect.gen(function* () {
      const cfg = yield* Config.Test
      const lcm = yield* SessionLcm.Service
      yield* cfg.setEntries([
        document({
          engine: "lcm",
          lcm: {
            tailToolMaxAgeMessages: R4.toolMaxAgeMessages,
            tailToolMaxTokens: R4.toolMaxTokens,
            tailReasoningMaxTokens: R4.reasoningMaxTokens,
          },
        }),
      ])
      yield* ConfigObservers.lcm.effect(host())
      const resolved = yield* lcm.resolve()
      expect(resolved.ok && SessionLcm.tailRuleFromSettings(resolved.config)).toEqual(RULE_R4)
    }),
  )
})

describe("R4 tail truncation semantics", () => {
  test("old tool results are reduced, fresh tool results capped at 800t, reasoning untouched", () => {
    const messages = tailFixture()
    const before = JSON.stringify(messages)
    const rule = RULE_R4
    const truncated = SessionLcm.truncateTailMessages(messages, rule)
    expect(truncated.length).toBe(messages.length)
    expect(JSON.stringify(messages)).toBe(before)

    const oldText = SessionLcm.messageModelText(truncated[1]!)
    const freshText = SessionLcm.messageModelText(truncated[3]!)
    expect(oldText).toContain("[Tool result truncated: ")
    expect(oldText).toContain("(age 2 messages)]")
    expect(oldText).not.toContain("ФАКТ_СТАРЫЙ_КОНЕЦ")
    expect(freshText).toContain("ФАКТ_СВЕЖИЙ_НАЧАЛО")
    expect(freshText).toContain("[Tool result truncated: ")
    expect(freshText).not.toContain("ФАКТ_СВЕЖИЙ_КОНЕЦ")
    const freshBody = freshText.slice(freshText.indexOf("[Tool result]: ") + "[Tool result]: ".length).split("\n[Tool result truncated: ")[0]!
    expect(SessionLcm.estimateTextTokensModel(freshBody)).toBeLessThanOrEqual(800)
    expect(oldText).toContain("РАССУЖДЕНИЕ_ДЛИННОЕ_" + "р".repeat(600))
    expect(SessionLcm.messageModelText(truncated[0]!)).toBe(SessionLcm.messageModelText(messages[0]!))
    expect(SessionLcm.messageModelText(truncated[2]!)).toBe(SessionLcm.messageModelText(messages[2]!))
  })

  test("0 = off is byte-for-byte identical to previous outgoing conversion", () => {
    const messages = tailFixture()
    const outgoing = toLLMMessages(messages, model, "test-provider")
    expect(toLLMMessages(messages, model, "test-provider", undefined, undefined, SessionLcm.TAIL_TRUNCATION_OFF)).toEqual(outgoing)
    expect(toLLMMessages(messages, model, "test-provider", undefined, undefined, RULE_R4)).not.toEqual(outgoing)
    expect(SessionLcm.truncateTailMessages(messages, SessionLcm.TAIL_TRUNCATION_OFF)).toEqual(messages)
  })

  test("reasoningMaxTokens truncates reasoning only when enabled, preserving tool structure", () => {
    const messages = tailFixture()
    const rule: SessionLcm.TailTruncationRule = {
      toolMaxAgeMessages: 0,
      toolMaxTokens: 0,
      reasoningMaxTokens: 200,
    }
    const truncated = SessionLcm.truncateTailMessages(messages, rule)
    const reasoning = SessionLcm.messageModelText(truncated[1]!)
    expect(reasoning).toContain("[Assistant reasoning truncated: ")
    expect(reasoning).toContain("Ответ до инструмента")
    expect(reasoning).toContain("ФАКТ_СТАРЫЙ_КОНЕЦ")
    expect(SessionLcm.messageModelText(truncated[3]!)).toBe(SessionLcm.messageModelText(messages[3]!))
    const outgoing = toLLMMessages(messages, model, "test-provider", undefined, undefined, rule)
    expect(outgoing.some((message) => message.content.some((part) => part.type === "reasoning" && part.text.includes("[Assistant reasoning truncated: ")))).toBe(true)
  })

  test("age boundary: fresh (<2) is not age-replaced, old (>=2) is age-replaced", () => {
    const messages = tailFixture()
    const truncated = SessionLcm.truncateTailMessages(messages, RULE_R4)
    expect(SessionLcm.messageModelText(truncated[3]!)).toContain("ФАКТ_СВЕЖИЙ_НАЧАЛО")
    expect(SessionLcm.messageModelText(truncated[1]!)).not.toContain("ФАКТ_СТАРЫЙ_НАЧАЛО")
    const onlyFresh = SessionLcm.truncateForPrompt(messages[3]!, { ...RULE_R4, toolMaxTokens: 0 }, 0)
    expect(SessionLcm.messageModelText(onlyFresh)).toBe(SessionLcm.messageModelText(messages[3]!))
    const atBoundary = SessionLcm.truncateForPrompt(messages[3]!, { ...RULE_R4, toolMaxTokens: 0 }, 2)
    expect(SessionLcm.messageModelText(atBoundary)).toContain("(age 2 messages)]")
  })

  test("outgoing LLM messages keep valid roles, call/result ids and reduce sent tool text", () => {
    const messages = tailFixture()
    const baseline = toLLMMessages(messages, model, "test-provider")
    const outgoing = toLLMMessages(messages, model, "test-provider", undefined, undefined, RULE_R4)
    expect(outgoing.map((message) => message.role)).toEqual(baseline.map((message) => message.role))
    expect(outgoing.map((message) => message.id)).toEqual(baseline.map((message) => message.id))
    for (const [index, message] of outgoing.entries()) {
      const baselineCalls = baseline[index]!.content.filter((part) => part.type === "tool-call").map((part) => part.id)
      const calls = message.content.filter((part) => part.type === "tool-call").map((part) => part.id)
      expect(calls).toEqual(baselineCalls)
      const results = message.content.filter((part) => part.type === "tool-result")
      const baselineResults = baseline[index]!.content.filter((part) => part.type === "tool-result")
      expect(results.map((part) => part.id)).toEqual(baselineResults.map((part) => part.id))
      expect(results.map((part) => part.name)).toEqual(baselineResults.map((part) => part.name))
    }
    const toolText = (list: ReturnType<typeof toLLMMessages>) =>
      list.flatMap((message) =>
        message.content.flatMap((part) =>
          part.type === "tool-result" && typeof part.result === "object" && "value" in part.result && typeof part.result.value === "string"
            ? [part.result.value]
            : [],
        ),
      ).join("\n")
    expect(pregrade.estimateTokensModel(toolText(outgoing))).toBeLessThan(pregrade.estimateTokensModel(toolText(baseline)) / 3)
    expect(sentText(messages)).toContain("[Tool result truncated: ")
  })

  test("originals, graph, summaries and lcm_expand stay full; contextBreakdown models sent prompt", () => {
    const covered = [user(1, "Покрытый спросил про ФАКТ_СТАРЫЙ_КОНЕЦ"), assistant(2, [textPart("Покрытый ответ")])]
    const tail = tailFixture()
    const history = [...covered, ...tail]
    const before = JSON.stringify(history)
    const node: SessionLcmState.Node = {
      kind: "leaf",
      messageIds: covered.map((message) => message.id),
      childIds: [],
      summary: "Сводка с ФАКТ_СТАРЫЙ_КОНЕЦ",
      tokens: 100,
      level: 1,
      createdAt: 1,
      degraded: false,
    }
    const doc: SessionLcmState.Document = { version: 1, rev: 1, nextId: 2, nodes: { s1: node }, roots: ["s1"] }
    const rendered = SessionLcm.renderContext(history, doc, 15_000)
    expect(rendered.block).toContain("ФАКТ_СТАРЫЙ_КОНЕЦ")
    expect(rendered.messages.slice(1)).toEqual(tail)
    expect(SessionLcm.planTail(history, 100)).toEqual(SessionLcm.planTail(history, 100))
    expect(SessionRecentText.messageToText(tail[1]!)).toContain("ФАКТ_СТАРЫЙ_НАЧАЛО")
    expect(SessionLcm.messageModelText(tail[1]!)).toContain("ФАКТ_СТАРЫЙ_КОНЕЦ")

    const fullBreakdown = SessionLcm.contextBreakdown(history, doc, 15_000, 20_565, SessionLcm.TAIL_TRUNCATION_OFF)
    const r4Breakdown = SessionLcm.contextBreakdown(history, doc, 15_000, 20_565, RULE_R4)
    expect(r4Breakdown.graph).toBe(fullBreakdown.graph)
    expect(r4Breakdown.scaffold).toBe(fullBreakdown.scaffold)
    expect(r4Breakdown.tail).toBeLessThan(fullBreakdown.tail)
    expect(r4Breakdown.model).toBe(r4Breakdown.scaffold + r4Breakdown.graph + r4Breakdown.tail)
    expect(JSON.stringify(history)).toBe(before)
  })

  test("matches 08_evolution/lcm/tail-pregrade.mjs applyTailRule and gradeTailRule on the same input", () => {
    const covered = [user(1, "Покрытый вопрос"), assistant(2, [textPart("Покрытый ответ")])]
    const history = [...covered, ...tailFixture()]
    const node: SessionLcmState.Node = {
      kind: "leaf",
      messageIds: covered.map((message) => message.id),
      childIds: [],
      summary: "Сводка из покрытого префикса",
      tokens: 100,
      level: 1,
      createdAt: 1,
      degraded: false,
    }
    const doc: SessionLcmState.Document = { version: 1, rev: 1, nextId: 2, nodes: { s1: node }, roots: ["s1"] }
    const rendered = SessionLcm.renderContext(history, doc, 15_000)
    const tailTexts = rendered.messages.slice(1).map(SessionLcm.messageModelText)
    const expected = pregrade.applyTailRule(rendered.block, tailTexts, R4)
    const truncated = SessionLcm.truncateTailMessages(rendered.messages, RULE_R4)
    const actual = [rendered.block, ...truncated.slice(1).map(SessionLcm.messageModelText)]
      .filter((part) => part !== "")
      .join("\n")
    expect(actual).toBe(expected)

    const facts = [
      { id: "old-head", keyValues: ["ФАКТ_СТАРЫЙ_НАЧАЛО"], sourceMessageIds: [messageID(11)] },
      { id: "old-tail", keyValues: ["ФАКТ_СТАРЫЙ_КОНЕЦ"], sourceMessageIds: [messageID(11)] },
      { id: "fresh-head", keyValues: ["ФАКТ_СВЕЖИЙ_НАЧАЛО"], sourceMessageIds: [messageID(13)] },
      { id: "covered", keyValues: ["Сводка из покрытого префикса"], sourceMessageIds: [messageID(2)] },
    ]
    const availableOriginals = new Set(
      facts.flatMap((fact) => fact.keyValues.map((value) => `${fact.sourceMessageIds[0]}::${value}`)),
    )
    const baseline = pregrade.gradeTailRule({ facts, renderedAfter: [rendered.block, ...tailTexts].join("\n"), availableOriginals })
    const graded = pregrade.gradeTailRule({ facts, renderedAfter: actual, availableOriginals })
    expect(graded.unavailable).toEqual([])
    expect(graded.passes).toBe(true)
    expect(graded.visible).toBe(2)
    expect(graded.expandOnly).toBe(2)
    expect(graded.partial).toBe(baseline.partial)
    expect(pregrade.estimateTokensModel(actual)).toBeLessThan(pregrade.estimateTokensModel([rendered.block, ...tailTexts].join("\n")))
  })

  test("property: 100 random tool/reasoning bodies never grow under R4 and originals are immutable", () => {
    let seed = 42
    const next = () => {
      seed = (seed * 1103515245 + 12345) >>> 0
      return seed / 2 ** 32
    }
    const alphabet = "абвгдежзиклмнопрстуфхцчшщъыьэюяabcdefghijklmnopqrstuvwxyz0123456789 \n"
    for (let i = 0; i < 100; i++) {
      const length = Math.floor(next() * 3000)
      let body = ""
      for (let c = 0; c < length; c++) body += alphabet[Math.floor(next() * alphabet.length)]
      const message = assistant(20 + i, [toolPart(`call_${i}`, "bash", body), reasoningPart(body)])
      const before = JSON.stringify(message)
      const age = Math.floor(next() * 5)
      const truncated = SessionLcm.truncateForPrompt(message, RULE_R4, age)
      expect(JSON.stringify(message)).toBe(before)
      const modelText = SessionLcm.messageModelText(truncated)
      expect(SessionLcm.estimateTextTokensModel(modelText)).toBeLessThanOrEqual(
        SessionLcm.estimateTextTokensModel(SessionLcm.messageModelText(message)),
      )
      expect(modelText.length).toBeLessThanOrEqual(SessionLcm.messageModelText(message).length + 200)
    }
  })
})
