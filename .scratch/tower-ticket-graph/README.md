# Tower Ticket-Graph Mode — ticket index

Source spec: [spec.md](./spec.md)

Independence rule: Tower consumes a neutral `WorkItem` contract. No skill is imported, detected, or required. The optional importer is replaceable; `to-tickets`-style markdown is one example, not a dependency.

## Wave plan

| Wave | Tickets |
|---|---|
| 1 | 01, 03 |
| 2 | 02, 04, 05 |
| 3 | 06, 08, 10 |
| 4 | 07 |
| 5 | 09 |
| 6 | 11 |

## Tickets

- [01 — Event-driven worker lifecycle](./issues/01-event-driven-worker-lifecycle.md)
- [02 — Recovery controls](./issues/02-recovery-controls.md)
- [03 — Neutral WorkItem contract and TowerPlanItems](./issues/03-neutral-workitem-contract.md)
- [04 — Plan WorkItems into missions](./issues/04-plan-workitems-into-missions.md)
- [05 — Optional importer adapter](./issues/05-optional-importer-adapter.md)
- [06 — Frontier spawn](./issues/06-frontier-spawn.md)
- [07 — Auto-advance on merge](./issues/07-auto-advance-on-merge.md)
- [08 — Graph status and TUI](./issues/08-graph-status-and-tui.md)
- [09 — Finalize](./issues/09-finalize.md)
- [10 — Standalone/no-skill smoke and docs](./issues/10-standalone-no-skill.md)
- [11 — E2E ticket-graph run](./issues/11-e2e-ticket-graph.md)
