# Always-On Assistant Agents Architecture & Protocol Specification

> Status: Architecture RFC (design specification for phased implementation; current shipped behavior is defined in `docs/architecture.md`, `docs/remote.md`, and `docs/providers.md`).

## 1. Motivation, Mental Model, & Non-Goals

Continue supervises native coding agent CLIs (**Claude Code**, **Codex**, **Traex**, **OpenCode**, and **Cursor Agent**) inside durable local and SSH `Session`s, alongside host-owned cron/interval `ScheduledTask`s. Between interactive coding turns and stateless scheduled prompts sits a distinct operational role: an **always-on project steward** that perceives repository and task changes, maintains durable project memory, plans and dispatches coding sessions, verifies outcomes within bounded rework rounds, and reports back proactively — even while the desktop client is closed or an SSH laptop bridge is offline.

### 1.1 Three-Object Orthogonality (Anti-Bloat Boundary)

To prevent container proliferation (avoiding parallel `Workspace`, `Space`, `Direction`, `To-do`, or `Quick Chat` hierarchies), Continue models all interactive and autonomous work with exactly **three orthogonal entities**:

| Entity | Role & Mental Model | Residency & Lifecycle | Execution Boundary |
| --- | --- | --- | --- |
| **Assistant** | Persistent **24×7 environment steward** bound to one `Environment` (`local` or one `SSH` host) and an explicit set of authorized `Project`s | Owned by `latte-continue-server` on the target host; maintains `INSTRUCTIONS.md`, `MEMORY.md`, `notes/`, a coalescing **Event Inbox**, and a segmented conversation stream | **Brain (Control Plane)**: Perceives Git/doc/task events, maintains memory, drafts plans, dispatches/steers/reviews Worker `Session`s, and posts proactive updates. **Holds zero raw shell or arbitrary file-write tools** |
| **Task (`Session`)** | Concrete **coding or research conversation** inside a `Project` (or a host-managed `WorkspaceKind::General` directory) | Standard `Session` supervised by `Runtime` and `agents/*` adapters (`claude`, `codex`, `traex`, `opencode`, `cursor`) | **Hands (Execution Plane)**: Reads/edits code, runs builds/tests, and produces `turn_changes` / `change_summary` diffs. Created either directly by the user (`⌘N`) or dispatched/adopted by an Assistant |
| **Scheduled Task (`ScheduledTask`)** | **Stateless fixed-prompt trigger** (`crates/continue-protocol/src/schedule.rs`) | Evaluates `Once`, `Interval`, or `Cron` specs on the host `scheduler` and submits a fixed prompt to a Worker `Session` | Mechanical recurring jobs that do not require persistent cross-task memory, multi-event triage, or dynamic acceptance loops |

### 1.2 Core Architectural Invariants & Non-Goals

1. **HTTP API Control Loop + Native CLI Workers**: An Assistant's own reasoning loop runs natively in `continue-server` over direct HTTP API Providers (`ProviderProtocol::{AnthropicMessages, OpenaiChat, OpenaiResponses}`). CLI-wrapped control loops are explicitly rejected so prompt prefix caching, structured control tool schemas, segmented context rotation, and zero-token sleep states remain deterministic. Concrete software engineering work is always delegated to native Worker `Session`s.
2. **True 24×7 Unattended Host Autonomy**: Once configured on a local or SSH host, an Assistant and its `AssistantManaged` Worker `Session`s continue operating across macOS window hides (`⌘W`), desktop application quits (`⌘Q`), laptop sleep, and SSH disconnects, backed by an explicit, user-authorized `0600` host credential lease (`lease.json`).
3. **Single-Environment Isolation (`v1`)**: Every Assistant is immutably bound to one `Environment` (`host_id`) at creation time and operates strictly within that host's authorized `Project`s (plus optional project-less `WorkspaceKind::General` tasks on the same host). Cross-environment assistant-to-assistant delegation is a non-goal for `v1`.
4. **Standard Working-Directory Parity (No Platform-Forced Git Worktrees)**: Dispatched Worker `Session`s use the standard `create_session` directory contract (`project_id: Some(id) | None`). The Assistant supervisor never pre-creates or mandates Git worktrees — non-Git directories, multi-repo workspaces, and symlink-heavy remote training directories work unmodified, while repositories whose `AGENTS.md` requires worktrees let the Worker CLI manage them naturally. Same-project managed write tasks serialize by default, and code review reuses per-session `change_summary` (`TaskChangesView`).
5. **Unified Scheduler Kernel**: Periodic Assistant patrols and self-scheduled `Follow-up` timers execute on the existing host `scheduler` (`crates/continue-server/src/scheduler.rs`), routing due triggers into the Assistant's `Event Inbox` rather than running a second cron engine.

---

## 2. System Architecture, Crate Ownership, & Daemon Lifecycle

```text
┌───────────────────────────────────────────────────────────────────────────────────┐
│ Desktop Client (apps/desktop + src-tauri + continue-client + continue-config)     │
│  ├─ L1 Sidebar (`助理` section) · L2 Assistant StageIsland · L2b 4-Tab Workspace  │
│  └─ Provisions / refreshes / revokes opt-in Assistant leases from providers.json  │
└─────────────────────────────────────────┬─────────────────────────────────────────┘
                     Local Unix Socket or │ Single-Pipe OpenSSH `connect` Bridge
                                          ▼
┌───────────────────────────────────────────────────────────────────────────────────┐
│ Singleton Execution Host Daemon (`latte-continue-server`)                         │
│                                                                                   │
│  ┌─────────────────────────────────────────────────────────────────────────────┐  │
│  │ Assistant Supervisor (`crates/continue-server/src/assistant/`)              │  │
│  │  ├─ Perception Watchers (StateHub session hooks · Git refs · doc globs)     │  │
│  │  ├─ Coalescing Event Inbox & Unified Scheduler Target (`AssistantInbox`)    │  │
│  │  ├─ Sleep-Wake Actor + HTTP LLM Client (Anthropic / OpenAI Chat & Responses)│  │
│  │  ├─ Segmented Context Store (`assistants.db`) & Memory (`workspaces/...`)   │  │
│  │  └─ Scoped Unattended Credential Lease (`data/assistants/<id>/lease.json`)  │  │
│  └──────────────────────────────┬──────────────────────────────────────────────┘  │
│                                 │ Internal Service Dispatch (`Runtime` + `Store`) │
│                                 ▼                                                 │
│  ┌─────────────────────────────────────────────────────────────────────────────┐  │
│  │ Existing Session Runtime (`runtime.rs`, `store.rs`, `task_changes.rs`)      │  │
│  │  └─ Native Agent Adapters (`claude` · `codex` · `traex` · `opencode` ·      │  │
│  │     `cursor`) running inside authorized `Project` or `General` workspaces   │  │
│  └─────────────────────────────────────────────────────────────────────────────┘  │
└───────────────────────────────────────────────────────────────────────────────────┘
```

### 2.1 Crate Responsibilities

- `continue-protocol`: Adds `src/assistant.rs` (re-exported from `lib.rs`) defining Assistant configurations, lease metadata (excluding raw secrets from UI responses), segmented transcript events, plan/escalation decision records, stewardship states, `Hello` capability flags, and `ts-rs` TypeScript bindings.
- `continue-config`: Validates HTTP Provider eligibility for Assistant control loops and constructs transient `AssistantLeasePayload` snapshots in native desktop memory from `~/.latte/continue/config/providers.json`.
- `continue-client`: Transports private lease provisioning/refresh calls exclusively over the target host's authenticated pipe without writing credentials to `hosts.json` or WebView state.
- `continue-server`: Owns `assistant_store.rs` (`assistants.db`), `assistant/lease.rs` (`0600` host lease lifecycle), `assistant/http_llm.rs` (streaming HTTP model client + prompt-cache breakpoints), `assistant/actor.rs` (Sleep-Wake loop, bounded tool execution, segment compaction), `assistant/watchers.rs` (scoped Git/file watchers & `StateHub` subscriptions), and `scheduler.rs` `AssistantInbox` target dispatch.
- `apps/desktop`: Pure presentation and user intent — Sidebar `助理` section, zero-modal creation/settings subviews, conversation stream (`SilentPatrolGroup`, `WakeProvenanceHeader`, `ManagedTaskCard`), `.approval-dock` plan and escalated-approval cards, 4-tab Assistant Workspace, and the `32px` Worker Session stewardship banner.

### 2.2 Daemon Lifecycle, `⌘Q` Exemption, & Retention Budget

Integrating 24×7 Assistants with Continue's existing process supervision (`docs/architecture.md`) requires three explicit lifecycle contracts:

1. **Desktop `⌘Q` Shutdown Exemption (`appLifecycle.ts`)**: Quitting the desktop application normally sends `close_agent_session` across interactive sessions and PTYs owned by mounted tabs. Any `Session` with `assistant_id.is_some()` and `stewardship_mode == Some(StewardshipMode::AssistantManaged)` is **owned by the host Assistant supervisor, not the desktop UI** — `CloseCoordinator` skips closing it on `⌘Q`, and `close_agent_session` rejects desktop-shutdown bulk closes unless explicitly stopped by the user or retired by the Assistant.
2. **Local `prepare_upgrade` Coordination (`upgrade.rs`)**: Alongside active `Session` turns and open terminals, the write-admission upgrade check treats any Assistant currently in `AssistantStatus::Waking` (executing an HTTP control turn) or supervising an active `Running`/`Waiting` managed Worker session as busy, deferring seamless local daemon replacement until the wake turn settles.
3. **Automatic Idle Process Retirement Under the `64`-Session Cap**: `continue-server` enforces a hard ceiling of `64` open native CLI process groups per host without eviction (`docs/architecture.md`). To prevent an always-on Assistant from exhausting all `64` slots over multi-day operation, once a managed Worker `Session` reaches terminal acceptance (`ManagedTaskStatus::Accepted`) or rejection with zero pending background tasks and `stewardship_mode == AssistantManaged`, the Assistant supervisor immediately invokes internal `close_agent_session(only_if_idle: true)` to release the child CLI process group while retaining the full SQLite transcript, `native_id` (for later `--resume` if needed), and `change_summary`.

---

## 3. Filesystem Layout, Storage Schema, & Unattended Credential Lease

### 3.1 Physical Separation of Secrets, State, & Auditable Memory

Following `crates/continue-server/src/workspaces.rs`, credentials and SQLite control tables under `data/` are physically segregated from human-browsable files under `workspaces/` so neither `WorkspaceFiles` previews nor Worker CLI subprocesses can traverse into secret leases:

```text
~/.latte/continue/
 ├─ data/                                      # 0700 daemon-private state root
 │   ├─ state.sqlite                           # Existing projects, sessions, events, schedules
 │   ├─ assistants.db                          # Dedicated WAL SQLite for Assistant state & inbox
 │   └─ assistants/                            # 0700 secret lease directory (never mounted in UI)
 │       └─ <assistant_id>/
 │           └─ lease.json                     # 0600 opt-in unattended credential snapshot
 └─ workspaces/                                # 0700 managed working directories
     ├─ sessions/<session_id>/                 # Existing WorkspaceKind::General directories
     ├─ schedules/<task_id>/                   # Existing WorkspaceKind::Schedule directories
     └─ assistants/<assistant_id>/             # 0700 WorkspaceKind::Assistant memory root
         ├─ INSTRUCTIONS.md                    # User-authored role & boundary rules (Brain read-only)
         ├─ MEMORY.md                          # Curated durable project facts (Brain R/W, user editable)
         ├─ notes/                             # Topic markdown notes (e.g., benchmark baselines)
         └─ archive/                           # Rolled-over memory snapshots from Dreaming compaction
```

`workspaces::assistant_dir(state_dir, assistant_id)` enforces the exact same `validate_component` (`[A-Za-z0-9_-]{1,128}`), `symlink_metadata` rejection, and `0700` permissions as `session_dir` and `schedule_dir`.

### 3.2 Opt-In Scoped Unattended Credential Lease (`lease.json`)

In `scheduler.rs`, `ScheduledTask`s configured with an App `ProviderSelection::Provider` query `peer::Query::ResolveLaunchConfig` over the live Desktop Hub connection and skip runs when the desktop client is offline, preserving the default guarantee that ordinary turn snapshots are never persisted on remote hosts (`docs/providers.md`).

Because an Assistant **must** continue reasoning and dispatching tasks while the desktop bridge is disconnected, creating or updating an Assistant on a local or SSH host establishes an explicit, user-consented **Unattended Credential Lease**:

- **Scope & Contents**: Written atomically (temp file + `0600` chmod + `fsync` + rename, capped at `64 KiB`) to `data/assistants/<assistant_id>/lease.json`. Contains:
  - `lease_version: 1`, `assistant_id`, `leased_at`, `provider_id`, `provider_revision`;
  - `control_provider: ProviderSnapshot` (validated to be `AnthropicMessages`, `OpenaiChat`, or `OpenaiResponses` with `interactive_model` and optional `patrol_model` present in its catalog);
  - `worker_launch: AssistantWorkerLease` — either `Cli` (Workers use the target host's native CLI login plus optional non-secret `AgentEnvironment`) or `Snapshot { provider: Box<ProviderSnapshot>, environment: AgentEnvironment }` when the user explicitly opts to share a compatible App Provider snapshot with spawned Workers.
- **Resolution & Fail-Closed Semantics**:
  - While the Desktop Hub is connected, editing the bound Provider in **Settings → Model Providers** automatically pushes a refreshed `lease.json` (`RefreshAssistantLease`) to connected hosts where an Assistant references that `provider_id`.
  - When the Desktop Hub is disconnected, the Assistant control loop and its `AssistantManaged` Worker turns read `lease.json` directly from local disk.
  - If `lease.json` is missing, corrupted, revoked, or returns upstream `401`/`403` authentication failure, the Assistant transitions immediately to `AssistantStatus::LeaseError`, pauses autonomous wakes, and records an actionable diagnostic. **It never silently falls back from a configured App Provider to native `Cli` credentials.**
- **Revocation & Redaction**:
  - Clicking **Revoke Offline Credentials** (`RevokeAssistantLease`), deleting the Assistant, or deleting the referenced Provider while connected zero-fills and unlinks `lease.json` immediately.
  - Raw `credential` strings inside `lease.json` are registered with `continue-log`'s secret redactor before any HTTP request or Worker child launches, and never appear in `Response` payloads, SQLite rows, or `Debug` output.

### 3.3 Dedicated WAL SQLite Schema (`assistants.db`)

To keep 24×7 inbox ingestion, watch-cursor updates, and control-turn streaming off the single-connection mutex of `state.sqlite`, Assistant metadata and transcripts live in `data/assistants.db` (`PRAGMA journal_mode = WAL; PRAGMA busy_timeout = 5000;`), cross-referencing `state.sqlite` `projects.id` and `sessions.id`:

- `assistants`: `id PRIMARY KEY`, `name`, `status` (`armed_idle | waking | waiting_decision | paused | lease_error`), `autonomy_mode` (`plan_confirm | auto_dispatch | observe_only`), `provider_id`, `provider_name`, `provider_protocol`, `interactive_model`, `patrol_model`, `effort`, `default_worker_agent`, `default_worker_permission_mode`, `worker_credential_mode` (`cli | shared_provider`), `quiet_hours_json`, `active_segment_id`, `unread_outbox_count`, `consecutive_failures`, `state_seq`, `created_at`, `updated_at`.
- `assistant_projects`: `(assistant_id, project_id, canonical_path_fingerprint, watch_git_mode, watch_doc_globs_json, PRIMARY KEY (assistant_id, project_id))`. Binding `SHA-256(canonical_path)` ensures that if a project's path is later pointed elsewhere via `update_project`, watching and auto-dispatch halt for that project until re-authorized.
- `assistant_segments`: `(id PRIMARY KEY, assistant_id, segment_index, status, handoff_json, token_input_est, token_cache_read, opened_at, closed_at)` — bounds active LLM context windows while keeping infinite scrollable UI history.
- `assistant_events`: `(seq INTEGER PRIMARY KEY AUTOINCREMENT, assistant_id, segment_id, turn_id, at, kind, payload_json, content_hash)` — monotonic event log for user prompts, wake provenance headers, folded silent-patrol batches, assistant prose, Brain tool calls, plan proposals, and task cards; oversized payloads (`> 16 KiB`) spill to `snapshot_storage`.
- `assistant_inbox`: `(id PRIMARY KEY, assistant_id, dedup_key, priority, trigger_tier, source_kind, payload_json, created_at, coalesced_count, consumed_by_turn_id)` — durable crash-safe event queue (`trigger_tier`: `immediate` vs. `ambient`).
- `assistant_managed_tasks`: `(session_id PRIMARY KEY, assistant_id, project_id, plan_id, ordinal, depends_on_session_id, title, goal_prompt, done_when, status, stewardship_mode, acceptance_round, max_acceptance_rounds, escalated_request_id, last_summary, created_at, updated_at)`.
- `assistant_watch_cursors`: `(assistant_id, project_id, cursor_kind, cursor_key, digest_or_oid, updated_at, PRIMARY KEY (assistant_id, project_id, cursor_kind, cursor_key))`.

In `state.sqlite`, `sessions` adds three nullable columns (`assistant_id TEXT`, `stewardship_mode TEXT`, `acceptance_round INTEGER`) and `scheduled_tasks` adds `owner_assistant_id TEXT NULL` so existing session queries and the unified scheduler remain single-transaction atomic.

---

## 4. Sleep-Wake Control Loop, HTTP Model Clients, & Segmented Context

### 4.1 Sleep-Wake Lifecycle

An Assistant consumes **zero tokens and zero child processes while `ArmedIdle`**. Its actor transitions deterministically across five states:

```text
                ┌────────────── User Pause / Revoke ──────────────┐
                ▼                                                 │
          ┌───────────┐                                     ┌─────┴─────┐
          │  Paused   │◀─────── Manual Resume ──────────────│ ArmedIdle │◀──────┐
          └───────────┘                                     └─────┬─────┘       │
                                                                  │             │
                  Immediate Wake Event (User Msg / Task Settled / │             │
                  Approval Escalation / Due Patrol or Follow-up)  │             │
                  [30s Coalescing Window for Git / Doc Bursts]    ▼             │
          ┌───────────┐                                     ┌───────────┐       │
          │LeaseError │◀── 401/403 or Missing lease.json ───│  Waking   │───────┘
          └───────────┘                                     └─────┬─────┘  post_to_user /
                                                                  │        finish_silent
                                     propose_task_plan or Worker  │
                                     Approval / 2-Round Limit     ▼
                                                          ┌───────────────┐
                                                          │WaitingDecision│
                                                          └───────────────┘
```

- **Ambient vs. Immediate Inbox Coalescing**:
  - `Ambient` events (e.g., `watch_git_mode = Ambient` commit advances) persist into `assistant_inbox` without waking the LLM immediately; they are piggybacked onto the next scheduled patrol or immediate wake.
  - `Immediate` events (`UserMessage`, `ManagedTaskSettled`, `ManagedTaskWaitingApproval`, `DueTimer`, `ManualWake`, or `Trigger`-mode Git/doc changes) wake the actor. Rapid filesystem/Git bursts coalesce by `dedup_key` within a `30 s` window (`0 ms` for `UserMessage` and `ManualWake`).
- **Bounded Wake Budget & Dual-Model Routing**:
  - Each wake turn executes at most `MAX_CONTROL_STEPS = 12` Brain tool iterations under a `180 s` turn deadline.
  - User conversations, plan drafting, and Worker acceptance reviews always select `interactive_model`.
  - Timer patrols and Git/doc triage wakes select `patrol_model` (when configured); if the patrol model determines that task creation or steering is required, it invokes `escalate_to_interactive_model`, seamlessly handing the turn to `interactive_model` within the same wake.

### 4.2 Direct HTTP Provider Engine & Prompt Caching

`assistant/http_llm.rs` implements native `reqwest` / `rustls` streaming clients for the three `continue-config` wire protocols without translation proxies:

1. **`AnthropicMessages` (`/v1/messages`)**: Places explicit `cache_control: {"type": "ephemeral"}` breakpoints after the static Brain tool definitions + `INSTRUCTIONS.md` + `MEMORY.md` prefix, and on the penultimate segment turn, cutting patrol input costs by up to 85–90%.
2. **`OpenaiResponses` (`/v1/responses`)** and **`OpenaiChat` (`/v1/chat/completions`)**: Emits deterministic prefix ordering (`system/developer` instructions + `MEMORY.md` + tool schemas first, dynamic inbox batch last) to maximize automatic prefix cache hits.

Transient `429` / `502` / `503` / `529` responses retry up to 2 times with bounded exponential backoff; `max_consecutive_failures` (default `5`) trips an automatic pause (`AssistantStatus::LeaseError` or `Paused` with `pause_reason`) so broken upstreams never spin in a 24×7 billing loop.

### 4.3 Segmented Context Rotation & Memory Consolidation (`Dreaming`)

Unlike interactive coding sessions that live for hours, an Assistant lives for weeks or months:

1. **Silent-Wake Ephemeral Folding**: When a wake turn reads status, optionally updates `MEMORY.md`, and terminates via `finish_silent`, its verbose intermediate tool outputs are compacted into a single one-line `SilentWakeDigest` (~80–150 tokens) inside the active segment rather than retaining multi-kilobyte raw diffs in prompt history.
2. **Active Segment Rotation (`<= 45%` Context Window)**: Once `active_segment` exceeds `45%` of the model's context window (or `48` non-silent turns, or user `/compact`), the actor runs a structured compaction pass during `ArmedIdle` transition, sealing Segment `N` with a typed `SegmentHandoff`:
   - `active_goals`, `user_preferences_delta`, `in_flight_managed_tasks` (auto-verified against `assistant_managed_tasks` SQLite truth so active `session_id`s can never be hallucinated or dropped), `unresolved_blockers`, and `recent_decisions`.
   - Segment `N + 1` opens cleanly with `INSTRUCTIONS.md` + `MEMORY.md` + `SegmentHandoff` + the last `3` user/assistant exchanges. The UI scrolls seamlessly across segment boundaries via `AssistantHistory`.
3. **Low-Frequency Memory Consolidation (`Dreaming`)**: At most once per 24 hours during quiet idle periods (after `>= 10` memory writes), a background maintenance wake deduplicates `MEMORY.md` (`<= 32 KiB` cap), archives superseded notes into `workspaces/assistants/<id>/archive/YYYY-MM.md`, and records a transparent entry inside the folded silent-patrol log.

---

## 5. Brain Toolset, Autonomy Enforcement, & Stewardship State Machine

### 5.1 Closed Control-Plane Tool Surface

The Assistant Brain cannot execute arbitrary shell commands or mutate repository source files directly. Its tool schema is a closed Rust-dispatched set of 13 primitives:

| Category | Tool Name | Capability & Deterministic Guardrails |
| --- | --- | --- |
| **Perception & Memory** | `memory_read` / `memory_update` | Read `INSTRUCTIONS.md`, `MEMORY.md`, `notes/*`; write/patch strictly confined to `MEMORY.md` and `notes/*.md` (`INSTRUCTIONS.md` is read-only to the Brain) |
| | `project_inspect` | Read-only inspection of authorized `Project`s: `git_status`, `git_log`, bounded `read_file`, and `search` (reusing `files.rs` & `git_review.rs` path containment and `.gitignore` rules) |
| | `task_inspect` | Read status, `SessionOverview`, latest `SessionTurnDetail`, pending approval metadata, and `ChangeSummary` of any `Session` within this `Environment`'s authorized scope |
| **Orchestration** | `propose_task_plan` | Emit a structured `TaskPlanProposal` (1..8 `ProposedTaskItem`s with `project_id`, `agent`, `depends_on`, `goal_prompt`, `done_when`) into the user's Decision Dock and transition to `WaitingDecision` |
| | `task_create` | Allowed **only** when `autonomy_mode == AutoDispatch` (rejected in `PlanConfirm` and `ObserveOnly` by Rust guard). Creates a standard Worker `Session` (`project_id: Some(auth_proj) \| None`) and dispatches Turn 1 |
| | `task_steer` | Send a follow-up/rework prompt to an `AssistantManaged` Worker `Session`. Hard-capped at `max_acceptance_rounds = 2` consecutive autonomous steers per human turn; blocked immediately if `stewardship_mode == HumanTakeover` |
| | `task_settle` | Mark an `AssistantManaged` task `Accepted` (triggering idle CLI process retirement) or `Escalated` (requesting user review after 2 non-converging rework rounds) |
| **Scheduling** | `schedule_followup` / `cancel_followup` | Create, update, or cancel host-scheduled `Once`, `Interval`, or `Cron` wake timers targeting `AssistantInbox` (capped at `16` active timers per Assistant, minimum `60 s` interval) |
| **Communication** | `post_to_user` | Publish a user-facing Markdown message (optionally referencing inline `ManagedTaskCard` IDs) to the Assistant conversation stream and increment unread state (respecting Quiet Hours for OS desktop notifications) |
| | `finish_silent` | Conclude a background wake without posting a chat bubble, appending a concise 1-line audit record to the current `SilentPatrolGroup` |
| **Model Routing** | `escalate_to_interactive_model` | Exposed only during `patrol_model` triage wakes; hands the active wake turn to `interactive_model` when task planning, steering, or acceptance review is needed |

### 5.2 Same-Project Serialization & Dependency Dispatch

Because tasks run in standard `Project` directories without forced Git worktrees:
- When a plan or `AutoDispatch` batch contains multiple tasks targeting the **same `project_id`**, the supervisor defaults subsequent tasks on that `project_id` to `ManagedTaskStatus::Queued` (`depends_on` the preceding task's acceptance) so two Worker CLIs never concurrently edit the same working tree unless the user explicitly overrides concurrency.
- Tasks targeting **distinct `project_id`s** (or `project_id: None` isolated `General` workspaces) execute in parallel up to a per-Assistant concurrency cap (`MAX_CONCURRENT_MANAGED_TASKS = 4`).

### 5.3 Human-Takeover Stewardship Lease (Zero Prompt-Queue Contention)

Every Worker `Session` created or adopted by an Assistant is a first-class `Session` visible under its `Project`. To prevent the Assistant from injecting an automated `task_steer` prompt while a user is actively steering that Worker session by hand, `state.sqlite` enforces an atomic **Stewardship Lease**:

```text
  [Assistant Dispatches or Adopts Session]
                     │
                     ▼
         ┌───────────────────────┐   User opens Session read-only   ┌───────────────────────┐
         │   AssistantManaged    │─────────────────────────────────▶│   AssistantManaged    │
         │ (Auto-review active)  │◀─────────────────────────────────│  (Viewing transcript) │
         └───────────┬───────────┘       User leaves without        └───────────┬───────────┘
                     │                      sending prompt                      │
    User clicks      │                                                          │ User submits Send /
  "Take Over" banner │◀─────────────────────────────────────────────────────────┘ SendQueued directly
                     ▼                                                            in Worker Composer
         ┌───────────────────────┐
         │     HumanTakeover     │───► Emits ambient `TaskTakenOverByHuman` to Inbox;
         │ (Auto-steer frozen)   │     Assistant `task_steer` & `task_settle` fail closed.
         └───────────┬───────────┘
                     │ User clicks "Hand Back to Assistant"
                     ▼
         ┌───────────────────────┐
         │   AssistantManaged    │ (Resets `acceptance_round = 0`, wakes Assistant to reconcile)
         └───────────────────────┘
```

The transition `AssistantManaged -> HumanTakeover` executes inside the exact same `BEGIN IMMEDIATE` SQLite transaction in `store.rs` that admits a user-originated `Request::Send` or `Request::SendQueued` on that `session_id` (distinguished from Assistant-originated `asst:<assistant_id>:...` request IDs), guaranteeing zero race window.

### 5.4 Single-Use Approval & Question Escalation

When an `AssistantManaged` Worker `Session` emits `EventKind::Approval` or `EventKind::Question`:
1. The Worker session enters `Status::Waiting` as usual; the Assistant never auto-approves native CLI permission prompts.
2. `StateHub` delivers an immediate `ManagedTaskWaitingApproval` event to the owning Assistant's `Event Inbox`.
3. The Assistant wakes, inspects the pending tool input, and transitions to `AssistantStatus::WaitingDecision`, surfacing an `EscalatedApprovalCard` (with a 1-line contextual risk summary) in the Assistant's Decision Dock.
4. Clicking **Allow Once** (`允许执行一次`) or **Deny** in the Assistant Dock dispatches the existing `Request::Approve { session_id, request_id, allow }` (or `AnswerQuestion`) directly against the originating Worker `session_id`, preserving Continue's single-use, session-bound approval invariant without widening standing permissions.

---

## 6. Perception Pipeline & Unified Scheduler Integration

1. **Managed Task State Hooks (`StateHub`)**: Subscribes in-memory to `StateHub` transitions on `sessions` where `assistant_id.is_some()`, enqueuing `ManagedTaskCompleted`, `ManagedTaskFailed`, `ManagedTaskWaitingApproval`, or `ManagedTaskStalled` (when a running task emits zero adapter events past a configurable stall threshold) with zero polling overhead.
2. **Scoped Git Ref Watcher**: For each authorized Git project with `watch_git_mode != Off`, checks resolved `HEAD` and default-branch OIDs on lightweight `.git/HEAD` and `.git/refs/` stat intervals (`15 s`), comparing against `assistant_watch_cursors`. Non-Git projects gracefully disable Git cursors without error.
3. **Scoped Document Glob Watcher**: Watches declared relative globs (default `docs/**/*.md, TODO.md`, reusing `docs/context-management.md` §5.3 canonical containment, symlink rejection, `.gitignore` evaluation, `<= 1 MiB` file size cap, and `30 s` burst coalescing).
4. **Unified Scheduler Target (`scheduler.rs`)**: Extends `schedule_store.rs` with `owner_assistant_id: Option<String>`. When a due schedule has `owner_assistant_id = Some(id)`, `execute_claimed_trigger` inserts a `DueTimer` wake item into `assistant_inbox` and notifies the Assistant actor instead of spawning a standalone CLI `Session`. In `SchedulesPage.tsx`, `ListScheduledTasks` filters `owner_assistant_id IS NULL` by default and exposes `include_assistant_schedules: bool` for host-wide schedule auditing.

---

## 7. Protocol v1 Wire Schema Draft (`crates/continue-protocol/src/assistant.rs`)

All types derive `Serialize, Deserialize, TS` under protocol `VERSION = 1` with additive capability negotiation so older desktop clients and older remote servers interoperate cleanly.

### 7.1 Capability Handshake & Additive `Session` / `WorkspaceKind` Fields

```rust
// Additions to existing types in `crates/continue-protocol/src/lib.rs` & `schedule.rs`:

pub enum WorkspaceKind {
    Project,
    General,
    Schedule,
    /// Host-managed memory workspace (`~/.latte/continue/workspaces/assistants/<id>`).
    Assistant,
}

// Additive optional fields on `Session`:
//   pub assistant_id: Option<String>,
//   pub stewardship_mode: Option<StewardshipMode>,
//   pub acceptance_round: Option<u32>,

// Additive capability flags:
//   Request::Hello { ..., #[serde(default)] assistant_events: Option<bool> }
//   Response::Hello { ..., #[serde(default)] assistant_agents: bool }
//   Request::SyncSessionStates { ..., #[serde(default)] subscribe_assistants: Option<bool> }
```

### 7.2 Core Assistant Domain & Event Wire Types

```rust
//! Wire types for host-resident 24x7 Assistant Agents.
use crate::{
    ChangeSummary, Effort, ProviderProtocol, ProviderSnapshot, QuestionAnswer, ScheduleSpec,
    Status, TurnProvider, UserQuestion,
};
use serde::{Deserialize, Serialize};
use serde_json::Value;
use ts_rs::TS;

#[derive(Debug, Clone, Copy, Default, PartialEq, Eq, Serialize, Deserialize, TS)]
#[serde(rename_all = "snake_case")]
pub enum AssistantAutonomyMode {
    /// Drafts a `TaskPlanProposal` card for user approval before dispatching Worker sessions.
    #[default]
    PlanConfirm,
    /// Automatically dispatches standard sessions in authorized projects and runs up to 2 review rounds.
    AutoDispatch,
    /// Read-only perception, memory curation, and reporting; cannot create or steer write sessions.
    ObserveOnly,
}

#[derive(Debug, Clone, Copy, Default, PartialEq, Eq, Serialize, Deserialize, TS)]
#[serde(rename_all = "snake_case")]
pub enum AssistantStatus {
    /// Sleeping at zero token cost while watching inbox triggers (managed tasks may be running).
    #[default]
    ArmedIdle,
    /// Executing an active HTTP control-plane turn.
    Waking,
    /// Awaiting user action on a `TaskPlanProposal` or an escalated Worker approval/question/limit.
    WaitingDecision,
    /// Background wakeups paused by user or circuit breaker; direct user chat remains available.
    Paused,
    /// Unattended credential lease is missing, revoked, or rejected (401/403) by upstream Provider.
    LeaseError,
}

#[derive(Debug, Clone, Copy, Default, PartialEq, Eq, Serialize, Deserialize, TS)]
#[serde(rename_all = "snake_case")]
pub enum AssistantLeaseState {
    #[default]
    Active,
    NeedsRefresh,
    Revoked,
    AuthFailed,
}

#[derive(Debug, Clone, Copy, Default, PartialEq, Eq, Serialize, Deserialize, TS)]
#[serde(rename_all = "snake_case")]
pub enum AssistantWorkerCredentialMode {
    /// Spawned Worker sessions use the execution host's native Agent CLI configuration.
    #[default]
    Cli,
    /// Spawned Worker sessions receive a protocol-compatible Provider snapshot from the lease.
    SharedProvider,
}

#[derive(Debug, Clone, Copy, Default, PartialEq, Eq, Serialize, Deserialize, TS)]
#[serde(rename_all = "snake_case")]
pub enum AssistantWatchMode {
    Off,
    /// Record in inbox for the next scheduled wake without immediate LLM invocation.
    #[default]
    Ambient,
    /// Coalesce for 30s and immediately wake the Assistant control loop.
    Trigger,
}

#[derive(Debug, Clone, Copy, PartialEq, Eq, Serialize, Deserialize, TS)]
#[serde(rename_all = "snake_case")]
pub enum StewardshipMode {
    AssistantManaged,
    HumanTakeover,
}

#[derive(Debug, Clone, Copy, PartialEq, Eq, Serialize, Deserialize, TS)]
#[serde(rename_all = "snake_case")]
pub enum ManagedTaskStatus {
    Queued,
    Running,
    WaitingApproval,
    Reviewing,
    Accepted,
    Escalated,
    Failed,
    Stopped,
}

#[derive(Debug, Clone, Serialize, Deserialize, TS)]
pub struct QuietHoursConfig {
    pub enabled: bool,
    /// `"HH:MM"` 24-hour start time in `timezone` (for example `"23:00"`).
    pub start_local: String,
    /// `"HH:MM"` 24-hour end time in `timezone` (for example `"08:30"`).
    pub end_local: String,
    pub timezone: String,
}

#[derive(Debug, Clone, Serialize, Deserialize, TS)]
pub struct AssistantProjectScopeInput {
    pub project_id: String,
    #[serde(default)]
    pub watch_git: AssistantWatchMode,
    #[serde(default)]
    pub watch_doc_globs: Vec<String>,
}

/// Mutable configuration for creating or updating an Assistant on the target Environment.
#[derive(Debug, Clone, Serialize, Deserialize, TS)]
pub struct AssistantConfigInput {
    pub name: String,
    pub authorized_projects: Vec<AssistantProjectScopeInput>,
    /// Allow dispatching project-less tasks in `WorkspaceKind::General` directories on this host.
    #[serde(default)]
    pub allow_general_workspace: bool,
    pub provider_id: String,
    pub provider_name: String,
    pub provider_protocol: ProviderProtocol,
    pub interactive_model: String,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    #[ts(optional)]
    pub patrol_model: Option<String>,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    #[ts(optional)]
    pub effort: Option<Effort>,
    pub default_worker_agent: String,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    #[ts(optional)]
    pub default_worker_permission_mode: Option<String>,
    #[serde(default)]
    pub worker_credential_mode: AssistantWorkerCredentialMode,
    #[serde(default)]
    pub autonomy_mode: AssistantAutonomyMode,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    #[ts(optional)]
    pub patrol_schedule: Option<ScheduleSpec>,
    pub timezone: String,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    #[ts(optional)]
    pub quiet_hours: Option<QuietHoursConfig>,
    /// Initial or updated `INSTRUCTIONS.md` content when supplied by the configuration form.
    #[serde(default, skip_serializing_if = "Option::is_none")]
    #[ts(optional)]
    pub instructions_markdown: Option<String>,
}

/// Native-only credential lease payload attached by `continue-client` / Tauri; never exposed to WebView.
#[derive(Clone, Serialize, Deserialize, TS)]
pub struct AssistantLeasePayload {
    pub control_provider: Box<ProviderSnapshot>,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    #[ts(optional)]
    pub worker_launch: Option<TurnProvider>,
}

impl std::fmt::Debug for AssistantLeasePayload {
    fn fmt(&self, f: &mut std::fmt::Formatter<'_>) -> std::fmt::Result {
        f.debug_struct("AssistantLeasePayload")
            .field("provider_id", &self.control_provider.provider.id)
            .field("credential", &"[redacted]")
            .finish()
    }
}

/// Compact summary rendered in Sidebar rows, hover cards, and `SyncSessionStates` patches.
#[derive(Debug, Clone, Serialize, Deserialize, TS)]
pub struct AssistantSummary {
    pub id: String,
    pub name: String,
    pub status: AssistantStatus,
    pub lease_state: AssistantLeaseState,
    pub autonomy_mode: AssistantAutonomyMode,
    pub provider_id: String,
    pub provider_name: String,
    pub interactive_model: String,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    #[ts(optional)]
    pub patrol_model: Option<String>,
    pub authorized_project_ids: Vec<String>,
    pub running_task_count: u32,
    pub waiting_decision_count: u32,
    pub unread: bool,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    #[ts(optional)]
    pub status_detail: Option<String>,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    #[ts(optional)]
    pub last_wake_at: Option<f64>,
    pub updated_at: f64,
}

#[derive(Debug, Clone, Serialize, Deserialize, TS)]
pub struct ProposedTaskItem {
    pub item_id: String,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    #[ts(optional)]
    pub project_id: Option<String>,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    #[ts(optional)]
    pub project_name: Option<String>,
    pub title: String,
    pub agent: String,
    pub goal_prompt: String,
    pub done_when: String,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    #[ts(optional)]
    pub depends_on_item_id: Option<String>,
}

#[derive(Debug, Clone, Serialize, Deserialize, TS)]
pub struct ManagedTaskRecord {
    pub session_id: String,
    pub assistant_id: String,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    #[ts(optional)]
    pub project_id: Option<String>,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    #[ts(optional)]
    pub project_name: Option<String>,
    pub title: String,
    pub agent: String,
    pub done_when: String,
    pub status: ManagedTaskStatus,
    pub stewardship_mode: StewardshipMode,
    pub acceptance_round: u32,
    pub max_acceptance_rounds: u32,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    #[ts(optional)]
    pub depends_on_session_id: Option<String>,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    #[ts(optional)]
    pub change_summary: Option<ChangeSummary>,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    #[ts(optional)]
    pub last_verdict: Option<String>,
    pub created_at: f64,
    pub updated_at: f64,
}

#[derive(Debug, Clone, Serialize, Deserialize, TS)]
#[serde(tag = "kind", rename_all = "snake_case")]
pub enum AssistantWakeSource {
    UserMessage { request_id: String },
    ManagedTaskEvent { session_id: String, task_title: String, detail: String },
    GitAdvance { project_id: String, project_name: String, branch: String, new_commits: u32 },
    WatchedDocChanged { project_id: String, project_name: String, paths: Vec<String> },
    ScheduledPatrol { schedule_id: String, label: String },
    FollowupTimer { timer_id: String, note: String },
    ManualPatrol,
}

#[derive(Debug, Clone, Serialize, Deserialize, TS)]
pub struct SilentWakeDigest {
    pub turn_id: String,
    pub at: f64,
    pub duration_ms: f64,
    pub source: AssistantWakeSource,
    pub action_summary: String,
}

#[derive(Debug, Clone, Serialize, Deserialize, TS)]
#[serde(tag = "kind", rename_all = "snake_case")]
pub enum AssistantDecisionItem {
    TaskPlan {
        plan_id: String,
        title: String,
        items: Vec<ProposedTaskItem>,
    },
    EscalatedApproval {
        session_id: String,
        task_title: String,
        request_id: String,
        tool: String,
        input: Value,
        assistant_diagnosis: String,
    },
    EscalatedQuestion {
        session_id: String,
        task_title: String,
        request_id: String,
        questions: Vec<UserQuestion>,
        assistant_diagnosis: String,
    },
    ReworkLimitReached {
        session_id: String,
        task_title: String,
        rounds_attempted: u32,
        blocker_summary: String,
    },
}

#[derive(Debug, Clone, Serialize, Deserialize, TS)]
#[serde(tag = "kind", rename_all = "snake_case")]
pub enum AssistantEventKind {
    UserMessage {
        request_id: String,
        text: String,
    },
    WakeStarted {
        turn_id: String,
        source: AssistantWakeSource,
        model: String,
    },
    ControlTool {
        turn_id: String,
        tool_call_id: String,
        name: String,
        summary: String,
        is_error: bool,
    },
    AssistantText {
        turn_id: String,
        text: String,
    },
    SilentWakeEntry {
        digest: SilentWakeDigest,
    },
    ManagedTaskCard {
        task: Box<ManagedTaskRecord>,
    },
    DecisionRequested {
        decision: Box<AssistantDecisionItem>,
    },
    DecisionResolved {
        decision_id: String,
        resolution: String,
    },
    SegmentRotated {
        closed_segment_id: String,
        new_segment_id: String,
        summary: String,
    },
    TurnState {
        turn_id: String,
        failed: bool,
        #[serde(default, skip_serializing_if = "Option::is_none")]
        #[ts(optional)]
        message: Option<String>,
    },
}

#[derive(Debug, Clone, Serialize, Deserialize, TS)]
pub struct AssistantEvent {
    #[ts(type = "number")]
    pub seq: u64,
    pub assistant_id: String,
    pub segment_id: String,
    pub at: f64,
    pub event: AssistantEventKind,
}
```

### 7.3 Request & Response Additions

```rust
// Additions to `Request` (`#[serde(tag = "method", rename_all = "snake_case")]`):
pub enum AssistantRequest {
    ListAssistants,
    GetAssistant {
        assistant_id: String,
    },
    CreateAssistant {
        input: AssistantConfigInput,
        /// Populated by desktop native layer before transport; omitted only in unit fixtures.
        #[serde(default, skip_serializing_if = "Option::is_none")]
        #[ts(optional)]
        lease: Option<AssistantLeasePayload>,
    },
    UpdateAssistant {
        assistant_id: String,
        input: AssistantConfigInput,
        #[serde(default, skip_serializing_if = "Option::is_none")]
        #[ts(optional)]
        lease: Option<AssistantLeasePayload>,
    },
    RefreshAssistantLease {
        assistant_id: String,
        lease: AssistantLeasePayload,
    },
    RevokeAssistantLease {
        assistant_id: String,
    },
    SetAssistantPaused {
        assistant_id: String,
        paused: bool,
    },
    WakeAssistantNow {
        assistant_id: String,
        #[serde(default, skip_serializing_if = "Option::is_none")]
        #[ts(optional)]
        note: Option<String>,
    },
    DeleteAssistant {
        assistant_id: String,
    },
    SendAssistantMessage {
        assistant_id: String,
        request_id: String,
        text: String,
        #[serde(default, skip_serializing_if = "Option::is_none")]
        #[ts(optional)]
        autonomy_override: Option<AssistantAutonomyMode>,
    },
    CancelAssistantTurn {
        assistant_id: String,
    },
    MarkAssistantUnread {
        assistant_id: String,
        unread: bool,
        #[serde(default, skip_serializing_if = "Option::is_none")]
        #[ts(optional)]
        #[ts(type = "number")]
        expected_last_event_seq: Option<u64>,
    },
    AssistantHistory {
        assistant_id: String,
        #[serde(default, skip_serializing_if = "Option::is_none")]
        #[ts(optional)]
        #[ts(type = "number")]
        before_seq: Option<u64>,
        #[serde(default, skip_serializing_if = "Option::is_none")]
        #[ts(optional)]
        limit: Option<u32>,
    },
    PollAssistantSync {
        assistant_id: String,
        #[ts(type = "number")]
        after_seq: u64,
        #[serde(default, skip_serializing_if = "Option::is_none")]
        #[ts(optional)]
        #[ts(type = "number")]
        wait_ms: Option<u64>,
    },
    DecideAssistantPlan {
        assistant_id: String,
        plan_id: String,
        approved: bool,
        /// Subset of `ProposedTaskItem::item_id`s approved for dispatch.
        approved_item_ids: Vec<String>,
    },
    AdoptManagedSession {
        assistant_id: String,
        session_id: String,
        #[serde(default, skip_serializing_if = "Option::is_none")]
        #[ts(optional)]
        done_when: Option<String>,
    },
    SetSessionStewardship {
        session_id: String,
        mode: StewardshipMode,
    },
    CompactAssistantSegment {
        assistant_id: String,
    },
    ReadAssistantMemory {
        assistant_id: String,
        rel_path: String,
    },
    WriteAssistantMemory {
        assistant_id: String,
        rel_path: String,
        content: String,
        #[serde(default, skip_serializing_if = "Option::is_none")]
        #[ts(optional)]
        expected_sha256: Option<String>,
    },
}

// Corresponding `Response` variants (`#[serde(tag = "kind", rename_all = "snake_case")]`):
// - `Assistants { assistants: Vec<AssistantSummary> }`
// - `AssistantDetail { summary: AssistantSummary, config: AssistantConfigInput,
//                      managed_tasks: Vec<ManagedTaskRecord>,
//                      pending_decisions: Vec<AssistantDecisionItem>,
//                      memory_workspace_path: String }`
// - `AssistantEvents { summary: AssistantSummary, events: Vec<AssistantEvent>, has_more: bool }`
// - `AssistantMemoryFile { rel_path: String, content: String, sha256: String, read_only: bool }`
```

---

## 8. Workbench UX & Design System Contract (`apps/desktop`)

All UI surfaces compose strictly from `apps/desktop/src/ui/` primitives and `tokens.css`, obeying `DESIGN.md` concentric radii, four-tier control heights (`36 / 32 / 28 / 24 px`), and calm density rules:

1. **`L1` Left Sidebar (`Sidebar.tsx`)**:
   - Adds a collapsible **`助理`** section at the top of `.sidebar-navigation` (above `置顶` and `项目`) with a trailing `+` `IconButton`.
   - **Row Anatomy (`30 px`)**: Leading `Bot` icon (local) or remote-badged icon (SSH, matching `RemoteProjectIcon.tsx`; zero `[SSH]` rectangular pills), single-line `--font-ui` title, and one trailing `<StatusSignal />` resolved in strict priority order:
     `waiting` (`WaitingDecision`) > `failed` (`LeaseError` / circuit-broken) > `running` (`Waking`) > `background` (`>_` when `ArmedIdle` with `running_task_count > 0`) > `unknown` (SSH transport disconnected) > `unread` (`5.5 px` sky-blue dot) > visual silence (`ArmedIdle` with zero active tasks).
   - **Project Tree Noise Control**: Mirrors `s.scheduled_task_id` filtering in `Sidebar.tsx` — `Session`s with `s.assistant_id` appear under their `Project` while `running`, `waiting`, `unknown`, `unread`, or currently selected, and fold cleanly once settled and read.
2. **Zero Modal-on-Modal Creation & Configuration**:
   - Clicking `+` in Sidebar opens an in-stage creation view inside `StageIsland`; **Settings → AI Capabilities → Assistants** (`设置 → AI 能力 → 助理`) renders a `<CardList>` + `<ItemRow>` list that drills down in-place (`52 px` breadcrumb header + 4-group form + `54 px` sticky footer).
   - Form enforces immutable single-`Environment` selection after creation, filters `Provider` strictly to HTTP API Providers, exposes dual `interactive_model` / optional `patrol_model` pickers, surfaces the `0600` offline lease status/revocation strip on SSH hosts, and defaults Autonomy to **Plan Confirmation** (`计划先确认`).
3. **`L2` Assistant Main Stage (`StageIsland`)**:
   - **`38 px` `Topbar`**: Assistant name, static `Environment · Status` badge, `[⟳ 巡检]` (`WakeAssistantNow`), `[⏸ 暂停 / ▶ 恢复]`, `⋯` menu, and Workspace toggle.
   - **Zero-Noise Stream Primitives**:
     - `SilentPatrolGroup`: Consecutive `SilentWakeEntry` events fold into one borderless `28 px` `>_` disclosure row (`0 px` icon / `22 px` label axis, zero vertical guide rails).
     - `WakeProvenanceHeader`: Proactive `post_to_user` turns display a single `12 px` `--color-text-muted` trigger line above prose so wake origins are always self-explanatory.
     - `ManagedTaskCard`: `10 px` `<Card>` displaying `<StatusSignal />`, task title, `Agent · Project`, `change_summary` `<DiffStat />`, rework round (`1/2`), `[进入任务会话 ↗]`, and `[查看会话变更]`.
   - **Above-Composer Decision Dock (`.approval-dock`)**: Houses `TaskPlanCard` (checkable `<ChoiceIndicator>` stack inside `--color-well` with `[填入输入框微调]`, `[取消]`, and single `primary` `[批准并派发]`) and `EscalatedApprovalCard` (Assistant 1-line diagnosis above `<ToolDetailBody>`, `[打开原任务接管 ↗]`, `[拒绝]`, and single-use `[允许执行一次]`).
   - **Composer & Task Drawer**: Reuses `ComposerTaskDock` (`>_ 托管任务 N`) above `.composer`, scopes `@` mentions to the Assistant's `Environment` (`@session` for handoff + `@project/file`), provides `/patrol`, `/plan`, `/handoff`, `/memory`, `/compact`, `/pause`, and replaces raw CLI permission modes with the 3-tier `AutonomyPicker`.
4. **`L2b` Right-Hand Assistant Workspace (`Workspace.tsx`)**:
   - Four tabs: **Managed Tasks** (`托管任务`, grouped `<CardList>`), **Changes** (`变更审查`, reusing `TaskChangesView` per `session_id` without requiring Git worktrees), **Memory & Rules** (`记忆与指令`, Markdown preview/source editor with optimistic `expected_sha256` save over `INSTRUCTIONS.md`, `MEMORY.md`, `notes/`), and **Perception & Timers** (`感知与定时`, live inbox, follow-up timers, watch cursors, and lease health).
5. **Worker Session Stewardship Banner & SSH Reconnect Catch-Up**:
   - Managed Worker `Session`s render a slim `32 px` banner under `Topbar` showing stewardship status (`AssistantManaged` vs. `HumanTakeover`) with 1-click `[返回助理对话]` and `[暂停托管并接管 / 交回助理继续托管]`.
   - Disconnected SSH Assistants display `<StatusSignal status="unknown" />` and an honest offline banner (`远端助理正凭离线租约持续值守，重连后自动同步`) — never fabricating live completion — then stream folded silent patrols, unread reports, and docked decisions via `PollAssistantSync` upon reconnect.

---

## 9. Security, Failure Modes, & Safety Invariants

- **No Silent Prompt or Dispatch Replay**: `SendAssistantMessage` and `DecideAssistantPlan` persist idempotent IDs before execution; transport drops reconcile via `PollAssistantSync` and never auto-replay prompts or duplicate `create_session` calls.
- **Daemon Crash Honesty (`Unknown` State)**: If `latte-continue-server` terminates mid-wake (`status == Waking` on startup recovery), the interrupted wake turn settles as `TurnState { failed: true, message: Some("服务重启，唤醒轮次中断") }` without re-running half-applied tool calls, while unconsumed `assistant_inbox` items remain queued for explicit inspection or next safe patrol.
- **Prompt-Injection Isolation Across Watched Inputs**: Git commit subjects, watched Markdown files, and Worker transcripts ingested into Brain tool results are wrapped in untrusted provenance delimiters. Security invariants are enforced in Rust (`AutonomyMode` gate on `task_create`, read-only `INSTRUCTIONS.md`, canonical project path containment, and zero auto-approval of native Worker `Approval` requests) rather than relying on LLM obedience.
- **Optimistic Concurrency on Shared Memory**: Both user UI edits (`WriteAssistantMemory`) and Brain `memory_update` calls verify `SHA-256` content digests so human corrections to `MEMORY.md` are never silently overwritten by an in-flight wake turn.
- **Runaway Cost & Rework Circuit Breakers**: Enforces `MAX_CONTROL_STEPS = 12` per wake, `max_acceptance_rounds = 2` autonomous steers per task, `60 s` minimum timer intervals, `30 s` file/Git event coalescing, and automatic pause after `5` consecutive failed wakes.

---

## 10. Phased Implementation Slices & Verification Plan

### 10.1 Delivery Slices

- **Slice 1 — Core Resident Assistant, Unattended Lease, & Plan-Driven Stewardship**:
  - `continue-protocol/src/assistant.rs` + `make types` TypeScript generation.
  - `assistants.db` schema, `workspaces::assistant_dir`, `0600` `lease.json` provisioning/refresh/revocation, and HTTP streaming client (`AnthropicMessages`, `OpenaiChat`, `OpenaiResponses`).
  - User ↔ Assistant chat, `propose_task_plan` / `DecideAssistantPlan`, `task_create` (`AutoDispatch`), `AdoptManagedSession`, `AssistantManaged ⇄ HumanTakeover` transaction lock in `store.rs`, `⌘Q` close exemption, Sidebar `助理` section, Creation/Settings drill-down views, and Right Workspace (`Managed Tasks`, `Changes`, `Memory & Rules`).
- **Slice 2 — Event Inbox, Silent-Patrol Folding, Unified Timers, & Auto-Review Loop**:
  - `StateHub` Worker settlement/approval hooks, `scheduler.rs` `owner_assistant_id` (`AssistantInbox` target) + `schedule_followup`, up-to-2-round `task_steer` / `task_settle` + idle CLI retirement, `EscalatedApprovalCard`, `SilentPatrolGroup`, `WakeProvenanceHeader`, and `patrol_model` routing.
- **Slice 3 — Git/Doc Perception Watchers, Segment Rotation, & Memory `Dreaming`**:
  - Scoped Git ref & document glob watchers with `path_fingerprint` invalidation, `Perception & Timers` Workspace tab, automatic `45%`-window `SegmentHandoff` rotation, and 24-hour `Dreaming` memory consolidation.

### 10.2 Verification Gates

Every slice must pass `make ci` with deterministic local fixtures (zero external network or paid API calls):

1. **Protocol & Config Unit/E2E (`make test-e2e-protocol`, `make test-e2e-config`)**: Round-trip serde + `ts-rs` contract checks, secret redaction on `AssistantLeasePayload`, and HTTP-only Provider filtering.
2. **Server Final-Binary E2E (`make test-e2e-server`)**: Disposable localhost mock HTTP LLM server (exercising Anthropic Messages + OpenAI Responses streaming, `cache_control` headers, `401` `LeaseError` fail-closed transition without `Cli` fallback, and `429`/`500` circuit-breaker pausing) paired with the deterministic Agent CLI fixture to verify offline unattended dispatch, 2-round rework ceiling, `HumanTakeover` race prevention, and `⌘Q` session survival.
3. **Frontend & Fullstack (`make test-e2e-web`, `make test-e2e-fullstack`)**: Sidebar `StatusSignal` priority resolution, `SilentPatrolGroup` folding, `TaskPlanCard` partial selection, `EscalatedApprovalCard` single-use approval pass-through, and SSH disconnect/reconnect catch-up without fabricated status.
