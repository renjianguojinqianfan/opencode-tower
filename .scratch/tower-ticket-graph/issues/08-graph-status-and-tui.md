# 08: Graph status and TUI

**What to build:** `TowerStatus` and the TUI show the ticket graph: work-item ID, dependencies, frontier, blocked reason, wave, and review state. The view is model-free and reads only the project canonical `.tower` state.

**Blocked by:** 04 — Plan WorkItems into missions.

**Status:** ready-for-agent

- [ ] `TowerStatus` includes per-mission work-item ID, deps, ready/blocked state, and a frontier list.
- [ ] The TUI panel shows the same fields; the prompt footer includes ready/active/blocked counts.
- [ ] Blocked missions show a stable reason such as `deps-unmerged`, `scope-busy`, or `review-pending`.
- [ ] Status does not call a model and does not load configuration or start plugins.
- [ ] The TUI reads only the canonical project directory, never a worktree copy.
- [ ] The TUI smoke test covers the new fields and unknown/missing state.
