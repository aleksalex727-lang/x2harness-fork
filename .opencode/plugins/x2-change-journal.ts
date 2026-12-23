// X2Harness: server-side change journal for write/edit/patch with read-only review and user-only undo.
import { chmodSync, lstatSync, mkdirSync, readFileSync, realpathSync, statSync, unlinkSync, writeFileSync } from "node:fs"
import path from "node:path"

const OP_PREFIX = "x2-change-journal:op:"
const META_KEY = "x2-change-journal:meta"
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
    return { text: new TextDecoder("utf-8", { fatal: true }).decode(buffer) }
  } catch {
    return { reason: "binary" }
  }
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
 *   failed: { path: string; category: string; cause: string } | null;
 *   rolledBack: string[]; unchanged: string[];
 *   rollbackFailed: { path: string; category: string; cause: string }[];
 *   notes: string[]; remainingApplied: string[]; reverted: string[]; unknown: string[];
 * }} input
 * @returns {string}
 */
export function formatRevertFailure(input) {
  const lines = [`revert failed ${input.id}:`]
  if (input.failed) lines.push(`  failed: ${input.failed.path}: ${input.failed.category} (${input.failed.cause})`)
  for (const file of input.rolledBack) lines.push(`  rolled back: ${file}`)
  for (const file of input.unchanged) lines.push(`  unchanged: ${file}`)
  for (const failure of input.rollbackFailed) {
    lines.push(`  rollback failed: ${failure.path}: ${failure.category} (${failure.cause})`)
  }
  for (const note of input.notes) lines.push(`  ${note}`)
  if (input.rollbackFailed.length === 0 && input.reverted.length === 0 && input.unknown.length === 0) {
    lines.push(`  no files changed; ${input.rolledBack.length + input.unchanged.length} file(s) in after state`)
    lines.push(`  next: fix the cause, then ${input.retryCommand}`)
  } else {
    lines.push("  rollback incomplete; mixed states — see /x2-changes")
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

    let realRoot
    try {
      realRoot = realpathSync(path.resolve(String(ctx.location?.directory ?? process.cwd())))
    } catch {
      realRoot = path.resolve(String(ctx.location?.directory ?? process.cwd()))
    }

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
    let tail = Promise.resolve()
    let revertTail = Promise.resolve()

    const enqueue = (task) => {
      const next = tail.then(task, task)
      tail = next.catch(() => {})
      return next
    }

    const enqueueRevert = (task) => {
      const next = revertTail.then(task, task)
      revertTail = next.catch(() => {})
      return next
    }

    const readMeta = async () => {
      const raw = await ctx.storage.get(META_KEY)
      if (!raw || typeof raw !== "object") return { skipped: 0, evicted: 0 }
      return {
        skipped: Number.isInteger(raw.skipped) ? raw.skipped : 0,
        evicted: Number.isInteger(raw.evicted) ? raw.evicted : 0,
        ...(typeof raw.lastSkip === "string" ? { lastSkip: raw.lastSkip } : {}),
      }
    }

    const scanOps = async () => {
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
    }

    const loadOps = async () => {
      try {
        return await enqueue(scanOps)
      } catch {
        warn("storage scan failed")
        return []
      }
    }

    const loadMeta = async () => {
      try {
        return await enqueue(readMeta)
      } catch {
        warn("storage read failed")
        return { skipped: 0, evicted: 0 }
      }
    }

    const recordSkip = async (reason) => {
      try {
        await enqueue(async () => {
          const meta = await readMeta()
          await ctx.storage.set(META_KEY, { ...meta, skipped: meta.skipped + 1, lastSkip: reason })
        })
      } catch {
        warn("storage write failed")
      }
    }

    const persistOp = async (op) => {
      try {
        await enqueue(async () => {
          const existing = await scanOps()
          let evicted = 0
          while (existing.length >= maxOperations) {
            const oldest = existing.shift()
            await ctx.storage.remove(`${OP_PREFIX}${oldest.id}`)
            evicted++
          }
          await ctx.storage.set(`${OP_PREFIX}${op.id}`, op)
          if (evicted > 0) {
            const meta = await readMeta()
            await ctx.storage.set(META_KEY, { ...meta, evicted: meta.evicted + evicted })
          }
        })
      } catch {
        warn("storage write failed")
      }
    }

    const saveOp = async (op) => {
      try {
        await enqueue(() => ctx.storage.set(`${OP_PREFIX}${op.id}`, op))
      } catch {
        warn("storage write failed")
      }
    }

    const outcomeText = (op) =>
      op.outcome === "error" ? `error (partial: ${op.files.length} files changed)` : String(op.outcome ?? "applied")

    const formatList = async (sessionID, all) => {
      const [list, meta] = await Promise.all([loadOps(), loadMeta()])
      const lines = [
        "journal: enabled",
        `operations: ${list.length}, skipped: ${meta.skipped}, evicted: ${meta.evicted}`,
        ...(meta.lastSkip ? [`last skip: ${meta.lastSkip}`] : []),
        "hint: all:true — все сессии",
      ]
      const shown = all ? list : list.filter((op) => op.sessionID === sessionID)
      if (shown.length === 0) {
        lines.push("no operations in this session (all:true — все сессии)")
        return lines.join("\n")
      }
      for (const op of shown) {
        const suffix = all ? ` sessionID=${op.sessionID}` : ""
        lines.push(`${op.id} ${op.tool} ${outcomeText(op)} ${op.createdAt ?? ""}${suffix}`)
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

    const diffByID = async (id, file) => {
      const list = await loadOps()
      const op = list.find((item) => item.id === id)
      if (!op) return `unknown id: ${id} (available: ${list.map((item) => item.id).join(", ") || "none"})`
      return formatDiff(op, file)
    }

    const changesInput = async (input, sessionID) => {
      const action = input?.action
      if (action === "list") return formatList(sessionID, input.all === true)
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
      if (args.length === 0 || args[0] === "list") return formatList(input.sessionID, false)
      if (args[0] === "diff") {
        if (args.length < 2) return "usage: /x2-changes diff <id> [file]"
        return diffByID(args[1], args[2])
      }
      return "usage: /x2-changes [list] | /x2-changes diff <id> [file]"
    }

    const normalizePath = (raw) => path.relative(realRoot, path.resolve(realRoot, cleanPath(raw))).split(path.sep).join("/")

    const revertOperation = async (id, fileArg, { all, allowDelete, sessionID }) => {
      const list = await loadOps()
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

      const attempted = []
      let failed = null
      for (const action of actions) {
        attempted.push(action)
        const error = applyFileState(action, action.item.existedBefore, action.item.before)
        if (error) {
          failed = { path: action.item.path, ...error }
          break
        }
      }

      if (failed === null) {
        for (const action of actions) action.item.fate = "reverted"
        await saveOp(op)
        return [
          `reverted ${id}:`,
          ...actions.map((action) => `  ${action.item.existedBefore ? "restored" : "deleted"} ${action.item.path}`),
          ...notes.map((line) => `  ${line}`),
        ].join("\n")
      }

      const compensation = new Map()
      for (let i = attempted.length - 1; i >= 0; i--) {
        const action = attempted[i]
        const limit = snapshotLimit(maxFileBytes, action.item)
        const current = readSnapshot(action.full, limit)
        if (classifyRevertFate(current, action.item) === "applied") {
          compensation.set(i, { kind: "unchanged" })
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
      const remainingApplied = selected.filter((item) => item.fate === "applied").map((item) => item.path)
      const reverted = selected.filter((item) => item.fate === "reverted").map((item) => item.path)
      const unknown = selected.filter((item) => item.fate === "unknown").map((item) => item.path)
      if (reverted.length > 0 || unknown.length > 0) await saveOp(op)
      const retryCommand = `/x2-undo ${id}${fileArg !== undefined ? ` ${quoteArg(fileArg)}` : ""}${all ? " --all" : ""}${allowDelete ? " --delete" : ""}`
      return formatRevertFailure({
        id,
        retryCommand,
        failed,
        rolledBack,
        unchanged,
        rollbackFailed,
        notes,
        remainingApplied,
        reverted,
        unknown,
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
      return enqueueRevert(() => revertOperation(positional[0], positional[1], { all, allowDelete, sessionID: input.sessionID }))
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
        return { ...resolved, before: before.text, skip: before.reason }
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
        files: changed.map((target) => ({
          path: target.path,
          existedBefore: target.before !== null,
          existsAfter: target.after !== null,
          before: target.before,
          after: target.after,
          fate: "applied",
        })),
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
    return () => {
      beforeRegistration?.dispose?.()
      afterRegistration?.dispose?.()
      toolRegistration?.dispose?.()
      commandRegistration?.dispose?.()
    }
  },
}
