# .opencode/ — проектный конфиг OpenCode

Контур X2Harness изолирован от main и `x2` (`oc-x2`): отдельные XDG-каталоги и обёртка `opencode-x2harness`.

- `plugins/` — серверные плагины OpenCode v2.6.7 (tools, hooks, commands, agents); работают в CLI/TUI и Desktop через общий сервер.
- `skills/<id>/SKILL.md` — навыки проекта (RE-методологии, оркестрация, работа с механиками X2Harness).
- Desktop GUI-плагины (Psychoscript) кладутся отдельно (`--plugin-dir`, `<data>/plugins/<id>/`) и нужны только для клиентских механик; в первую волну не входят (аудит v2.6.7: серверные механики общие, GUI API быстро меняется).
- MCP REA вне разбора держим `disabled: true` (229 инструментов).
- Перед добавлением механики — гэп-аудит upstream v2.6.7: не дублировать то, что уже есть (permissions, apply-patch, compaction — native).
- Слой L2/L3 не ломается выборочными обновлениями upstream; ядро — только через `04_fork/patches/`.

Правило plugin-first (D-006): сначала плагин или скилл, core-патч — только при нехватке плагин-хуков
с обоснованием в `00_meta/DECISIONS.md`.

## Plugin pack (волна 1, стоковый opencode 2.6.7)

| Плагин | Механика | Дефолт | Включение (слои: дефолт → env → `ctx.options`) |
|---|---|---|---|
| `plugins/x2-approvals.ts` | approvals-триада `suggest / auto-edit / full-auto` через `permission.evaluate` | `inherit` (no-op) | `X2_APPROVALS_MODE=<mode>`; опции `mode`, `agents` (включая `"inherit"`), `workspace`, `gatedActions`, `protectedResources` |
| `plugins/x2-sandbox.ts` | shell в `bwrap` (ro-root, rw-workspace, tmpfs `/tmp`, сеть off, fail-closed без bwrap) | `off` | `X2_SANDBOX_MODE=bwrap`; опции `mode`, `bwrapPath`, `allowNetwork`, `workspace`, `extraWritable`, `tmpfs` (булевы — только boolean, `workspace=/` отклоняется fail-closed) |
| `plugins/x2-code-search.ts` | tool `code_search` на Ollama `bge-m3` (loopback-only, индекс в `ctx.storage`) | включён | `X2_CODE_SEARCH_DISABLED=1` выключает (если `options.enabled` не задан явно); опции `enabled`, `ollamaURL`, `model`, `root`, `chunkLines`, `chunkChars`, `overlapLines`, `maxFileBytes`, `batchSize`, `timeoutMs`, `excludeDirs`, `excludeFiles` |
| `plugins/x2-summary-subagents.ts` | summary-only отчёты `<background-result kind="subagent">` через `session.hook("context")` | выключен | `X2_SUMMARY_SUBAGENTS=1`; опции `enabled` (строго boolean), `thresholdChars`, `maxSummaryChars`, `cacheEntries`, `model`, `prompt` |

Безопасные дефолты не меняют поведение текущих сессий (кроме добавления локального tool `code_search`);
включай нужные механики в изолированном контуре (`opencode-x2harness`) через env или опции плагина.
Слои опций: дефолт → env → `ctx.options`; строковые значения для boolean-опций не включают режим.
Спеки — `03_specs/{approvals,sandbox,code-search,summary-only-subagents}.spec.md`,
acceptance tests — `node --test 03_specs/acceptance/*.test.mjs` (включая live-загрузку в стоковый `opencode 2.6.7`).

Skills: `skills/x2-safe-shell/`, `skills/x2-code-search/`, `skills/x2-subagent-brief/`.
