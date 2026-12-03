---
id: amounts-are-integers-in-minor-units
title: Amounts are integers in minor units
status: approved
scope: ["src/payments/**"]
owner: "@payments"
created: 2026-11-25
updated: 2026-11-25
refs: ["src/payments/money.ts"]
seen: 1
authors: [bob]
origin: cursor local-rule
---
Store and pass money as integer minor units (cents) with a currency code. Never use floats for amounts; convert only when formatting for display.
