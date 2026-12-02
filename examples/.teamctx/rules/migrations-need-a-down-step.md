---
id: migrations-need-a-down-step
title: Migrations need a down step
status: approved
scope: ["db/migrations/**"]
created: 2026-12-01
updated: 2026-12-02
expires: 2027-06-01
seen: 2
authors: [alice, carol]
origin: codex memory
---
Every migration in db/migrations must have a down step that reverses it. CI runs down, then up, on a copy of the schema.
