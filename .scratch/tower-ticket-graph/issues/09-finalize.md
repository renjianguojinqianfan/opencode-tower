# 09: Finalize

**What to build:** `TowerFinalize` reviews the integration base against a target branch in a fresh read-only reviewer session, records the final verdict, closes local tickets through a replaceable adapter, and reports. It refuses when the graph is not ready or the checkout is not safe to finalize.

**Blocked by:** 02 — Recovery controls; 07 — Auto-advance on merge.

**Status:** ready-for-agent

- [ ] Finalize refuses while any mission is not terminal (merged or abandoned), with a list of the open missions.
- [ ] Finalize refuses when the main checkout is dirty, not on the integration base, or when the target branch is not an ancestor of the integration base.
- [ ] A read-only reviewer session reviews the integration diff against the target branch; the reviewer cannot edit or merge.
- [ ] The final verdict and findings are stored as `finalReview` in `.tower` state and are visible in status.
- [ ] The local ticket-close adapter updates ticket status; V1 does not require GitHub or Linear.
- [ ] Repeated finalize calls are idempotent and do not duplicate reviewer sessions or ticket updates.
- [ ] Tests cover every refusal path and the successful path with a fake ticket adapter.
