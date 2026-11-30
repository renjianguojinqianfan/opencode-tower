# 10: Standalone/no-skill smoke and docs

**What to build:** A regression guard and documentation that keep Tower independent: the plugin loads with zero skills, the neutral `WorkItem` path works without any skill or tracker config, and ticket-graph mode is opt-in with a clear compatibility note.

**Blocked by:** 04 — Plan WorkItems into missions.

**Status:** ready-for-agent

- [ ] A smoke test loads the server plugin with no skills installed and exercises manual `TowerPlan` plus `TowerPlanItems`.
- [ ] The test fails if core code imports a skill package, reads a skill directory, looks up `ctx.skill`, or requires `docs/agents/issue-tracker.md`.
- [ ] The plugin option/command for ticket-graph mode defaults to off; existing build behavior and tests are unchanged.
- [ ] Documentation describes the neutral `WorkItem` contract and the optional importer; `to-tickets` appears only as an example producer.
- [ ] Documentation states which behavior is Tower-compatible (deps gate merge) and which is a V2 extension (deps gate spawn in ticket-graph mode).
- [ ] `bun run typecheck`, `bun test`, and the TUI smoke pass.
