// X2Harness: локальная телеметрия через хуки плагина OpenCode v2.6.7 (дефолт off).
// Allowlist-поля, редакция секретов до записи, локальный JSONL вне git; fail-open.
import { createHash } from "node:crypto"
import { appendFileSync, mkdirSync, readdirSync, statSync, unlinkSync } from "node:fs"
import os from "node:os"
import path from "node:path"

const MAX_TEXT_CHARS = 200
const MAX_REDACT_INPUT_CHARS = 8192
const DAY_MS = 86400000
const FILE_TOOLS = new Set(["read", "write", "edit", "patch", "glob", "grep"])
const PATH_CLASSES = ["workspace", "tmp", "home", "outside", "unknown"]
const TELEMETRY_FILE_RE = /^telemetry-\d{4}-\d{2}-\d{2}\.jsonl$/

const REDACTION_RULES = [
  /sk-[A-Za-z0-9_-]{8,}/g,
  /Bearer\s+\S+/gi,
  /ghp_\w+/g,
  /github_pat_\w+/g,
  /AKIA[0-9A-Z]{16}/g,
  /AIza[0-9A-Za-z_-]{20,}/g,
  /xox[baprs]-[A-Za-z0-9-]+/g,
  /-----BEGIN [A-Z ]*PRIVATE KEY-----/g,
  /(password|token|cookie|authorization)\s*[:=]\s*\S+/gi,
]

/**
 * Редактирует известные маркеры секретов и обрезает строку до MAX_TEXT_CHARS.
 * @param {string} value
 * @returns {string}
 */
export function redactText(value) {
  if (typeof value !== "string") return ""
  let text = value.slice(0, MAX_REDACT_INPUT_CHARS)
  for (const rule of REDACTION_RULES) text = text.replace(rule, "[redacted]")
  return text.length > MAX_TEXT_CHARS ? text.slice(0, MAX_TEXT_CHARS) : text
}

/** @param {unknown} value */
function safeText(value) {
  if (typeof value !== "string" || !value) return undefined
  const redacted = redactText(value)
  return redacted || undefined
}

/**
 * @param {unknown} error
 * @returns {"permission_denied" | "timeout" | "command_failed" | "storage_error" | "other"}
 */
export function classifyError(error) {
  /** @type {string[]} */
  const parts = []
  if (typeof error === "string") parts.push(error)
  else if (error && typeof error === "object") {
    const record = error
    for (const key of ["name", "code", "message"]) {
      if (typeof record[key] === "string") parts.push(record[key])
    }
  }
  const text = parts.join(" ").toLowerCase()
  if (/permission|denied|eacces|eperm|forbidden|401|403/.test(text)) return "permission_denied"
  if (/timeout|timed out|etimedout|abort/.test(text)) return "timeout"
  if (/enospc|eio|storage|disk|write failed|filesystem|enoent/.test(text)) return "storage_error"
  if (/command|exit code|exited with|shell|spawn/.test(text)) return "command_failed"
  return "other"
}

/**
 * @param {string} workspace
 * @param {string} target
 * @returns {{ pathHash: string | null, pathClass: "workspace" | "home" | "tmp" | "outside" | "unknown" }}
 */
export function classifyPath(workspace, target) {
  const unknown = { pathHash: null, pathClass: "unknown" }
  if (typeof workspace !== "string" || typeof target !== "string" || !target) return unknown
  try {
    const root = path.resolve(workspace)
    const abs = path.isAbsolute(target) ? path.resolve(target) : path.resolve(root, target)
    const rel = path.relative(root, abs)
    if (rel === "" || (rel !== ".." && !rel.startsWith(".." + path.sep) && !path.isAbsolute(rel))) {
      const normalized = rel.split(path.sep).join("/").replace(/^\.\//, "")
      return {
        pathHash: createHash("sha256").update(normalized).digest("hex").slice(0, 16),
        pathClass: "workspace",
      }
    }
    const tmp = path.resolve(os.tmpdir())
    if (abs === tmp || abs.startsWith(tmp + path.sep) || abs === "/tmp" || abs.startsWith("/tmp/")) {
      return { pathHash: null, pathClass: "tmp" }
    }
    const home = path.resolve(os.homedir())
    if (
      abs === home ||
      abs.startsWith(home + path.sep) ||
      abs === "/home" ||
      abs.startsWith("/home/") ||
      target === "~" ||
      target.startsWith("~/")
    ) {
      return { pathHash: null, pathClass: "home" }
    }
    return { pathHash: null, pathClass: "outside" }
  } catch {
    return unknown
  }
}

/**
 * Удаляет старые и лишние файлы телеметрии; возвращает имена удалённых.
 * @param {string} dir
 * @param {number} now
 * @param {number} retentionDays
 * @param {number} maxBytes
 * @returns {string[]}
 */
export function pruneTelemetryFiles(dir, now, retentionDays, maxBytes) {
  /** @type {string[]} */
  const removed = []
  if (typeof dir !== "string" || typeof now !== "number" || !(retentionDays > 0) || !(maxBytes > 0)) return removed
  /** @type {Array<{ name: string, full: string, mtimeMs: number, size: number }>} */
  let candidates
  try {
    candidates = readdirSync(dir)
      .filter((name) => TELEMETRY_FILE_RE.test(name))
      .map((name) => {
        const full = path.join(dir, name)
        try {
          const info = statSync(full)
          return info.isFile() ? { name, full, mtimeMs: info.mtimeMs, size: info.size } : null
        } catch {
          console.warn(`[x2-telemetry] prune skipped: ${name}`)
          return null
        }
      })
      .filter((entry) => entry !== null)
  } catch {
    return removed
  }

  const ageLimitMs = retentionDays * DAY_MS
  /** @type {Array<{ name: string, full: string, mtimeMs: number, size: number }>} */
  let remaining = []
  for (const entry of candidates) {
    if (now - entry.mtimeMs > ageLimitMs) {
      try {
        unlinkSync(entry.full)
        removed.push(entry.name)
      } catch {
        console.warn(`[x2-telemetry] prune failed: ${entry.name}`)
        remaining.push(entry)
      }
    } else {
      remaining.push(entry)
    }
  }

  let total = remaining.reduce((sum, entry) => sum + entry.size, 0)
  remaining.sort((a, b) => b.mtimeMs - a.mtimeMs)
  while (total > maxBytes && remaining.length > 0) {
    const victim = remaining.pop()
    if (!victim) break
    try {
      unlinkSync(victim.full)
      removed.push(victim.name)
      total -= victim.size
    } catch {
      console.warn(`[x2-telemetry] prune failed: ${victim.name}`)
      break
    }
  }
  return removed
}

/** @param {Record<string, unknown>} options */
function positiveIntOption(options, name, fallback) {
  if (options[name] === undefined) return fallback
  const value = options[name]
  if (typeof value === "number" && Number.isInteger(value) && value > 0) return value
  throw new Error(`x2-telemetry: option ${name} must be a positive integer`)
}

/** @param {Record<string, unknown>} options */
function stringOption(options, name, fallback) {
  if (options[name] === undefined) return fallback
  const value = options[name]
  if (typeof value !== "string" || !value.trim()) {
    throw new Error(`x2-telemetry: option ${name} must be a non-empty string`)
  }
  return value
}

/** @param {Record<string, unknown>} options */
function optionalStringOption(options, name, fallback) {
  const value = options[name]
  if (value === undefined || value === null) return fallback
  if (typeof value !== "string") throw new Error(`x2-telemetry: option ${name} must be a string or null`)
  return value
}

/** @param {unknown} value */
function numberOrUndefined(value) {
  return typeof value === "number" && Number.isFinite(value) ? value : undefined
}

/** @param {number | undefined} current @param {number | undefined} previous */
function positiveDelta(current, previous) {
  if (current === undefined) return undefined
  const delta = current - (previous ?? 0)
  return delta > 1e-12 ? delta : undefined
}

/** @param {unknown} value */
function modelInfo(value) {
  if (!value || typeof value !== "object") return undefined
  const record = value
  /** @type {Record<string, string>} */
  const fields = {}
  const provider = safeText(record.provider ?? record.providerID)
  const model = safeText(record.model ?? record.id)
  const variant = safeText(record.variant)
  if (provider) fields.provider = provider
  if (model) fields.model = model
  if (variant) fields.variant = variant
  return Object.keys(fields).length > 0 ? fields : undefined
}

/** @param {unknown} input */
function fileTarget(input) {
  if (!input || typeof input !== "object") return undefined
  const record = input
  for (const key of ["path", "filePath", "file", "target", "pattern"]) {
    if (typeof record[key] === "string") return record[key]
  }
  return undefined
}

/** @param {unknown} resources @param {string} workspace */
function dominantClass(resources, workspace) {
  if (!Array.isArray(resources)) return "unknown"
  const found = new Set(
    resources
      .filter((item) => typeof item === "string")
      .map((item) => classifyPath(workspace, item).pathClass),
  )
  return PATH_CLASSES.find((cls) => found.has(cls)) ?? "unknown"
}

export default {
  id: "x2harness.telemetry",
  async setup(ctx) {
    const options = ctx.options && typeof ctx.options === "object" ? ctx.options : {}
    const enabled = options.enabled === undefined ? process.env.X2_TELEMETRY === "1" : options.enabled
    if (enabled !== true) return

    const stateHome =
      process.env.XDG_STATE_HOME || path.join(os.homedir(), ".local", "state", "oc-x2harness")
    const defaultDir = path.join(stateHome, "telemetry")
    const telemetryDir = stringOption(options, "telemetryDir", process.env.X2_TELEMETRY_DIR || defaultDir)
    const retentionDays = positiveIntOption(options, "retentionDays", 14)
    const maxBytes = positiveIntOption(options, "maxBytes", 50 * 1024 * 1024)
    const waveIDRaw = optionalStringOption(options, "waveID", process.env.X2_WAVE_ID ?? null)
    const approvalMode = optionalStringOption(options, "approvalMode", process.env.X2_APPROVALS_MODE ?? "inherit")
    const sandboxMode = optionalStringOption(options, "sandboxMode", process.env.X2_SANDBOX_MODE ?? "off")
    const waveID = waveIDRaw ? safeText(waveIDRaw) ?? null : null
    const workspace = path.resolve(String(options.workspace ?? ctx.location?.directory ?? process.cwd()))
    const harnessVersion = safeText(ctx.app?.version) ?? "unknown"

    try {
      mkdirSync(telemetryDir, { recursive: true })
      pruneTelemetryFiles(telemetryDir, Date.now(), retentionDays, maxBytes)
    } catch {
      console.warn("[x2-telemetry] telemetry directory unavailable; events skipped")
    }

    /** @param {string} event @param {unknown} sessionID @param {Record<string, unknown>} fields */
    const emit = (event, sessionID, fields) => {
      const record = {
        schema: 1,
        ts: new Date().toISOString(),
        event,
        sessionID: safeText(sessionID) ?? null,
        waveID,
        ...fields,
      }
      try {
        const filename = `telemetry-${new Date().toISOString().slice(0, 10)}.jsonl`
        appendFileSync(path.join(telemetryDir, filename), JSON.stringify(record) + "\n", "utf8")
      } catch {
        console.warn("[x2-telemetry] write failed; event skipped")
      }
    }

    /** @type {Map<string, number>} */
    const startedAt = new Map()
    /** @type {Set<string>} */
    const startedSessions = new Set()
    /** @type {Map<string, { agent: string, model?: Record<string, string>, harness: Record<string, string> }>} */
    const sessionMeta = new Map()
    /** @type {Map<string, { inputTokens?: number, outputTokens?: number, costUsd?: number }>} */
    const previousUsage = new Map()

    /** @param {unknown} sessionID @param {{ agent?: unknown, model?: unknown }} hints */
    const ensureSessionStart = (sessionID, hints = {}) => {
      const sid = safeText(sessionID)
      if (!sid || startedSessions.has(sid)) return
      startedSessions.add(sid)
      const agent = safeText(hints.agent) ?? "unknown"
      const model = modelInfo(hints.model)
      const harness = { version: harnessVersion }
      sessionMeta.set(sid, { agent, model, harness })
      /** @type {Record<string, unknown>} */
      const fields = { agent, harness }
      if (model) fields.model = model
      emit("session.start", sid, fields)
    }

    /** @param {unknown} event */
    const before = async (event) => {
      const record = event && typeof event === "object" ? event : {}
      const sid = safeText(record.sessionID)
      if (sid && record.id !== undefined) startedAt.set(`${sid}:${String(record.id)}`, Date.now())
      ensureSessionStart(sid, { agent: record.agent, model: record.model })
    }

    /** @param {unknown} event */
    const after = async (event) => {
      const record = event && typeof event === "object" ? event : {}
      const sid = safeText(record.sessionID)
      ensureSessionStart(sid, { agent: record.agent, model: record.model })
      const key = sid && record.id !== undefined ? `${sid}:${String(record.id)}` : undefined
      const start = key ? startedAt.get(key) : undefined
      if (key) startedAt.delete(key)
      const durationMs = start === undefined ? 0 : Math.max(0, Date.now() - start)
      const status = record.status === "completed" ? "ok" : "error"
      const tool = safeText(record.tool) ?? "unknown"
      /** @type {Record<string, unknown>} */
      const fields = { tool, status, durationMs }
      if (status === "error") fields.errorClass = classifyError(record.error)
      if (FILE_TOOLS.has(String(record.tool))) {
        const classified = classifyPath(workspace, fileTarget(record.input))
        fields.pathClass = classified.pathClass
        if (classified.pathHash) fields.pathHash = classified.pathHash
      }
      emit("tool.call", sid, fields)
      if (record.tool === "shell") {
        const cwd = record.input && typeof record.input === "object" ? record.input.cwd : undefined
        emit("shell.exec", sid, {
          cwdClass: typeof cwd === "string" ? classifyPath(workspace, cwd).pathClass : "unknown",
          sandboxMode: safeText(sandboxMode) ?? "off",
          status,
          durationMs,
        })
      }
    }

    /** @param {unknown} event */
    const evaluate = async (event) => {
      const record = event && typeof event === "object" ? event : {}
      const sid = safeText(record.sessionID)
      ensureSessionStart(sid, { agent: record.agent })
      emit("permission.decision", sid, {
        action: safeText(record.action) ?? "unknown",
        effect: safeText(record.effect) ?? "unknown",
        resourceClass: dominantClass(record.resources, workspace),
        mode: safeText(approvalMode) ?? "inherit",
      })
    }

    /** @param {unknown} event */
    const handleEvent = (event) => {
      const record = event && typeof event === "object" ? event : {}
      const data = record.data && typeof record.data === "object" ? record.data : {}
      const sid = safeText(data.sessionID)
      if (record.type === "session.status") {
        const status = data.status && typeof data.status === "object" ? data.status : {}
        if (status.type === "busy") ensureSessionStart(sid, { agent: data.agent, model: data.model })
        return
      }
      if (record.type === "session.idle") {
        if (!sid) return
        const meta = sessionMeta.get(sid) ?? { agent: "unknown", harness: { version: harnessVersion } }
        /** @type {Record<string, unknown>} */
        const fields = { agent: meta.agent, harness: { ...meta.harness } }
        if (meta.model) fields.model = { ...meta.model }
        startedSessions.delete(sid)
        sessionMeta.delete(sid)
        previousUsage.delete(sid)
        const callPrefix = `${sid}:`
        for (const key of startedAt.keys()) {
          if (key.startsWith(callPrefix)) startedAt.delete(key)
        }
        emit("session.end", sid, fields)
        return
      }
      if (record.type === "session.usage.updated") {
        if (!sid) return
        const tokens = data.tokens && typeof data.tokens === "object" ? data.tokens : {}
        const inputTokens = numberOrUndefined(tokens.input)
        const outputTokens = numberOrUndefined(tokens.output)
        const costUsd = numberOrUndefined(data.cost)
        if (inputTokens === undefined && outputTokens === undefined && costUsd === undefined) return
        const prev = previousUsage.get(sid) ?? {}
        /** @type {Record<string, unknown>} */
        const fields = {}
        const inputDelta = positiveDelta(inputTokens, prev.inputTokens)
        const outputDelta = positiveDelta(outputTokens, prev.outputTokens)
        const costDelta = positiveDelta(costUsd, prev.costUsd)
        if (inputDelta !== undefined) fields.inputTokens = inputDelta
        if (outputDelta !== undefined) fields.outputTokens = outputDelta
        if (costDelta !== undefined) fields.costUsd = costDelta
        previousUsage.set(sid, {
          inputTokens: inputTokens ?? prev.inputTokens,
          outputTokens: outputTokens ?? prev.outputTokens,
          costUsd: costUsd ?? prev.costUsd,
        })
        if (Object.keys(fields).length > 0) emit("cost.usage", sid, fields)
      }
    }

    const controller = new AbortController()
    const stream = ctx.event.subscribe({
      types: ["session.status", "session.idle", "session.usage.updated"],
      signal: controller.signal,
    })
    const subscriptionTask = (async () => {
      try {
        for await (const event of stream) handleEvent(event)
      } catch (error) {
        console.warn(`[x2-telemetry] event subscription stopped: ${error?.message ?? error}`)
      }
    })()

    const registrations = await Promise.all([
      ctx.tool.hook("execute.before", before),
      ctx.tool.hook("execute.after", after),
      ctx.permission.hook("evaluate", evaluate),
    ])

    let cleaned = false
    return async () => {
      if (cleaned) return
      cleaned = true
      controller.abort()
      for (const registration of registrations) await registration?.dispose?.()
      await subscriptionTask
    }
  },
}
