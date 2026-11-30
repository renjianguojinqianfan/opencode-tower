# 06: Frontier spawn

**What to build:** `TowerSpawnFrontier` starts only missions whose dependencies are merged or abandoned. In ticket-graph mode, `TowerSpawn` also refuses a mission with unmerged dependencies. A mission whose scope overlaps an active mission is skipped instead of wasting a worker.

**Blocked by:** 01 — Event-driven worker lifecycle; 04 — Plan WorkItems into missions.

**Status:** ready-for-agent

- [ ] `TowerSpawnFrontier` returns `ready`, `spawned`, `skipped`, and `blocked` lists; every blocked mission includes a stable reason.
- [ ] A mission with an unmerged dependency is not spawned; an abandoned dependency counts as satisfied.
- [ ] A mission whose scope overlaps an active mission is skipped with `scope-busy`.
- [ ] Calling the action twice is idempotent: no duplicate worker session, branch, or worktree for the same mission.
- [ ] In default Kimi-compatible mode, `TowerSpawn` still allows spawning regardless of deps; the dependency gate is active only in ticket-graph mode.
- [ ] Integration tests with fake git/worktree/session ports cover ready, blocked, scope-busy, and idempotent paths.
