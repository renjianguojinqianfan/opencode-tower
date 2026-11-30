# 03: Neutral WorkItem contract and TowerPlanItems

**What to build:** A new `TowerPlanItems` tool accepts a neutral `WorkItem[]` directly, validates the graph, and returns a mission-plan preview. It performs no file IO, does not detect or require any skill, and does not write `.tower` state until an explicit apply step.

**Blocked by:** None (can start immediately).

**Status:** ready-for-agent

- [ ] The tool schema accepts `id`, `title`, `deps`, `acceptance`, `scope`, and `context`; no Matt-specific field name or template is required.
- [ ] Duplicate IDs, unknown dependencies, cycles, self-dependencies, missing scope, and empty acceptance are rejected with stable reason codes.
- [ ] A valid input returns mission-plan previews (scope, deps, tasks, context) without writing `.tower` state.
- [ ] A validation failure returns no partial plan and writes nothing.
- [ ] Manual `TowerPlan` continues to work unchanged, and both paths use the same mission validation where possible.
- [ ] The plugin loads and `TowerPlanItems` works with zero skills installed; no skill directory, `ctx.skill`, or tracker config is read.
