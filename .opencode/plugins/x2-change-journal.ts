// X2Harness: server-side change journal for write/edit/patch with read-only review and user-only undo.
import { createHash } from "node:crypto"
import {
  chmodSync,
  closeSync,
  lstatSync,
  mkdirSync,
  openSync,
  readFileSync,
  realpathSync,
  statSync,
  unlinkSync,
  writeFileSync,
} from "node:fs"
import os from "node:os"
import path from "node:path"

const OP_PREFIX = "x2-change-journal:op:"
const META_KEY = "x2-change-journal:meta"
const TX_KEY = "x2-change-journal:tx"
const WATCHED = new Set(["write", "edit", "patch"])
const SCAN_LIMIT = 100
const PENDING_MAX = 64
const PENDING_TTL_MS = 60_000

function positiveIntOption(options, name, fallback) {
  const value = options[name]
  if (value === undefined) return fallback
  if (typeof value === "number" && Number.isInteger(value) && value > 0) return value
  throw new Error(`x2-change-journal: option ${name} must be an integer > 0`)
}

function linesOf(text) {
  if (typeof text !== "string" || text === "") return []
  const lines = text.split("\n")
  if (lines[lines.length - 1] === "") lines.pop()
  return lines
}

function sequenceOf(id) {
  const parts = String(id).split("_")
  return Number(parts[parts.length - 1]) || 0
}

function sortOps(list) {
  return list
    .filter((op) => op && typeof op === "object" && typeof op.id === "string" && Array.isArray(op.files))
    .sort((a, b) => String(a.createdAt ?? "").localeCompare(String(b.createdAt ?? "")) || sequenceOf(a.id) - sequenceOf(b.id))
}

function quoteArg(value) {
  const escaped = value.replace(/\\/g, "\\\\").replace(/"/g, '\\"')
  return /[\s"'\\]/.test(value) ? `"${escaped}"` : escaped
}

function tokenize(text) {
  const tokens = []
  let current = ""
  let quote = null
  let started = false
  const chars = Array.from(String(text ?? ""))
  for (let i = 0; i < chars.length; i++) {
    const ch = chars[i]
    if (ch === "\\" && quote !== "'" && i + 1 < chars.length) {
      current += chars[++i]
      started = true
      continue
    }
    if (quote !== null) {
      if (ch === quote) quote = null
      else {
        current += ch
        started = true
      }
      continue
    }
    if (ch === '"' || ch === "'") {
      quote = ch
      started = true
      continue
    }
    if (/\s/.test(ch)) {
      if (started) {
        tokens.push(current)
        current = ""
        started = false
      }
      continue
    }
    current += ch
    started = true
  }
  if (quote !== null) return { error: "unterminated quote" }
  if (started) tokens.push(current)
  return { tokens }
}

function stripCommandName(tokens, name) {
  return tokens.length > 0 && tokens[0] === `/${name}` ? tokens.slice(1) : tokens
}

function cleanPath(raw) {
  return String(raw)
    .trim()
    .replace(/^`|`$/g, "")
    .replace(/^["']|["']$/g, "")
}

function parseTargets(tool, input) {
  if (!input || typeof input !== "object") return []
  if (tool === "write" || tool === "edit") {
    return typeof input.path === "string" && cleanPath(input.path) ? [cleanPath(input.path)] : []
  }
  if (tool !== "patch" || typeof input.patchText !== "string") return []
  const paths = []
  const add = (raw) => {
    const value = cleanPath(raw)
    if (value && !paths.includes(value)) paths.push(value)
  }
  for (const line of input.patchText.split("\n")) {
    const header = line.match(/^\*\*\* (?:Add|Delete|Update) File:\s*(.+?)\s*$/)
    if (header) {
      add(header[1])
      continue
    }
    const move = line.match(/^\*\*\* Move to:\s*(.+?)\s*$/)
    if (move) add(move[1])
  }
  return paths
}

function resolveTarget(realRoot, raw) {
  const abs = path.resolve(realRoot, raw)
  const rel = path.relative(realRoot, abs)
  if (!rel || rel === ".." || rel.startsWith(`..${path.sep}`) || path.isAbsolute(rel)) {
    return { reason: "outside workspace" }
  }
  let current = realRoot
  for (const segment of rel.split(path.sep)) {
    current = path.join(current, segment)
    try {
      if (lstatSync(current).isSymbolicLink()) return { reason: "symlink" }
    } catch (error) {
      if (error && error.code === "ENOENT") break
      return { reason: "unreadable" }
    }
  }
  try {
    const realRel = path.relative(realRoot, realpathSync(abs))
    if (realRel === ".." || realRel.startsWith(`..${path.sep}`) || path.isAbsolute(realRel)) {
      return { reason: "outside workspace" }
    }
  } catch (error) {
    if (!error || error.code !== "ENOENT") return { reason: "unreadable" }
  }
  return { path: rel.split(path.sep).join("/"), full: abs }
}

function readSnapshot(full, maxFileBytes) {
  let stat
  try {
    stat = lstatSync(full)
  } catch (error) {
    if (error && error.code === "ENOENT") return { text: null }
    return { reason: "unreadable" }
  }
  if (stat.isSymbolicLink()) return { reason: "symlink" }
  if (!stat.isFile()) return { reason: "unreadable" }
  if (stat.size > maxFileBytes) return { reason: "too large" }
  let buffer
  try {
    buffer = readFileSync(full)
  } catch {
    return { reason: "unreadable" }
  }
  if (buffer.length > maxFileBytes) return { reason: "too large" }
  if (buffer.includes(0)) return { reason: "binary" }
  try {
    return { text: new TextDecoder("utf-8", { fatal: true }).decode(buffer), mode: stat.mode & 0o777 }
  } catch {
    return { reason: "binary" }
  }
}

/** @param {unknown} value @returns {number | undefined} */
function validMode(value) {
  return Number.isInteger(value) && value >= 0 && value <= 0o777 ? value : undefined
}

function compactDiff(beforeLines, afterLines, limit) {
  let prefix = 0
  while (
    prefix < Math.min(beforeLines.length, afterLines.length) &&
    beforeLines[prefix] === afterLines[prefix]
  ) {
    prefix++
  }
  let suffix = 0
  while (
    suffix < Math.min(beforeLines.length - prefix, afterLines.length - prefix) &&
    beforeLines[beforeLines.length - 1 - suffix] === afterLines[afterLines.length - 1 - suffix]
  ) {
    suffix++
  }
  const show = (line) => line.replace(/\r/g, "\\r")
  const removed = beforeLines.slice(prefix, beforeLines.length - suffix).map((line) => `-${show(line)}`)
  const added = afterLines.slice(prefix, afterLines.length - suffix).map((line) => `+${show(line)}`)
  const all = [...removed, ...added]
  return { body: all.slice(0, limit), truncated: all.length - Math.min(all.length, limit) }
}

/** @param {unknown} error @returns {string} */
export function sanitizeFsError(error) {
  const code = error && typeof error === "object" && "code" in error ? String(error.code) : ""
  if (code === "EACCES" || code === "EPERM") return "permission denied"
  if (code === "ENOSPC") return "no space left"
  if (code === "EROFS") return "read-only file system"
  if (code === "ENOENT" || code === "ENOTDIR") return "missing path"
  return "other error"
}

/**
 * @param {string} root
 * @param {string} [dir]
 * @param {string | number} [uid]
 * @returns {string}
 */
export function journalLockPath(root, dir, uid) {
  const hash = createHash("sha256").update(String(root)).digest("hex").slice(0, 16)
  return path.join(dir ?? os.tmpdir(), `x2-change-journal-${hash}-${String(uid ?? process.getuid?.() ?? "na")}.lock`)
}

class JournalLockError extends Error {
  /** @param {"busy" | "failed"} kind @param {unknown} [cause] */
  constructor(kind, cause) {
    super(kind === "busy" ? "journal busy" : "journal lock failed")
    this.name = "JournalLockError"
    /** @type {"busy" | "failed"} */
    this.kind = kind
    /** @type {unknown} */
    this.cause = cause
  }
}

function lockBusyMessage() {
  return "journal busy: another process is modifying the change journal; no files changed; retry"
}

function lockFailedMessage(cause) {
  const reason = sanitizeFsError(cause)
  const next =
    reason === "permission denied"
      ? "  next: check lock directory permissions, then retry"
      : "  next: check lock directory availability and server log, then retry"
  return [`journal lock failed: ${reason}; no files changed`, next].join("\n")
}

/**
 * @param {{ text: string | null } | { reason: string }} snapshot
 * @param {{ existedBefore: boolean; before: string | null; existsAfter: boolean; after: string | null }} item
 * @returns {"applied" | "reverted" | "unknown"}
 */
export function classifyRevertFate(snapshot, item) {
  if ("text" in snapshot) {
    if (snapshot.text === (item.existsAfter ? item.after : null)) return "applied"
    if (snapshot.text === (item.existedBefore ? item.before : null)) return "reverted"
  }
  return "unknown"
}

/**
 * @param {{ text: string | null } | { reason: string }} snapshot
 * @param {{ existedBefore: boolean; existsAfter: boolean; after: string | null }} item
 * @returns {null | { category: "changed externally", cause: string }}
 */
export function checkAfterState(snapshot, item) {
  if ("reason" in snapshot) return { category: "changed externally", cause: snapshot.reason }
  if (!item.existsAfter) {
    return snapshot.text === null ? null : { category: "changed externally", cause: "unexpectedly present" }
  }
  if (snapshot.text === null) return { category: "changed externally", cause: "unexpectedly missing" }
  return snapshot.text === item.after ? null : { category: "changed externally", cause: "content changed" }
}

/**
 * @param {{ text: string | null } | { reason: string }} snapshot
 * @param {{ existedBefore: boolean; before: string | null; existsAfter: boolean; after: string | null }} item
 * @returns {"unchanged" | "restore" | "changed externally"}
 */
export function classifyCompensation(snapshot, item) {
  const fate = classifyRevertFate(snapshot, item)
  if (fate === "applied") return "unchanged"
  if (fate === "reverted") return "restore"
  return "changed externally"
}

/**
 * @param {number} maxFileBytes
 * @param {{ before: string | null; after: string | null }} item
 * @returns {number}
 */
export function snapshotLimit(maxFileBytes, item) {
  return Math.max(
    maxFileBytes,
    Buffer.byteLength(item.after ?? "", "utf8"),
    Buffer.byteLength(item.before ?? "", "utf8"),
  )
}

/**
 * @param {{
 *   id: string; retryCommand: string;
 *   failed: { path: string; category: string; cause: string }[];
 *   rolledBack: string[]; unchanged: string[];
 *   rollbackFailed: { path: string; category: string; cause: string }[];
 *   notes: string[]; remainingApplied: string[]; reverted: string[]; unknown: string[];
 *   journalUnsaved?: boolean;
 * }} input
 * @returns {string}
 */
export function formatRevertFailure(input) {
  const lines = [`revert failed ${input.id}:`]
  for (const failure of input.failed) {
    lines.push(`  failed: ${failure.path}: ${failure.category} (${failure.cause})`)
  }
  for (const file of input.rolledBack) lines.push(`  rolled back: ${file}`)
  for (const file of input.unchanged) lines.push(`  unchanged: ${file}`)
  for (const failure of input.rollbackFailed) {
    lines.push(`  rollback failed: ${failure.path}: ${failure.category} (${failure.cause})`)
  }
  for (const note of input.notes) lines.push(`  ${note}`)
  if (input.rollbackFailed.length > 0) {
    lines.push("  rollback incomplete; mixed states — see /x2-changes")
    if (input.journalUnsaved) {
      lines.push(
        "  warning: journal entry not saved; files may have changed, journal will be reconciled on next access",
      )
    }
    if (input.remainingApplied.length > 0) lines.push(`  next: fix the cause, then ${input.retryCommand}`)
    for (const file of input.unknown) {
      lines.push(
        `  next: ${file}: content is unknown (does not match before or after); restore from git/backup, automatic undo is not possible`,
      )
    }
  } else {
    const inAfter = input.rolledBack.length + input.unchanged.length
    lines.push(inAfter > 0 ? `  no files changed; ${inAfter} file(s) in after state` : "  no files changed")
    for (const file of input.reverted) lines.push(`  already in before state: ${file} (no action needed)`)
    if (input.journalUnsaved) {
      lines.push(
        "  warning: journal entry not saved; files were not changed, journal will be reconciled on next access",
      )
    }
    if (input.remainingApplied.length > 0) lines.push(`  next: fix the cause, then ${input.retryCommand}`)
    for (const file of input.unknown) {
      lines.push(
        `  next: ${file}: content is unknown (does not match before or after); restore from git/backup, automatic undo is not possible`,
      )
    }
  }
  return lines.join("\n")
}

/**
 * @param {{ path: string; full: string }} action
 * @param {boolean} exists
 * @param {string | null} text
 * @param {number} [mode]
 * @returns {{ category: string; cause: string } | null}
 */
function applyFileState(action, exists, text, mode) {
  if (!exists) {
    try {
      unlinkSync(action.full)
      return null
    } catch (error) {
      return { category: "delete failed", cause: sanitizeFsError(error) }
    }
  }
  try {
    mkdirSync(path.dirname(action.full), { recursive: true })
  } catch (error) {
    return { category: "mkdir failed", cause: sanitizeFsError(error) }
  }
  try {
    writeFileSync(action.full, text ?? "", "utf8")
    if (mode !== undefined) chmodSync(action.full, mode & 0o777)
    return null
  } catch (error) {
    return { category: "write failed", cause: sanitizeFsError(error) }
  }
}

export default {
  id: "x2harness.change-journal",
  async setup(ctx) {
    const options = ctx.options && typeof ctx.options === "object" ? ctx.options : {}
    const enabled =
      options.enabled === undefined ? process.env.X2_CHANGE_JOURNAL === "1" : options.enabled === true
    const disabledMessage = () => "journal: disabled (set X2_CHANGE_JOURNAL=1 or options.enabled: true)"
    const warn = (reason) => console.warn(`[x2-change-journal] ${reason}; continuing fail-open`)

    const maxFileBytes = positiveIntOption(options, "maxFileBytes", 262144)
    const maxOperations = positiveIntOption(options, "maxOperations", 50)
    const maxDiffLines = positiveIntOption(options, "maxDiffLines", 200)
    const lockTimeoutMs = positiveIntOption(options, "lockTimeoutMs", 2000)
    const lockStaleMs = positiveIntOption(options, "lockStaleMs", 60000)

    let realRoot
    try {
      realRoot = realpathSync(path.resolve(String(ctx.location?.directory ?? process.cwd())))
    } catch {
      realRoot = path.resolve(String(ctx.location?.directory ?? process.cwd()))
    }

    const lockDir =
      typeof process.env.X2_CHANGE_JOURNAL_LOCK_DIR === "string" && process.env.X2_CHANGE_JOURNAL_LOCK_DIR !== ""
        ? process.env.X2_CHANGE_JOURNAL_LOCK_DIR
        : os.tmpdir()
    const lockPath = journalLockPath(realRoot, lockDir)

    const commandRegistration = await ctx.command.transform((editor) => {
      editor.add({
        name: "x2-changes",
        description: "Show change journal status, operations or diff (read-only)",
        execute: async (input) => {
          const text = enabled
            ? await changesCommand(input)
            : disabledMessage()
          await ctx.session.synthetic({ sessionID: input.sessionID, text, description: "x2-changes", resume: false })
        },
      })
      editor.add({
        name: "x2-undo",
        description: "Undo a file or operation from the current session: /x2-undo <id> [file] [--all] [--delete]",
        execute: async (input) => {
          const text = enabled
            ? await undoCommand(input)
            : disabledMessage()
          await ctx.session.synthetic({ sessionID: input.sessionID, text, description: "x2-undo", resume: false })
        },
      })
    })

    if (!enabled) return () => commandRegistration?.dispose?.()

    let counter = 0
    const nextID = () => `chg_${Date.now().toString(36)}_${++counter}`
    const pending = new Map()
    const prunePending = (now) => {
      for (const [key, entry] of pending) {
        if (now - entry.at > PENDING_TTL_MS) pending.delete(key)
      }
      while (pending.size >= PENDING_MAX) pending.delete(pending.keys().next().value)
    }
    let journalTail = Promise.resolve()
    let lockSeq = 0
    let unrecorded = 0

    const enqueue = (task) => {
      const next = journalTail.then(task, task)
      journalTail = next.catch(() => {})
      return next
    }

    const quiet = (fn) => {
      try {
        fn()
        return null
      } catch (error) {
        return error
      }
    }

    const isEnoent = (error) =>
      Boolean(error && typeof error === "object" && "code" in error && error.code === "ENOENT")

    const readLockRecord = () => {
      let raw
      try {
        raw = readFileSync(lockPath, "utf8")
      } catch (error) {
        return { ok: false, cause: error }
      }
      try {
        const parsed = JSON.parse(raw)
        if (parsed && typeof parsed === "object" && Number.isInteger(parsed.pid)) {
          return { ok: true, raw, pid: parsed.pid }
        }
      } catch {
        return { ok: true, raw, pid: null }
      }
      return { ok: true, raw, pid: null }
    }

    const isPidAlive = (pid) => {
      if (!Number.isInteger(pid) || pid <= 0) return false
      try {
        process.kill(pid, 0)
        return true
      } catch (error) {
        return !(error && typeof error === "object" && "code" in error && error.code === "ESRCH")
      }
    }

    const clearStaleLock = (expectedRaw) => {
      let current
      try {
        current = readFileSync(lockPath, "utf8")
      } catch (error) {
        if (isEnoent(error)) return null
        return error
      }
      if (current !== expectedRaw) return null
      try {
        unlinkSync(lockPath)
        return null
      } catch (error) {
        if (isEnoent(error)) return null
        return error
      }
    }

    const tryAcquireOnce = () => {
      const token = `${process.pid}_${Date.now()}_${++lockSeq}`
      let fd
      try {
        fd = openSync(lockPath, "wx", 0o600)
      } catch (error) {
        if (error && typeof error === "object" && "code" in error && error.code === "EEXIST") {
          const record = readLockRecord()
          if (!record.ok) {
            return isEnoent(record.cause)
              ? { ok: false, kind: "retry" }
              : { ok: false, kind: "failed", cause: record.cause }
          }
          let ageMs
          try {
            ageMs = Date.now() - statSync(lockPath).mtimeMs
          } catch (statError) {
            if (isEnoent(statError)) return { ok: false, kind: "retry" }
            return { ok: false, kind: "failed", cause: statError }
          }
          if ((record.pid === null || isPidAlive(record.pid)) && ageMs <= lockStaleMs) {
            return { ok: false, kind: "busy" }
          }
          const clearError = clearStaleLock(record.raw)
          if (clearError) return { ok: false, kind: "failed", cause: clearError }
          return { ok: false, kind: "retry" }
        }
        return { ok: false, kind: "failed", cause: error }
      }
      const removeOwnLock = () => {
        const raw = quiet(() => readFileSync(lockPath, "utf8"))
        if (typeof raw === "string" && (raw === "" || raw.includes(token))) {
          quiet(() => unlinkSync(lockPath))
        }
      }
      try {
        writeFileSync(fd, JSON.stringify({ pid: process.pid, token, acquiredAt: Date.now() }), "utf8")
      } catch (error) {
        quiet(() => closeSync(fd))
        removeOwnLock()
        return { ok: false, kind: "failed", cause: error }
      }
      const closeError = quiet(() => closeSync(fd))
      if (closeError) {
        removeOwnLock()
        return { ok: false, kind: "failed", cause: closeError }
      }
      return { ok: true, token }
    }

    const tryAcquireJournalLock = () => {
      const first = tryAcquireOnce()
      if (first.ok || first.kind !== "retry") return first
      const second = tryAcquireOnce()
      return second.kind === "retry" ? { ...second, kind: "busy" } : second
    }

    const acquireJournalLock = async () => {
      const deadline = Date.now() + lockTimeoutMs
      for (;;) {
        const attempt = tryAcquireJournalLock()
        if (attempt.ok || attempt.kind === "failed") return attempt
        if (Date.now() >= deadline) return { ok: false, kind: "busy" }
        await new Promise((resolve) => setTimeout(resolve, Math.min(50, Math.max(1, deadline - Date.now()))))
      }
    }

    const releaseJournalLock = (token) => {
      let raw
      try {
        raw = readFileSync(lockPath, "utf8")
      } catch (error) {
        if (isEnoent(error)) return
        warn("lock release read failed")
        return
      }
      let record
      try {
        record = JSON.parse(raw)
      } catch {
        return
      }
      if (!record || typeof record !== "object" || record.token !== token) return
      try {
        unlinkSync(lockPath)
      } catch (error) {
        if (isEnoent(error)) return
        warn("lock release failed")
      }
    }

    /**
     * @typedef {{
     *   opID: string | null; applied: number; reverted: number; unknown: number;
     *   asRecorded: boolean; pendingSave?: boolean; note?: string;
     * }} RecoveryInfo
     */

    /** @returns {Promise<RecoveryInfo | null>} */
    const recoverWithSoftFailure = async () => {
      try {
        return await recoverTxLocked()
      } catch {
        warn("recovery failed")
        return null
      }
    }

    /**
     * @template T
     * @param {(info: {recovery: RecoveryInfo | null}) => Promise<T>} task
     * @returns {Promise<T>}
     */
    const withJournalLock = async (task) =>
      enqueue(async () => {
        const acquired = await acquireJournalLock()
        if (!acquired.ok) throw new JournalLockError(acquired.kind, acquired.cause)
        try {
          const recovery = await recoverWithSoftFailure()
          return await task({ recovery })
        } finally {
          releaseJournalLock(acquired.token)
        }
      })

    /**
     * @template T
     * @param {(info: {staleReason: "busy" | "lock failed" | null, recovery: RecoveryInfo | null}) => Promise<T>} task
     * @returns {Promise<T>}
     */
    const readJournal = async (task) =>
      enqueue(async () => {
        const acquired = tryAcquireJournalLock()
        if (acquired.ok) {
          try {
            const recovery = await recoverWithSoftFailure()
            return await task({ staleReason: null, recovery })
          } finally {
            releaseJournalLock(acquired.token)
          }
        }
        return task({ staleReason: acquired.kind === "failed" ? "lock failed" : "busy", recovery: null })
      })

    /** @returns {Promise<{skipped: number, evicted: number, lastSkip?: string, lastRecovery?: object}>} */
    const readMetaLocked = async () => {
      try {
        const raw = await ctx.storage.get(META_KEY)
        if (!raw || typeof raw !== "object") return { skipped: 0, evicted: 0 }
        return {
          skipped: Number.isInteger(raw.skipped) ? raw.skipped : 0,
          evicted: Number.isInteger(raw.evicted) ? raw.evicted : 0,
          ...(typeof raw.lastSkip === "string" ? { lastSkip: raw.lastSkip } : {}),
          ...(raw.lastRecovery && typeof raw.lastRecovery === "object" ? { lastRecovery: raw.lastRecovery } : {}),
        }
      } catch {
        warn("storage read failed")
        return { skipped: 0, evicted: 0 }
      }
    }

    /** @param {{skipped: number, evicted: number, lastSkip?: string, lastRecovery?: object}} meta */
    const writeMetaLocked = async (meta) => {
      try {
        await ctx.storage.set(META_KEY, meta)
      } catch {
        warn("storage write failed")
      }
    }

    const scanOpsLocked = async () => {
      try {
        const entries = []
        let after
        for (;;) {
          const page = await ctx.storage.scan({
            prefix: OP_PREFIX,
            ...(after === undefined ? {} : { after }),
            limit: SCAN_LIMIT,
          })
          const batch = page?.entries ?? []
          entries.push(...batch)
          if (batch.length === 0 || page?.next === undefined) break
          after = page.next
        }
        return sortOps(entries.map((entry) => entry.value))
      } catch {
        warn("storage scan failed")
        return []
      }
    }

    const reportLockUnavailable = () => {
      unrecorded++
      console.warn("[x2-change-journal] journal lock unavailable; operation not recorded")
    }

    const recordSkipLocked = async (reason) => {
      try {
        const meta = await readMetaLocked()
        await ctx.storage.set(META_KEY, { ...meta, skipped: meta.skipped + 1, lastSkip: reason })
      } catch {
        warn("storage write failed")
      }
    }

    const persistOpLocked = async (op) => {
      try {
        const existing = await scanOpsLocked()
        let evicted = 0
        while (existing.length >= maxOperations) {
          const oldest = existing.shift()
          await ctx.storage.remove(`${OP_PREFIX}${oldest.id}`)
          evicted++
        }
        await ctx.storage.set(`${OP_PREFIX}${op.id}`, op)
        if (evicted > 0) {
          const meta = await readMetaLocked()
          await ctx.storage.set(META_KEY, { ...meta, evicted: meta.evicted + evicted })
        }
      } catch {
        warn("storage write failed")
      }
    }

    /** @returns {Promise<boolean>} */
    const saveOpLocked = async (op) => {
      try {
        await ctx.storage.set(`${OP_PREFIX}${op.id}`, op)
        return true
      } catch {
        console.warn("[x2-change-journal] journal entry not saved; will reconcile on next access")
        return false
      }
    }

    const removeTxLocked = async () => {
      try {
        await ctx.storage.remove(TX_KEY)
      } catch {
        warn("unfinished revert intent cleanup failed")
      }
    }

    /**
     * @param {Array<{fate: string}>} files
     * @returns {{applied: number, reverted: number, unknown: number}}
     */
    const countFates = (files) => ({
      applied: files.filter((item) => item.fate === "applied").length,
      reverted: files.filter((item) => item.fate === "reverted").length,
      unknown: files.filter((item) => item.fate === "unknown").length,
    })

    /** @returns {Promise<RecoveryInfo | null>} */
    const recoverTxLocked = async () => {
      let tx
      try {
        tx = await ctx.storage.get(TX_KEY)
      } catch {
        warn("storage read failed")
        return null
      }
      if (tx === undefined || tx === null) return null
      const invalid =
        !tx ||
        typeof tx !== "object" ||
        typeof tx.opID !== "string" ||
        !Array.isArray(tx.selected) ||
        !tx.op ||
        typeof tx.op !== "object" ||
        !Array.isArray(tx.op.files)
      if (invalid) {
        const note = "unfinished revert intent unreadable; state not changed"
        console.warn(`[x2-change-journal] ${note}`)
        await removeTxLocked()
        const meta = await readMetaLocked()
        await writeMetaLocked({ ...meta, lastRecovery: { note } })
        return { opID: null, applied: 0, reverted: 0, unknown: 0, asRecorded: false, note }
      }

      const current = await ctx.storage.get(`${OP_PREFIX}${tx.opID}`)
      const restored = !current || typeof current !== "object" || !Array.isArray(current.files)
      const op = restored
        ? { ...structuredClone(tx.op), id: tx.opID, restoredByRecovery: true }
        : structuredClone(current)
      const files = op.files
      const selectedSet = new Set(tx.selected)
      const allSelectedApplied = tx.op.files
        .filter((item) => selectedSet.has(item.path))
        .every((item) => item.fate === "applied")
      let asRecorded = false
      let changed = false
      if (allSelectedApplied) {
        for (const item of files) {
          if (!selectedSet.has(item.path)) continue
          const resolved = resolveTarget(realRoot, item.path)
          const snapshot = resolved.reason
            ? { reason: resolved.reason }
            : readSnapshot(resolved.full, snapshotLimit(maxFileBytes, item))
          const fate = classifyRevertFate(snapshot, item)
          if (fate !== item.fate) changed = true
          item.fate = fate
        }
      } else {
        asRecorded = true
      }
      const counts = countFates(files)
      if (restored || changed) {
        const saved = await saveOpLocked(op)
        if (!saved) return { opID: tx.opID, ...counts, asRecorded, pendingSave: true }
      }
      const meta = await readMetaLocked()
      await writeMetaLocked({
        ...meta,
        lastRecovery: {
          opID: tx.opID,
          ...counts,
          ...(asRecorded ? { asRecorded: true } : {}),
        },
      })
      console.warn(
        `[x2-change-journal] recovered unfinished revert ${tx.opID} after crash (applied ${counts.applied}, reverted ${counts.reverted}, unknown ${counts.unknown})`,
      )
      await removeTxLocked()
      return { opID: tx.opID, ...counts, asRecorded }
    }

    /** @param {{id: string, files: Array<{fate: string}>}} op */
    const reconcileLastRecoveryLocked = async (op) => {
      const meta = await readMetaLocked()
      if (meta.lastRecovery?.opID !== op.id) return
      const nextMeta = { ...meta }
      delete nextMeta.lastRecovery
      const counts = countFates(op.files)
      if (counts.applied > 0) {
        nextMeta.lastRecovery = {
          opID: op.id,
          ...counts,
          ...(meta.lastRecovery.asRecorded ? { asRecorded: true } : {}),
        }
      }
      await writeMetaLocked(nextMeta)
    }

    const persistOp = async (op) => {
      try {
        await withJournalLock(() => persistOpLocked(op))
      } catch (error) {
        if (error instanceof JournalLockError) reportLockUnavailable()
        else warn("storage write failed")
      }
    }

    const recordSkip = async (reason) => {
      try {
        await withJournalLock(() => recordSkipLocked(reason))
      } catch (error) {
        if (error instanceof JournalLockError) reportLockUnavailable()
        else warn("storage write failed")
      }
    }

    const outcomeText = (op) =>
      op.outcome === "error" ? `error (partial: ${op.files.length} files changed)` : String(op.outcome ?? "applied")

    /** @param {string} sessionID @param {boolean} all @param {"busy" | "lock failed" | null} staleReason @param {RecoveryInfo | null} [recoveryInCall] */
    const formatList = async (sessionID, all, staleReason, recoveryInCall) => {
      const [list, meta] = await Promise.all([scanOpsLocked(), readMetaLocked()])
      const shown = all ? list : list.filter((op) => op.sessionID === sessionID)
      const lastRecovery = meta.lastRecovery
      const recoveryLines = []
      if (lastRecovery?.note) {
        recoveryLines.push(`last recovery: ${lastRecovery.note}`)
      } else if (lastRecovery?.opID && shown.some((op) => op.id === lastRecovery.opID)) {
        const op = shown.find((item) => item.id === lastRecovery.opID)
        const counts = countFates(op.files)
        const suffix = lastRecovery.asRecorded
          ? " (as recorded)"
          : recoveryInCall?.opID === op.id && !recoveryInCall?.pendingSave
            ? " (recovered now)"
            : ""
        recoveryLines.push(
          `last recovery: ${op.id} (applied ${counts.applied}, reverted ${counts.reverted}, unknown ${counts.unknown}; files were not changed; no automatic undo)${suffix}`,
        )
        if (counts.applied > 0) {
          const flags = `${op.files.length > 1 ? " --all" : ""}${op.files.some((f) => f.fate === "applied" && !f.existedBefore) ? " --delete" : ""}`
          recoveryLines.push(`  next: /x2-undo ${op.id}${flags}`)
        }
        if (counts.unknown > 0) {
          recoveryLines.push("  next: restore unknown files from git/backup (automatic undo is not possible)")
        }
      }
      const lines = [
        "journal: enabled",
        `operations: ${list.length}, skipped: ${meta.skipped}, evicted: ${meta.evicted}`,
        ...(unrecorded > 0 ? [`unrecorded: ${unrecorded} (journal lock unavailable; operations/skip not recorded)`] : []),
        ...(meta.lastSkip ? [`last skip: ${meta.lastSkip}`] : []),
        ...recoveryLines,
        ...(recoveryInCall?.pendingSave
          ? ["warning: journal may be stale (journal entry not saved; recovery deferred)"]
          : []),
        ...(staleReason === "busy"
          ? ["warning: journal may be stale (another process holds lock; recovery deferred)"]
          : staleReason === "lock failed"
            ? ["warning: journal may be stale (lock unavailable; recovery deferred)"]
            : []),
        "hint: all:true — все сессии",
      ]
      if (shown.length === 0) {
        lines.push("no operations in this session (all:true — все сессии)")
        return lines.join("\n")
      }
      for (const op of shown) {
        const suffix = all ? ` sessionID=${op.sessionID}` : ""
        const restored = op.restoredByRecovery ? " (restored by recovery)" : ""
        lines.push(`${op.id} ${op.tool} ${outcomeText(op)} ${op.createdAt ?? ""}${restored}${suffix}`)
        for (const file of op.files) lines.push(`  ${file.path} ${file.fate}`)
      }
      return lines.join("\n")
    }

    const formatDiff = (op, file) => {
      const selected = file === undefined ? op.files : op.files.filter((item) => item.path === file)
      if (selected.length === 0) {
        const available = op.files.map((item) => item.path).join(", ") || "none"
        return `unknown file: ${file} in ${op.id} (available: ${available})`
      }
      const lines = [`diff ${op.id} (${op.tool}, ${outcomeText(op)})`]
      let remaining = maxDiffLines
      let omitted = 0
      for (const item of selected) {
        const beforeLines = linesOf(item.before)
        const afterLines = linesOf(item.after)
        const kind = item.before === null ? "created" : item.after === null ? "deleted" : "modified"
        lines.push(`${kind} ${item.path} (before ${beforeLines.length} lines -> after ${afterLines.length} lines)`)
        const result = compactDiff(beforeLines, afterLines, remaining)
        lines.push(...result.body)
        omitted += result.truncated
        remaining = Math.max(0, remaining - result.body.length)
      }
      if (omitted > 0) lines.push(`... truncated (${omitted} more lines)`)
      return lines.join("\n")
    }

    const diffByID = (id, file) =>
      readJournal(async () => {
        const list = await scanOpsLocked()
        const op = list.find((item) => item.id === id)
        if (!op) return `unknown id: ${id} (available: ${list.map((item) => item.id).join(", ") || "none"})`
        return formatDiff(op, file)
      })

    const changesInput = async (input, sessionID) => {
      const action = input?.action
      if (action === "list")
        return readJournal(({ staleReason, recovery }) =>
          formatList(sessionID, input.all === true, staleReason, recovery),
        )
      if (action === "diff") {
        if (input.all === true) return "all is only supported for list; use diff with an id"
        if (typeof input.id !== "string" || !input.id) return 'usage: diff requires id (x2_changes {action:"diff", id:"..."})'
        return diffByID(input.id, typeof input.file === "string" ? input.file : undefined)
      }
      return 'usage: x2_changes supports only action:"list" or action:"diff"'
    }

    const changesCommand = async (input) => {
      const parsed = tokenize(input?.prompt?.text ?? "")
      if (parsed.error) return `usage: /x2-changes [list] | /x2-changes diff <id> [file] (${parsed.error})`
      const args = stripCommandName(parsed.tokens, "x2-changes")
      if (args.length === 0 || args[0] === "list") {
        return readJournal(({ staleReason, recovery }) => formatList(input.sessionID, false, staleReason, recovery))
      }
      if (args[0] === "diff") {
        if (args.length < 2) return "usage: /x2-changes diff <id> [file]"
        return diffByID(args[1], args[2])
      }
      return "usage: /x2-changes [list] | /x2-changes diff <id> [file]"
    }

    const normalizePath = (raw) => path.relative(realRoot, path.resolve(realRoot, cleanPath(raw))).split(path.sep).join("/")

    const revertOperationLocked = async (id, fileArg, { all, allowDelete, sessionID }) => {
      const list = await scanOpsLocked()
      const index = list.findIndex((item) => item.id === id)
      if (index < 0) {
        const available = list
          .filter((item) => item.sessionID === sessionID)
          .map((item) => item.id)
          .join(", ")
        return `unknown id: ${id} (available: ${available || "none"})`
      }
      const op = list[index]
      if (op.sessionID !== sessionID) {
        return `refused: operation ${id} belongs to another session; /x2-undo works only in the current session`
      }
      const notes = []
      let unknownScope
      let selected
      if (fileArg !== undefined) {
        const wanted = normalizePath(fileArg)
        const matches = op.files.filter((item) => item.path === wanted)
        if (matches.length === 0) {
          const available = op.files.map((item) => item.path).join(", ") || "none"
          return `unknown file: ${wanted} in ${id} (available: ${available})`
        }
        unknownScope = matches
        selected = matches.filter((item) => item.fate === "applied")
        if (selected.length === 0) {
          if (matches.some((item) => item.fate === "unknown")) {
            return `cannot undo ${id}: ${wanted} state unknown (restore from git/backup)`
          }
          return `already reverted: ${wanted} in ${id}`
        }
      } else {
        const reverted = op.files.filter((item) => item.fate === "reverted")
        if (reverted.length > 0) notes.push(`already reverted: ${reverted.map((item) => item.path).join(", ")}`)
        unknownScope = op.files
        selected = op.files.filter((item) => item.fate === "applied")
        if (selected.length === 0) {
          const unknownPaths = op.files.filter((item) => item.fate === "unknown").map((item) => item.path)
          if (unknownPaths.length > 0) {
            return `cannot undo ${id}: ${unknownPaths.join(", ")} state unknown (restore from git/backup)`
          }
          return `already reverted: ${id}`
        }
        if (op.files.length > 1 && !all) {
          const example = `/x2-undo ${id} --all${op.files.some((item) => item.fate === "applied" && !item.existedBefore) ? " --delete" : ""}`
          return `multi-file operation ${id} requires --all: ${op.files.map((item) => item.path).join(", ")}; example: ${example}`
        }
      }
      const skippedUnknown = unknownScope.filter((item) => item.fate === "unknown").map((item) => item.path)
      if (skippedUnknown.length > 0) {
        notes.push(`skipped unknown: ${skippedUnknown.join(", ")} (restore from git/backup)`)
      }

      const paths = new Set(selected.map((item) => item.path))
      const blockers = list.slice(index + 1).filter((other) =>
        other.files.some((item) => paths.has(item.path) && item.fate === "applied"),
      )
      if (blockers.length > 0) {
        const ids = [...new Set(blockers.map((item) => item.id))]
        return `blocked by later applied operation(s): ${ids.join(", ")}; revert them first (e.g. /x2-undo ${ids[ids.length - 1]} --all)`
      }

      const toDelete = selected.filter((item) => !item.existedBefore)
      if (toDelete.length > 0 && !allowDelete) {
        const example = `/x2-undo ${id}${fileArg !== undefined ? ` ${quoteArg(fileArg)}` : ""}${all ? " --all" : ""} --delete`
        return `deleting created file(s) requires --delete: ${toDelete.map((item) => item.path).join(", ")}; example: ${example}`
      }

      const errors = []
      const actions = []
      for (const item of selected) {
        const resolved = resolveTarget(realRoot, item.path)
        if (resolved.reason) {
          errors.push(`${item.path}: ${resolved.reason}`)
          continue
        }
        const current = readSnapshot(resolved.full, snapshotLimit(maxFileBytes, item))
        if (current.reason) {
          errors.push(`${item.path}: changed externally (${current.reason})`)
          continue
        }
        if (item.existsAfter ? current.text !== item.after : current.text !== null) {
          errors.push(`${item.path}: changed externally (expected ${item.existsAfter ? "after state" : "absent"})`)
          continue
        }
        let mode
        if (item.existsAfter) {
          try {
            mode = statSync(resolved.full).mode
          } catch {
            errors.push(`${item.path}: changed externally (unreadable)`)
            continue
          }
        }
        actions.push({ item, full: resolved.full, mode })
      }
      if (errors.length > 0) return `preflight failed; no files changed:\n  ${errors.join("\n  ")}`

      const retryCommand = `/x2-undo ${id}${fileArg !== undefined ? ` ${quoteArg(fileArg)}` : ""}${all ? " --all" : ""}${allowDelete ? " --delete" : ""}`
      const tx = {
        opID: op.id,
        selected: selected.map((item) => item.path),
        op: structuredClone(op),
        startedAt: new Date().toISOString(),
      }
      try {
        await ctx.storage.set(TX_KEY, tx)
      } catch {
        return `revert failed ${id}:\n  journal intent write failed; no files changed\n  next: check journal storage (disk space/permissions), then ${retryCommand}`
      }

      const originalFates = op.files.map((item) => item.fate)
      const restoreFates = () => {
        op.files.forEach((item, i) => {
          item.fate = originalFates[i]
        })
      }
      const fatesChanged = () => op.files.some((item, i) => item.fate !== originalFates[i])
      const selectedFates = () => ({
        remainingApplied: selected.filter((item) => item.fate === "applied").map((item) => item.path),
        reverted: selected.filter((item) => item.fate === "reverted").map((item) => item.path),
        unknown: selected.filter((item) => item.fate === "unknown").map((item) => item.path),
      })

      const conflicts = []
      for (const action of actions) {
        const resolved = resolveTarget(realRoot, action.item.path)
        if (resolved.reason) {
          action.item.fate = "unknown"
          conflicts.push({ path: action.item.path, category: "changed externally", cause: resolved.reason })
          continue
        }
        const snapshot = readSnapshot(resolved.full, snapshotLimit(maxFileBytes, action.item))
        const conflict = checkAfterState(snapshot, action.item)
        if (conflict) {
          action.item.fate = classifyRevertFate(snapshot, action.item)
          conflicts.push({ path: action.item.path, ...conflict })
        }
      }
      if (conflicts.length > 0) {
        let saved = false
        const changed = fatesChanged()
        if (changed) saved = await saveOpLocked(op)
        if (saved) {
          await removeTxLocked()
          await reconcileLastRecoveryLocked(op)
        } else if (!changed) {
          await removeTxLocked()
        } else {
          restoreFates()
        }
        return formatRevertFailure({
          id,
          retryCommand,
          failed: conflicts,
          rolledBack: [],
          unchanged: [],
          rollbackFailed: [],
          notes,
          ...selectedFates(),
          journalUnsaved: changed && !saved,
        })
      }

      const attempted = []
      let failed = []
      for (const action of actions) {
        const snapshot = readSnapshot(action.full, snapshotLimit(maxFileBytes, action.item))
        const conflict = checkAfterState(snapshot, action.item)
        if (conflict) {
          failed = [{ path: action.item.path, ...conflict }]
          action.item.fate = classifyRevertFate(snapshot, action.item)
          break
        }
        attempted.push(action)
        const error = applyFileState(
          action,
          action.item.existedBefore,
          action.item.before,
          action.item.existedBefore ? validMode(action.item.modeBefore) : undefined,
        )
        if (error) {
          failed = [{ path: action.item.path, ...error }]
          break
        }
      }

      if (failed.length === 0) {
        for (const action of actions) action.item.fate = "reverted"
        const saved = await saveOpLocked(op)
        if (saved) {
          await removeTxLocked()
          await reconcileLastRecoveryLocked(op)
        } else {
          restoreFates()
        }
        return [
          `reverted ${id}:`,
          ...actions.map((action) => `  ${action.item.existedBefore ? "restored" : "deleted"} ${action.item.path}`),
          ...notes.map((line) => `  ${line}`),
          ...(saved
            ? []
            : ["  warning: journal entry not saved; files were reverted, journal will be reconciled on next access"]),
        ].join("\n")
      }

      const compensation = new Map()
      for (let i = attempted.length - 1; i >= 0; i--) {
        const action = attempted[i]
        const limit = snapshotLimit(maxFileBytes, action.item)
        const current = readSnapshot(action.full, limit)
        const decision = classifyCompensation(current, action.item)
        if (decision === "unchanged") {
          compensation.set(i, { kind: "unchanged" })
          continue
        }
        if (decision === "changed externally") {
          action.item.fate = "unknown"
          compensation.set(i, {
            kind: "rollbackFailed",
            failure: {
              category: "changed externally",
              cause: checkAfterState(current, action.item)?.cause ?? "content changed",
            },
          })
          continue
        }
        const error = applyFileState(action, action.item.existsAfter, action.item.after, action.mode)
        const confirmed = classifyRevertFate(readSnapshot(action.full, limit), action.item)
        if (confirmed === "applied") {
          compensation.set(i, error ? { kind: "rollbackFailed", failure: error } : { kind: "rolledBack" })
        } else if (confirmed === "reverted") {
          action.item.fate = "reverted"
          compensation.set(i, {
            kind: "rollbackFailed",
            failure: error ?? { category: "state unknown", cause: "state mismatch" },
          })
        } else {
          action.item.fate = "unknown"
          compensation.set(i, {
            kind: "rollbackFailed",
            failure: { category: "state unknown", cause: "state mismatch" },
          })
        }
      }

      const rolledBack = []
      const unchanged = []
      const rollbackFailed = []
      for (let i = 0; i < actions.length; i++) {
        const entry = compensation.get(i) ?? { kind: "unchanged" }
        const file = actions[i].item.path
        if (entry.kind === "rolledBack") rolledBack.push(file)
        else if (entry.kind === "unchanged") unchanged.push(file)
        else rollbackFailed.push({ path: file, ...entry.failure })
      }
      const changed = fatesChanged()
      let saved = false
      if (changed) saved = await saveOpLocked(op)
      if (saved) {
        await removeTxLocked()
        await reconcileLastRecoveryLocked(op)
      } else if (!changed) {
        await removeTxLocked()
      } else {
        restoreFates()
      }
      return formatRevertFailure({
        id,
        retryCommand,
        failed,
        rolledBack,
        unchanged,
        rollbackFailed,
        notes,
        ...selectedFates(),
        journalUnsaved: changed && !saved,
      })
    }

    const undoCommand = async (input) => {
      const parsed = tokenize(input?.prompt?.text ?? "")
      if (parsed.error) return "usage: /x2-undo <id> [file] [--all] [--delete]"
      const args = stripCommandName(parsed.tokens, "x2-undo")
      const all = args.includes("--all")
      const allowDelete = args.includes("--delete")
      const positional = args.filter((arg) => arg !== "--all" && arg !== "--delete")
      if (positional.length === 0) return "usage: /x2-undo <id> [file] [--all] [--delete]"
      try {
        return await withJournalLock(async ({ recovery }) => {
          const result = await revertOperationLocked(positional[0], positional[1], {
            all,
            allowDelete,
            sessionID: input.sessionID,
          })
          let prefix = ""
          if (recovery?.opID && !recovery.pendingSave) {
            prefix = `recovered unfinished revert ${recovery.opID} (applied ${recovery.applied}, reverted ${recovery.reverted}, unknown ${recovery.unknown}; files were not changed)${recovery.asRecorded ? " (as recorded)" : ""}\n`
          } else if (recovery?.note) {
            prefix = `recovery: ${recovery.note}\n`
          }
          return prefix + result
        })
      } catch (error) {
        if (error instanceof JournalLockError) {
          return error.kind === "busy" ? lockBusyMessage() : lockFailedMessage(error.cause)
        }
        throw error
      }
    }

    const onBefore = async (event) => {
      if (!WATCHED.has(event.tool)) return
      const targets = parseTargets(event.tool, event.input)
      if (targets.length === 0) return
      const now = Date.now()
      prunePending(now)
      const snapshot = targets.map((raw) => {
        const resolved = resolveTarget(realRoot, raw)
        if (resolved.reason) return { ...resolved, before: null, skip: resolved.reason }
        const before = readSnapshot(resolved.full, maxFileBytes)
        return {
          ...resolved,
          before: before.text,
          modeBefore: typeof before.mode === "number" ? before.mode : undefined,
          skip: before.reason,
        }
      })
      pending.set(event.id, {
        tool: event.tool,
        sessionID: event.sessionID,
        agent: event.agent,
        at: now,
        createdAt: new Date(now).toISOString(),
        targets: snapshot,
      })
    }

    const onAfter = async (event) => {
      const entry = pending.get(event.id)
      if (!entry) return
      pending.delete(event.id)
      if (Date.now() - entry.at > PENDING_TTL_MS) return
      const skip = entry.targets.find((target) => target.skip)?.skip
      for (const target of entry.targets) {
        if (target.skip) continue
        const after = readSnapshot(target.full, maxFileBytes)
        target.after = after.text
        target.skip = after.reason
      }
      if (skip || entry.targets.some((target) => target.skip)) {
        await recordSkip(skip ?? entry.targets.find((target) => target.skip).skip)
        return
      }
      const changed = entry.targets.filter((target) => target.before !== target.after)
      if (changed.length === 0) return
      await persistOp({
        id: nextID(),
        sessionID: entry.sessionID,
        agent: entry.agent,
        tool: entry.tool,
        outcome: event.status === "error" ? "error" : "applied",
        createdAt: entry.createdAt,
        files: changed.map((target) => {
          const modeBefore = validMode(target.modeBefore)
          return {
            path: target.path,
            existedBefore: target.before !== null,
            existsAfter: target.after !== null,
            before: target.before,
            after: target.after,
            ...(modeBefore === undefined ? {} : { modeBefore }),
            fate: "applied",
          }
        }),
      })
    }

    const beforeRegistration = await ctx.tool.hook("execute.before", onBefore)
    const afterRegistration = await ctx.tool.hook("execute.after", onAfter)
    const toolRegistration = await ctx.tool.transform((editor) => {
      editor.add({
        name: "x2_changes",
        description:
          "Read-only change journal: list recent file operations or show a diff. Undo is user-only via /x2-undo.",
        input: {
          type: "object",
          properties: {
            action: { type: "string", enum: ["list", "diff"] },
            id: { type: "string" },
            file: { type: "string" },
            all: { type: "boolean" },
          },
          required: ["action"],
          additionalProperties: false,
        },
        execute: (input, context) => changesInput(input, context?.sessionID ?? "unknown"),
      })
    })

    enqueue(async () => {
      const acquired = tryAcquireJournalLock()
      if (!acquired.ok) return
      try {
        await recoverWithSoftFailure()
      } finally {
        releaseJournalLock(acquired.token)
      }
    })

    return () => {
      beforeRegistration?.dispose?.()
      afterRegistration?.dispose?.()
      toolRegistration?.dispose?.()
      commandRegistration?.dispose?.()
    }
  },
}
