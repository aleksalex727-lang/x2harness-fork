export * as SessionLcmState from "./session-lcm.js"

import { Schema } from "effect"
import { NonNegativeInt, optional } from "./schema.js"

export const Engine = Schema.Literals(["native", "lcm", "shadow"]).annotate({
  identifier: "SessionLcmState.Engine",
})
export type Engine = typeof Engine.Type

export const Mode = Schema.Literals(["active", "native", "manual"]).annotate({
  identifier: "SessionLcmState.Mode",
})
export type Mode = typeof Mode.Type

export const HeadlessOnDegraded = Schema.Literals(["continue", "fail"]).annotate({
  identifier: "SessionLcmState.HeadlessOnDegraded",
})
export type HeadlessOnDegraded = typeof HeadlessOnDegraded.Type

export const NodeKind = Schema.Literals(["leaf", "condensed"]).annotate({
  identifier: "SessionLcmState.NodeKind",
})
export type NodeKind = typeof NodeKind.Type

export const NodeID = Schema.String.check(Schema.isPattern(/^s[1-9]\d*$/u)).annotate({
  identifier: "SessionLcmState.NodeID",
})
export type NodeID = typeof NodeID.Type

export const ModelRef = Schema.Struct({
  providerID: Schema.String,
  id: Schema.String,
}).annotate({ identifier: "SessionLcmState.ModelRef" })
export interface ModelRef extends Schema.Schema.Type<typeof ModelRef> {}

export const Level = Schema.Int.check(Schema.isGreaterThanOrEqualTo(1))
export const Version = Schema.Literal(1)

export const FailureReason = Schema.Literals([
  "timeout",
  "empty",
  "invalid",
  "template",
  "model-error",
  "budget-time",
]).annotate({ identifier: "SessionLcmState.FailureReason" })
export type FailureReason = typeof FailureReason.Type

/** Numeric/closed-set metadata for a degraded L3 summary; never carries message text. */
export const NodeFailure = Schema.Struct({
  reason: FailureReason,
  chunkMessages: NonNegativeInt,
  chunkChars: NonNegativeInt,
  durationMs: NonNegativeInt,
  tokens: NonNegativeInt,
}).annotate({ identifier: "SessionLcmState.NodeFailure" })
export interface NodeFailure extends Schema.Schema.Type<typeof NodeFailure> {}

export const FailureReasons = Schema.Record(FailureReason, NonNegativeInt).annotate({
  identifier: "SessionLcmState.FailureReasons",
})
export type FailureReasons = typeof FailureReasons.Type

export const Node = Schema.Struct({
  kind: NodeKind,
  messageIds: Schema.Array(Schema.String),
  childIds: Schema.Array(NodeID),
  summary: Schema.String,
  tokens: NonNegativeInt,
  level: Level,
  degraded: Schema.Boolean,
  model: ModelRef.pipe(optional),
  failure: NodeFailure.pipe(optional),
  createdAt: NonNegativeInt,
}).annotate({ identifier: "SessionLcmState.Node" })
export interface Node extends Schema.Schema.Type<typeof Node> {}

export const Document = Schema.Struct({
  version: Version,
  rev: NonNegativeInt,
  nextId: Schema.Int.check(Schema.isGreaterThanOrEqualTo(1)),
  nodes: Schema.Record(NodeID, Node),
  roots: Schema.Array(NodeID),
  prefixRewrittenAtCompaction: Schema.Boolean.pipe(optional).annotate({
    description: "True when the last compaction rewrote the root prefix by condensing old roots.",
  }),
}).annotate({ identifier: "SessionLcmState.Document" })
export interface Document extends Schema.Schema.Type<typeof Document> {}

export const Control = Schema.Struct({
  version: Version,
  mode: Mode.pipe(optional),
  degradedAckSeq: NonNegativeInt.pipe(optional),
  degradedWarnSeq: NonNegativeInt.pipe(optional),
  maxNodeId: NonNegativeInt,
  shadowTokensUsed: NonNegativeInt.pipe(optional),
}).annotate({ identifier: "SessionLcmState.Control" })
export interface Control extends Schema.Schema.Type<typeof Control> {}

export const NodeView = Schema.Struct({ id: NodeID, ...Node.fields }).annotate({
  identifier: "SessionLcmState.NodeView",
})
export interface NodeView extends Schema.Schema.Type<typeof NodeView> {}

/** Maximum characters per `lcm_expand` page; the default remains `compaction.lcm.maxExpandChars`. */
export const EXPAND_MAX_CHARS = 128_000

const NonNegativeFinite = Schema.Finite.check(Schema.isGreaterThanOrEqualTo(0))

export const ContextBreakdown = Schema.Struct({
  actual: Schema.NullOr(NonNegativeFinite),
  model: NonNegativeFinite,
  scaffold: NonNegativeFinite,
  graph: NonNegativeFinite,
  tail: NonNegativeFinite,
  estimated: NonNegativeFinite,
  modelDrift: Schema.Boolean,
  weightsVersion: Schema.String,
}).annotate({ identifier: "SessionLcmState.ContextBreakdown" })
export interface ContextBreakdown extends Schema.Schema.Type<typeof ContextBreakdown> {}

export const Status = Schema.Struct({
  engine: Engine,
  configuredEngine: Engine,
  manualOnly: Schema.Boolean,
  roots: Schema.Array(NodeView),
  nodes: Schema.Array(NodeView),
  tokensEstimated: NonNegativeInt,
  context: ContextBreakdown.pipe(optional),
  degraded: Schema.Struct({
    total: NonNegativeInt,
    window: NonNegativeInt,
    share: Schema.Finite.check(Schema.isBetween({ minimum: 0, maximum: 1 })),
    consecutive: NonNegativeInt,
    stop: Schema.Boolean,
    warning: Schema.Boolean.pipe(optional),
  }),
  metrics: Schema.Struct({
    compactions: NonNegativeInt,
    degradedCount: NonNegativeInt,
    expandCalls: NonNegativeInt,
    expandHits: NonNegativeInt,
    shadowTokensUsed: NonNegativeInt,
    modelDriftCount: NonNegativeInt.pipe(optional).annotate({
      description:
        "Snapshot of the last answered context (1 when context.modelDrift is true, else 0), not a cumulative session counter.",
    }),
    prefixRewrittenAtCompaction: Schema.Boolean.pipe(optional).annotate({
      description: "Snapshot of the last compaction (false when no root prefix rewrite occurred).",
    }),
    billedTokensSpent: NonNegativeInt.pipe(optional).annotate({
      description: "Billed tokens reported or reserved by the last LCM compaction.",
    }),
    attempts: NonNegativeInt.pipe(optional).annotate({
      description: "Summary calls launched by the last LCM compaction.",
    }),
    reason: Schema.Literals(["budget-exceeded", "interrupted", "timeout"]).pipe(optional).annotate({
      description: "Why the last LCM compaction stopped, when it stopped before completing.",
    }),
    failureReasons: FailureReasons.pipe(optional).annotate({
      description: "Counts of closed-set L3 failure reasons across nodes, without message content.",
    }),
  }),
}).annotate({ identifier: "SessionLcmState.Status" })
export interface Status extends Schema.Schema.Type<typeof Status> {}
