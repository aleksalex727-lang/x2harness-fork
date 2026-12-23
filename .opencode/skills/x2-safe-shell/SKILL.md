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

## Sandbox
`X2_SANDBOX_MODE=bwrap` (или опция `mode: "bwrap"`) оборачивает `shell.create.before` в bubblewrap:
root read-only, workspace rw, `/tmp` tmpfs, сеть заблокирована (`--share-net` только при `allowNetwork`).
По умолчанию `mode=off`. Если `bwrap` недоступен — fail-closed (команда не выполняется, exit 126).

Полезно помнить:
- запись возможна в workspace и `extraWritable`, а также в `/tmp` (tmpfs writable); `$HOME`, `/etc`, `/usr` — read-only, но читаемы;
- `--ro-bind / /` даёт read-доступ ко всему хосту, включая `$HOME` и секреты пользователя; env не очищается — песочница не является границей конфиденциальности секретов;
- `workspace=/` отклоняется fail-closed (exit 126), root read-write не монтируется;
- локальный Ollama и сеть из sandbox недоступны, пока не включён `allowNetwork`;
- `shell.create.before` — best-effort (Code Mode/не все пути); реальная граница — внешний контейнер/core-патч;
- не пытайся обойти отказ (`exit 126`, `ask`) — сузь команду или попроси владельца изменить опции/режим.
