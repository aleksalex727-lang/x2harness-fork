// X2Harness: shell sandbox via bubblewrap (bwrap) on create.before.
// Best-effort: hook переписывает команду; реальная граница при необходимости — core-патч/контейнер.
// Прямой экспорт плагина (Plugin.define — identity) позволяет импортировать модуль в Node-тестах.
import path from "node:path"
import { accessSync, constants, statSync } from "node:fs"

function findExecutable(name) {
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
  const parts = String(process.env.PATH ?? "").split(path.delimiter).filter(Boolean)
  for (const dir of parts) {
    const candidate = path.join(dir, name)
    try {
      const info = statSync(candidate)
      if (!info.isFile()) continue
      accessSync(candidate, constants.X_OK)
      return candidate
    } catch {
      // next PATH entry
    }
  }
  return undefined
}

const shQuote = (value) => `'${String(value).replaceAll("'", "'\"'\"'")}'`
const shellToken = (value) => (/^[A-Za-z0-9_@%+=:,./-]+$/.test(String(value)) ? String(value) : shQuote(value))

function buildBwrapCommand(input) {
  const parts = [
    input.bwrap,
    "--die-with-parent",
    "--new-session",
    "--unshare-all",
    ...(input.allowNetwork ? ["--share-net"] : []),
    "--ro-bind",
    "/",
    "/",
    "--dev",
    "/dev",
    "--proc",
    "/proc",
    ...(input.tmpfs ? ["--tmpfs", "/tmp"] : []),
    "--bind",
    input.workspace,
    input.workspace,
  ]
  for (const dir of input.extraWritable) {
    parts.push("--bind", dir, dir)
  }
  parts.push("--chdir", input.cwd, "--", input.shell, "-c", input.command)
  return "exec " + parts.map(shellToken).join(" ")
}

export default {
  id: "x2harness.sandbox",
  async setup(ctx) {
    const options = ctx.options && typeof ctx.options === "object" ? ctx.options : {}
    const mode = String(options.mode ?? process.env.X2_SANDBOX_MODE ?? "off")
    if (mode !== "bwrap") return

    const workspace = path.resolve(String(options.workspace ?? ctx.location?.directory ?? process.cwd()))
    const workspaceIsRoot = workspace === path.parse(workspace).root
    const bwrapName = String(options.bwrapPath ?? process.env.X2_BWRAP_PATH ?? "bwrap")
    const allowNetwork =
      typeof options.allowNetwork === "boolean" ? options.allowNetwork : process.env.X2_SANDBOX_NETWORK === "1"
    // Булевы опции принимают только boolean; строковые значения игнорируются (не Boolean("false")).
    const tmpfs = typeof options.tmpfs === "boolean" ? options.tmpfs : true
    const extraWritable = (Array.isArray(options.extraWritable) ? options.extraWritable : []).map((entry) =>
      path.resolve(workspace, String(entry)),
    )
    const bwrap = findExecutable(bwrapName)

    const before = (event) => {
      if (!event || typeof event.command !== "string") return
      if (workspaceIsRoot || !bwrap) {
        const reason = workspaceIsRoot
          ? `x2-sandbox: refusing to sandbox workspace "${workspace}" (would mount root read-write)`
          : `x2-sandbox: bwrap not found (${bwrapName}); refusing to run command unsandboxed`
        event.command = `printf '%s\\n' ${shQuote(reason)} >&2; exit 126`
        return
      }
      // Идемпотентность только через env-маркер, который выставляет сам плагин.
      // Текст команды (включая попытку `exec bwrap ...`) не является доверенным признаком обёртки.
      if (event.env && event.env.X2_SANDBOX_MARKER === "x2-sandbox:wrapped") return
      const cwd = typeof event.cwd === "string" && event.cwd ? event.cwd : workspace
      const shell = typeof event.shell === "string" && event.shell ? event.shell : "/bin/bash"
      event.command = buildBwrapCommand({
        bwrap,
        workspace,
        extraWritable,
        allowNetwork,
        tmpfs,
        cwd,
        shell,
        command: event.command,
      })
      if (!event.env || typeof event.env !== "object") event.env = {}
      event.env.X2_SANDBOX_MARKER = "x2-sandbox:wrapped"
    }

    const registration = await ctx.shell.hook("create.before", before)
    return () => registration?.dispose?.()
  },
}
