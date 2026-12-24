---
name: x2-safe-shell
description: "Use when working in X2Harness with x2-sandbox and x2-approvals: choose approval mode, understand bwrap sandbox limits, fail-closed behavior and safe commands."
---

# X2 safe shell (sandbox + approvals)

Плагины `x2-sandbox` и `x2-approvals` — серверный слой для стокового `opencode 2.6.7`; они работают в CLI/TUI и Desktop.

## Режимы approvals
`mode`: `inherit` (дефолт, ничего не меняет) → `suggest` (ask для edit/shell/external_directory/subagent) →
`auto-edit` (edit в workspace разрешён, shell/вне workspace/секреты — ask) → `full-auto` (ask→allow, но
защищённые секреты остаются ask; explicit configured deny финален всегда).

Включай осознанно: `X2_APPROVALS_MODE=...` или опция `mode`; по агентам — `agents: { id: "suggest" }`.
`full-auto` имеет смысл только вместе с `x2-sandbox` (`bwrap`): без изоляции shell это доверие среде.

## Sandbox (защищённый shell-канал)
Дефолт плагина `X2_SANDBOX_MODE=off`; в контуре включается `X2_SANDBOX_MODE=bwrap`
(обёртка `opencode-x2harness`). При `bwrap` хук `shell.create.before` оборачивает команду в
bubblewrap с обязательными флагами `--die-with-parent --new-session --unshare-user --unshare-all
--unshare-pid --as-pid-1 --cap-drop ALL --disable-userns --clearenv`, root read-only,
`--bind <workspace> <workspace>`, `--tmpfs /tmp` (по умолчанию), `--chdir <cwd> -- <shell> -c <cmd>`.

- **Встроенные маски** (`DEFAULT_MASK_PATHS`, снять нельзя): `~/.ssh`, `~/.gnupg`, `~/.aws`,
  `~/.kube`, `~/.docker/config.json`, `~/.git-credentials`, `~/.netrc`, `~/.config/gh`,
  `~/.config/gcloud`, `~/.config/opencode`, `~/.config/oc-x2harness`,
  `~/.local/share/keyrings`. Каталог → `--tmpfs`, файл → `--ro-bind /dev/null`, маски ставятся
  **последними** после `bind`/tmpfs. Добавить маски: `X2_SANDBOX_MASK_PATHS` (colon-list) или
  `options.maskPaths`; пути канонизируются (`~`/`~/...`/абсолютные, симлинки по цели),
  `~user`/относительные/битые симлинки/конфликт с workspace или `extraWritable` → отказ 126.
- **Env очищается:** `--clearenv` + `--setenv` только по allowlist (`PATH`, `HOME`, `LANG`,
  toolchain и префиксы `LC_`, `NVM_`, `BUN_`, `PNPM_`, `ANDROID_`), поверх — deny-паттерн
  `TOKEN|SECRET|PASSWORD|...|AUTH|COOKIE|SESSION`, `SSH_AUTH_SOCK`, `GPG_AGENT_INFO`,
  `GIT_ASKPASS`, `BASH_ENV`, `ENV`, `NODE_OPTIONS`, `GIT_CONFIG_*`, `DATABASE_URL`,
  `REDIS_URL`, `MONGODB_URI`. `X2_SANDBOX_MARKER=x2-sandbox:wrapped` — маркер против двойной обёртки.
- **Сеть:** по умолчанию `none` (`--unshare-all` без `--share-net`; loopback/Ollama недоступны).
  `X2_SANDBOX_NETWORK=1` → `host` (`--share-net`). Прежняя опция `allowNetwork` больше не действует.
- **Только host env ослабляет политику:** `X2_SANDBOX_MODE`, `X2_SANDBOX_NETWORK`,
  `X2_BWRAP_PATH`, `X2_SANDBOX_WORKSPACE`, `X2_SANDBOX_EXTRA_WRITABLE`,
  `X2_SANDBOX_MASK_PATHS`. Проектные `ctx.options` (`allowNetwork`, `extraWritable`, `workspace`,
  `bwrapPath`, `mode:"off"` при env `bwrap`) игнорируются; `options` может только включить `mode`,
  задать строго boolean `tmpfs` и добавить `maskPaths`.
- **Probe и fail-closed:** в `setup` проверяется `bwrap` и обязательные флаги (`/bin/true`, таймаут
  5 с, очищенный env). При любом сбое хук остаётся и отвечает `x2-sandbox: ...; refusing to run
  command unsandboxed` с кодом 126 — без запуска исходной команды, без fallback в host.
- **Automation shell** теперь тоже проходит хук: core-патч 13 в `04_fork/packages/core/src/shell.ts`
  фиксирует сохранённую команду до `hooks.trigger("shell", "create.before")`, поэтому обёртка
  `bwrap` не откатывается.

Полезно помнить:
- запись возможна в workspace и `X2_SANDBOX_EXTRA_WRITABLE`, а также в `/tmp` (tmpfs writable);
  `$HOME`, `/etc`, `/usr` — read-only, но вне масок читаемы: `--ro-bind / /` не даёт полной
  конфиденциальности (`.gitconfig`, workspace `.env`/`.git` доступны, hardlinks/копии секретов в
  workspace не обнаруживаются);
- `workspace=/` и неизвестные режимы env отклоняются fail-closed (exit 126);
- **остаточная граница:** файловые инструменты (`read`/`write`/`edit`/`patch`/`glob`/`grep`), LSP,
  MCP, Code Mode (`Bun`/`path`/`fetch`), `webfetch`/`websearch`, плагины и workspace-резидентный
  `.opencode/plugins/x2-sandbox.ts` мимо `shell.create.before`; seccomp/landlock и сетевая
  allowlist (режим C) отложены;
- при отказе (`exit 126`, `ask`) **не обходи песочницу** (не переключай `mode=off`, не запускай
  команду на хосте, не подменяй `bwrap`): сузь команду или попроси владельца изменить **host env**
  контура (`X2_SANDBOX_NETWORK=1`, `X2_SANDBOX_EXTRA_WRITABLE`, `X2_SANDBOX_MASK_PATHS`,
  `X2_BWRAP_PATH`) / конфиг. Подробный контракт — `03_specs/sandbox.spec.md`.
