export * as ConfigCompaction from "./compaction.js"

import { Schema } from "effect"
import { NonNegativeInt, optional } from "../schema.js"

export class Keep extends Schema.Class<Keep>("Config.Compaction.Keep")({
  tokens: NonNegativeInt.pipe(optional),
}) {}

/** A share of the model's window such as "20%" or "12.5%", from 1% up to but not including 100%. */
export const Percent = Schema.String.check(Schema.isPattern(/^([1-9]\d?(\.\d+)?)%$/u)).annotate({
  identifier: "Config.Compaction.Percent",
})
export type Percent = typeof Percent.Type

export const Engine = Schema.Literals(["native", "lcm", "shadow"]).annotate({
  identifier: "Config.Compaction.Engine",
})
export type Engine = typeof Engine.Type

const PositiveInt = Schema.Int.check(Schema.isGreaterThan(0))
const FanIn = Schema.Int.check(Schema.isGreaterThanOrEqualTo(2))
const SoftRatio = Schema.Finite.check(Schema.isBetween({ minimum: 0.1, maximum: 0.99 }))
const ExpandChars = Schema.Int.check(Schema.isBetween({ minimum: 1, maximum: 32000 }))
const StopShare = Schema.Finite.check(Schema.isBetween({ minimum: 0, maximum: 1 }))
const HeadlessOnDegraded = Schema.Literals(["continue", "fail"])

export class Lcm extends Schema.Class<Lcm>("Config.Compaction.Lcm")({
  chunkTokens: PositiveInt.pipe(optional).annotate({
    description: "Maximum tokens per LCM summary chunk (default: 30000).",
  }),
  summaryTokens: PositiveInt.pipe(optional),
  condenseFanIn: FanIn.pipe(optional),
  softRatio: SoftRatio.pipe(optional),
  maxExpandChars: ExpandChars.pipe(optional),
  summarizeTimeoutMs: PositiveInt.pipe(optional).annotate({
    description: "Timeout for one LCM summary call in milliseconds (default: 124246; at least 3 ms per chunkTokens).",
  }),
  shadowBudgetTokens: NonNegativeInt.pipe(optional),
  headlessOnDegraded: HeadlessOnDegraded.pipe(optional),
  degradedWindow: PositiveInt.pipe(optional),
  degradedStopShare: StopShare.pipe(optional),
  degradedStopConsecutive: PositiveInt.pipe(optional),
  degradedWarnShare: StopShare.pipe(optional).annotate({
    description: "Degraded node share at which status warns (default: 0.15).",
  }),
  contextScaffoldTokens: NonNegativeInt.pipe(optional),
  maxBilledTokens: PositiveInt.pipe(optional).annotate({
    description: "Maximum billed tokens allowed for one LCM compaction (default: 1350000).",
  }),
  summaryConcurrency: PositiveInt.pipe(optional).annotate({
    description: "Maximum number of independent LCM summary calls running at once (default: 4).",
  }),
  summaryMaxOutputTokens: PositiveInt.pipe(optional).annotate({
    description: "Completion budget (reasoning + visible summary) of one LCM summary call (default: 22980).",
  }),
  maxCompactionMs: PositiveInt.pipe(optional).annotate({
    description: "Hard deadline for one LCM compaction in milliseconds (default: 420000).",
  }),
  precompute: Schema.Boolean.pipe(optional).annotate({
    description: "Allow idempotent deferred background LCM precompute (default: false; gated by double-billing test).",
  }),
  tailToolMaxAgeMessages: NonNegativeInt.pipe(optional).annotate({
    description: "Replace tail tool results at least N displayed messages old with an omission marker (0 disables; default: 2, R4).",
  }),
  tailToolMaxTokens: NonNegativeInt.pipe(optional).annotate({
    description: "Cap each newer tail tool result at this many g0-v1 tokens (0 disables; default: 800, R4).",
  }),
  tailReasoningMaxTokens: NonNegativeInt.pipe(optional).annotate({
    description: "Cap each tail assistant reasoning section at this many g0-v1 tokens (0 disables; default: 0).",
  }),
}) {}

export class Info extends Schema.Class<Info>("Config.Compaction")({
  auto: Schema.Boolean.pipe(optional),
  background: Schema.Boolean.pipe(optional).annotate({
    description:
      "Write the summary in the background as the session nears automatic compaction, so it does not wait for one (default: true). A summary that is never used still costs tokens.",
  }),
  keep: Keep.pipe(optional),
  buffer: Schema.Union([Percent, NonNegativeInt]).pipe(optional).annotate({
    description:
      'Room kept free below the model\'s context window before automatic compaction, as a share of the window from "1%" to "99%", such as "20%" to compact at 80% full. A token count is also accepted.',
  }),
  engine: Engine.pipe(optional).annotate({
    description: "Compaction engine: native summary, lossless context management, or shadow comparison (default: lcm).",
  }),
  lcm: Lcm.pipe(optional).annotate({
    description: "Lossless context management tuning, used when compaction.engine is lcm or shadow.",
  }),
}) {}
