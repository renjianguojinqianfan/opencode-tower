# 11: E2E ticket-graph run

**What to build:** An end-to-end run in a temporary git repository proves the whole graph: 4 neutral work items in 2 waves, plan, frontier spawn, worker completion, independent review, merge, auto-advance, finalize, and clean teardown. A second optional run exercises the markdown importer.

**Blocked by:** 07 — Auto-advance on merge; 09 — Finalize; 10 — Standalone/no-skill smoke and docs.

**Status:** ready-for-agent

- [ ] The E2E uses a temp git repository and an isolated OpenCode profile/server; no real user profile or credentials are used.
- [ ] The first wave spawns only the unblocked missions; the second wave spawns only after the first merge.
- [ ] Every mission passes a clean independent review and merges into the integration base.
- [ ] Finalize runs the final review, closes the local tickets, and reports a clean result.
- [ ] No duplicate worker/reviewer sessions, missions, branches, or worktrees are left behind; teardown removes all removable worktrees.
- [ ] Evidence is written under `.spike/` and ignored by git.
- [ ] A second run with the optional markdown importer passes but is not required for the primary result.
