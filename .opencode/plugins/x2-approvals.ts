// X2Harness: approvals triad (suggest / auto-edit / full-auto) atop native OpenCode permissions.
// Plugin.define is an identity helper; exporting the object directly keeps the module importable
// under plain Node for acceptance tests without depending on the OpenCode runtime package.
import path from "node:path"
import { realpathSync } from "node:fs"
import { fileURLToPath } from "node:url"

const MODES = new Set(["inherit", "suggest", "auto-edit", "full-auto"])
const DEFAULT_GATED = ["edit", "shell", "external_directory", "subagent"]
const DEFAULT_PROTECTED = [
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
]

function asMode(value) {
  return typeof value === "string" && MODES.has(value) ? value : undefined
}

function globToRegExp(pattern) {
  const escaped = String(pattern).replace(/[.+^${}()|[\]\\]/g, "\\$&").replaceAll("*", ".*").replaceAll("?", ".")
  return new RegExp(`^${escaped}$`)
}

function matchesProtected(patterns, resources) {
  if (!patterns.length || !resources.length) return false
  const regexes = []
  for (const pattern of patterns) {
    try {
      regexes.push(globToRegExp(pattern))
    } catch {
      // Некорректный пользовательский паттерн пропускаем, а не роняем permission-хук.
    }
  }
  const candidates = []
  for (const resource of resources) {
    const raw = String(resource)
    candidates.push(raw)
    if (raw.startsWith("file://")) {
      try {
        candidates.push(fileURLToPath(raw))
      } catch {
        // ignore malformed file URL
      }
    }
    candidates.push(path.basename(raw))
  }
  return candidates.some((candidate) => regexes.some((regex) => regex.test(candidate)))
}

function resolveResource(workspace, resource) {
  const raw = String(resource)
  let value = raw
  if (raw.startsWith("file://")) {
    try {
      value = fileURLToPath(raw)
    } catch {
      return undefined
    }
  }
  if (value.startsWith("local:")) value = value.slice("local:".length)
  if (!value || value === "*") return undefined
  if (/^[a-zA-Z]+:/.test(value) && !/^\/?[a-zA-Z]:[\\/]/.test(value) && !value.startsWith("/")) return undefined
  return path.resolve(workspace, value)
}

function isInsideWorkspace(workspace, resource) {
  const realPath = (target) => {
    const missing = []
    let current = target
    for (let depth = 0; depth < 64; depth++) {
      try {
        const real = realpathSync(current)
        return missing.length ? path.resolve(real, ...missing.reverse()) : real
      } catch (error) {
        if (error?.code !== "ENOENT") return undefined
        const parent = path.dirname(current)
        if (parent === current) return undefined
        missing.push(path.basename(current))
        current = parent
      }
    }
    return undefined
  }
  const resolved = resolveResource(workspace, resource)
  if (!resolved) return false
  const realResource = realPath(resolved)
  const realWorkspace = realPath(path.resolve(workspace))
  if (!realResource || !realWorkspace) return false
  const relative = path.relative(realWorkspace, realResource)
  return relative === "" || (relative !== ".." && !relative.startsWith(`..${path.sep}`) && !path.isAbsolute(relative))
}

function selectMode(options, event) {
  let mode = asMode(options.mode) ?? asMode(process.env.X2_APPROVALS_MODE) ?? "inherit"
  const agents = options.agents && typeof options.agents === "object" ? options.agents : {}
  const agent = event.agent === undefined ? undefined : String(event.agent)
  if (agent && Object.hasOwn(agents, agent)) {
    const agentMode = asMode(agents[agent])
    // "inherit" в agents — явный возврат к native поверх глобального режима.
    if (agentMode) mode = agentMode
  }
  return mode
}

export default {
  id: "x2harness.approvals",
  async setup(ctx) {
    const options = ctx.options && typeof ctx.options === "object" ? ctx.options : {}
    const workspace = path.resolve(String(options.workspace ?? ctx.location?.directory ?? process.cwd()))
    const gated = Array.isArray(options.gatedActions) ? options.gatedActions.map(String) : DEFAULT_GATED
    const protectedPatterns = Array.isArray(options.protectedResources)
      ? options.protectedResources.map(String)
      : DEFAULT_PROTECTED

    const resolve = (event) => {
      if (!event || event.effect === "deny") return
      const mode = selectMode(options, event)
      if (mode === "inherit") return

      const action = String(event.action ?? "")
      const resources = Array.isArray(event.resources) ? event.resources.map(String) : []
      const protectedHit = matchesProtected(protectedPatterns, resources)

      if (mode === "suggest") {
        if (gated.includes(action) && (event.effect === "allow" || event.effect === "ask")) {
          event.message = `x2-approvals(suggest): confirm ${action}`
          event.effect = "ask"
        }
        return
      }

      if (mode === "auto-edit") {
        if (action === "edit") {
          const inside =
            resources.length > 0 && resources.every((resource) => isInsideWorkspace(workspace, resource))
          if (!protectedHit && inside) {
            event.effect = "allow"
          } else if (event.effect === "allow") {
            event.effect = "ask"
            event.message = protectedHit
              ? `x2-approvals(auto-edit): protected path ${resources.join(", ")}`
              : `x2-approvals(auto-edit): edit outside workspace ${resources.join(", ")}`
          }
          return
        }
        if ((action === "shell" || action === "external_directory" || action === "subagent") && event.effect === "allow") {
          event.effect = "ask"
          event.message = `x2-approvals(auto-edit): confirm ${action}`
        }
        return
      }

      if (mode === "full-auto") {
        if (event.effect === "ask" && !protectedHit) {
          event.effect = "allow"
        }
      }
    }

    const registration = await ctx.permission.hook("evaluate", resolve)
    return () => registration?.dispose?.()
  },
}
