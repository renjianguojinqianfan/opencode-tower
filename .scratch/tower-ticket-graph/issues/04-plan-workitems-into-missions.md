# 04: Plan WorkItems into missions

**What to build:** Applying a validated `WorkItem[]` writes real missions with dependencies, tasks, context, and scope, so the graph becomes visible in status and can be spawned. The operation is all-or-nothing and safe to retry.

**Blocked by:** 03 — Neutral WorkItem contract and TowerPlanItems.

**Status:** ready-for-agent

- [ ] Applying a valid plan writes every mission and a transaction log entry under the existing lock.
- [ ] IDs that conflict with existing missions are rejected before any write.
- [ ] Dependencies are stored as mission `deps`, acceptance criteria as tasks, and context as the worker/reviewer briefing.
- [ ] `TowerStatus` and the TUI show the mission's work-item ID, dependencies, and ready/blocked state.
- [ ] A failed validation or a store error leaves the previous mission set unchanged.
- [ ] Existing build missions and their tests are unaffected.
