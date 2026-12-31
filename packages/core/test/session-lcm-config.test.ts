import { describe, expect, test } from "bun:test"
import { Config } from "@opencode/core/config"
import { ConfigNormalize } from "@opencode/core/config/normalize"
import { ConfigObservers } from "@opencode/core/config/plugin/observers"
import { SessionLcm } from "@opencode/core/session/lcm"
import { ConfigCompaction } from "@opencode/schema/config/compaction"
import { Document, Info } from "@opencode/schema/config"
import { SessionLcmState } from "@opencode/schema/session-lcm"
import { AppNodeBuilder } from "@opencode/core/effect/app-node-builder"
import { LayerNode } from "@opencode/util/effect/layer-node"
import { Effect, Layer, Schema } from "effect"
import { testEffect } from "./lib/effect"
import { host } from "./plugin/host"

const config = Config.testLayer()
const it = testEffect(
  Layer.merge(
    config,
    AppNodeBuilder.build(
      LayerNode.group([SessionLcm.node, Config.node]),
      [Config.node.replace(config)],
    ),
  ),
)

const document = (compaction: Record<string, unknown>) =>
  new Document({
    type: "document",
    info: Schema.decodeUnknownSync(Info)({ compaction }),
  })

describe("SessionLcmState schemas", () => {
  test("decodes strict document, control, status and node contracts", () => {
    const baseNode = {
      kind: "leaf" as const,
      messageIds: ["msg_1", "msg_2"],
      childIds: [],
      summary: "Summary",
      tokens: 420,
      level: 1,
      degraded: false,
      createdAt: 1767000000000,
    }
    const node = { ...baseNode, model: { providerID: "test-provider", id: "test-model" } }
    const decoded = Schema.decodeUnknownSync(SessionLcmState.Document)({
      version: 1,
      rev: 2,
      nextId: 3,
      nodes: {
        s1: node,
        s2: { ...baseNode, kind: "condensed", childIds: ["s1"] },
      },
      roots: ["s2"],
    })
    expect(decoded.version).toBe(1)
    expect(decoded.rev).toBe(2)
    expect(decoded.nextId).toBe(3)
    expect(Object.keys(decoded.nodes)).toEqual(["s1", "s2"])
    expect("model" in decoded.nodes.s2).toBe(false)
    expect(Schema.encodeSync(SessionLcmState.Document)(decoded)).toEqual({
      version: 1,
      rev: 2,
      nextId: 3,
      nodes: {
        s1: node,
        s2: { ...baseNode, kind: "condensed", childIds: ["s1"] },
      },
      roots: ["s2"],
    })

    const control = Schema.decodeUnknownSync(SessionLcmState.Control)({
      version: 1,
      mode: "manual",
      degradedAckSeq: 7,
      maxNodeId: 9,
      shadowTokensUsed: 100,
    })
    expect(control).toEqual({
      version: 1,
      mode: "manual",
      degradedAckSeq: 7,
      maxNodeId: 9,
      shadowTokensUsed: 100,
    })
    expect(Schema.decodeUnknownSync(SessionLcmState.Control)({ version: 1, maxNodeId: 0 })).toEqual({
      version: 1,
      maxNodeId: 0,
    })

    const status = Schema.decodeUnknownSync(SessionLcmState.Status)({
      engine: "lcm",
      configuredEngine: "lcm",
      manualOnly: false,
      roots: [{ id: "s1", ...node }],
      nodes: [{ id: "s1", ...node }],
      tokensEstimated: 420,
      degraded: { total: 1, window: 5, share: 0.2, consecutive: 1, stop: false },
      metrics: {
        compactions: 2,
        degradedCount: 1,
        expandCalls: 3,
        expandHits: 2,
        shadowTokensUsed: 0,
      },
    })
    expect(status.engine).toBe("lcm")
    expect(status.degraded.share).toBe(0.2)
    for (const reason of ["budget-exceeded", "interrupted", "timeout"] as const) {
      const decoded = Schema.decodeUnknownOption(SessionLcmState.Status)({
        engine: "lcm",
        configuredEngine: "lcm",
        manualOnly: false,
        roots: [],
        nodes: [],
        tokensEstimated: 0,
        degraded: { total: 0, window: 0, share: 0, consecutive: 0, stop: false },
        metrics: {
          compactions: 0,
          degradedCount: 0,
          expandCalls: 0,
          expandHits: 0,
          shadowTokensUsed: 0,
          reason,
        },
      })
      expect(decoded._tag).toBe("Some")
    }
  })

  test("rejects invalid version, node id and kind, and strips extra fields", () => {
    const base = {
      version: 1,
      rev: 1,
      nextId: 2,
      nodes: {
        s1: {
          kind: "leaf",
          messageIds: ["msg_1"],
          childIds: [],
          summary: "S",
          tokens: 1,
          level: 1,
          degraded: false,
          createdAt: 1,
        },
      },
      roots: ["s1"],
    }
    expect(Schema.decodeUnknownOption(SessionLcmState.Document)({ ...base, version: 2 })._tag).toBe("None")
    expect(Schema.decodeUnknownOption(SessionLcmState.NodeID)("s0")._tag).toBe("None")
    expect(Schema.decodeUnknownOption(SessionLcmState.NodeID)("s1")._tag).toBe("Some")
    expect(Schema.decodeUnknownSync(SessionLcmState.Document)({ ...base, nodes: { s0: base.nodes.s1 } }).nodes).toEqual(
      {},
    )
    expect(
      Schema.decodeUnknownOption(SessionLcmState.Document)({
        ...base,
        nodes: { s1: { ...base.nodes.s1, kind: "other" } },
      })._tag,
    ).toBe("None")
    const stripped = Schema.decodeUnknownSync(SessionLcmState.Document)({
      ...base,
      nodes: { s1: { ...base.nodes.s1, extra: true } },
    })
    expect("extra" in stripped.nodes.s1).toBe(false)
    expect(Schema.decodeUnknownOption(SessionLcmState.Control)({ version: 1, mode: "bogus", maxNodeId: 1 })._tag).toBe(
      "None",
    )
  })
})

describe("ConfigCompaction engine/lcm normalization", () => {
  test("decodes all defaults and overrides", () => {
    expect(Schema.decodeUnknownSync(ConfigCompaction.Lcm)({})).toEqual({})
    const full = {
      chunkTokens: 8000,
      summaryTokens: 900,
      condenseFanIn: 3,
      maxExpandChars: 12000,
      summarizeTimeoutMs: 12345,
      summaryMaxOutputTokens: 16384,
      shadowBudgetTokens: 1000,
      headlessOnDegraded: "fail" as const,
      degradedWindow: 10,
      degradedStopShare: 0.3,
      degradedStopConsecutive: 3,
      degradedWarnShare: 0.18,
    }
    expect(Schema.decodeUnknownSync(ConfigCompaction.Lcm)(full)).toEqual(full)
    expect(Schema.decodeUnknownSync(ConfigCompaction.Info)({ engine: "shadow", lcm: full })).toEqual({
      engine: "shadow",
      lcm: full,
    })
  })

  test("normalize keeps allowlisted keys and diagnoses exact paths", () => {
    const normalized = ConfigNormalize.normalize({
      compaction: {
        engine: "lcm",
        lcm: { chunkTokens: 8000, summarizeTimeoutMs: 24_000 },
        auto: false,
        keep: { tokens: 1000 },
        buffer: "20%",
      },
    })
    expect(normalized.type).toBe("normalized")
    if (normalized.type !== "normalized") return
    expect(normalized.encoded.compaction).toEqual({
      auto: false,
      keep: { tokens: 1000 },
      buffer: "20%",
      engine: "lcm",
      lcm: { chunkTokens: 8000, summarizeTimeoutMs: 24_000 },
    })
    expect(normalized.diagnostics).toEqual([])

    const invalid = ConfigNormalize.normalize({
      compaction: {
        engine: "bogus",
        lcm: { chunkTokens: 0, softRatio: 1.2, headlessOnDegraded: "x", unknown: 1 },
      },
    })
    expect(invalid.type).toBe("normalized")
    if (invalid.type !== "normalized") return
    expect(invalid.encoded.compaction).toBeUndefined()
    expect(invalid.diagnostics.map((item) => [item.kind, item.path])).toEqual([
      ["invalid", ["compaction", "engine"]],
      ["invalid", ["compaction", "lcm", "chunkTokens"]],
      ["invalid", ["compaction", "lcm", "headlessOnDegraded"]],
      ["unsupported", ["compaction", "lcm", "softRatio"]],
      ["unsupported", ["compaction", "lcm", "unknown"]],
    ])
  })

  test("softRatio is unsupported and absent from defaults", () => {
    expect(Object.hasOwn(ConfigCompaction.Lcm.fields, "softRatio")).toBe(false)
    expect(Object.hasOwn(SessionLcm.DEFAULT_SETTINGS, "softRatio")).toBe(false)
    const result = ConfigNormalize.normalize({
      compaction: { engine: "lcm", lcm: { softRatio: 0.6 } },
    })
    expect(result.type).toBe("normalized")
    if (result.type !== "normalized") return
    expect(result.encoded.compaction).toEqual({ engine: "lcm" })
    expect(result.diagnostics.map((item) => [item.kind, item.path])).toEqual([
      ["unsupported", ["compaction", "lcm", "softRatio"]],
    ])
  })

  test("normalize diagnoses summarizeTimeoutMs below 3 ms per chunkToken and keeps valid fields", () => {
    const invalid = ConfigNormalize.normalize({
      compaction: {
        engine: "lcm",
        lcm: { chunkTokens: 8000, summarizeTimeoutMs: 5000, summaryTokens: 900 },
      },
    })
    expect(invalid.type).toBe("normalized")
    if (invalid.type !== "normalized") return
    expect(invalid.encoded.compaction).toEqual({
      engine: "lcm",
      lcm: { chunkTokens: 8000, summaryTokens: 900 },
    })
    expect(invalid.diagnostics.map((item) => [item.kind, item.path])).toEqual([
      ["invalid", ["compaction", "lcm", "summarizeTimeoutMs"]],
    ])

    const valid = ConfigNormalize.normalize({
      compaction: { engine: "lcm", lcm: { chunkTokens: 8000, summarizeTimeoutMs: 24_000 } },
    })
    expect(valid.type).toBe("normalized")
    if (valid.type !== "normalized") return
    expect(valid.encoded.compaction).toEqual({
      engine: "lcm",
      lcm: { chunkTokens: 8000, summarizeTimeoutMs: 24_000 },
    })
    expect(valid.diagnostics).toEqual([])
  })
})

describe("SessionLcm.resolveConfig", () => {
  test("exposes all defaults without keepTokens", () => {
    const resolved = SessionLcm.resolveConfig(SessionLcm.DEFAULT_SETTINGS, undefined, undefined)
    expect(resolved.ok).toBe(true)
    if (!resolved.ok) return
    expect(SessionLcm.DEFAULT_SETTINGS.engine).toBe("lcm")
    expect(resolved.engine).toBe("lcm")
    expect(resolved.manualOnly).toBe(false)
    expect(resolved.warning).toBeUndefined()
    expect(resolved.config).toEqual({
      engine: "lcm",
      chunkTokens: 30_000,
      summaryTokens: 1_200,
      condenseFanIn: 4,
      maxExpandChars: 8_000,
      summarizeTimeoutMs: 124_246,
      summaryMaxOutputTokens: 22_980,
      shadowBudgetTokens: 50_000,
      headlessOnDegraded: "continue",
      degradedWindow: 20,
      degradedStopShare: 0.25,
      degradedStopConsecutive: 2,
      degradedWarnShare: 0.15,
      contextScaffoldTokens: 20_565,
      maxBilledTokens: 1_350_000,
      summaryConcurrency: 4,
      maxCompactionMs: 420_000,
      precompute: false,
      tailToolMaxAgeMessages: 2,
      tailToolMaxTokens: 800,
      tailReasoningMaxTokens: 0,
    })
    expect("keepTokens" in resolved.config).toBe(false)
  })

  test("D-038 probe defaults use 1_350_000 billed tokens, 124_246 ms timeout, 22_980 cap and concurrency 4", () => {
    expect(SessionLcm.DEFAULT_SETTINGS.maxBilledTokens).toBe(1_350_000)
    expect(SessionLcm.DEFAULT_SETTINGS.summarizeTimeoutMs).toBe(124_246)
    expect(SessionLcm.DEFAULT_SETTINGS.maxCompactionMs).toBe(420_000)
    expect(SessionLcm.DEFAULT_SETTINGS.summaryConcurrency).toBe(4)
    expect(SessionLcm.minSummaryTimeoutMs(30_000)).toBe(90_000)
    expect(SessionLcm.MAX_SUMMARY_OUTPUT_TOKENS).toBe(22_980)
    expect(SessionLcm.DEFAULT_SETTINGS.summaryMaxOutputTokens).toBe(22_980)
    const resolved = SessionLcm.resolveConfig(SessionLcm.DEFAULT_SETTINGS, undefined, undefined)
    expect(resolved.ok).toBe(true)
    if (!resolved.ok) return
    expect(resolved.config.maxBilledTokens).toBe(1_350_000)
    expect(resolved.config.summarizeTimeoutMs).toBe(124_246)
    expect(resolved.config.summaryMaxOutputTokens).toBe(22_980)
    expect(resolved.config.maxCompactionMs).toBe(420_000)
  })

  test("resolveConfig enforces summarizeTimeoutMs >= 3 ms per chunkToken", () => {
    expect(SessionLcm.minSummaryTimeoutMs(1)).toBe(3)
    const tooShort = {
      ...SessionLcm.DEFAULT_SETTINGS,
      engine: "lcm" as const,
      chunkTokens: 40_000,
      summarizeTimeoutMs: 90_000,
    }
    expect(SessionLcm.resolveConfig(tooShort, undefined, undefined)).toEqual({
      ok: false,
      error: "lcm-config-invalid",
      option: "summarizeTimeoutMs",
    })
    expect(SessionLcm.resolveConfig(tooShort, "shadow", undefined)).toEqual({
      ok: false,
      error: "lcm-config-invalid",
      option: "summarizeTimeoutMs",
    })
    expect(
      SessionLcm.resolveConfig({ ...tooShort, chunkTokens: 30_000 }, undefined, undefined),
    ).toMatchObject({ ok: true, engine: "lcm" })
  })

  test("env invalid falls back to native with warning and beats mode/config", () => {
    const settings: SessionLcm.Settings = { ...SessionLcm.DEFAULT_SETTINGS, engine: "lcm" }
    expect(SessionLcm.resolveConfig(settings, "bogus", "active")).toEqual({
      ok: true,
      engine: "native",
      config: { ...SessionLcm.DEFAULT_SETTINGS, engine: "lcm" },
      manualOnly: false,
      warning: "lcm-engine-invalid",
    })
    expect(SessionLcm.resolveConfig(settings, "", undefined)).toMatchObject({
      ok: true,
      engine: "native",
      warning: "lcm-engine-invalid",
    })
  })

  test("precedence is env > mode > config", () => {
    const native: SessionLcm.Settings = { ...SessionLcm.DEFAULT_SETTINGS, engine: "native" }
    const lcm: SessionLcm.Settings = { ...SessionLcm.DEFAULT_SETTINGS, engine: "lcm" }
    expect(SessionLcm.resolveConfig(lcm, "shadow", "native")).toMatchObject({ ok: true, engine: "shadow" })
    expect(SessionLcm.resolveConfig(native, undefined, "active")).toMatchObject({
      ok: true,
      engine: "lcm",
      manualOnly: false,
    })
    expect(SessionLcm.resolveConfig(native, undefined, "manual")).toMatchObject({
      ok: true,
      engine: "lcm",
      manualOnly: true,
    })
    expect(SessionLcm.resolveConfig(lcm, undefined, "native")).toMatchObject({ ok: true, engine: "native" })
    expect(SessionLcm.resolveConfig(lcm, "native", undefined)).toMatchObject({ ok: true, engine: "native" })
    expect(SessionLcm.resolveConfig({ ...native, engine: "shadow" }, undefined, undefined)).toMatchObject({
      ok: true,
      engine: "shadow",
    })
  })

  test("invalid options fail closed with option name when engine is not native", () => {
    const cases: ReadonlyArray<[keyof SessionLcm.Settings, unknown]> = [
      ["chunkTokens", 0],
      ["chunkTokens", 1.5],
      ["summaryTokens", 0],
      ["condenseFanIn", 1],
      ["maxExpandChars", 0],
      ["maxExpandChars", 32_001],
      ["summarizeTimeoutMs", 0],
      ["summaryMaxOutputTokens", 0],
      ["summaryMaxOutputTokens", -1],
      ["summaryMaxOutputTokens", 1.5],
      ["shadowBudgetTokens", -1],
      ["headlessOnDegraded", "x"],
      ["degradedWindow", 0],
      ["degradedStopShare", 2],
      ["degradedStopConsecutive", 0],
      ["degradedWarnShare", 2],
      ["degradedWarnShare", -0.1],
      ["contextScaffoldTokens", -1],
      ["maxBilledTokens", 0],
      ["maxBilledTokens", -1],
      ["maxBilledTokens", 1.5],
      ["summaryConcurrency", 0],
      ["summaryConcurrency", -1],
      ["summaryConcurrency", 1.5],
      ["maxCompactionMs", 0],
      ["maxCompactionMs", -1],
      ["maxCompactionMs", 1.5],
      ["precompute", "true"],
      ["precompute", 1],
      ["tailToolMaxAgeMessages", -1],
      ["tailToolMaxAgeMessages", 1.5],
      ["tailToolMaxTokens", -1],
      ["tailToolMaxTokens", 0.5],
      ["tailReasoningMaxTokens", -1],
      ["tailReasoningMaxTokens", 2.5],
    ]
    for (const [option, value] of cases) {
      const settings = { ...SessionLcm.DEFAULT_SETTINGS, engine: "lcm" as const, [option]: value }
      expect(SessionLcm.resolveConfig(settings, undefined, undefined)).toEqual({
        ok: false,
        error: "lcm-config-invalid",
        option,
      })
      expect(SessionLcm.resolveConfig(settings, "shadow", undefined)).toEqual({
        ok: false,
        error: "lcm-config-invalid",
        option,
      })
      const native = { ...settings, engine: "native" as const }
      expect(SessionLcm.resolveConfig(native, undefined, undefined)).toMatchObject({ ok: true, engine: "native" })
      expect(SessionLcm.resolveConfig(settings, undefined, "native")).toMatchObject({ ok: true, engine: "native" })
    }
  })
})

describe("SessionLcm.resolveConfig properties", () => {
  test("engine precedence and option validation hold across generated inputs", () => {
    const engines: ReadonlyArray<SessionLcm.Engine> = ["native", "lcm", "shadow"]
    const modes: ReadonlyArray<SessionLcm.Mode | undefined> = [undefined, "active", "native", "manual"]
    const envs: ReadonlyArray<string | undefined> = [undefined, "", "bogus", "native", "lcm", "shadow"]
    const options: ReadonlyArray<keyof SessionLcm.Settings> = [
      "chunkTokens",
      "summaryTokens",
      "condenseFanIn",
      "maxExpandChars",
      "summarizeTimeoutMs",
      "summaryMaxOutputTokens",
      "shadowBudgetTokens",
      "headlessOnDegraded",
      "degradedWindow",
      "degradedStopShare",
      "degradedStopConsecutive",
      "degradedWarnShare",
      "maxBilledTokens",
      "summaryConcurrency",
      "maxCompactionMs",
      "precompute",
      "contextScaffoldTokens",
      "tailToolMaxAgeMessages",
      "tailToolMaxTokens",
      "tailReasoningMaxTokens",
    ]
    let seed = 7
    const next = () => {
      seed = (seed * 1103515245 + 12345) >>> 0
      return seed / 2 ** 32
    }
    const pick = <A>(items: ReadonlyArray<A>): A => items[Math.floor(next() * items.length)]

    const expected = (engine: SessionLcm.Engine, env: string | undefined, mode: SessionLcm.Mode | undefined) => {
      if (env !== undefined)
        return {
          engine: engines.includes(env as SessionLcm.Engine) ? (env as SessionLcm.Engine) : ("native" as const),
          warning: engines.includes(env as SessionLcm.Engine) ? undefined : ("lcm-engine-invalid" as const),
          manualOnly: false,
        }
      if (mode === "native") return { engine: "native" as const, warning: undefined, manualOnly: false }
      if (mode === "active") return { engine: "lcm" as const, warning: undefined, manualOnly: false }
      if (mode === "manual") return { engine: "lcm" as const, warning: undefined, manualOnly: true }
      return { engine, warning: undefined, manualOnly: false }
    }

    for (let i = 0; i < 300; i++) {
      const engine = pick(engines)
      const env = pick(envs)
      const mode = pick(modes)
      const want = expected(engine, env, mode)
      const valid = SessionLcm.resolveConfig({ ...SessionLcm.DEFAULT_SETTINGS, engine }, env, mode)
      expect(valid).toEqual({
        ok: true,
        engine: want.engine,
        config: { ...SessionLcm.DEFAULT_SETTINGS, engine: want.engine === "native" ? "lcm" : want.engine },
        manualOnly: want.manualOnly,
        ...(want.warning ? { warning: want.warning } : {}),
      })

      const option = pick(options)
      const invalid: SessionLcm.Settings = {
        ...SessionLcm.DEFAULT_SETTINGS,
        engine,
        [option]: option === "headlessOnDegraded" ? "x" : -1,
      }
      const resolved = SessionLcm.resolveConfig(invalid, env, mode)
      if (want.engine === "native") {
        expect(resolved).toMatchObject({ ok: true, engine: "native" })
      } else {
        expect(resolved).toEqual({ ok: false, error: "lcm-config-invalid", option })
      }
    }
  })
})

describe("ConfigObservers.lcm", () => {
  it.effect("applies engine and lcm options to SessionLcm.resolve()", () =>
    Effect.gen(function* () {
      const config = yield* Config.Test
      const lcm = yield* SessionLcm.Service
      yield* config.setEntries([
        document({
          engine: "lcm",
          lcm: {
            chunkTokens: 8000,
            summaryTokens: 900,
            condenseFanIn: 3,
                  maxExpandChars: 12000,
            summarizeTimeoutMs: 24_000,
            summaryMaxOutputTokens: 16_384,
            shadowBudgetTokens: 1000,
            headlessOnDegraded: "fail",
            degradedWindow: 10,
            degradedStopShare: 0.3,
            degradedStopConsecutive: 3,
            degradedWarnShare: 0.18,
            contextScaffoldTokens: 12_000,
            maxBilledTokens: 90_000,
            summaryConcurrency: 4,
            maxCompactionMs: 120_000,
            precompute: true,
            tailToolMaxAgeMessages: 2,
            tailToolMaxTokens: 800,
            tailReasoningMaxTokens: 0,
          },
        }),
      ])
      yield* ConfigObservers.lcm.effect(host())

      const resolved = yield* lcm.resolve()
      expect(resolved).toEqual({
        ok: true,
        engine: "lcm",
        manualOnly: false,
        config: {
          engine: "lcm",
          chunkTokens: 8000,
          summaryTokens: 900,
          condenseFanIn: 3,
              maxExpandChars: 12000,
          summarizeTimeoutMs: 24_000,
          summaryMaxOutputTokens: 16_384,
          shadowBudgetTokens: 1000,
          headlessOnDegraded: "fail",
          degradedWindow: 10,
          degradedStopShare: 0.3,
          degradedStopConsecutive: 3,
          degradedWarnShare: 0.18,
          contextScaffoldTokens: 12_000,
          maxBilledTokens: 90_000,
          summaryConcurrency: 4,
          maxCompactionMs: 120_000,
          precompute: true,
          tailToolMaxAgeMessages: 2,
          tailToolMaxTokens: 800,
          tailReasoningMaxTokens: 0,
        },
      })
    }),
  )

  it.effect("reads X2_LCM_ENGINE as kill-switch at resolve time", () =>
    Effect.gen(function* () {
      const config = yield* Config.Test
      const lcm = yield* SessionLcm.Service
      yield* config.setEntries([document({ engine: "lcm", lcm: { chunkTokens: 4000 } })])
      yield* ConfigObservers.lcm.effect(host())

      const original = process.env.X2_LCM_ENGINE
      try {
        process.env.X2_LCM_ENGINE = "native"
        expect(yield* lcm.resolve()).toMatchObject({ ok: true, engine: "native", manualOnly: false })
        process.env.X2_LCM_ENGINE = "shadow"
        expect(yield* lcm.resolve()).toMatchObject({ ok: true, engine: "shadow" })
        process.env.X2_LCM_ENGINE = "invalid"
        expect(yield* lcm.resolve()).toMatchObject({
          ok: true,
          engine: "native",
          warning: "lcm-engine-invalid",
        })
      } finally {
        if (original === undefined) delete process.env.X2_LCM_ENGINE
        else process.env.X2_LCM_ENGINE = original
      }
    }),
  )
})
