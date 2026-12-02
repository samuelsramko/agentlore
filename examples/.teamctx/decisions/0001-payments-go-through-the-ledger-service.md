---
id: "0001"
title: Payments go through the ledger service
status: accepted
date: 2026-11-20
refs: ["services/ledger/"]
scope: ["services/**"]
authors: [carol]
---
## Context

Three services wrote to the balances table directly. Two incidents in one quarter came from writes that skipped the audit trail.

## Decision

All writes to balances go through services/ledger. Other services call its API and never write to the balances table.

## Consequences

The ledger service is on the critical path for payments and needs its own on-call. Agents that find a direct balance write should stop and propose a change instead of copying the pattern.
