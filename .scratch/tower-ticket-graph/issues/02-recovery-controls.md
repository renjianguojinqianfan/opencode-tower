# 02: Recovery controls

**What to build:** The controller can abandon or pause a mission, retry or time out a stuck reviewer, and re-dispatch a dead worker without creating a duplicate mission or session. `/tower off` no longer deadlocks on a mission that can never finish.

**Blocked by:** 01 — Event-driven worker lifecycle.

**Status:** ready-for-agent

- [ ] `TowerMission action: "abandon"` moves a mission to terminal `abandoned`, keeps its worktree/branch unless an explicit teardown is requested, and writes an audit event.
- [ ] `pause` and `resume` transitions are explicit; invalid state transitions return stable reason codes.
- [ ] A pending review older than a configurable timeout can be retried; the old reviewer is released and no duplicate review session is created.
- [ ] A dead worker can be re-dispatched or resumed without creating a second mission, branch, worktree, or worker session for the same mission.
- [ ] `/tower off` can succeed once every mission is terminal or abandoned; a live worker still blocks it with a clear reason.
- [ ] Integration tests cover abandon, pause/resume, reviewer timeout, dead-worker recovery, and off after abandon.
