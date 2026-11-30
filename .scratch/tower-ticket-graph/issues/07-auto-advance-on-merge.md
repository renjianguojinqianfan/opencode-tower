# 07: Auto-advance on merge

**What to build:** After a successful `TowerMerge`, Tower computes the newly unblocked missions. With `autoSpawn` enabled it starts them; otherwise it notifies the controller with the new frontier. A failed or conflicted merge never advances the graph.

**Blocked by:** 06 — Frontier spawn.

**Status:** ready-for-agent

- [ ] A successful merge returns or notifies the newly ready missions, including their IDs and titles.
- [ ] `autoSpawn: false` only notifies; `autoSpawn: true` spawns the new frontier.
- [ ] A merge that fails a gate or hits a conflict does not spawn anything.
- [ ] Repeated merges or repeated notifications do not duplicate a mission, worker session, branch, or worktree.
- [ ] The new wave is visible in `TowerStatus` and the TUI footer.
- [ ] Tests cover dependency unlock, scope-busy skip, autoSpawn on/off, and duplicate-merge safety.
