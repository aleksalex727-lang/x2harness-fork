---
name: x2-subagent-brief
description: "Use when launching subagents under X2Harness summary-only reports: write briefs and final answers so the summarized parent context keeps decisions, paths, results and risks."
---

# X2 summary-only субагенты

Плагин `x2-summary-subagents` (включается `X2_SUMMARY_SUBAGENTS=1` или опцией `enabled: true`) перехватывает
отчёт субагента `<background-result kind="subagent" state="completed">` в контексте родителя и заменяет
его тело сжатым текстом; атрибуты `sessionID/state/description` сохраняются. Отчёты короче
`thresholdChars` (строго `<`, дефолт 1500) не трогаются; ровно `thresholdChars` уже суммаризируется;
error/cancelled не трогаются; при сбое суммаризации остаётся исходный отчёт.

## Что это значит для брифа
- Финальный ответ субагента — то, что попадёт в суммаризацию: вынеси в начало итог, файлы/строки,
  принятые решения, результаты проверок и открытые вопросы/риски.
- Не прячь критичное в середину длинного рассуждения; не рассчитывай, что родитель увидит полный лог.
- Полный отчёт остаётся в сессии ребёнка: при необходимости родитель может обратиться к ней по
  `sessionID` (follow-up через subagent).

## Что не делать
- Не пытайся «обойти» суммаризацию и не дублируй весь отчёт в чат — это лишь раздует контекст.
- Не меняй атрибуты и формат `<background-result>` вручную; плагин сохраняет их сам.
