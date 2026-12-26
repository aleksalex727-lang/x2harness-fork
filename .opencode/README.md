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
| `plugins/x2-sandbox.ts` | защищённый shell-канал в `bwrap` (`--die-with-parent --new-session --unshare-user --unshare-all --unshare-pid --as-pid-1 --cap-drop ALL --disable-userns --clearenv`, ro-root + встроенные маски секретов, rw-workspace, tmpfs `/tmp`, сеть `none`, probe/fail-closed 126) | `off` (в контуре обёрткой `X2_SANDBOX_MODE=bwrap`) | только host env ослабляет: `X2_SANDBOX_MODE=off\|bwrap`, `X2_SANDBOX_NETWORK=1` (`host`), `X2_BWRAP_PATH`, `X2_SANDBOX_WORKSPACE`, `X2_SANDBOX_EXTRA_WRITABLE`, `X2_SANDBOX_MASK_PATHS`; `ctx.options` только `mode:"bwrap"`, строго boolean `tmpfs`, additive `maskPaths` (breaking: `allowNetwork`, `extraWritable`, `workspace`, `bwrapPath` и `mode:"off"` при env `bwrap` игнорируются) |
| `plugins/x2-code-search.ts` | tool `code_search` на Ollama `bge-m3` (loopback-only, индекс в `ctx.storage`) | включён | `X2_CODE_SEARCH_DISABLED=1` выключает (если `options.enabled` не задан явно); опции `enabled`, `ollamaURL`, `model`, `root`, `chunkLines`, `chunkChars`, `overlapLines`, `maxFileBytes`, `batchSize`, `timeoutMs`, `excludeDirs`, `excludeFiles` |
| `plugins/x2-summary-subagents.ts` | summary-only отчёты `<background-result kind="subagent">` через `session.hook("context")` | выключен | `X2_SUMMARY_SUBAGENTS=1`; опции `enabled` (строго boolean), `thresholdChars`, `maxSummaryChars`, `cacheEntries`, `model`, `prompt` |
| `plugins/x2-change-journal.ts` | журнал правок `write`/`edit`/`patch`, read-only tool `x2_changes` (`list`/`diff`) и команды `/x2-changes`, `/x2-undo`; файловый lock, crash-recovery отката, CAS и `modeBefore` | выключен (`off`) | `X2_CHANGE_JOURNAL=1`; опции `enabled` (строго boolean, перекрывает env), `maxFileBytes=262144`, `maxOperations=50`, `maxDiffLines=200`, `lockTimeoutMs=2000`, `lockStaleMs=60000` (целые > 0); `X2_CHANGE_JOURNAL_LOCK_DIR` — каталог lock-файлов (дефолт `os.tmpdir()`); команды видны всегда и при `off` отвечают `journal: disabled (...)` |
| `plugins/x2-telemetry.ts` | локальная allowlist-телеметрия сессий, вызовов, прав, shell и дельт стоимости в `telemetry-YYYY-MM-DD.jsonl` (редакция секретов до записи, fail-open, вне git) | `off` | `X2_TELEMETRY=1`; опции `enabled` (строго boolean, при `false`/string — no-op без валидации), `telemetryDir` (дефолт `$XDG_STATE_HOME/telemetry`, иначе `~/.local/state/oc-x2harness/telemetry`, override `X2_TELEMETRY_DIR`), `retentionDays=14`, `maxBytes=52428800` (целые > 0), `waveID` (`X2_WAVE_ID`, дефолт `null`), `approvalMode` (`X2_APPROVALS_MODE`, дефолт `"inherit"`), `sandboxMode` (`X2_SANDBOX_MODE`, дефолт `"off"`) |

### `x2-sandbox`: граница и миграция

При `X2_SANDBOX_MODE=bwrap` хук `shell.create.before` оборачивает команду в `bwrap`: `--ro-bind / /`,
`--bind <workspace> <workspace>`, `--tmpfs /tmp` (опция `tmpfs:false` убирает только его), затем
**маски последними** (каталог → `--tmpfs`, файл → `--ro-bind /dev/null`). Встроенный список
`DEFAULT_MASK_PATHS`: `~/.ssh`, `~/.gnupg`, `~/.aws`, `~/.kube`, `~/.docker/config.json`,
`~/.git-credentials`, `~/.netrc`, `~/.config/gh`, `~/.config/gcloud`, `~/.config/opencode`,
`~/.config/oc-x2harness`, `~/.local/share/keyrings`; расширение — `X2_SANDBOX_MASK_PATHS`
(colon-list) / `options.maskPaths` (только добавление, unmask нет). Пути канонизируются
(`~`/`~/...`/абсолютные, `realpath`), конфликт с workspace/`extraWritable` и битый симлинк —
fail-closed. Env: `--clearenv` + `--setenv` по закрытому allowlist (`PATH`, `HOME`, `LANG`, toolchain,
префиксы `LC_`, `NVM_`, `BUN_`, `PNPM_`, `ANDROID_`) поверх deny-паттерна
`TOKEN|SECRET|PASSWORD|...|AUTH|COOKIE|SESSION` и deny-списка (`SSH_AUTH_SOCK`, `BASH_ENV`,
`ENV`, `NODE_OPTIONS`, `GIT_CONFIG_*`, `DATABASE_URL` и др.); маркер `X2_SANDBOX_MARKER=x2-sandbox:wrapped`
защищает от двойной обёртки. Сеть: `none` по умолчанию, `X2_SANDBOX_NETWORK=1` → `--share-net` (`host`);
неизвестное значение, отсутствие `bwrap` или сбой probe (5 с, очищенный env) дают отказ 126 без
запуска команды. Миграция с breaking-опций `ctx.options`: `X2_SANDBOX_NETWORK=1`,
`X2_SANDBOX_EXTRA_WRITABLE`, `X2_SANDBOX_WORKSPACE`, `X2_BWRAP_PATH`. Core-патч 13
(`04_fork/packages/core/src/shell.ts`) фиксирует команду automation shell до `create.before`, чтобы
обёртка не откатывалась. **Остаточная граница:** защищённый shell-канал (best-effort по внешним
каналам) — файловые инструменты/LSP/MCP/Code Mode/webfetch, `--ro-bind / /` вне масок, hardlinks и
копии в workspace, workspace-резидентный плагин/конфиг, seccomp/landlock и сетевой режим C не
покрыты; подробности — `03_specs/sandbox.spec.md` и `07_reports/sandbox-inventory.md`.

Журнал снимает before/after только для обычных UTF-8-файлов внутри workspace (без NUL, ≤ `maxFileBytes`),
симлинки, бинарники, файлы вне workspace, слишком большие и нечитаемые (`unreadable`) файлы не
журналируются (fail-open, `skipped`, `last skip`); содержимое файлов не печатается в логи. На
`execute.before` без захвата lock пишется `pending`-намерение `x2-change-journal:pending:<event.id>`
с заранее выделенным `opID`, `pid`/`token` и before-снимками; `execute.after` сохраняет `op` и
только после этого удаляет намерение. При крахе recovery сверяет заброшенное намерение с диском
(проверка живого pid/token/TTL, skip-обработка) и записывает реально изменённые файлы под тем же
`opID` без изменения ФС; в списке — `last recovery: unfinished operation intent ...`, по операции
— stderr-warn. Note восстановления ≥1 операции хранит `opIDs` и гасится (`reconcileLastRecoveryLocked`
в `/x2-undo` и проверка в списке) только когда все связанные операции загружены и у всех файлов
`fate === "reverted"`; `applied`, `unknown`, вытесненная операция или ошибка чтения note не гасят;
при повторном recovery `opIDs` объединяются, `N` пересчитывается. В своей сессии (`all:false`)
note с `opIDs` видна при наличии своей связанной операции или при неполной загрузке (консервативно),
а `  next: /x2-changes all:true` печатается только при `all:false`. Заметки `skipped`/`unreadable`
и старые `meta` без `opIDs` печатаются по-прежнему. При переполнении `maxOperations` эвикция
выполняется **после** успешного сохранения новой записи (сбой эвикции — `operation eviction failed`,
`evicted` растёт только по успешным удалениям; вытеснение outbox в `evicted` не входит).
Для существовавших файлов сохраняется
`modeBefore` (`mode & 0o777`) и восстанавливается при успешном откате (включая удалённые); старые
записи без поля и нечисловое значение откатываются с режимом по умолчанию. Preflight снимает базовый
режим `action.mode = statSync(...).mode & 0o777` (текущий режим принимается, даже если он отличается
от `modeBefore` до команды); CAS-проход, per-step CAS и компенсация сверяют режим только в окне
`/x2-undo`, при расхождении — причина `mode changed`. Откат выполняет **только
пользователь** командой `/x2-undo <id> [file] [--all] [--delete]`
(пути с пробелами — в кавычках), только для операций текущей сессии; у агента нет инструмента отката.
Откат файла запрещён при более поздней `applied`-операции по тому же пути, при расхождении текущего
состояния с `after`, а также без `--delete` для созданного файла и без `--all` для операции с несколькими
файлами; preflight всех выбранных файлов проходит до любых изменений ФС. Перед первой мутацией пишется
намерение `tx` и выполняется CAS-проход по всем выбранным файлам, перед каждым шагом — повторный CAS;
внешняя правка останавливает откат, компенсирует уже попытанные файлы и печатает
`failed: <path>: changed externally (<cause>)` с закрытым словарём из 9 причин (`content changed`,
`unexpectedly missing/present`, `unreadable`, `too large`, `binary`, `symlink`, `outside workspace`,
`mode changed`); при компенсационном `mode changed` с содержимым `before` выводится отдельная
`next: <path>: mode changed externally ...` (судьба `unknown`, автоповтор не предлагается).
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
отказывают: при свободном lock запускают crash-recovery и drain outbox, при занятом/недоступном
читают сохранённое состояние с `warning: journal may be stale (...; recovery deferred)`. Recovery по
`tx` при старте или доступном lock сверяет судьбы с диском без изменения ФС, показывает
`last recovery: ...; files were not changed; no automatic undo` с фактическим `next:`, пометками
`(recovered now)`/`(as recorded)` и `(restored by recovery)` у операции; очищается после отката
операции. Разбор `tx` толерантен, `path` строго непустая строка: недостающие/повреждённые поля `op`
и `files` восстанавливаются из `tx.op` с пометкой `(restored by recovery)`, пустой/нестроковый
`path` не образует файл, при полной непригодности данных — прежняя note-строка
`unfinished revert intent unreadable (tx); state not changed` без изменения ФС. При недоступном lock
(`JournalLockError`) `persistOp`/`recordSkip` fail-open без ломания инструмента: событие пишется без
lock в durable outbox `x2-change-journal:outbox:<eventID>` (`op`: `eventID = op.id`, `{id, kind:
"op", sessionID, at, op}`; `skip`: `{id, kind: "skip", sessionID, at, reason}`); при сбое записи
ключа — `warn` и событие с payload в `memoryOutbox` процесса. При следующем успешном захвате lock
(мутация, `/x2-undo`, доступный lock у `list`/`diff`) `drainOutboxLocked` (best-effort) применяет
сначала durable-события, затем `memoryOutbox` по возрастанию `at` (`op` идемпотентен по
существующему `op.id`, `skip` at-least-once) и удаляет ключи/записи. Outbox ограничен
`maxOperations`: вытесненные старые события считаются по сессии в памяти (`outboxDropped`) и
показываются в строке `unrecorded` как `; K dropped at limit` (плюс stderr-warn, в `meta.evicted`
не входят). `list` печатает раздельно `unrecorded: N (this session|all sessions; deferred until the
journal lock and storage are available[; K dropped at limit])` (durable) и
`unrecorded (memory): M (this session|all sessions; storage write failed; lost on restart)` (только
при `M > 0`); без `all` — только своя сессия, с `all:true` — все сессии, при нуле строки нет.
При `enabled=false` на `setup` до регистрации команд best-effort без lock чистятся только заведомо
брошенные `pending:*` (мёртвый pid, свой pid с чужим токеном, либо нет валидного pid и старше
`PENDING_TTL_MS`); живые чужие интенты и `tx` не трогаются, lock/recovery/outbox не активируются,
команды отвечают `journal: disabled (...)`, а после повторного включения брошенные намерения не
восстанавливаются как операция.
Остаточные границы: durable outbox переживает рестарт, но `memoryOutbox` (события при сбое записи
ключа) и `outboxDropped` (вытесненные по `maxOperations`) теряются при рестарте; два процесса могут
коротко превысить предел outbox; `skip`-drain at-least-once; lock и `pending`-намерение не
гарантированы на сетевых ФС и при переиспользовании PID, `modeBefore` хранит только `mode & 0o777`
(без владельца, ACL, xattr, special bits; внешний `chmod` до preflight не считается расхождением, а
в окне `execute.before..execute.after` режим не сверяется; для legacy без `modeBefore` режим `before`
в компенсации не проверяется), CAS-проход до первой мутации и ENOENT-ретрай lock не имеют
детерминированного теста инъекции, при крахе после записи ФС `pending`-recovery сохраняет
`outcome: "applied"`, а при сбое `storage.set` на `execute.before` намерение не пишется;
`last recovery` с `opIDs` не пересчитывает текст `(N operation(s))` при частичном undo; один сервер
на workspace; реакция на реальный новый upstream-тег не проверялась. Вывод команд идёт через
`ctx.session.synthetic(..., resume:false)`, не будя модель.

### `x2-telemetry`: опции и дефолты

При `enabled !== true` плагин — no-op: хуки и подписка не регистрируются, каталог не создаётся, остальные
опции не проверяются. При `enabled: true` некорректные опции отклоняют `setup` с именем опции.
Слои: дефолт → env → `ctx.options`; `telemetryDir` по умолчанию `$XDG_STATE_HOME/telemetry`
(иначе `~/.local/state/oc-x2harness/telemetry`), `retentionDays=14` дней, `maxBytes=52428800` байт —
старые и лишние `telemetry-YYYY-MM-DD.jsonl` удаляются при старте. `waveID`, `approvalMode`, `sandboxMode`
берутся из опций, иначе из `X2_WAVE_ID` / `X2_APPROVALS_MODE` / `X2_SANDBOX_MODE`, иначе `null` / `"inherit"` / `"off"`.
Запись — только allowlist полей после редакции секретов; команды, вывод и содержимое файлов не пишутся;
сбой записи даёт `console.warn` без прерывания инструмента. `session.usage.updated` накопительный, поэтому
в `cost.usage` пишутся только дельты. Covered: `tool.call`, `session.start/end`, `permission.decision`,
`shell.exec`, `cost.usage` (partial-границы и список непокрытого — `03_specs/telemetry.spec.md`,
`07_reports/rea-round2.md` §3).

Безопасные дефолты не меняют поведение текущих сессий (кроме добавления локального tool `code_search`);
включай нужные механики в изолированном контуре (`opencode-x2harness`) через env или опции плагина.
Слои опций: дефолт → env → `ctx.options`; строковые значения для boolean-опций не включают режим.
Спеки — `03_specs/{approvals,sandbox,code-search,summary-only-subagents,change-journal,telemetry}.spec.md`,
acceptance tests — `node --test 03_specs/acceptance/*.test.mjs` (включая live-загрузку в стоковый `opencode 2.6.7`).

Skills: `skills/x2-safe-shell/`, `skills/x2-code-search/`, `skills/x2-subagent-brief/`.

## «Вече» — многоголосый штурм

Скилл `skills/x2-veche/` и команда `/veche <идея>` заменяют обычный brainstorming для подготовки
волн и продуктов с развилками: бриф `00-brief.md` → независимые read-only роли
(`agents/x2-veche-{advocate,skeptic,user-voice,builder}.md`) → синтез
(`x2-veche-synthesizer`) → «Сводка голосов» (кто за что голосовал, кто против и почему, без
сглаживания) и «Вопросы владельцу» с вариантами A/B/C, «Смесь» и «Свой вариант» → рекомендация
главного советника (primary/дефолтная модель; опирается на все голоса ролей — за/против, причины,
несогласия — и собственный опыт; к каждому вопросу «Рекомендую: …», 1–2 основания,
«Опора на голоса и опыт: …» и риск, это совет, а не решение; выбор остаётся за владельцем) → выбор владельца → red-team
(`x2-veche-redteam`) → дизайн-док → одобрение → `writing-plans`. В Раунде 3 primary показывает
полный финальный пакет в чате. Артефакты — `07_reports/brainstorm/<slug>/`. Роли read-only
(`edit`/`shell` deny), отчёты сохраняет оркестратор; дивергентные роли на `opencode-go/hy4-flash`,
синтез и red-team — на `opencode-go/deepseek-v4.1-flash`.
