// X2Harness: shell sandbox via bubblewrap (bwrap) on create.before.
// Guarded shell channel: fail-closed, host-env-governed loosening, default masks, --clearenv.
// Прямой экспорт плагина (Plugin.define — identity) позволяет импортировать модуль в Node-тестах.
import path from "node:path"
import os from "node:os"
import { spawnSync } from "node:child_process"
import { accessSync, constants, lstatSync, realpathSync, statSync } from "node:fs"

const MARKER_NAME = "X2_SANDBOX_MARKER"
const MARKER = "x2-sandbox:wrapped"

const DEFAULT_MASK_PATHS = [
  "~/.ssh",
  "~/.gnupg",
  "~/.aws",
  "~/.kube",
  "~/.docker/config.json",
  "~/.git-credentials",
  "~/.netrc",
  "~/.config/gh",
  "~/.config/gcloud",
  "~/.config/opencode",
  "~/.config/oc-x2harness",
  "~/.local/share/keyrings",
]

const ENV_ALLOW_EXACT = new Set([
  "PATH",
  "HOME",
  "USER",
  "LOGNAME",
  "SHELL",
  "LANG",
  "LANGUAGE",
  "TERM",
  "COLORTERM",
  "TZ",
  "TMPDIR",
  "PWD",
  "EDITOR",
  "VISUAL",
  "PAGER",
  "NODE_PATH",
  "CARGO_HOME",
  "RUSTUP_HOME",
  "GOPATH",
  "GOROOT",
  "JAVA_HOME",
  "GRADLE_USER_HOME",
  "KOTLIN_HOME",
  "FLUTTER_ROOT",
  "DART_SDK",
  "PNPM_HOME",
])
const ENV_ALLOW_PREFIXES = ["LC_", "NVM_", "BUN_", "PNPM_", "ANDROID_"]
const ENV_DENY_PATTERN = /(^|_)(TOKEN|SECRET|PASSWORD|PASSWD|CREDENTIALS?|API_?KEY|PRIVATE_?KEY|ACCESS_?KEY|AUTH|COOKIE|SESSION)(_|$)/i
const ENV_DENY_EXACT = new Set([
  "SSH_AUTH_SOCK",
  "GPG_AGENT_INFO",
  "GIT_ASKPASS",
  "BASH_ENV",
  "ENV",
  "NODE_OPTIONS",
  "DATABASE_URL",
  "REDIS_URL",
  "MONGODB_URI",
])
const ENV_DENY_PREFIXES = ["GIT_CONFIG_"]

const REQUIRED_FLAGS = [
  "--die-with-parent",
  "--new-session",
  "--unshare-user",
  "--unshare-all",
  "--unshare-pid",
  "--as-pid-1",
  "--cap-drop",
  "ALL",
  "--disable-userns",
]
const PROBE_TIMEOUT_MS = 5000

class MaskConfigError extends Error {
  constructor(message, kind = "invalid") {
    super(message)
    this.kind = kind
  }
}

function homeDir() {
  return process.env.HOME || os.homedir()
}

function findExecutable(name, searchPath) {
  if (!name || typeof name !== "string") return undefined
  if (name.includes("/")) {
    try {
      const info = statSync(name)
      if (!info.isFile()) return undefined
      accessSync(name, constants.X_OK)
      return name
    } catch {
      return undefined
    }
  }
  const parts = String(searchPath ?? process.env.PATH ?? "").split(path.delimiter).filter(Boolean)
  for (const dir of parts) {
    const candidate = path.join(dir, name)
    try {
      const info = statSync(candidate)
      if (!info.isFile()) continue
      accessSync(candidate, constants.X_OK)
      return candidate
    } catch {
      continue
    }
  }
  return undefined
}

function expandMaskPath(raw, home) {
  if (typeof raw !== "string" || !raw) throw new MaskConfigError("empty path")
  if (raw === "~") return home
  if (raw.startsWith("~/")) return path.join(home, raw.slice(2))
  if (raw.startsWith("~")) throw new MaskConfigError("~user expansion is not allowed")
  if (!path.isAbsolute(raw)) throw new MaskConfigError("relative path is not allowed")
  return raw
}

function canonicalMask(raw, home) {
  const expanded = expandMaskPath(raw, home)
  const resolved = path.resolve(expanded)
  try {
    const info = lstatSync(resolved)
    try {
      return realpathSync(resolved)
    } catch {
      if (info.isSymbolicLink()) throw new MaskConfigError("broken symlink", "broken")
      throw new MaskConfigError("cannot resolve path")
    }
  } catch (error) {
    if (error instanceof MaskConfigError) throw error
    if (error && typeof error === "object" && "code" in error && error.code === "ENOENT") return undefined
    throw new MaskConfigError("cannot stat path")
  }
}

function isEnvDenied(name) {
  return (
    ENV_DENY_EXACT.has(name) ||
    ENV_DENY_PREFIXES.some((prefix) => name.startsWith(prefix)) ||
    ENV_DENY_PATTERN.test(name)
  )
}

function isEnvAllowed(name) {
  return ENV_ALLOW_EXACT.has(name) || ENV_ALLOW_PREFIXES.some((prefix) => name.startsWith(prefix))
}

function sanitizeEnv(env) {
  const result = {}
  if (!env || typeof env !== "object") return result
  for (const [name, value] of Object.entries(env)) {
    if (typeof value !== "string") continue
    if (name === MARKER_NAME || isEnvDenied(name) || !isEnvAllowed(name)) continue
    result[name] = value
  }
  return result
}

const shQuote = (value) => `'${String(value).replaceAll("'", "'\"'\"'")}'`
const shellArg = (value) => (/^[A-Za-z0-9_@%+=:,./-]+$/.test(String(value)) ? String(value) : shQuote(value))
const refusalCommand = (reason) => `printf '%s\\n' ${shQuote(reason)} >&2; exit 126`

function buildBwrapCommand(input) {
  const parts = [
    input.bwrap,
    ...REQUIRED_FLAGS,
    ...(input.allowNetwork ? ["--share-net"] : []),
    "--clearenv",
  ]
  const env = input.env ?? {}
  for (const name of Object.keys(env).sort()) {
    parts.push("--setenv", name, env[name])
  }
  parts.push("--ro-bind", "/", "/", "--dev", "/dev", "--proc", "/proc")
  if (input.tmpfs) parts.push("--tmpfs", "/tmp")
  parts.push("--bind", input.workspace, input.workspace)
  for (const dir of input.extraWritable) {
    parts.push("--bind", dir, dir)
  }
  for (const mask of input.masks) {
    if (mask.isDir) parts.push("--tmpfs", mask.path)
    else parts.push("--ro-bind", "/dev/null", mask.path)
  }
  parts.push("--chdir", input.cwd, "--", input.shell, "-c", input.command)
  return "exec " + parts.map(shellArg).join(" ")
}

function isSameOrAncestor(parent, child) {
  const rel = path.relative(parent, child)
  return rel === "" || (rel !== ".." && !rel.startsWith(".." + path.sep) && !path.isAbsolute(rel))
}

function envList(value) {
  return typeof value === "string" ? value.split(":").filter(Boolean) : []
}

function canonicalWritable(raw, workspace) {
  const resolved = path.resolve(workspace, raw)
  try {
    return realpathSync(resolved)
  } catch {
    return resolved
  }
}

function expandMaskPathSafe(raw, home) {
  try {
    return expandMaskPath(raw, home)
  } catch {
    return String(raw)
  }
}

export default {
  id: "x2harness.sandbox",
  async setup(ctx) {
    const options = ctx.options && typeof ctx.options === "object" ? ctx.options : {}
    const envMode = process.env.X2_SANDBOX_MODE
    let mode
    if (envMode === "bwrap" || envMode === "off") mode = envMode
    else if (envMode !== undefined) mode = "invalid-env-mode"
    else mode = options.mode === "bwrap" ? "bwrap" : "off"
    if (mode === "off") return

    let refuseReason = null
    const fail = (reason) => {
      if (!refuseReason) refuseReason = reason
    }

    const ignored = ["allowNetwork", "extraWritable", "workspace", "bwrapPath"].filter(
      (key) => options[key] !== undefined,
    )
    if (envMode === "bwrap" && options.mode === "off") ignored.push("mode=off")
    if (ignored.length > 0) {
      console.warn(`x2-sandbox: ignoring insecure ctx.options (${ignored.join(", ")}); host env governs policy`)
    }

    if (mode === "invalid-env-mode") {
      fail(`x2-sandbox: invalid X2_SANDBOX_MODE="${envMode}"; refusing to run command unsandboxed`)
    }

    const home = homeDir()
    let workspace = "/"
    let allowNetwork = false
    let bwrap = ""
    let extraWritable = []
    let tmpfs = true
    let masks = []
    try {
      workspace = path.resolve(String(ctx.location?.directory ?? process.cwd()))
      const workspaceRaw = process.env.X2_SANDBOX_WORKSPACE
      if (workspaceRaw) {
        try {
          workspace = path.resolve(expandMaskPath(workspaceRaw, home))
        } catch (error) {
          const reason = error instanceof MaskConfigError ? error.message : "invalid path"
          fail(`x2-sandbox: invalid workspace "${workspaceRaw}": ${reason}; refusing to run command unsandboxed`)
        }
      }
      if (workspace === path.parse(workspace).root) {
        fail(`x2-sandbox: refusing to sandbox workspace "${workspace}" (would mount root read-write)`)
      }

      const networkEnv = process.env.X2_SANDBOX_NETWORK
      allowNetwork = networkEnv === undefined || networkEnv === "" ? false : networkEnv === "1" ? true : null
      if (allowNetwork === null) {
        fail(`x2-sandbox: invalid X2_SANDBOX_NETWORK="${networkEnv}"; refusing to run command unsandboxed`)
      }

      const bwrapName = process.env.X2_BWRAP_PATH || "bwrap"
      const safePath = sanitizeEnv({ PATH: process.env.PATH }).PATH || "/usr/bin:/bin"
      bwrap = findExecutable(bwrapName, safePath) ?? ""
      if (!bwrap) {
        fail(`x2-sandbox: bwrap not found (${bwrapName}); refusing to run command unsandboxed`)
      }

      extraWritable = envList(process.env.X2_SANDBOX_EXTRA_WRITABLE).map((entry) =>
        canonicalWritable(entry, workspace),
      )
      tmpfs = typeof options.tmpfs === "boolean" ? options.tmpfs : true

      const rawMasks = [
        ...DEFAULT_MASK_PATHS,
        ...envList(process.env.X2_SANDBOX_MASK_PATHS),
        ...(Array.isArray(options.maskPaths) ? options.maskPaths : []),
      ]
      const collected = []
      const seenMasks = new Set()
      for (const raw of rawMasks) {
        let canonical
        try {
          canonical = canonicalMask(raw, home)
        } catch (error) {
          if (error instanceof MaskConfigError) {
            if (error.kind === "broken") {
              fail(`x2-sandbox: mask "${path.resolve(expandMaskPathSafe(raw, home))}" is a broken symlink; refusing to run command unsandboxed`)
            } else {
              fail(`x2-sandbox: invalid mask "${String(raw)}": ${error.message}; refusing to run command unsandboxed`)
            }
          } else {
            fail(`x2-sandbox: invalid mask "${String(raw)}": cannot resolve; refusing to run command unsandboxed`)
          }
          continue
        }
        if (!canonical || seenMasks.has(canonical)) continue
        seenMasks.add(canonical)
        if (isSameOrAncestor(canonical, workspace)) {
          fail(`x2-sandbox: mask "${canonical}" conflicts with workspace; refusing to run command unsandboxed`)
          continue
        }
        const conflictsExtra = extraWritable.find((extra) => isSameOrAncestor(canonical, extra))
        if (conflictsExtra) {
          fail(`x2-sandbox: mask "${canonical}" conflicts with extra writable path "${conflictsExtra}"; refusing to run command unsandboxed`)
          continue
        }
        let info
        try {
          info = lstatSync(canonical)
        } catch {
          fail(`x2-sandbox: invalid mask "${canonical}": cannot stat path; refusing to run command unsandboxed`)
          continue
        }
        collected.push({ path: canonical, isDir: info.isDirectory() })
      }
      masks = collected

      if (bwrap && !refuseReason) {
        try {
          const probeEnv = { PATH: safePath }
          const probe = spawnSync(
            bwrap,
            [
              ...REQUIRED_FLAGS,
              ...(allowNetwork ? ["--share-net"] : []),
              "--clearenv",
              "--setenv",
              "PATH",
              safePath,
              "--ro-bind",
              "/",
              "/",
              "--dev",
              "/dev",
              "--proc",
              "/proc",
              "--chdir",
              workspace,
              "--",
              "/bin/true",
            ],
            { timeout: PROBE_TIMEOUT_MS, env: probeEnv },
          )
          if (probe.error || probe.status !== 0) {
            let reason
            if (probe.error) reason = probe.error.code ?? "spawn error"
            else if (probe.signal) reason = `signal ${probe.signal}`
            else reason = `exit ${probe.status}`
            fail(`x2-sandbox: capability probe failed: ${reason}; refusing to run command unsandboxed`)
          }
        } catch (error) {
          const code = error && typeof error === "object" && "code" in error ? String(error.code) : "spawn error"
          fail(`x2-sandbox: capability probe failed: ${code}; refusing to run command unsandboxed`)
        }
      }
    } catch (error) {
      const code = error && typeof error === "object" && "code" in error ? String(error.code) : "unexpected error"
      fail(`x2-sandbox: policy setup failed: ${code}; refusing to run command unsandboxed`)
    }

    const before = (event) => {
      if (!event || typeof event.command !== "string") return
      if (refuseReason) {
        event.command = refusalCommand(refuseReason)
        return
      }
      if (event.env && event.env[MARKER_NAME] === MARKER) return
      const cwd = typeof event.cwd === "string" && event.cwd ? event.cwd : workspace
      const shell = typeof event.shell === "string" && event.shell ? event.shell : "/bin/bash"
      const safeEnv = { ...sanitizeEnv(event.env), [MARKER_NAME]: MARKER }
      event.command = buildBwrapCommand({
        bwrap,
        workspace,
        extraWritable,
        allowNetwork,
        tmpfs,
        cwd,
        shell,
        command: event.command,
        env: safeEnv,
        masks,
      })
      event.env = safeEnv
    }

    const registration = await ctx.shell.hook("create.before", before)
    return () => registration?.dispose?.()
  },
}
