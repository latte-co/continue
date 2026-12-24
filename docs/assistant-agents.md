# Always-On Assistant Agents Architecture & Protocol Specification

> Status: Architecture and phased-delivery specification. The codebase contains V1–V3 protocol, UI, and runtime work, but this document is not evidence that every roadmap item is complete or accepted. Current wire capabilities and focused/final-binary tests define the verified surface; real model behavior, unattended cost safety, and autonomous review quality require separate evidence.

## 1. Motivation, Mental Model, & Phased Scope

Continue supervises native coding agent CLIs (**Claude Code**, **Codex**, **Traex**, **OpenCode**, and **Cursor Agent**) inside durable local and SSH `Session`s, alongside host-owned cron/interval `ScheduledTask`s. Between single-session coding turns and stateless scheduled prompts sits a distinct operational role: a **project steward** that decomposes multi-step goals across Worker sessions, tracks progress, summarizes outcomes, escalates blocking decisions, and — as trust and runtime primitives mature — operates unattended across desktop restarts and SSH disconnects.

### 1.1 Three-Object Orthogonality (Anti-Bloat Boundary)

To prevent container proliferation (avoiding parallel `Workspace`, `Space`, `Direction`, `To-do`, or `Quick Chat` hierarchies), Continue models all interactive and autonomous work with **three orthogonal entities**:

| Entity | Role & Mental Model | Residency & Lifecycle | Execution Boundary |
| --- | --- | --- | --- |
| **Assistant** | Persistent **environment steward** bound to one `Environment` (`local` or one `SSH` host) and an explicit set of authorized `Project`s | Owned by `latte-continue-server` on the target host; maintains `INSTRUCTIONS.md`, `MEMORY.md`, `notes/`, an **Event Inbox** (V2+), and a conversation stream | **Brain (Control Plane)**: Inspects authorized project/session state, maintains memory, drafts plans, dispatches/steers/summarizes Worker `Session`s, and posts updates. **Holds zero raw shell or arbitrary file-write tools** |
| **Task (`Session`)** | Concrete **coding or research conversation** inside a `Project` (or a host-managed `WorkspaceKind::General` directory) | Standard `Session` supervised by `Runtime` and `agents/*` adapters (`claude`, `codex`, `traex`, `opencode`, `cursor`) | **Hands (Execution Plane)**: Reads/edits code, runs builds/tests, and produces `turn_changes` / `change_summary` diffs. Created either directly by the user (`⌘N`) or dispatched/adopted by an Assistant |
| **Scheduled Task (`ScheduledTask`)** | **Stateless fixed-prompt trigger** (`crates/continue-protocol/src/schedule.rs`) | Evaluates `Once`, `Interval`, or `Cron` specs on the host `scheduler` and submits a fixed prompt to a Worker `Session` | Mechanical recurring jobs that do not require cross-task memory, multi-session orchestration, or dynamic review loops |

### 1.2 Core Architectural Invariants

1. **HTTP API Control Loop + Native CLI Workers**: An Assistant's reasoning loop runs natively in `continue-server` over direct HTTP API Providers (`ProviderProtocol::{AnthropicMessages, OpenaiResponses, OpenaiChat}`). CLI-wrapped control loops are excluded so tool schemas, context budgets, prompt prefix caching, and zero-token idle sleep remain deterministic. Concrete software engineering work is always delegated to native Worker `Session`s.
2. **Single-Database Transactional Atomicity (`state.sqlite`)**: All Assistant state, managed-task bindings, plan decisions, event inbox rows, host-wide project write leases, and scheduler triggers live inside `state.sqlite` under Continue's existing serialized SQLite transaction boundary — never split across a second database.
3. **Single-Environment Isolation**: Every Assistant is immutably bound to one `Environment` (`host_id`) at creation time and operates strictly within that host's path-verified `Project`s (plus optional project-less `WorkspaceKind::General` tasks on the same host). Cross-environment assistant-to-assistant delegation is a non-goal.
4. **Standard Working-Directory Parity (No Platform-Forced Git Worktrees)**: Dispatched Worker `Session`s use the standard `create_session` directory contract (`project_id: Some(id) | None`). The platform never forces Git worktree creation — non-Git directories, multi-repo workspaces, and symlink-heavy remote directories work unmodified, while repositories whose `AGENTS.md` mandates worktrees let the Worker CLI manage them naturally. Concurrent writes to the same canonical project path are serialized host-wide across all Assistants and batches (§5.2).
5. **Value-First Phased Rollout (`V1` → `V2` → `V3`)**:
   - **V1 (Human-Confirmed Task Steward)**: Validates the core product value — handing a goal to an Assistant that plans, dispatches, tracks, and summarizes multiple Worker sessions under `PlanConfirm`, with live Desktop-supplied Provider snapshots, atomic human takeover, and basic durable memory (`INSTRUCTIONS.md` / `MEMORY.md`).
   - **V2 (Unattended Always-On Continuity)**: Adds opt-in `0600` unattended credential leases (`lease.json`), `⌘Q` / SSH-disconnect survival, durable `Event Inbox` + unified `scheduler.rs` patrols/follow-ups, single-use approval forwarding, silent-patrol folding, and rolling-window cost budgets.
   - **V3 (Autonomous Execution & Adaptive Context)**: Adds `AutoDispatch`, attribution-aware 2-round auto-review/rework, Git/doc perception watchers, and telemetry-calibrated optimizations (dual `interactive_model` / `patrol_model` routing, segmented context rotation, and background memory consolidation).

---

## 2. System Architecture, Crate Ownership, & Daemon Lifecycle

```text
┌───────────────────────────────────────────────────────────────────────────────────┐
│ Desktop Client (apps/desktop + src-tauri + continue-client + continue-config)     │
│  ├─ L1 Sidebar (`助理` section) · L2 Assistant StageIsland · L2b Workspace Tabs   │
│  └─ V1: Resolves live Provider snapshots | V2+: Provisions/revokes `lease.json`   │
└─────────────────────────────────────────┬─────────────────────────────────────────┘
                     Local Unix Socket or │ Single-Pipe OpenSSH `connect` Bridge
                                          ▼
┌───────────────────────────────────────────────────────────────────────────────────┐
│ Singleton Execution Host Daemon (`latte-continue-server`)                         │
│                                                                                   │
│  ┌─────────────────────────────────────────────────────────────────────────────┐  │
│  │ Assistant Supervisor (`crates/continue-server/src/assistant/`)              │  │
│  │  ├─ Sleep-Wake Actor + HTTP LLM Client (Anthropic / OpenAI)                 │  │
│  │  ├─ Memory Workspace (`workspaces/assistants/<id>/`) + Denylist Guard       │  │
│  │  ├─ V2+: Coalescing Event Inbox, Unified Scheduler Target & `lease.json`    │  │
│  │  └─ V3+: Scoped Git/Doc Watchers & Attribution-Checked Auto-Review          │  │
│  └──────────────────────────────┬──────────────────────────────────────────────┘  │
│                                 │ Single ACID Boundary (`data/state.sqlite`)      │
│                                 ▼                                                 │
│  ┌─────────────────────────────────────────────────────────────────────────────┐  │
│  │ Existing Session Runtime (`runtime.rs`, `store.rs`, `message_queue.rs`,     │  │
│  │ `schedule_store.rs`, `task_changes.rs`, `peer_sessions.rs`, `upgrade.rs`)   │  │
│  │  └─ Native Agent Adapters (`claude` · `codex` · `traex` · `opencode` ·      │  │
│  │     `cursor`) running inside authorized `Project` or `General` workspaces   │  │
│  └─────────────────────────────────────────────────────────────────────────────┘  │
└───────────────────────────────────────────────────────────────────────────────────┘
```

### 2.1 Crate Responsibilities

- `continue-protocol`: Adds `src/assistant.rs` (re-exported from `lib.rs`) defining Assistant configurations, paginated task/event wire types bounded well within `MAX_FRAME` (`2 MiB`), stewardship states, `Hello` capability flags, and `ts-rs` TypeScript bindings.
- `continue-config`: Filters HTTP API Providers eligible for Assistant control loops, persists local user-authorized `assistant_grants` (`(host_id, assistant_id) -> { control_provider_id, worker_provider_id }`) alongside `session_grants` in `providers.json` while keeping existing remote `Session` grant checks untouched, and constructs Desktop-attached snapshots or V2 `AssistantLeasePayload`s in native memory.
- `continue-client`: Verifies `(host_id, assistant_id, provider_id)` against local `continue-config` grants before attaching snapshots to forward Assistant RPCs (and V2 lease calls) exclusively over the target host's authenticated pipe.
- `continue-server`: Persists all Assistant relational state inside `store.rs` / `state.sqlite`, enforces unified private-directory path exclusion across `files.rs` and Brain tools, tracks server-trusted `SubmissionOrigin` across `store.rs`, `message_queue.rs`, and `peer_sessions.rs`, coordinates `upgrade.rs` idle shutdown vs. binary upgrade, and runs the Assistant HTTP control loop.
- `apps/desktop` & `src-tauri`: Pure presentation, user intent, and native lifecycle coordination (`src-tauri/src/lifecycle.rs`).

### 2.2 Daemon Lifecycle: Desktop `⌘Q` Exit vs. Binary `PrepareUpgrade`

On macOS desktop quit (`⌘Q`), `apps/desktop/src-tauri/src/lifecycle.rs` performs three teardown actions after tab close confirmation (`close_tabs`):
1. Batch-closes desktop-claimed resources via `lifecycle::Request::CloseOwnedResources` (`state.owned_instances`);
2. Closes tracked turn sessions via `Request::CloseAgentSession` (`state.turns`) and PTYs (`state.terminals`);
3. Invokes `local.shutdown_if_idle()` inside `finish_cleanup` (`src-tauri/src/lifecycle.rs`), which sends `lifecycle::Request::PrepareUpgrade { server_id, preserve_scheduled: true }` (`crates/continue-protocol/src/lifecycle.rs`).

Meanwhile, launching a newer desktop build triggers `connect-local` binary replacement via `lifecycle::Request::PrepareUpgrade { server_id, preserve_scheduled: false }`.

To guarantee that active or armed Assistants survive `⌘Q` (including an `ArmedIdle` local Assistant with **zero `scheduled_tasks` and zero running Worker processes**, e.g., waiting purely on V3 Git/doc watchers or external hooks) without blocking binary upgrades forever:

1. **Daemon Resource Ownership (`assistant:<assistant_id>`)**:
   - When an Assistant creates a Worker `Session` or adopts an existing one (`AdoptManagedSession`), `service.lifecycle.owners` (`upgrade.rs` `close_owned`) binds `Resource::AgentSession(session_id)` to internal `owner_id = "assistant:<assistant_id>"` and strips any desktop `owner_id` claim.
   - Viewing or opening an `AssistantManaged` session in the desktop UI (`OpenAgentSession`) attaches a read/stream observer without transferring `owner_id` back to the desktop instance, and desktop-cleanup `CloseOwnedResources` / quit-time `CloseAgentSession` calls skip sessions owned by `assistant:*`. (Explicit user **Stop** / **Archive** actions remain honored.)
2. **Distinguishing `⌘Q` Idle Exit (`preserve_scheduled: true`) from Binary Upgrade (`preserve_scheduled: false`) in `upgrade.rs`**:
   - **Desktop `⌘Q` Idle Shutdown (`preserve_scheduled == true`)**: Alongside `d.has_enabled_scheduled_tasks()`, the server vetoes idle exit whenever `d.has_armed_assistants()` is true (`status IN ('armed_idle', 'waking', 'waiting_decision')`). The local daemon stays resident to service timers, watchers, and background Workers.
   - **Seamless Binary Upgrade (`preserve_scheduled == false`)**: Blocks replacement **only** while an Assistant control turn is actively executing (`status == 'waking'`), a managed Worker turn/process is busy (`running || d.has_active_sessions()`), or terminals/closing fences are open. When all Assistants are `ArmedIdle`, `WaitingDecision`, `Paused`, or `LeaseError` and no turns/terminals are active, `PrepareUpgrade` returns `UpgradeReady`, drains cleanly, launches the new `latte-continue-server` binary, and immediately rehydrates armed Assistant actors, timers, and watch cursors from `state.sqlite` on startup.
3. **Idle Worker CLI Retirement Under the `64`-Session Host Cap**:
   - `continue-server` caps retained open native CLI process groups at `64` per host without eviction (`docs/architecture.md`). Whenever an `AssistantManaged` Worker `Session` reaches terminal settlement (`Accepted`, `Failed`, or `Stopped`) with zero pending background work, the supervisor invokes internal `close_agent_session(only_if_idle: true)` to release the child CLI process group while preserving its full SQLite transcript, `native_id` (for `--resume`), and `change_summary`.

---

## 3. Security Model, Credential Trust Boundary, & Unified `state.sqlite` Storage

### 3.1 Filesystem Layout & Unified Private-Path Denylist

```text
~/.latte/continue/
 ├─ config/                                    # 0700 desktop-private config (`providers.json`, `hosts.json`)
 ├─ data/                                      # 0700 daemon-private state root (`state_dir`)
 │   ├─ state.sqlite                           # Single ACID database for projects, sessions, schedules & assistants
 │   ├─ snapshot_storage/                      # Content-addressed blobs for >16 KiB events & baselines
 │   └─ assistants/<assistant_id>/
 │       └─ lease.json                         # 0600 V2+ opt-in unattended credential lease
 └─ workspaces/                                # 0700 host-managed working directories
     ├─ sessions/<session_id>/                 # WorkspaceKind::General directories
     ├─ schedules/<task_id>/                   # WorkspaceKind::Schedule directories
     └─ assistants/<assistant_id>/             # 0700 WorkspaceKind::Assistant memory root
         ├─ INSTRUCTIONS.md                    # User-authored role & boundary rules (Brain read-only)
         ├─ MEMORY.md                          # Curated durable project facts (Brain R/W, user editable)
         └─ notes/                             # Topic markdown notes & V3 archived digests
```

#### Unified Server-Side Private-Directory Exclusion (`files.rs` + Brain Tools + Watchers)

Currently, `task_changes.rs` (`is_forbidden_state_dir`) excludes `state_dir`, whereas `files::resolve` and `files::list` (`crates/continue-server/src/files.rs`) enforce `target.starts_with(&canonical_root)` and skip only `.git`, `node_modules`, `target`, and `.DS_Store`. If a user registers `$HOME` (or a parent of `--state-dir`) as a `Project`, `files.rs` would otherwise allow listing and reading `~/.latte/continue/data/` and `~/.latte/continue/config/`.

Before any Assistant feature ships (V1), `continue-server` introduces a single canonical path guard `is_protected_internal_path(canonical_target, state_dir)` enforced uniformly across **`files::resolve`, `files::list`, `files::read`, `sources.rs`, `git_review.rs`, `task_changes.rs`, Brain `project_inspect`, and V3 doc watchers**:
- Unconditionally denies and hides `canonical_state_dir` (except explicit `workspaces/{sessions,schedules,assistants}/<id>` roots when accessed as their own `WorkspaceKind` root), its sibling `config/` and `cache/` directories under `~/.latte/continue/`, and any `.sock` or `lease.json` path, even when contained inside a registered `Project` root.

### 3.2 Same-UID Execution Trust Boundary & V2 Unattended Credential Lease

#### Explicit OS Trust Boundary (`runtime/transport.rs`)

`Transport::spawn` (`crates/continue-server/src/runtime/transport.rs`) launches native Worker CLI subprocesses under the **same OS user (`UID`/`EUID`)** as `latte-continue-server` without `setuid`, container, or kernel-namespace isolation. By POSIX `path_resolution(7)`, `0700`/`0600` filesystem permissions protect `data/` and `lease.json` against **other OS users on shared SSH/Devbox hosts**, **not** against a Worker CLI executing arbitrary shell commands under the same OS user.

Consequently, Continue establishes an explicit two-tier credential security contract:

1. **V1 Desktop-Attached Snapshot Mode (Zero At-Rest Host Lease, Zero `ResolveLaunchConfig` Abuse)**:
   - Existing reverse credential pulls (`peer::Query::ResolveLaunchConfig` in `crates/continue-client/src/peer_router.rs` and `launch_for_host_session` in `crates/continue-config/src/lib.rs`) intentionally reject remote App Provider requests that lack a concrete `session_id` and a locally recorded `(host_id, session_id)` grant. Because an Assistant Brain is not a Worker `Session` (and zero Worker sessions exist during initial planning), **Assistant Brain turns never use `peer::Query::ResolveLaunchConfig`**, leaving existing remote `Session` grant checks 100% intact.
   - Instead, when `CreateAssistant` or `UpdateAssistant` succeeds, the native Desktop Tauri command atomically records an explicit **`AssistantProviderGrant`** `(host_id, assistant_id) -> { control_provider_id, worker_provider_id }` inside `~/.latte/continue/config/providers.json` before returning to the WebView. (`AdoptManagedSession` preserves the adopted `Session`'s existing locked `provider_selection` and `(host_id, session_id)` `session_grants` entry unchanged.)
   - Every forward Desktop RPC that wakes the Brain or dispatches/resumes V1 work (`SendAssistantMessage`, `DecideAssistantPlan`, `WakeAssistantNow`, `CompactAssistantSegment`, and `GetAssistant` / reconnect sync) runs through native Tauri / `continue-client` middleware, which verifies `(host_id, assistant_id, provider_id)` against `assistant_grants` and proactively attaches `control_provider: Option<Box<ProviderSnapshot>>` (plus `worker_provider: Option<TurnProvider>` on `DecideAssistantPlan` / reconnect when `worker_credential_mode == SharedProvider`).
   - When `DecideAssistantPlan` approves tasks using `SharedProvider`, the client pre-allocates the approved Worker `session_id`s (UUIDv4) and records `(host_id, session_id) -> ProviderSelection::Provider { provider_id }` into Desktop `session_grants` before dispatch so opening, resuming, or taking over those Worker `Session`s works natively with `launch_for_host_session`.
   - While the authenticated Desktop connection stays open, `continue-server` holds the verified snapshot strictly in a connection-scoped in-memory cache (`Drop`-wiped on disconnect, never written to disk) so queued serial tasks in an approved plan and post-Worker summary wakes proceed while connected. If the Desktop bridge disconnects in V1 (`lease_state == Unprovisioned`), pending Brain wakes or `SharedProvider` launches pause cleanly in `AssistantStatus::AwaitingCredentials` (never falling back to `Cli`) until Desktop reconnects and re-supplies the snapshot.
   - Users requiring strict secret isolation between Brain API keys and untrusted Worker shell code on a remote machine either keep the Assistant in V1 Desktop-attached mode with `worker_credential_mode == Cli` or run Workers under separate OS accounts/containers outside `v0.1`'s single-user daemon model.
2. **V2 Opt-In Unattended Credential Lease (`lease.json`)**:
   - Enabled only when the user explicitly opts an Assistant into **24×7 Unattended Execution** (accompanied by a clear UI disclosure on SSH hosts that the credential snapshot is stored `0600` under the remote user account and readable by processes running as that OS user).
   - Written atomically (temp file + `0600` chmod + `fsync` + rename, `<= 64 KiB`) to `data/assistants/<assistant_id>/lease.json`, holding `lease_epoch`, `provider_id`, `provider_revision`, `control_provider: ProviderSnapshot`, and `worker_launch` (`Cli` or `SharedProvider`).
   - **Sticky Revocation Invariant (No Silent Re-Activation)**:
     - Clicking **Revoke Unattended Lease** (`RevokeAssistantLease`) atomically unlinks `lease.json`, increments `lease_epoch`, and persists `lease_state = 'revoked'` in `state.sqlite`.
     - Routine background Provider edits/saves in **Settings → Model Providers** (`RefreshAssistantLease`) only update Assistants whose `lease_state IN ('active', 'auth_failed')` with a matching `lease_epoch`; **a `revoked` Assistant rejects automatic refresh and cannot regain unattended credentials without an explicit `GrantAssistantLease` user action on that Assistant.**
   - **Fail-Closed Upstream Auth**: Missing, corrupted, or `401`/`403`-rejected leases immediately transition the Assistant to `AssistantStatus::LeaseError` and never fall back silently to native `Cli` credentials. All secret values register with `continue-log`'s redactor prior to use.

### 3.3 Single-Database Schema Additions in `state.sqlite`

Keeping Assistant tables inside `state.sqlite` eliminates cross-database crash skew (`sqlite.org/wal.html` does not provide atomic two-phase commit across `ATTACH`ed WAL files) while reusing `snapshot_storage` for payloads `> 16 KiB`:

1. **`assistants`**:
   `id TEXT PRIMARY KEY`, `name TEXT NOT NULL`, `status TEXT NOT NULL` (`armed_idle | waking | waiting_decision | awaiting_credentials | paused | lease_error`), `pause_reason TEXT`, `autonomy_mode TEXT NOT NULL` (`plan_confirm | auto_dispatch | observe_only`), `provider_id TEXT NOT NULL`, `provider_name TEXT NOT NULL`, `provider_protocol TEXT NOT NULL`, `interactive_model TEXT NOT NULL`, `patrol_model TEXT`, `effort TEXT`, `default_worker_agent TEXT NOT NULL`, `default_worker_permission_mode TEXT`, `worker_credential_mode TEXT NOT NULL` (`cli | shared_provider`), `allow_general_workspace INTEGER NOT NULL DEFAULT 0`, `lease_state TEXT NOT NULL` (`unprovisioned | active | revoked | auth_failed`), `lease_epoch INTEGER NOT NULL DEFAULT 0`, `budget_policy_json TEXT NOT NULL`, `budget_epoch_at REAL NOT NULL`, `quiet_hours_json TEXT`, `active_segment_id TEXT NOT NULL`, `unread INTEGER NOT NULL DEFAULT 0`, `consecutive_failures INTEGER NOT NULL DEFAULT 0`, `state_seq INTEGER NOT NULL`, `last_wake_at REAL`, `created_at REAL NOT NULL`, `updated_at REAL NOT NULL`.
2. **`assistant_projects` (Path-Bound Authorization from V1)**:
   `(assistant_id TEXT NOT NULL, project_id TEXT NOT NULL, canonical_path_fingerprint TEXT NOT NULL, auth_state TEXT NOT NULL DEFAULT 'valid', watch_git_mode TEXT NOT NULL DEFAULT 'off', watch_doc_globs_json TEXT NOT NULL DEFAULT '[]', PRIMARY KEY (assistant_id, project_id))`.
   - Stores `SHA-256(canonicalize(project.path))` in **V1**. Every `update_project`, `DecideAssistantPlan`, `task_create`, and `project_inspect` re-verifies the live canonical fingerprint; path rebinding immediately flips `auth_state = 'invalidated_path_changed'` and blocks dispatch/inspection until explicitly re-authorized.
3. **`assistant_managed_tasks` (Normalized Single Source of Stewardship Truth)**:
   `(session_id TEXT PRIMARY KEY REFERENCES sessions(id) ON DELETE CASCADE, assistant_id TEXT NOT NULL REFERENCES assistants(id) ON DELETE CASCADE, project_id TEXT, canonical_path_fingerprint TEXT, plan_id TEXT, ordinal INTEGER NOT NULL DEFAULT 0, depends_on_session_id TEXT, title TEXT NOT NULL, goal_prompt TEXT NOT NULL, done_when TEXT NOT NULL, status TEXT NOT NULL, stewardship_mode TEXT NOT NULL, stewardship_epoch INTEGER NOT NULL DEFAULT 1, acceptance_round INTEGER NOT NULL DEFAULT 0, max_acceptance_rounds INTEGER NOT NULL DEFAULT 2, attribution_state TEXT NOT NULL DEFAULT 'pending', concurrent_overlap INTEGER NOT NULL DEFAULT 0, last_verdict TEXT, created_at REAL NOT NULL, updated_at REAL NOT NULL)`.
   - Indexed by `(assistant_id, updated_at DESC, session_id DESC)` for keyset pagination and by `(canonical_path_fingerprint, status)` for host-wide same-project write serialization.
   - `Session` wire projections derive `assistant_id`, `stewardship_mode`, and `acceptance_round` via `LEFT JOIN assistant_managed_tasks` — zero duplicated columns to drift out of sync.
4. **`assistant_decisions`**:
   `(id TEXT PRIMARY KEY, assistant_id TEXT NOT NULL, kind TEXT NOT NULL, status TEXT NOT NULL, payload_json TEXT NOT NULL, resolution_json TEXT, created_at REAL NOT NULL, resolved_at REAL)`.
5. **`assistant_inbox` (V2+)**:
   `(id TEXT PRIMARY KEY, assistant_id TEXT NOT NULL, dedup_key TEXT, trigger_tier TEXT NOT NULL, source_kind TEXT NOT NULL, payload_json TEXT NOT NULL, coalesced_count INTEGER NOT NULL DEFAULT 1, created_at REAL NOT NULL, updated_at REAL NOT NULL, consumed_by_turn_id TEXT)`.
6. **`assistant_segments` & `assistant_events`**:
   `assistant_segments(id PRIMARY KEY, assistant_id, segment_index, status, handoff_json, opened_at, closed_at)` and `assistant_events(seq INTEGER PRIMARY KEY AUTOINCREMENT, assistant_id, segment_id, turn_id, at, kind, payload_json, blob_hash)` indexed by `(assistant_id, seq DESC)`.
7. **`assistant_wake_ledger` (V2+ Rolling Cost Budgets)** & **`assistant_watch_cursors` (V3)**:
   `assistant_wake_ledger(turn_id PRIMARY KEY, assistant_id, origin_tier, spawned_tasks, input_tokens, output_tokens, at)` indexed by `(assistant_id, at)` for rolling-window budget enforcement; `assistant_watch_cursors(assistant_id, project_id, cursor_kind, cursor_key, digest_or_oid, updated_at, PRIMARY KEY (assistant_id, project_id, cursor_kind, cursor_key))`.
8. **`scheduled_tasks` & Safe Submission Provenance Migration**:
   - `scheduled_tasks` adds `owner_assistant_id TEXT NULL REFERENCES assistants(id) ON DELETE CASCADE`.
   - `requests` and `message_queue` add `origin_kind TEXT NOT NULL DEFAULT 'legacy_unknown'` and `origin_actor_id TEXT NULL` (§5.1):
     - **Never default historical rows to `'human_interactive'`**: Because SQLite `ALTER TABLE ... ADD COLUMN ... DEFAULT` evaluates the default literal for all pre-existing rows, defaulting to `'human_interactive'` would misclassify historical `ScheduledTask` and cross-session turns as human-authored.
     - **Migration Backfill**: Inside the schema migration transaction, rows matching `inter_session_turns.request_id` backfill to `origin_kind = 'peer_session'`, and rows matching `scheduled_runs.request_id` backfill to `origin_kind = 'scheduled_run'` (`origin_actor_id = scheduled_runs.task_id`). Remaining unverified pre-migration rows retain `'legacy_unknown'`.
     - **Explicit Post-Migration Writes**: All new inserts in `store.rs` and `message_queue.rs` bind an explicit non-legacy `SubmissionOrigin` value (`human_interactive | assistant_steward | scheduled_run | peer_session`).

#### Guaranteed Cross-Table Atomic Transactions

Because all tables share `state.sqlite`:
- **One-Shot Timer Claim (`schedule_store.rs` `claim_due_scheduled_tasks`)**: Advancing/completing a due `scheduled_tasks` row with `owner_assistant_id = Some(id)` and inserting its `DueTimer` wake into `assistant_inbox` commit in **one `BEGIN IMMEDIATE` transaction** — eliminating the crash window where a one-shot Follow-up could be marked `Completed` without landing in the inbox.
- **Plan Approval (`DecideAssistantPlan`)**: Marking `assistant_decisions.status = 'approved'`, creating the initial `sessions` + `assistant_managed_tasks` rows, and recording `DecisionResolved` in `assistant_events` commit atomically.

---

## 4. Sleep-Wake Control Loop, HTTP Model Clients, & Context Lifecycle

### 4.1 Event-Driven Sleep-Wake State Machine

An Assistant consumes **zero tokens and zero child processes while `ArmedIdle`**:

```text
                ┌──────────── User Pause / BudgetExceeded ────────┐
                ▼                                                 │
          ┌───────────┐                                     ┌─────┴─────┐
          │  Paused   │◀─────── Manual Resume ──────────────│ ArmedIdle │◀──────┐
          └───────────┘    (resets budget_epoch_at)         └─────┬─────┘       │
                                                                  │             │
                  V1: User Message / Plan Decision                │             │
                  V2+: + Task Settled / Approval / Due Timer      │             │
                  V3+: + Coalesced Git / Watched Doc Trigger      ▼             │
          ┌───────────┐                                     ┌───────────┐       │
          │LeaseError │◀── 401/403 or Bad V2 Lease ─────────│  Waking   │───────┘
          └───────────┘    (V1 offline -> AwaitingCreds)    └─────┬─────┘  post_to_user /
                                                                  │        finish_silent
                                     propose_task_plan or Worker  │
                                     Approval / Rework Escalation ▼
                                                          ┌───────────────┐
                                                          │WaitingDecision│
                                                          └───────────────┘
```

- **Per-Wake Execution Bounds**: Each wake turn runs at most `MAX_CONTROL_STEPS = 12` Brain tool calls under a `180 s` turn deadline.
- **Direct HTTP Streaming Clients (`assistant/http_llm.rs`)**:
  - Uses `reqwest` / `rustls` directly against `AnthropicMessages` (`/v1/messages`, placing `cache_control: {"type": "ephemeral"}` breakpoints on static tool schemas + `INSTRUCTIONS.md` + `MEMORY.md`), `OpenaiResponses` (`/v1/responses`), and `OpenaiChat` (`/v1/chat/completions`) with deterministic prefix ordering for automatic prefix caching.
  - V1 ships `AnthropicMessages` and `OpenaiResponses` first (matching Claude and Codex Provider ecosystems), adding `OpenaiChat` behind the same `HttpControlModel` trait.

### 4.2 Context Management: V1 Simplicity vs. V3 Adaptive Extensions

- **V1–V2 Baseline**: Keeps a single durable transcript per Assistant with bounded tool-result summaries (`<= 4 KiB` per `ControlTool` digest), explicit `/compact` user-triggered summarization into a new `assistant_segments` record, and direct Brain read/write access to `MEMORY.md` (`<= 32 KiB`) and `notes/*.md`.
- **V2 Silent-Wake Folding**: Background wakes ending in `finish_silent` persist only a compact `SilentWakeDigest` (~100 tokens) into active prompt context rather than carrying raw intermediate inspection outputs across future wakes.
- **V3 Telemetry-Driven Extensions (Directional)**: Automatic segment rotation thresholds (e.g., rotating around ~40–50% context capacity with SQLite-verified `in_flight_managed_tasks` handoff), dual `interactive_model` / `patrol_model` escalation routing, and periodic background `MEMORY.md` deduplication (`Dreaming`) are intentionally deferred to V3 so thresholds and prompts are tuned against real V1/V2 session length and cache-hit telemetry.

---

## 5. Trusted Provenance, Stewardship Lease, & Project Write Coordination

### 5.1 Server-Trusted `SubmissionOrigin` & Dual-Path Atomic Human Takeover

In Continue's server architecture, user messages enter a `Session` through **two distinct SQLite transactions**, and non-human subsystems also submit turns through `Send` / `SendQueued`:
1. Idle sessions admit directly via `Store::admit_send` (`crates/continue-server/src/store.rs`);
2. Busy sessions enqueue into `message_queue` via `Store::enqueue_and_promote_checked` (`crates/continue-server/src/message_queue.rs`);
3. `scheduler.rs` (`ScheduledTask` runs) and `peer_sessions.rs` (`deliver_peer_session_message`) also dispatch via `Send` / `SendQueued`;
4. `peer_sessions::sync_session_at_grants` (`crates/continue-server/src/peer_sessions.rs`) scans `EventKind::User` and `EventKind::QueuedMessageSent` events to mint confirmed cross-session `@` access grants (`peer_session_grants`), skipping only `inter_session_turns`.

Relying on client-chosen `request_id` prefixes (such as `asst:`) or triggering takeover only inside `store.rs` would create both race windows (while a human prompt sits in `message_queue`) and privilege bugs (Assistant prompts minting `peer_session_grants`, or scheduled/peer messages falsely triggering `HumanTakeover`).

Continue enforces an internal, server-minted **`SubmissionOrigin`** (never deserialized from untrusted wire fields):

```rust
pub(crate) enum SubmissionOrigin {
    /// Authenticated desktop/client user submitting via UI Composer or queue controls.
    HumanInteractive,
    /// Assistant Brain dispatching `task_create` or `task_steer`.
    AssistantSteward { assistant_id: String, expected_epoch: u64 },
    /// Host scheduler executing a `ScheduledTask` run.
    ScheduledRun { task_id: String, run_id: String },
    /// Cross-session delivery from `peer_sessions.rs`.
    PeerSession { caller_host_id: String, caller_session_id: String },
}
```

This single provenance primitive governs three hard invariants:

1. **Immediate Human Takeover on Both Direct Admission AND Queue Enqueue**:
   - Inside **both** `store.rs` direct `Send` transaction **and** `message_queue.rs` `enqueue_and_promote_checked` (plus `dispatch_queued_message`): if and only if `origin == SubmissionOrigin::HumanInteractive` and the target `session_id` has an `assistant_managed_tasks` row in `stewardship_mode = 'assistant_managed'`, the **same `BEGIN IMMEDIATE` transaction** flips `stewardship_mode = 'human_takeover'`, increments `stewardship_epoch`, and enqueues an ambient `TaskTakenOverByHuman` notice for the Assistant.
   - `ScheduledRun` and `PeerSession` origins **never** flip `stewardship_mode`.
2. **Commit-Time Stewardship Fencing on Every Assistant Action**:
   - Whenever an Assistant executes `task_steer`, `task_settle`, or post-settlement `close_agent_session`, the mutation transaction re-verifies:
     - `stewardship_mode == 'assistant_managed' AND stewardship_epoch == expected_epoch`, **and**
     - `NOT EXISTS (SELECT 1 FROM message_queue WHERE session_id = ?1 AND origin_kind = 'human_interactive' AND status IN ('pending', 'forwarded'))`.
   - The instant a human message is admitted or queued, any racing in-flight Assistant intervention aborts cleanly with `StewardshipLostToHuman` before mutating the Worker session or its queue.
3. **Zero Privilege Escalation in `peer_sessions::sync_session_at_grants` (Including Historical Rows)**:
   - Already-confirmed `peer_session_grants` rows created prior to migration remain valid.
   - When `sync_session_at_grants` (`peer_sessions.rs`) scans any event above `peer_session_grant_cursors.last_seq`, it resolves `origin_kind` from `requests` (for `EventKind::User`) or `message_queue` (for `EventKind::QueuedMessageSent`) by `request_id` and mints new `peer_session_grants` **if and only if `origin_kind == 'human_interactive'`**.
   - Turns with `origin_kind IN ('legacy_unknown', 'assistant_steward', 'scheduled_run', 'peer_session')` — or historical events lacking an explicit `'human_interactive'` record — are skipped fail-closed and **never** mint new cross-session `@` grants.

### 5.2 Host-Wide Same-Project Write Coordination & Change-Attribution Honesty

#### Bidirectional Same-Project Concurrency Contract (Human-First Priority)

Continue's existing session admission (`Store::admit_send` in `crates/continue-server/src/store.rs`) checks activity per `session_id` and intentionally allows users to run concurrent sessions in the same `Project`. Assistant coordination preserves this freedom — **human actions and standalone user schedules are never blocked by an Assistant**, while Assistant-managed background tasks strictly avoid colliding with active work and downgrade attribution honesty whenever overlap occurs:

| Execution Ordering on Same `canonical_path_fingerprint` | Deterministic Host Behavior | Resulting `ChangeAttributionState` on Managed Task |
| --- | --- | --- |
| **Human `Session` active → Assistant dispatches later** | Assistant task waits in `ManagedTaskStatus::Queued`; auto-promotes once all active sessions on that path settle | `IsolatedRoot` (once dispatched in clean window) |
| **Assistant A active → Assistant B (or later plan item) dispatches** | Strict host-wide FIFO queue (`ManagedTaskStatus::Queued`); at most **1** active `AssistantManaged` task per canonical path across all Assistants | `IsolatedRoot` |
| **Standalone `ScheduledTask` active → Assistant dispatches later** | Assistant task waits in `ManagedTaskStatus::Queued` until the scheduled run settles | `IsolatedRoot` |
| **Assistant active → Human starts/sends turn in same Project** | **Human turn admits immediately without blocking.** Inside the same `Store::admit_send` transaction, all currently active (`Running \| WaitingApproval \| Reviewing`) `assistant_managed_tasks` on that canonical path flip `concurrent_overlap = 1` and `attribution_state = 'shared_or_incomplete'`; further queued Assistant tasks hold until the human turn settles | `SharedOrIncomplete` (forbids V3 `change_summary`-only auto-acceptance) |
| **Assistant active → Standalone `ScheduledTask` (`owner_assistant_id IS NULL`) triggers** | **Standalone schedule executes on time per its own `ScheduleOverlapPolicy`.** Its admission transaction atomically marks overlapping active `assistant_managed_tasks` on that canonical path as `concurrent_overlap = 1` / `attribution_state = 'shared_or_incomplete'` and holds further queued Assistant tasks until the scheduled run settles | `SharedOrIncomplete` (forbids V3 `change_summary`-only auto-acceptance) |

*(Note: Assistant-owned timers `owner_assistant_id = Some(id)` only enqueue `DueTimer` into `assistant_inbox` and never spawn raw `Session`s directly, so any resulting dispatch enters the Assistant queue above.)* Tasks in distinct `Project` paths or isolated `WorkspaceKind::General` (`project_id: None`) directories run concurrently (up to `MAX_CONCURRENT_MANAGED_TASKS = 4` per Assistant).

#### Change-Attribution Confidence (`runtime.rs` Rooted Snapshots vs. External Worktrees)

As documented in `crates/continue-server/src/runtime.rs` and `task_changes.rs`, Continue's pre-turn baseline snapshots and `change_summary` diffs are **always rooted at `project.path` and attributed temporally**:
- If an external process, terminal command, or human takeover turn modifies files under `project.path` between task start and completion, `change_summary` includes those shared-directory edits (`concurrent_overlap > 0`).
- Conversely, if a Worker CLI creates and `cd`s into a linked Git worktree **outside `project.path`** (e.g., `<workspace>/.worktrees/<repo>/<branch>`), `agents::resume_directory` tracks `agent_cwd`, while `project.path`-rooted `change_summary` reports zero changed files.

Therefore, `assistant_managed_tasks` records an explicit **`ChangeAttributionState`**:
- `IsolatedRoot`: Baseline snapshot succeeded (`unavailable.is_none() && !truncated`), zero overlapping turns ran on the canonical project path during the task's lifetime, and resolved `agent_cwd` remained inside `project.path`.
- `ExternalWorkdir`: Resolved `agent_cwd` moved outside `project.path` (for example into an external linked Git worktree).
- `SharedOrIncomplete`: Overlapping session/human turns ran on the same project path, or snapshot capture timed out / was unavailable.

**Hard Verification Contract**:
- Both UI cards and Brain `task_inspect` outputs surface `attribution_state` alongside diff counters.
- In V3 autonomous acceptance (`task_settle(Accepted)`), **an Assistant is forbidden from auto-accepting a task based solely on `change_summary`**. When `attribution_state` is `ExternalWorkdir` or `SharedOrIncomplete`, `task_settle(Accepted)` requires explicit Worker verification evidence (e.g., test/command exit output or read-only `git_review` against an authorized worktree) or escalates to `WaitingDecision` for human confirmation.

### 5.3 Closed Control-Plane Tool Surface

The Assistant Brain exposes a closed, Rust-enforced toolset (progressively enabled by phase):

| Phase | Tool Name | Capability & Deterministic Rust Guardrails |
| --- | --- | --- |
| **V1** | `memory_read` / `memory_update` | Read `INSTRUCTIONS.md`, `MEMORY.md`, `notes/*`; write/patch confined to `MEMORY.md` (`<= 32 KiB`) and `notes/*.md` with SHA-256 optimistic concurrency (`INSTRUCTIONS.md` is read-only to the Brain) |
| **V1** | `project_inspect` | Read-only inspection of authorized, fingerprint-valid `Project`s (`git_status`, `git_log`, bounded `read_file`, `search`), strictly filtered through `is_protected_internal_path` |
| **V1** | `task_inspect` | Read status, `SessionOverview`, latest `SessionTurnDetail`, pending approval metadata, `ChangeAttributionState`, and paginated `ChangeSummary` of authorized `Session`s on this `Environment` |
| **V1** | `propose_task_plan` | Emit a structured `TaskPlanProposal` (1..8 `ProposedTaskItem`s) into `assistant_decisions` and transition to `WaitingDecision` |
| **V1** | `post_to_user` | Publish a user-facing Markdown response/summary (with optional inline `ManagedTaskRecord` references) |
| **V2** | `schedule_followup` / `cancel_followup` | Manage host-scheduled `Once`, `Interval`, or `Cron` wake timers (`owner_assistant_id = Some(id)`, max `16` active timers, min `60 s` interval) inside `state.sqlite` |
| **V2** | `finish_silent` | Conclude a background event/timer wake without posting a chat bubble, recording a `SilentWakeDigest` |
| **V3** | `task_create` | Allowed **only** when `autonomy_mode == AutoDispatch` and rolling task budget permits; creates/queues a standard Worker `Session` under host-wide project write coordination |
| **V3** | `task_steer` / `task_settle` | Send up to `max_acceptance_rounds = 2` rework prompts (fenced by `stewardship_epoch` and absence of queued human prompts) or mark `Accepted` / `Escalated` subject to `ChangeAttributionState` rules |

---

## 6. Rolling Cost Circuit Breakers & Unified Scheduler / Perception (V2–V3)

### 6.1 Multi-Wake Rolling Window Budgets (V2+)

Per-turn limits (`MAX_CONTROL_STEPS = 12`, `max_acceptance_rounds = 2`, `max_consecutive_failures = 5`) do not stop a **succeeding runaway loop** (`spawn task -> task succeeds -> wakes Assistant -> spawns next task -> ...`).

Every Assistant enforces a durable **`AssistantBudgetPolicy`** evaluated against `assistant_wake_ledger` rows since `max(now - window, budget_epoch_at)`:
- `max_autonomous_wakes_per_hour: u32` (default `20`, counting all non-`HumanInteractive` wakes);
- `max_autonomous_tasks_per_day: u32` (default `12` Worker sessions created without an explicit user `DecideAssistantPlan` or `SendAssistantMessage` since `budget_epoch_at`);
- `max_control_tokens_per_day: Option<u64>` (optional token ceiling across background HTTP control turns).

When a background wake or `task_create` would exceed any rolling budget, the server transitions the Assistant to `AssistantStatus::Paused` with `pause_reason = "已达后台自动运行预算上限，等待人工确认恢复"`, emits a single summary notice, and halts autonomous wakes until the user explicitly resumes (`SetAssistantPaused { paused: false }`, which advances `budget_epoch_at = now`).

### 6.2 Event Inbox, Single-Use Approval Escalation, & Unified Scheduler

- **Atomic Scheduler Dispatch (`V2`)**: When `claim_due_scheduled_tasks` (`schedule_store.rs`) claims a due schedule with `owner_assistant_id = Some(id)`, it writes the `DueTimer` item into `assistant_inbox` inside the same `state.sqlite` transaction and notifies the Assistant actor handle. `ListScheduledTasks` excludes `owner_assistant_id IS NOT NULL` by default unless `include_assistant_schedules: true` is passed.
- **Single-Use Approval Pass-Through (`V2`)**: Native Worker `EventKind::Approval` and `EventKind::Question` requests are **never** auto-approved by the Assistant. They enqueue `ManagedTaskWaitingApproval` into `assistant_inbox`, surfacing an `EscalatedApprovalCard` in the Assistant Decision Dock whose action dispatches standard single-use `Request::Approve { session_id, request_id, allow }` / `AnswerQuestion` directly to the Worker `session_id`.
- **Scoped Git & Document Watchers (`V3`)**: Polls `.git/HEAD` & tracked ref OIDs (`15 s` lightweight `stat`) and declared relative doc globs (`30 s` burst coalescing by `dedup_key`, `<= 1 MiB` cap, `.gitignore` + `is_protected_internal_path` filtering), supporting `Ambient` (inbox piggyback) vs. `Trigger` (coalesced wake) modes.

---

## 7. Protocol v1 Wire Schema (`crates/continue-protocol/src/assistant.rs`)

All RPC responses enforce strict frame bounds well below `continue-protocol::MAX_FRAME` (`2 MiB`, `crates/continue-protocol/src/lib.rs`):
- `ManagedTaskRecord` carries **lightweight scalar diff statistics** (`changed_files`, `added_lines`, `removed_lines`, `attribution_state`) rather than embedding `ChangeSummary` file arrays; full per-file diffs load on demand via existing paginated `Request::ChangeSummary { project_id, session_id: Some(id), offset, ... }`.
- `Response::AssistantDetail` returns only `summary`, `config`, `pending_decisions` (capped at `16`), and **active** non-terminal tasks (`Queued | Running | WaitingApproval | Reviewing`, capped at `32`). Historical managed tasks load via keyset-paginated `Request::ListAssistantTasks`.

### 7.1 Additive Capability Flags & Existing Type Extensions

```rust
// crates/continue-protocol/src/schedule.rs
pub enum WorkspaceKind {
    Project,
    General,
    Schedule,
    /// Host-managed Assistant memory directory (`~/.latte/continue/workspaces/assistants/<id>`).
    Assistant,
}

// Additive optional projections on `Session` (`crates/continue-protocol/src/lib.rs`),
// populated via `LEFT JOIN assistant_managed_tasks`:
//   pub assistant_id: Option<String>,
//   pub stewardship_mode: Option<StewardshipMode>,
//   pub acceptance_round: Option<u32>,

// Additive capability negotiation:
//   Request::Hello { ..., #[serde(default)] assistant_events: Option<bool> }
//   Response::Hello { ..., #[serde(default)] assistant_agents: bool }
//   Request::SyncSessionStates { ..., #[serde(default)] subscribe_assistants: Option<bool> }
//   Request::ListScheduledTasks { ..., #[serde(default)] include_assistant_schedules: bool }
```

### 7.2 Core Assistant Domain, Pagination, & Event Types

```rust
//! Wire types for host-resident Assistant Agents.
use crate::{
    Effort, ProviderProtocol, ProviderSnapshot, ScheduleSpec, TurnProvider, UserQuestion,
};
use serde::{Deserialize, Serialize};
use serde_json::Value;
use ts_rs::TS;

#[derive(Debug, Clone, Copy, Default, PartialEq, Eq, Serialize, Deserialize, TS)]
#[serde(rename_all = "snake_case")]
pub enum AssistantAutonomyMode {
    /// V1 default: drafts a `TaskPlan` decision card for user approval before dispatching Workers.
    #[default]
    PlanConfirm,
    /// V3: dispatches sessions in authorized projects under rolling budgets and 2-round review caps.
    AutoDispatch,
    /// Read-only inspection, memory curation, and reporting; cannot create or steer write sessions.
    ObserveOnly,
}

#[derive(Debug, Clone, Copy, Default, PartialEq, Eq, Serialize, Deserialize, TS)]
#[serde(rename_all = "snake_case")]
pub enum AssistantStatus {
    #[default]
    ArmedIdle,
    Waking,
    WaitingDecision,
    /// V1 `Unprovisioned` Assistant awaiting Desktop reconnection to supply transient Provider snapshots.
    AwaitingCredentials,
    Paused,
    LeaseError,
}

#[derive(Debug, Clone, Copy, Default, PartialEq, Eq, Serialize, Deserialize, TS)]
#[serde(rename_all = "snake_case")]
pub enum AssistantLeaseState {
    /// V1 default: uses Desktop-attached forward snapshots verified against local `assistant_grants`; no host lease file.
    #[default]
    Unprovisioned,
    /// V2+: `0600` host `lease.json` active for unattended offline execution.
    Active,
    /// Explicitly revoked by user; blocks background Provider auto-refresh until re-granted.
    Revoked,
    /// Rejected by upstream Provider (`401`/`403`) or corrupted on disk; fails closed.
    AuthFailed,
}

#[derive(Debug, Clone, Copy, Default, PartialEq, Eq, Serialize, Deserialize, TS)]
#[serde(rename_all = "snake_case")]
pub enum AssistantWorkerCredentialMode {
    #[default]
    Cli,
    SharedProvider,
}

#[derive(Debug, Clone, Copy, Default, PartialEq, Eq, Serialize, Deserialize, TS)]
#[serde(rename_all = "snake_case")]
pub enum AssistantWatchMode {
    #[default]
    Off,
    Ambient,
    Trigger,
}

#[derive(Debug, Clone, Copy, Default, PartialEq, Eq, Serialize, Deserialize, TS)]
#[serde(rename_all = "snake_case")]
pub enum ProjectAuthorizationState {
    #[default]
    Valid,
    /// `project.path` changed after authorization; blocks inspection/dispatch until re-approved.
    InvalidatedPathChanged,
    MissingOnDisk,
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

#[derive(Debug, Clone, Copy, Default, PartialEq, Eq, Serialize, Deserialize, TS)]
#[serde(rename_all = "snake_case")]
pub enum ChangeAttributionState {
    #[default]
    Pending,
    /// Clean project-rooted baseline with zero concurrent turns and `agent_cwd` inside `project.path`.
    IsolatedRoot,
    /// Worker moved `agent_cwd` outside `project.path` (e.g. external linked Git worktree).
    ExternalWorkdir,
    /// Concurrent turns overlapped on `project.path` or snapshot baseline was unavailable/truncated.
    SharedOrIncomplete,
}

#[derive(Debug, Clone, Serialize, Deserialize, TS)]
pub struct AssistantBudgetPolicy {
    pub max_autonomous_wakes_per_hour: u32,
    pub max_autonomous_tasks_per_day: u32,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    #[ts(optional)]
    #[ts(type = "number")]
    pub max_control_tokens_per_day: Option<u64>,
}

#[derive(Debug, Clone, Serialize, Deserialize, TS)]
pub struct QuietHoursConfig {
    pub enabled: bool,
    pub start_local: String,
    pub end_local: String,
    pub timezone: String,
}

#[derive(Debug, Clone, Serialize, Deserialize, TS)]
pub struct AssistantProjectScope {
    pub project_id: String,
    #[serde(default)]
    pub auth_state: ProjectAuthorizationState,
    #[serde(default)]
    pub watch_git: AssistantWatchMode,
    #[serde(default)]
    pub watch_doc_globs: Vec<String>,
}

#[derive(Debug, Clone, Serialize, Deserialize, TS)]
pub struct AssistantConfigInput {
    pub name: String,
    pub authorized_projects: Vec<AssistantProjectScope>,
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
    pub budget_policy: AssistantBudgetPolicy,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    #[ts(optional)]
    pub patrol_schedule: Option<ScheduleSpec>,
    pub timezone: String,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    #[ts(optional)]
    pub quiet_hours: Option<QuietHoursConfig>,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    #[ts(optional)]
    pub instructions_markdown: Option<String>,
}

/// Native-only V2 lease payload attached by Tauri / `continue-client`; never returned to WebView.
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

#[derive(Debug, Clone, Serialize, Deserialize, TS)]
pub struct AssistantSummary {
    pub id: String,
    pub name: String,
    pub status: AssistantStatus,
    pub lease_state: AssistantLeaseState,
    #[ts(type = "number")]
    pub lease_epoch: u64,
    pub autonomy_mode: AssistantAutonomyMode,
    pub provider_id: String,
    pub provider_name: String,
    pub interactive_model: String,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    #[ts(optional)]
    pub patrol_model: Option<String>,
    pub authorized_project_ids: Vec<String>,
    pub invalidated_project_ids: Vec<String>,
    pub running_task_count: u32,
    pub queued_task_count: u32,
    pub waiting_decision_count: u32,
    pub unread: bool,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    #[ts(optional)]
    pub pause_reason: Option<String>,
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
pub struct ApprovedPlanTaskLaunch {
    pub item_id: String,
    /// Pre-allocated UUIDv4 bound in Desktop `session_grants` before dispatch when `SharedProvider` is used.
    pub session_id: String,
}

/// Bounded summary record (`< 1.5 KiB`); full file diffs load via `Request::ChangeSummary`.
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
    #[ts(type = "number")]
    pub stewardship_epoch: u64,
    pub acceptance_round: u32,
    pub max_acceptance_rounds: u32,
    pub attribution_state: ChangeAttributionState,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    #[ts(optional)]
    pub changed_files: Option<u32>,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    #[ts(optional)]
    pub added_lines: Option<u32>,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    #[ts(optional)]
    pub removed_lines: Option<u32>,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    #[ts(optional)]
    pub depends_on_session_id: Option<String>,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    #[ts(optional)]
    pub last_verdict: Option<String>,
    pub created_at: f64,
    pub updated_at: f64,
}

/// Keyset pagination cursor for `ListAssistantTasks` (`ORDER BY updated_at DESC, session_id DESC`).
#[derive(Debug, Clone, Serialize, Deserialize, TS)]
pub struct ManagedTaskCursor {
    pub updated_at: f64,
    pub session_id: String,
}

#[derive(Debug, Clone, Copy, Default, PartialEq, Eq, Serialize, Deserialize, TS)]
#[serde(rename_all = "snake_case")]
pub enum ManagedTaskFilter {
    #[default]
    All,
    Active,
    NeedsAttention,
    Settled,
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
        decision_id: String,
        title: String,
        items: Vec<ProposedTaskItem>,
    },
    EscalatedApproval {
        decision_id: String,
        session_id: String,
        task_title: String,
        request_id: String,
        tool: String,
        input: Value,
        assistant_diagnosis: String,
    },
    EscalatedQuestion {
        decision_id: String,
        session_id: String,
        task_title: String,
        request_id: String,
        questions: Vec<UserQuestion>,
        assistant_diagnosis: String,
    },
    ReworkLimitReached {
        decision_id: String,
        session_id: String,
        task_title: String,
        rounds_attempted: u32,
        attribution_state: ChangeAttributionState,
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

### 7.3 Bounded Request & Response Additions

```rust
// Additions to `Request` (`#[serde(tag = "method", rename_all = "snake_case")]`):
pub enum AssistantRequest {
    ListAssistants,
    GetAssistant {
        assistant_id: String,
        /// Optional Desktop-attached snapshots used on connect/open to resume `AwaitingCredentials` work in V1.
        #[serde(default, skip_serializing_if = "Option::is_none")]
        #[ts(optional)]
        control_provider: Option<Box<ProviderSnapshot>>,
        #[serde(default, skip_serializing_if = "Option::is_none")]
        #[ts(optional)]
        worker_provider: Option<TurnProvider>,
    },
    ListAssistantTasks {
        assistant_id: String,
        #[serde(default)]
        filter: ManagedTaskFilter,
        /// Clamped server-side (`default = 25`, `max = 100`) to guarantee `< 256 KiB` frames.
        #[serde(default, skip_serializing_if = "Option::is_none")]
        #[ts(optional)]
        limit: Option<u32>,
        #[serde(default, skip_serializing_if = "Option::is_none")]
        #[ts(optional)]
        before: Option<ManagedTaskCursor>,
    },
    CreateAssistant {
        input: AssistantConfigInput,
    },
    UpdateAssistant {
        assistant_id: String,
        input: AssistantConfigInput,
    },
    /// Explicit user action in V2+ to enable or re-enable unattended `0600` host execution.
    GrantAssistantLease {
        assistant_id: String,
        lease: AssistantLeasePayload,
    },
    /// Background Provider rotation sync; rejected if `lease_state == Revoked` or `lease_epoch` mismatches.
    RefreshAssistantLease {
        assistant_id: String,
        #[ts(type = "number")]
        expected_lease_epoch: u64,
        lease: AssistantLeasePayload,
    },
    RevokeAssistantLease {
        assistant_id: String,
    },
    ReauthorizeAssistantProject {
        assistant_id: String,
        project_id: String,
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
        #[serde(default, skip_serializing_if = "Option::is_none")]
        #[ts(optional)]
        control_provider: Option<Box<ProviderSnapshot>>,
    },
    DeleteAssistant {
        assistant_id: String,
    },
    SendAssistantMessage {
        assistant_id: String,
        request_id: String,
        text: String,
        /// Desktop-attached HTTP Brain snapshot verified against local `(host_id, assistant_id, provider_id)` grant.
        #[serde(default, skip_serializing_if = "Option::is_none")]
        #[ts(optional)]
        control_provider: Option<Box<ProviderSnapshot>>,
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
        /// Clamped server-side (`default = 24`, `max = 64`).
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
        decision_id: String,
        approved: bool,
        /// Approved plan items paired with client-allocated `session_id`s registered in local `session_grants`.
        approved_launches: Vec<ApprovedPlanTaskLaunch>,
        /// Desktop-attached Brain snapshot for immediate post-decision summary/follow-up turns in V1.
        #[serde(default, skip_serializing_if = "Option::is_none")]
        #[ts(optional)]
        control_provider: Option<Box<ProviderSnapshot>>,
        /// Desktop-attached Worker launch config when `worker_credential_mode == SharedProvider` in V1.
        #[serde(default, skip_serializing_if = "Option::is_none")]
        #[ts(optional)]
        worker_provider: Option<TurnProvider>,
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
        #[serde(default, skip_serializing_if = "Option::is_none")]
        #[ts(optional)]
        control_provider: Option<Box<ProviderSnapshot>>,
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

// Bounded `Response` variants (`#[serde(tag = "kind", rename_all = "snake_case")]`):
// - `Assistants { assistants: Vec<AssistantSummary> }`
// - `AssistantDetail { summary: AssistantSummary,
//                      config: AssistantConfigInput,
//                      active_tasks: Vec<ManagedTaskRecord>,        // non-terminal only (<= 32)
//                      pending_decisions: Vec<AssistantDecisionItem>, // open only (<= 16)
//                      total_task_count: u32,
//                      memory_workspace_path: String }`
// - `AssistantTasks { tasks: Vec<ManagedTaskRecord>, next: Option<ManagedTaskCursor> }`
// - `AssistantEvents { summary: AssistantSummary, events: Vec<AssistantEvent>, has_more: bool }`
// - `AssistantMemoryFile { rel_path: String, content: String, sha256: String, read_only: bool }`
```

---

## 8. Workbench UX & Design System Contract (`apps/desktop`)

All UI surfaces compose strictly from `apps/desktop/src/ui/` primitives and `tokens.css`, obeying `DESIGN.md` concentric radii, four-tier control heights (`36 / 32 / 28 / 24 px`), and calm density rules:

1. **`L1` Left Sidebar (`Sidebar.tsx`)**:
   - Adds a collapsible **`助理`** section at the top of `.sidebar-navigation` (above `置顶` and `项目`) with a trailing `+` `IconButton`.
   - **Row Anatomy (`30 px`)**: Leading `Bot` icon (local) or remote-badged icon (SSH, matching `RemoteProjectIcon.tsx`), single-line `--font-ui` title, and one trailing `<StatusSignal />` resolved in strict priority order:
     `waiting` (`WaitingDecision` or `AwaitingCredentials`) > `failed` (`LeaseError` or invalidated project path) > `running` (`Waking`) > `background` (`>_` when `ArmedIdle` with `running_task_count > 0`) > `unknown` (SSH transport disconnected) > `unread` (`5.5 px` sky-blue dot) > visual silence (`ArmedIdle` idle).
   - **Project Tree Noise Control**: Mirrors `s.scheduled_task_id` filtering in `Sidebar.tsx` — `Session`s with `s.assistant_id` appear under their `Project` while `running`, `waiting`, `unknown`, `unread`, or currently selected, and fold once settled and read.
2. **Zero Modal-on-Modal Creation & Configuration**:
   - Clicking `+` in Sidebar opens an in-stage setup view inside `StageIsland`; **Settings → AI Capabilities → Assistants** (`设置 → AI 能力 → 助理`) renders a `<CardList>` + `<ItemRow>` list that drills down in-place (`52 px` breadcrumb header + form + `54 px` sticky footer).
   - Enforces immutable single-`Environment` binding after creation, filters `Provider` to HTTP API Providers, defaults Autonomy to **Plan Confirmation** (`计划先确认`), surfaces invalidated project paths with a 1-click `[重新授权路径]` action, and (in V2+) separates explicit `[开启离线值守租约]` / `[吊销离线凭证]` controls with same-UID SSH risk disclosure.
3. **`L2` Assistant Main Stage (`StageIsland`)**:
   - **`38 px` `Topbar`**: Assistant name, static `Environment · Status` badge, `[⟳ 巡检]` (V2+), `[⏸ 暂停 / ▶ 恢复]`, `⋯` menu, and Workspace toggle.
   - **Conversation Stream & Decision Dock**:
     - `ManagedTaskCard` (`V1`): `10 px` `<Card>` displaying `<StatusSignal />`, task title, `Agent · Project`, scalar `<DiffStat />` + attribution badge when `ExternalWorkdir` / `SharedOrIncomplete`, `[进入任务会话 ↗]`, and `[查看会话变更]`.
     - `TaskPlanCard` (`V1`, in `.approval-dock`): Checkable `<ChoiceIndicator>` stack inside `--color-well` with `[填入输入框微调]`, `[取消]`, and single `primary` `[批准并派发]`.
     - `SilentPatrolGroup`, `WakeProvenanceHeader`, and `EscalatedApprovalCard` ship in **V2** alongside `Event Inbox` and unattended triggers.
4. **`L2b` Right-Hand Assistant Workspace (`Workspace.tsx`)**:
   - **V1 Tabs**: **Managed Tasks** (`托管任务`, active list + infinite-scroll `ListAssistantTasks` history), **Changes** (`变更审查`, loading `Request::ChangeSummary` on demand for the selected managed `session_id`), and **Memory & Rules** (`记忆与指令`, Markdown preview/editor over `INSTRUCTIONS.md`, `MEMORY.md`, `notes/`).
   - **V2/V3 Tab**: **Perception & Timers** (`感知与定时`, live inbox, follow-up timers, rolling budget meters, and V3 watch cursors).
5. **Worker Session Stewardship Banner**:
   - Managed Worker `Session`s render a slim `32 px` banner under `Topbar` showing `AssistantManaged` vs. `HumanTakeover` with 1-click `[返回助理对话]` and `[暂停托管并接管 / 交回助理继续托管]`. Submitting any prompt directly in the Worker Composer atomically transitions to `HumanTakeover` at admission/enqueue time (§5.1).

---

## 9. Phased Roadmap (`V1` → `V2` → `V3`) & Verification Matrix

### 9.1 Re-Sliced Delivery Roadmap

| Phase | Scope & Primitives | Product & Engineering Validation Goal |
| --- | --- | --- |
| **V1: Human-Confirmed Task Steward** | • Single `Environment` (`local` / connected `SSH`), single `state.sqlite` tables<br>• `is_protected_internal_path` denylist (`files.rs` + Brain) & `canonical_path_fingerprint` project authorization<br>• HTTP Brain (`AnthropicMessages` + `OpenaiResponses`) using **Desktop-attached forward snapshots** verified against local `(host_id, assistant_id, provider_id)` `assistant_grants` (preserving `peer_router` / `session_grants` invariants untouched; zero host `lease.json`)<br>• `PlanConfirm` (`TaskPlanCard` → atomic `DecideAssistantPlan` with pre-granted Worker `session_id`s), `AdoptManagedSession`, human-first bidirectional project concurrency & `ChangeAttributionState` tainting<br>• Trusted `SubmissionOrigin` (`DEFAULT 'legacy_unknown'` + `scheduled_runs` / `inter_session_turns` migration backfill + fail-closed `peer_sessions` grant filter) & dual-path (`store.rs` + `message_queue.rs`) atomic `HumanTakeover`<br>• Paginated `ListAssistantTasks`, basic `INSTRUCTIONS.md` / `MEMORY.md`, and V1 Workbench UI | Verify that users can delegate multi-step goals to one Assistant, coordinate multiple Worker sessions without prompt-queue contention or shared-workdir collisions, and review summarized results |
| **V2: Unattended Always-On Continuity** | • Opt-in `0600` `lease.json` with same-UID disclosure & sticky `Revoked` tombstone (`lease_epoch`)<br>• `⌘Q` survival (`assistant:<id>` `CloseOwnedResources` exemption + `upgrade.rs` `preserve_scheduled` idle-exit veto decoupled from binary `PrepareUpgrade`)<br>• Durable `assistant_inbox`, `StateHub` Worker completion/failure/approval hooks, atomic `scheduler.rs` `owner_assistant_id` patrols & Follow-ups<br>• `EscalatedApprovalCard` single-use forwarding, `SilentPatrolGroup`, `WakeProvenanceHeader`, `OpenaiChat` HTTP adapter, and rolling-window wake/task cost budgets | Verify crash-safe, budget-bounded unattended execution across desktop `⌘Q` exits, daemon upgrades, and SSH disconnects |
| **V3: Autonomous Execution & Adaptive Context** | • `AutoDispatch` mode + 2-round autonomous review/rework (`task_steer` / `task_settle`) gated by `ChangeAttributionState`<br>• Scoped Git ref & watched-document glob triggers (`Perception & Timers` tab)<br>• Telemetry-calibrated extensions: dual `interactive_model` / `patrol_model` routing, automatic `SegmentHandoff` rotation thresholds, and background `MEMORY.md` consolidation (`Dreaming`) | Verify whether higher autonomy and proactive repository perception materially reduce human intervention without false-positive acceptances or runaway token spend |

### 9.2 Required Verification Gates per Phase

Every phase must pass `make ci` using deterministic localhost HTTP mock upstreams and the deterministic Agent CLI fixture (zero external network or paid API calls):

1. **Path & Credential Isolation (`V1` + `V2`)**:
   - Registering a parent directory containing `state_dir` / `~/.latte/continue` as a `Project` proves `files::list`, `files::read`, `sources`, and Brain `project_inspect` reject and hide `data/`, `config/`, and `lease.json`; rebinding `project.path` via `update_project` immediately invalidates `assistant_projects.auth_state` and blocks dispatch.
   - `V1`: Remote SSH Assistant executes initial Brain planning (`SendAssistantMessage`) and plan approval (`DecideAssistantPlan` with `SharedProvider`) via Desktop-attached snapshots verified against local `(host_id, assistant_id, provider_id)` grants without invoking `ResolveLaunchConfig` without a session, while keeping ungranted remote `ResolveLaunchConfig` probes rejected by `peer_router.rs` and `continue-config`. Dropping the Desktop connection transitions pending V1 Brain work cleanly to `AwaitingCredentials` and resumes upon reconnect.
   - `V2`: Revoking a lease (`RevokeAssistantLease`) proves subsequent `RefreshAssistantLease` calls fail closed and cannot re-create `lease.json` without `GrantAssistantLease`.
2. **Single-DB Atomicity, Migration Provenance, & Takeover Fencing (`V1` + `V2`)**:
   - Upgrading an existing pre-Assistant `state.sqlite` containing historical `scheduled_runs`, `inter_session_turns`, and unscanned `@`-mention events proves migration backfills `scheduled_run` and `peer_session` accurately, leaves remaining legacy rows as `legacy_unknown`, and never mints `peer_session_grants` from `legacy_unknown` or automated turns.
   - Busy Worker session: user submits `Request::SendQueued` (`message_queue.rs`) while an Assistant `task_steer` is in flight — proves `stewardship_mode` flips to `HumanTakeover` upon queue insertion, the racing `task_steer` aborts via `stewardship_epoch` / pending-human-queue check, `ScheduledTask` and `PeerSession` deliveries do **not** flip `stewardship_mode`, and `@` mentions inside Assistant-dispatched prompts never mint `peer_session_grants`.
   - `V2`: Fault-injection test proving `claim_due_scheduled_tasks` for a `ScheduleSpec::Once` Follow-up and `assistant_inbox` insertion commit or roll back atomically.
3. **Bidirectional Project Concurrency, Attribution Tainting, & Frame Bounds (`V1`)**:
   - Assistant A and Assistant B targeting the same canonical `project.path` serialize strictly (`Queued`), whereas starting a human turn or a standalone `ScheduledTask` while an Assistant task is active on that project admits immediately and atomically taints the active Assistant task's `attribution_state` to `SharedOrIncomplete` (while holding further queued Assistant tasks until idle); Worker `cd` into an external worktree marks `ChangeAttributionState::ExternalWorkdir`.
   - `AssistantDetail` and paginated `ListAssistantTasks` stay well below `MAX_FRAME` (`2 MiB`) with `500+` historical managed tasks.
4. **Desktop `⌘Q` Survival vs. Binary Upgrade (`V2` / `V3`)**:
   - Full lifecycle E2E with a local `ArmedIdle` Assistant having **zero `scheduled_tasks` and zero active Workers**: executing desktop `⌘Q` (`CloseOwnedResources` + `shutdown_if_idle()`) leaves `latte-continue-server` running so a subsequent incoming event/Git commit wakes the Assistant, whereas `PrepareUpgrade { preserve_scheduled: false }` succeeds cleanly when idle and rehydrates armed Assistants on startup.
