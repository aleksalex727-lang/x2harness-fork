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
| `plugins/x2-change-journal.ts` | журнал правок `write`/`edit`/`patch`, read-only tool `x2_changes` (`list`/`diff`) и команды `/x2-changes`, `/x2-undo`; файловый lock, crash-recovery отката, CAS и `modeBefore` | выключен (`off`) | `X2_CHANGE_JOURNAL=1`; опции `enabled` (строго boolean, перекрывает env), `maxFileBytes=262144`, `maxOperations=50`, `maxDiffLines=200`, `lockTimeoutMs=2000`, `lockStaleMs=60000` (целые > 0); `X2_CHANGE_JOURNAL_LOCK_DIR` — каталог lock-файлов (дефолт `os.tmpdir()`); команды видны всегда и при `off` отвечают `journal: disabled (...)` |

Журнал снимает before/after только для обычных UTF-8-файлов внутри workspace (без NUL, ≤ `maxFileBytes`),
симлинки, бинарники, файлы вне workspace, слишком большие и нечитаемые (`unreadable`) файлы не
журналируются (fail-open, `skipped`, `last skip`), при переполнении `maxOperations` старейшая запись
эвиктится (`evicted`); содержимое файлов не печатается в логи. Для существовавших файлов сохраняется
`modeBefore` (`mode & 0o777`) и восстанавливается при успешном откате (включая удалённые); старые
записи без поля и нечисловое значение откатываются с режимом по умолчанию. Откат выполняет **только
пользователь** командой `/x2-undo <id> [file] [--all] [--delete]`
(пути с пробелами — в кавычках), только для операций текущей сессии; у агента нет инструмента отката.
Откат файла запрещён при более поздней `applied`-операции по тому же пути, при расхождении текущего
состояния с `after`, а также без `--delete` для созданного файла и без `--all` для операции с несколькими
файлами; preflight всех выбранных файлов проходит до любых изменений ФС. Перед первой мутацией пишется
намерение `tx` и выполняется CAS-проход по всем выбранным файлам, перед каждым шагом — повторный CAS;
внешняя правка останавливает откат, компенсирует уже попытанные файлы и печатает
`failed: <path>: changed externally (<cause>)` с закрытым словарём причин (`content changed`,
`unexpectedly missing/present`, `unreadable`, `too large`, `binary`, `symlink`, `outside workspace`).
Откат транзакционен в пределах команды (не более одного `saveOp`): при сбое применения уже затронутые
файлы возвращаются в состояние `after`/отсутствие (с сохранением режима доступа), судьбы не меняются и
выводится `revert failed <id>:` с `failed:`, `rolled back:`, `unchanged:` (`no files changed` при 0
попытанных, `already in before state:` для внешне откатанных, `warning: journal entry not saved; ...`
при сбое `saveOp`), `rollback incomplete; mixed states — see /x2-changes` только при неполной
компенсации (`rollback failed:`); `next:` печатается во всех ветках отказа. При сбое компенсации подтверждённое состояние диска отражается
судьбами `applied`/`reverted`/`unknown`; файлы `unknown` не откатываются автоматически
(`skipped unknown:`, `cannot undo ... state unknown`).
Мутации журнала и `/x2-undo` сериализуются единой очередью и файловым lock
(`journalLockPath` по `sha256(realRoot)`, stale по мёртвому PID или `lockStaleMs`): при занятом lock
`/x2-undo` ждёт `lockTimeoutMs` и отвечает `journal busy: ...; no files changed; retry`, при ошибке
доступа — `journal lock failed: ...; no files changed` + `next:`. Read-only `list`/`diff` не ждут и не
отказывают: при свободном lock запускают crash-recovery, при занятом/недоступном читают сохранённое
состояние с `warning: journal may be stale (...; recovery deferred)`. Recovery по `tx` при старте или
доступном lock сверяет судьбы с диском без изменения ФС, показывает `last recovery: ...; files were
not changed; no automatic undo` с фактическим `next:`, пометками `(recovered now)`/`(as recorded)` и
`(restored by recovery)` у операции; очищается после отката операции. При недоступном lock
`persistOp`/`recordSkip` fail-open с stderr-warn и счётчиком `unrecorded: N (journal lock
unavailable; operations/skip not recorded)` в списке (до рестарта процесса).
Остаточные границы: `persistOp`/эвикция не crash-recoverable, `unrecorded` живёт до рестарта, lock не
гарантирован на сетевых ФС и при переиспользовании PID, внешний `chmod` без смены содержимого не
обнаруживается, per-step гонка и внешняя правка в компенсации не инъектируются тестом, битый `tx` не
восстанавливается по содержимому, `modeBefore` не хранит владельца/ACL/xattr/special bits, при
`enabled=false` lock/recovery/`unrecorded` не работают. Вывод команд идёт через
`ctx.session.synthetic(..., resume:false)`, не будя модель.

Безопасные дефолты не меняют поведение текущих сессий (кроме добавления локального tool `code_search`);
включай нужные механики в изолированном контуре (`opencode-x2harness`) через env или опции плагина.
Слои опций: дефолт → env → `ctx.options`; строковые значения для boolean-опций не включают режим.
Спеки — `03_specs/{approvals,sandbox,code-search,summary-only-subagents,change-journal}.spec.md`,
acceptance tests — `node --test 03_specs/acceptance/*.test.mjs` (включая live-загрузку в стоковый `opencode 2.6.7`).

Skills: `skills/x2-safe-shell/`, `skills/x2-code-search/`, `skills/x2-subagent-brief/`.
