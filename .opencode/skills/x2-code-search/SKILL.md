---
name: x2-code-search
description: "Use for natural-language or semantic questions about the codebase via the local code_search tool (Ollama bge-m3); know its privacy limits, caching, and when to prefer grep."
---

# X2 code search

`code_search` — серверный tool плагина `x2-code-search`: семантический поиск по workspace через локальные
эмбеддинги Ollama (`bge-m3`), индекс в `ctx.storage`. Только loopback (`127.0.0.1`/`localhost`/`::1`).

## Когда использовать
- Вопросы «где обрабатывается retry/backoff», «какие модули отвечают за …», поиск по смыслу, не по имени.
- Точные символы, имена файлов, regex — быстрее через `grep`/`glob`.

## Вызов
```
code_search({ query: "retry network request with exponential backoff", limit: 5 })
code_search({ query: "...", path: "src/agent" })   // только подкаталог
code_search({ query: "...", rebuild: true })        // перестроить индекс после массовых правок
```
Индекс кэшируется по манифесту (путь/mtime/size) и перестраивается при изменениях; повторные вызовы
эмбеддят только запрос. `.env*`, ключи/сертификаты, бинарники, `.git`, `node_modules` исключены.

## Если недоступно
Ollama не отвечает или `bge-m3` не установлена → tool вернёт ошибку; сообщи об этом и используй
`grep`/`glob` (не выдумывай результаты). Модель/URL по умолчанию: `bge-m3`, `http://127.0.0.1:11434`;
не указывай внешний URL — плагин отклонит не-loopback.
