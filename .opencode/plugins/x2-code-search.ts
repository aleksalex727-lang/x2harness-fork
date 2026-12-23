// X2Harness: local semantic code search tool backed by Ollama embeddings (bge-m3 by default).
// Loopback-only: данные проекта не покидают 127.0.0.1/localhost/::1.
import { createHash } from "node:crypto"
import { readdir, readFile, stat } from "node:fs/promises"
import path from "node:path"

const DEFAULTS = {
  enabled: true,
  ollamaURL: "http://127.0.0.1:11434",
  model: "bge-m3",
  chunkLines: 40,
  chunkChars: 1200,
  overlapLines: 4,
  maxFileBytes: 200_000,
  batchSize: 32,
  timeoutMs: 60_000,
  excludeDirs: [
    ".git",
    "node_modules",
    "dist",
    "build",
    ".next",
    ".venv",
    "venv",
    "__pycache__",
    ".cache",
    ".ruff_cache",
    "target",
    ".superpowers",
    "coverage",
  ],
  excludeFiles: [
    ".env*",
    "*.env",
    "*.env.*",
    "*.pem",
    "*.key",
    "id_rsa*",
    "id_ed25519*",
    "*auth.json",
    "*oauth_credentials.json",
    "*authorized_user.json",
    "*client-keys.json",
    ".git-credentials",
    ".npmrc",
    ".netrc",
    ".pypirc",
  ],
}

const LOOPBACK_HOSTS = new Set(["127.0.0.1", "localhost", "::1", "[::1]"])

function globToRegExp(pattern) {
  const escaped = String(pattern).replace(/[.+^${}()|[\]\\]/g, "\\$&").replaceAll("*", ".*").replaceAll("?", ".")
  return new RegExp(`^${escaped}$`)
}

function matchesAny(patterns, candidates) {
  const regexes = patterns.map((pattern) => {
    try {
      return globToRegExp(pattern)
    } catch {
      return undefined
    }
  })
  return candidates.some((candidate) => regexes.some((regex) => regex && regex.test(candidate)))
}

// Числовые опции: целые > 0; overlapLines допускает 0, но должен быть меньше chunkLines.
function validateOption(options, name, { allowZero = false, lessThan } = {}) {
  const value = options[name]
  if (
    typeof value !== "number" ||
    !Number.isInteger(value) ||
    value < (allowZero ? 0 : 1) ||
    (lessThan !== undefined && value >= options[lessThan])
  ) {
    throw new Error(`x2-code-search: option ${name} must be an integer ${allowZero ? ">= 0" : "> 0"}${lessThan ? ` and < ${lessThan}` : ""}`)
  }
}

function validateOllamaURL(raw) {
  let url
  try {
    url = new URL(String(raw))
  } catch {
    throw new Error(`x2-code-search: invalid ollamaURL ${JSON.stringify(raw)}`)
  }
  if (url.protocol !== "http:" && url.protocol !== "https:") {
    throw new Error("x2-code-search: ollamaURL must use http(s)")
  }
  const host = url.hostname.toLowerCase()
  if (!LOOPBACK_HOSTS.has(host)) {
    throw new Error(
      `x2-code-search: ollamaURL must be loopback (127.0.0.1 / localhost / ::1), got ${host}; refusing to send project data off-host`,
    )
  }
  return url.toString().replace(/\/$/, "")
}

function normalizeVector(vector) {
  let sum = 0
  for (const value of vector) sum += value * value
  const norm = Math.sqrt(sum)
  if (!norm || !Number.isFinite(norm)) return vector
  return vector.map((value) => value / norm)
}

function encodeVector(vector) {
  const float = new Float32Array(vector)
  return Buffer.from(float.buffer, float.byteOffset, float.byteLength).toString("base64")
}

function decodeVector(encoded) {
  const buf = Buffer.from(String(encoded), "base64")
  const bytes = buf.byteLength - (buf.byteLength % 4)
  const copy = new Uint8Array(bytes)
  copy.set(buf.subarray(0, bytes))
  return new Float32Array(copy.buffer)
}

function sha256(value) {
  return createHash("sha256").update(value).digest("hex")
}

function manifestSignature(manifest) {
  return sha256(JSON.stringify(manifest.map((file) => [file.path, file.mtimeMs, file.size])))
}

async function scanManifest(root, options) {
  const files = []
  const excludeDirs = new Set(options.excludeDirs)
  const visit = async (dir, relDir) => {
    let entries
    try {
      entries = await readdir(dir, { withFileTypes: true })
    } catch {
      return
    }
    entries.sort((a, b) => a.name.localeCompare(b.name))
    for (const entry of entries) {
      if (entry.isSymbolicLink()) continue
      const rel = relDir ? `${relDir}/${entry.name}` : entry.name
      if (entry.isDirectory()) {
        if (excludeDirs.has(entry.name) || matchesAny(options.excludeFiles, [entry.name, rel])) continue
        await visit(path.join(dir, entry.name), rel)
        continue
      }
      if (!entry.isFile()) continue
      if (matchesAny(options.excludeFiles, [entry.name, rel])) continue
      let info
      try {
        info = await stat(path.join(dir, entry.name))
      } catch {
        continue
      }
      if (!info.isFile() || info.size > options.maxFileBytes || info.size === 0) continue
      files.push({ path: rel, mtimeMs: Math.round(info.mtimeMs), size: info.size })
    }
  }
  await visit(root, "")
  files.sort((a, b) => a.path.localeCompare(b.path))
  return files
}

async function readIndexableText(root, file, options) {
  let buffer
  try {
    buffer = await readFile(path.join(root, file.path))
  } catch {
    return undefined
  }
  if (buffer.byteLength > options.maxFileBytes) return undefined
  const probe = buffer.subarray(0, Math.min(buffer.byteLength, 8192))
  if (probe.includes(0)) return undefined
  const text = buffer.toString("utf8")
  if (!text.trim()) return undefined
  return text
}

function chunkText(relPath, text, options) {
  const lines = text.replace(/\r\n/g, "\n").split("\n")
  const chunks = []
  let start = 0
  while (start < lines.length) {
    let end = start
    let chars = 0
    while (end < lines.length && end - start < options.chunkLines) {
      const lineLength = lines[end].length + 1
      if (end > start && chars + lineLength > options.chunkChars) break
      chars += lineLength
      end++
    }
    let body = lines.slice(start, end).join("\n")
    if (body.length > options.chunkChars && end - start === 1) {
      body = body.slice(0, Math.max(1, options.chunkChars - 1)) + "…"
    }
    if (body.trim()) {
      chunks.push({ path: relPath, startLine: start + 1, endLine: end, text: body })
    }
    if (end >= lines.length) break
    start = Math.max(start + 1, end - options.overlapLines)
  }
  return chunks
}

async function requestEmbedding(texts, options, signal) {
  const base = validateOllamaURL(options.ollamaURL)
  const controller = new AbortController()
  const timer = setTimeout(() => controller.abort(new Error("timeout")), options.timeoutMs)
  const onAbort = () => controller.abort(signal?.reason)
  if (signal) {
    if (signal.aborted) controller.abort(signal.reason)
    else signal.addEventListener("abort", onAbort, { once: true })
  }
  // Таймаут и внешний abort действуют до окончания чтения тела ответа, а не только до fetch.
  try {
    const response = await fetch(`${base}/api/embed`, {
      method: "POST",
      headers: { "content-type": "application/json" },
      body: JSON.stringify({ model: options.model, input: texts }),
      redirect: "error",
      signal: controller.signal,
    })
    if (!response.ok) {
      const detail = await response.text().catch(() => "")
      throw new Error(
        `x2-code-search: Ollama /api/embed returned HTTP ${response.status}${detail ? `: ${detail.slice(0, 200)}` : ""}`,
      )
    }
    let body
    try {
      body = await response.json()
    } catch (error) {
      if (controller.signal.aborted) throw error
      throw new Error(`x2-code-search: Ollama returned invalid JSON (${error?.message ?? error})`)
    }
    const vectors = body?.embeddings
    if (!Array.isArray(vectors) || vectors.length !== texts.length || !vectors.every((v) => Array.isArray(v))) {
      throw new Error("x2-code-search: Ollama /api/embed returned unexpected embeddings shape")
    }
    return vectors.map((vector) => normalizeVector(vector.map(Number)))
  } catch (error) {
    if (controller.signal.aborted || error?.name === "AbortError") {
      throw new Error(`x2-code-search: Ollama embed request timed out or was aborted at ${base}/api/embed`)
    }
    const message = error?.message ?? String(error)
    if (message.startsWith("x2-code-search:")) throw error
    throw new Error(`x2-code-search: Ollama embed request failed at ${base}/api/embed (${message})`)
  } finally {
    clearTimeout(timer)
    signal?.removeEventListener("abort", onAbort)
  }
}

async function embedAll(texts, options, signal) {
  const result = []
  for (let offset = 0; offset < texts.length; offset += options.batchSize) {
    const batch = texts.slice(offset, offset + options.batchSize)
    const vectors = await requestEmbedding(batch, options, signal)
    result.push(...vectors)
  }
  return result
}

export default {
  id: "x2harness.code-search",
  async setup(ctx) {
    const rawOptions = ctx.options && typeof ctx.options === "object" ? ctx.options : {}
    const defaults = {
      ...DEFAULTS,
      // Слои: дефолт → env (читается на setup) → ctx.options.
      ollamaURL: process.env.OLLAMA_URL ?? DEFAULTS.ollamaURL,
      model: process.env.X2_EMBED_MODEL ?? DEFAULTS.model,
    }
    const options = {
      ...defaults,
      ...rawOptions,
      excludeDirs: Array.isArray(rawOptions.excludeDirs) ? rawOptions.excludeDirs.map(String) : DEFAULTS.excludeDirs,
      excludeFiles: Array.isArray(rawOptions.excludeFiles)
        ? rawOptions.excludeFiles.map(String)
        : DEFAULTS.excludeFiles,
    }
    for (const name of ["chunkLines", "chunkChars", "maxFileBytes", "batchSize", "timeoutMs"]) {
      validateOption(options, name)
    }
    validateOption(options, "overlapLines", { allowZero: true, lessThan: "chunkLines" })
    const enabled =
      rawOptions.enabled === undefined
        ? process.env.X2_CODE_SEARCH_DISABLED !== "1"
        : rawOptions.enabled === true
    if (!enabled) return

    let memoryIndex = undefined

    const storageKey = (root) => `index:${sha256(root).slice(0, 16)}:${options.model}`

    const serialize = (root, index) => ({
      version: 1,
      model: options.model,
      root,
      signature: index.signature,
      manifest: index.manifest,
      chunks: index.chunks.map((chunk) => ({
        path: chunk.path,
        startLine: chunk.startLine,
        endLine: chunk.endLine,
        text: chunk.text,
        vector: encodeVector(chunk.vector),
      })),
    })

    const deserialize = (raw, root) => {
      if (!raw || raw.version !== 1 || raw.model !== options.model || raw.root !== root) return undefined
      if (!Array.isArray(raw.manifest) || !Array.isArray(raw.chunks)) return undefined
      try {
        return {
          signature: String(raw.signature),
          manifest: raw.manifest,
          chunks: raw.chunks.map((chunk) => ({
            path: String(chunk.path),
            startLine: Number(chunk.startLine),
            endLine: Number(chunk.endLine),
            text: String(chunk.text),
            vector: decodeVector(chunk.vector),
          })),
        }
      } catch {
        return undefined
      }
    }

    const build = async (root, manifest, signature, signal) => {
      const pending = []
      for (const file of manifest) {
        const text = await readIndexableText(root, file, options)
        if (!text) continue
        const chunks = chunkText(file.path, text, options)
        for (const chunk of chunks) pending.push(chunk)
      }
      if (pending.length === 0) {
        return { signature, manifest, chunks: [] }
      }
      const texts = pending.map((chunk) => `${chunk.path}\n${chunk.text}`)
      const vectors = await embedAll(texts, options, signal)
      return {
        signature,
        manifest,
        chunks: pending.map((chunk, index) => ({ ...chunk, vector: vectors[index] })),
      }
    }

    const ensureIndex = async (root, rebuild, signal) => {
      const manifest = await scanManifest(root, options)
      const signature = manifestSignature(manifest)
      if (!rebuild && memoryIndex && memoryIndex.signature === signature && memoryIndex.manifest.length === manifest.length) {
        return { index: memoryIndex, rebuilt: false }
      }
      if (!rebuild) {
        const stored = deserialize(await ctx.storage.get(storageKey(root)), root)
        if (stored && stored.signature === signature) {
          memoryIndex = stored
          return { index: stored, rebuilt: false }
        }
      }
      const index = await build(root, manifest, signature, signal)
      memoryIndex = index
      await ctx.storage.set(storageKey(root), serialize(root, index))
      return { index, rebuilt: true }
    }

    const execute = async (input, context) => {
      const query = typeof input?.query === "string" ? input.query.trim() : ""
      if (!query) throw new Error("x2-code-search: query must be a non-empty string")
      validateOllamaURL(options.ollamaURL)

      const root = path.resolve(String(options.root ?? ctx.location?.directory ?? process.cwd()))
      await ctx.permission.assert({
        sessionID: context.sessionID,
        agent: context.agent,
        source: { type: "tool", messageID: context.messageID, id: context.id },
        action: "read",
        resources: [root],
        metadata: { source: "x2-code-search" },
      })

      let prefix
      if (typeof input.path === "string" && input.path.trim() !== "") {
        const resolved = path.resolve(root, input.path)
        const relative = path.relative(root, resolved)
        if (relative === ".." || relative.startsWith(`..${path.sep}`) || path.isAbsolute(relative)) {
          throw new Error(`x2-code-search: path escapes workspace: ${input.path}`)
        }
        prefix = relative.split(path.sep).join("/")
      }

      const limitRaw = Number.isInteger(input.limit) ? input.limit : 5
      const limit = Math.min(20, Math.max(1, limitRaw))
      const { index, rebuilt } = await ensureIndex(root, input.rebuild === true, context.signal)

      if (index.chunks.length === 0) {
        return {
          content: `code_search: no indexable files under ${root}`,
          metadata: { query, index: { root, files: index.manifest.length, chunks: 0, rebuilt }, hits: [] },
        }
      }

      const [queryVector] = await requestEmbedding([query], options, context.signal)
      const scored = []
      for (const chunk of index.chunks) {
        if (prefix && !(chunk.path === prefix || chunk.path.startsWith(`${prefix}/`))) continue
        let score = 0
        const length = Math.min(queryVector.length, chunk.vector.length)
        for (let i = 0; i < length; i++) score += queryVector[i] * chunk.vector[i]
        scored.push({ ...chunk, score })
      }
      scored.sort(
        (a, b) =>
          b.score - a.score || a.path.localeCompare(b.path) || a.startLine - b.startLine,
      )
      const hits = scored.slice(0, limit)
      const lines = hits.map(
        (hit, i) =>
          `${i + 1}. ${hit.path}:${hit.startLine}-${hit.endLine} (score ${hit.score.toFixed(3)})\n${hit.text}`,
      )
      const content = [
        `code_search: "${query}" — ${hits.length} hit(s); ${index.chunks.length} chunks in ${index.manifest.length} files (index ${rebuilt ? "rebuilt" : "cached"})`,
        ...lines,
      ].join("\n\n")
      return {
        content,
        metadata: {
          query,
          index: { root, files: index.manifest.length, chunks: index.chunks.length, rebuilt },
          hits: hits.map((hit) => ({
            path: hit.path,
            startLine: hit.startLine,
            endLine: hit.endLine,
            score: Number(hit.score.toFixed(4)),
            preview: hit.text.slice(0, 400),
          })),
        },
      }
    }

    const registration = await ctx.tool.transform((editor) => {
      editor.add({
        name: "code_search",
        description:
          "Search the workspace codebase semantically using local Ollama embeddings (bge-m3). Local-only: files stay in the index and only text chunks are embedded via loopback. Use for natural-language questions about code; use grep for exact symbols.",
        input: {
          type: "object",
          properties: {
            query: { type: "string", description: "Natural language or keyword query about the codebase" },
            limit: { type: "integer", minimum: 1, maximum: 20, default: 5 },
            path: { type: "string", description: "Optional workspace-relative subdirectory to restrict hits" },
            rebuild: { type: "boolean", description: "Rebuild the embedding index before searching", default: false },
          },
          required: ["query"],
          additionalProperties: false,
        },
        options: { codemode: true },
        execute,
      })
    })
    return () => registration?.dispose?.()
  },
}
