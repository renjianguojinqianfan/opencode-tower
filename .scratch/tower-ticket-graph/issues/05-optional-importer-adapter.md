# 05: Optional importer adapter

**What to build:** An optional importer reads a configured local JSON or markdown source into `WorkItem[]`. It is off by default, has no hardcoded `.scratch` path, and can be removed without affecting the core planning path. A `to-tickets`-style directory is one documented example, not a requirement.

**Blocked by:** 03 — Neutral WorkItem contract and TowerPlanItems.

**Status:** ready-for-agent

- [ ] The importer is disabled by default; no filesystem read happens unless a source is configured or an import command is invoked.
- [ ] The JSON adapter reads a documented neutral format and returns `WorkItem[]`.
- [ ] The markdown adapter reads a documented minimal format; one fixture shaped like a `to-tickets` local ticket is included as an optional compatibility example.
- [ ] Missing files, malformed entries, unknown dependency references, and duplicate IDs produce a clear error with no partial plan.
- [ ] Core code contains no import of a skill package, no `ctx.skill` lookup, and no read of a skill directory.
- [ ] With the importer disabled, the plugin and all core tests behave exactly as before.
