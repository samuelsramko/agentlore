---
id: use-pnpm-not-npm
title: Use pnpm, not npm
status: approved
scope: ["**"]
owner: "@platform"
created: 2026-11-18
updated: 2026-12-02
refs: ["package.json"]
seen: 3
authors: [alice, bob, carol]
origin: claude-code memory
---
Use pnpm for every install and script. The lockfile is pnpm-lock.yaml; never commit package-lock.json.
