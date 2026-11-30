# 01: Event-driven worker lifecycle

**What to build:** Worker and reviewer sessions wake Tower through OpenCode V2 session lifecycle signals instead of a polling loop. Steering reaches a running worker at the next step boundary, and a worker that goes idle without calling `TowerComplete` becomes visible to the controller.

**Blocked by:** None (can start immediately).

**Status:** ready-for-agent

- [ ] A worker that finishes a turn without calling `TowerComplete` produces a Tower-visible state (for example `idle-without-complete`) instead of disappearing silently.
- [ ] A worker or reviewer whose execution fails or is interrupted is detected without relying only on `time.busy`.
- [ ] `TowerMission action: "steer"` calls `session.prompt` with `delivery: "steer"`; a fake session port records the delivery mode.
- [ ] No new polling loop is introduced; the implementation uses `session.hook("experimental.idle")`, execution events, or an equivalent V2 lifecycle signal, with a documented fallback when the signal is unavailable.
- [ ] Unknown liveness still defaults to alive; a failed lookup never marks a worker dead.
- [ ] Existing liveness, mission, and tool tests pass unchanged.
