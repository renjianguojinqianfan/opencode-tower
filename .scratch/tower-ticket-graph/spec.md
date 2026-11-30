# Tower Ticket-Graph Mode

Status: draft for approval
Date: 2026-11-29
Tracker: local markdown (`.scratch/tower-ticket-graph/issues/`)

## Problem Statement

Tower currently requires a hand-written mission plan. A user who already has a ticket graph must manually translate every ticket into a mission, decide which mission may start, and remember which mission must merge first. That manual mapping is where the graph drifts from the work.

A skill such as `implement-spec` can describe the workflow, but a skill cannot enforce it. It cannot guarantee durable mission state, an independent review bound to an exact tip, a mechanical merge gate, recovery after a dead worker, or an audit trail. Tower has those protocol pieces, but it lacks a neutral way to ingest work items and run the graph.

The plugin must remain independent. It must not import, detect, or require any specific skill, ticket template, tracker, or directory layout. A skill may call Tower; Tower must never call a skill.

## Solution

Add an opt-in ticket-graph mode built on a neutral `WorkItem` contract:

- `TowerPlanItems` accepts a `WorkItem[]` directly, validates it, and previews or creates missions.
- An optional importer adapter reads a configured local JSON or markdown source and returns `WorkItem[]`. It is off by default and replaceable.
- `TowerSpawnFrontier` starts only missions whose dependencies are already merged or abandoned, and skips missions whose scope overlaps an active mission.
- A successful merge computes newly unblocked missions and either auto-spawns them or notifies the controller.
- `TowerFinalize` runs one final integration review, closes local tickets through a replaceable adapter, and reports.
- Existing build behavior stays the default; ticket-graph mode is explicit opt-in.

Tower is the runtime. `to-tickets`, `implement-spec`, a tracker, a script, or a human with a JSON file can all be producers. Matt's skills are one documented example, never a dependency.

## User Stories

1. As a user, I want Tower to work with zero external skills, so it remains an independent plugin.
2. As a user, I want to pass a neutral `WorkItem` list, so any planner or tracker can feed Tower.
3. As a user, I want an optional local importer, so I can avoid hand-writing JSON without coupling Tower to one skill.
4. As a user, I want `deps` to become mission dependencies, so the ticket graph is preserved.
5. As a user, I want acceptance criteria to become mission tasks, so completion and review check the same criteria.
6. As a user, I want missing scope to fail the plan, so the merge gate is meaningful.
7. As a user, I want the planner to reject cycles, unknown dependencies, duplicate IDs, and missing acceptance, so bad graphs fail before any work starts.
8. As a user, I want `TowerSpawnFrontier` to start only ready missions, so blocked work does not start early.
9. As a user, I want merging a mission to start newly unblocked missions, so I do not babysit the graph.
10. As a user, I want an integration base branch, so the main branch stays clean until final review.
11. As a user, I want `TowerFinalize` to run a final integration review and close local tickets, so the workflow ends cleanly.
12. As a user, I want status and TUI to show frontier, blocked, and wave, so I know what is next.
13. As a user, I want ticket-graph mode to be opt-in, so existing Kimi-compatible build behavior is unchanged.
14. As a user, I want the graph to survive a server restart, so long runs resume without duplicate missions or sessions.
15. As a user, I want the plugin to be publishable without a skill dependency, so installation stays simple.
16. As a user, I want a clear compatibility note, so I know which behavior is Tower-compatible and which is a V2 extension.

## Implementation Decisions

### Independence is a hard constraint

- Tower's public contract is `WorkItem` and `Mission`, not a skill format.
- Core code must not import a skill package, inspect `ctx.skill`, read a skill directory, or require `docs/agents/issue-tracker.md`.
- Core code must not hardcode `.scratch`, `ready-for-agent`, "Blocked by", "tracer bullet", or a specific markdown template.
- Tool names and descriptions use neutral terms. A skill name may appear in documentation as an example, never in a required path or runtime check.
- The optional importer is an adapter with its own parser and configuration. It can be removed without affecting manual `TowerPlan` or `TowerPlanItems`.
- A no-skill smoke test must load the plugin and exercise the core path with no skill installed.

### WorkItem contract

| Field | Required | Meaning |
|---|---|---|
| `id` | yes | Stable mission ID within the graph |
| `title` | yes | Short human-readable name |
| `deps` | no | Work item IDs that must merge or be abandoned first |
| `acceptance` | yes | Verifiable acceptance criteria, mapped to mission tasks |
| `scope` | yes | Repository paths or globs the mission may change |
| `context` | no | Spec pointer, ticket body, or implementation notes |

The planner maps `deps` to mission dependencies, `acceptance` to tasks, `context` to the worker/reviewer briefing, and `scope` to the merge gate. It does not require any other field and does not infer missing values.

### Planning

- `TowerPlanItems` accepts `WorkItem[]` and performs validation before writing anything.
- Validation rejects duplicate IDs, unknown dependencies, cycles, self-dependencies, missing scope, empty acceptance, and IDs that conflict with existing missions.
- A dry-run returns the mission plan and warnings without writing `.tower` state.
- Apply is all-or-nothing: a failed validation writes no missions.
- The existing manual `TowerPlan` remains a first-class path and is unchanged.

### Optional importer

- The importer is off by default. No filesystem read happens unless the user configures a source or invokes an import command.
- V1 supports a documented neutral JSON format and one minimal markdown adapter.
- The markdown adapter is configurable by directory and file pattern. A `.scratch/<feature>/issues/*.md` layout may be documented as one example, but it is not a default and not required.
- Import failures are explicit and do not produce a partial plan.
- The importer depends only on Node APIs; it does not import or detect a skill.

### Execution

- `TowerSpawnFrontier` starts only missions whose dependencies are merged or abandoned. It returns ready, spawned, skipped, and blocked lists.
- In ticket-graph mode, `TowerSpawn` also checks dependencies. In default Kimi-compatible mode, dependencies continue to gate merge only.
- A mission whose scope overlaps an active mission is skipped with `scope-busy` to avoid wasted work.
- After a successful merge, the service computes newly ready missions. With `autoSpawn` enabled it spawns them; otherwise it notifies the controller with the frontier. Both paths are idempotent.
- Worker and reviewer lifecycle uses OpenCode V2 session lifecycle signals (`experimental.idle` / execution events where available) instead of a polling loop. Steering uses `delivery: "steer"`.
- Recovery controls include `abandon`, `pause`, `resume`, reviewer timeout/retry, and re-dispatch of a dead worker without duplicating a mission.

### Closeout

- The recommended base is an integration branch (for example `feature/<slug>`). Missions merge there first; `TowerFinalize` reviews integration against a target branch (for example `main`).
- `TowerFinalize` refuses while non-terminal missions exist, while the main checkout is dirty, or when the target branch is not an ancestor of the integration base.
- Final review runs in a read-only reviewer session over the integration diff. The result is stored as `finalReview`.
- Local ticket closure is a replaceable adapter. V1 updates local markdown status; GitHub/Linear is out of scope.
- Finalize is idempotent: repeated calls do not duplicate review sessions or ticket updates.

### Compatibility and persistence

- Ticket-graph mode is opt-in through a plugin option or command. Default behavior and existing tests remain unchanged.
- `spawnRequiresDeps` defaults to `false` for Kimi-compatible mode; ticket-graph mode sets it to `true`.
- Mission files may carry optional work-item metadata (`ticketID`, `source`, `acceptance`), but the frontier is derived from mission dependencies and status. There is no second graph file to drift.
- State survives restart through the existing atomic `.tower/comms` store.
- Documentation states clearly: this is a Tower-compatible core plus an OpenCode V2 extension, not a Kimi Code native feature and not a full Kimi parity port.

## Testing Decisions

### Seams

The highest-value seams, in order:

1. `TicketGraphPlanner` — pure validation and mapping from `WorkItem[]` to mission plans.
2. `WorkItemSource` — optional adapter contract; JSON and markdown implementations tested with fixtures.
3. `MissionService` — frontier spawn, auto-advance, recovery, and finalize, tested with fake `GitPort`, `WorktreePort`, and `SessionPort`.
4. `TowerStore` — persistence, atomicity, and restart recovery.
5. Tool layer — only owner checks and input rejection; do not duplicate service logic.
6. E2E driver — a real temp git repository and isolated server/model.

### Tests

- Planner unit tests: valid DAG, cycle, self-dependency, unknown dependency, duplicate ID, missing scope, empty acceptance, conflict with an existing mission.
- Importer unit tests: neutral JSON, minimal markdown, missing file, malformed entry, no partial output. One optional fixture shaped like a `to-tickets` local file, but the neutral fixture is the primary one.
- Mission service integration tests: spawn gate, scope-busy, frontier idempotency, merge-triggered auto-advance, abandon/pause, reviewer timeout, finalize refusal and success.
- Tool tests: new tools reject non-owner callers and invalid input; existing tools unchanged.
- Compatibility: all existing tests pass; ticket-graph mode off preserves current build behavior.
- No-skill smoke: plugin loads with no skills installed; manual `TowerPlan` and `TowerPlanItems` work; no skill directory is read.
- E2E: 4 neutral work items, 2 waves; plan, frontier spawn, worker complete, independent review, merge, auto-advance, finalize; assert base history, mission state, ticket closure, and clean teardown. A second optional run uses the markdown adapter.

## Out of Scope

- Bundling, importing, or detecting any skill.
- GitHub, Linear, or other tracker APIs in V1; local adapter only.
- Automatic scope inference; V1 requires explicit scope.
- Artifact and survey missions; they get a separate spec.
- Inbox, finding, rate-limit, or model-pool parity with Kimi.
- Desktop GUI; the TUI panel is the V1 surface.
- Remote PR flow.
- Changing default Kimi-compatible dependency semantics.

## Further Notes

- `implement-spec` remains a valid fallback when Tower is not installed. Do not run both against the same ticket graph.
- A future optional `tower` skill may teach a controller how to group tickets and assign scope. The plugin must never require that skill.
- Product positioning: a runtime for ticket graphs and controlled merge, not another agent team and not a Kimi Tower clone.
