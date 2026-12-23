// X2Harness: summary-only subagent reports via context hook.
// Перехватывает synthetic-сообщения <background-result kind="subagent"> в контексте родителя
// и заменяет тело длинного отчёта сжатым текстом (stateless generate.text, без изменения истории).
import { createHash } from "node:crypto"

const REPORT_RE = /<background-result\b([^>]*\bkind="subagent"[^>]*)>([\s\S]*?)<\/background-result>/g
const CLOSE_TAG_RE = /<\/background-result>/gi

// Лимит кэша по умолчанию: существенное значение вынесено в именованную константу и опцию.
const DEFAULT_CACHE_ENTRIES = 256

function positiveIntOption(options, name, fallback) {
  if (options[name] === undefined) return fallback
  const value = options[name]
  if (typeof value === "number" && Number.isInteger(value) && value > 0) return value
  throw new Error(`x2-summary-subagents: option ${name} must be a positive integer`)
}

const DEFAULT_PROMPT = [
  "Summarize the subagent report below for the parent session.",
  "Keep it concise: at most 8 bullet points.",
  "Preserve file paths, key decisions, concrete results, risks and open questions.",
  "Do not add facts that are not in the report.",
  "Do not continue the work; output only the summary.",
].join(" ")

function attr(attributes, name) {
  const match = attributes.match(new RegExp(`(?:^|\\s)${name}="([^"]*)"`))
  return match ? match[1] : undefined
}

function hashText(text) {
  return createHash("sha256").update(text).digest("hex")
}

export default {
  id: "x2harness.summary-subagents",
  async setup(ctx) {
    const options = ctx.options && typeof ctx.options === "object" ? ctx.options : {}
    // Строгие булевы опции: строка "false"/"true" из конфига не включает плагин.
    const enabled =
      options.enabled === undefined ? process.env.X2_SUMMARY_SUBAGENTS === "1" : options.enabled === true
    if (!enabled) return

    const thresholdChars = positiveIntOption(options, "thresholdChars", 1500)
    const maxSummaryChars = positiveIntOption(options, "maxSummaryChars", 1200)
    const cacheEntries = positiveIntOption(options, "cacheEntries", DEFAULT_CACHE_ENTRIES)
    const instruction =
      typeof options.prompt === "string" && options.prompt.trim() ? options.prompt.trim() : DEFAULT_PROMPT
    const cache = new Map()

    const summarize = async (childSessionID, body, event) => {
      const key = `${childSessionID ?? "unknown"}:${options.model ? JSON.stringify(options.model) : "session-model"}:${hashText(body)}`
      if (cache.has(key)) return cache.get(key)
      const prompt = `${instruction}\n\nReport:\n${body}`
      const input = { prompt }
      const model = options.model ?? event.model
      if (model) input.model = model
      try {
        const result = await ctx.experimental.generate.text(input)
        let text = typeof result?.text === "string" ? result.text.trim() : ""
        if (!text) throw new Error("empty summary")
        // Не даём сжатому тексту закрыть synthetic-тег <background-result>.
        text = text.replace(CLOSE_TAG_RE, "<\\/background-result>")
        if (text.length > maxSummaryChars) {
          text = `${text.slice(0, Math.max(0, maxSummaryChars - 1)).trimEnd()}…`
        }
        if (cache.size >= cacheEntries) {
          const first = cache.keys().next().value
          if (first !== undefined) cache.delete(first)
        }
        cache.set(key, text)
        return text
      } catch (error) {
        console.warn(
          `[x2-summary-subagents] summary failed for ${childSessionID ?? "unknown"}, keeping original report: ${error?.message ?? error}`,
        )
        return undefined
      }
    }

    const rewriteText = async (text, event) => {
      let changed = false
      const matches = Array.from(text.matchAll(REPORT_RE))
      if (matches.length === 0) return { text, changed }
      let output = ""
      let cursor = 0
      for (const match of matches) {
        const full = match[0]
        const start = match.index ?? 0
        const attributes = match[1] ?? ""
        const body = match[2] ?? ""
        output += text.slice(cursor, start)
        cursor = start + full.length

        const state = attr(attributes, "state") ?? "completed"
        const trimmed = body.trim()
        if (state !== "completed" || trimmed.length < thresholdChars) {
          output += full
          continue
        }
        const childSessionID = attr(attributes, "sessionID")
        const summary = await summarize(childSessionID, trimmed, event)
        if (!summary) {
          output += full
          continue
        }
        output += `<background-result${attributes}>\n${summary}\n</background-result>`
        changed = true
      }
      output += text.slice(cursor)
      return { text: output, changed }
    }

    const hook = async (event) => {
      if (!event || !Array.isArray(event.messages)) return
      const nextMessages = []
      for (const message of event.messages) {
        if (!message || typeof message !== "object") {
          nextMessages.push(message)
          continue
        }
        if (typeof message.content === "string") {
          const result = await rewriteText(message.content, event)
          nextMessages.push(result.changed ? { ...message, content: result.text } : message)
          continue
        }
        if (Array.isArray(message.content)) {
          let changed = false
          const parts = []
          for (const part of message.content) {
            if (part && typeof part === "object" && part.type === "text" && typeof part.text === "string") {
              const result = await rewriteText(part.text, event)
              if (result.changed) {
                changed = true
                parts.push({ ...part, text: result.text })
                continue
              }
            }
            parts.push(part)
          }
          nextMessages.push(changed ? { ...message, content: parts } : message)
          continue
        }
        nextMessages.push(message)
      }
      event.messages = nextMessages
    }

    const registration = await ctx.session.hook("context", hook)
    return () => registration?.dispose?.()
  },
}
