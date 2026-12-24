# Context Management & Pluggable Connector Architecture

> Status: Shipped architecture specification (alongside `docs/architecture.md`, `docs/remote.md`, and `docs/providers.md`).

## 1. Motivation & Design Goals

Continue supervises multiple native coding agents (Claude Code, Codex, Traex, OpenCode, and Cursor Agent) across local workspaces and remote SSH machines. In daily engineering workflows, the context an agent needs spans three sources with fundamentally different physical properties:

1. **Code Agent Session & Change History**: Prior debugging conclusions, executed commands and exit codes, exact per-turn modified paths (`turn_changes`), file co-change coupling, and ruled-out dead ends.
2. **External Knowledge & Collaboration Systems**: Internal R&D platforms (such as `merlin` training/evaluation jobs and `codebase` MRs/issues), Lark/Feishu workspaces (`lark` docs/wikis/bases, `group` chats), `email` threads, and third-party tools.
3. **Active Task State**: The current session's goal, explicit user constraints, plan breakdown, open loops, and pinned reference materials.

This design unifies heterogeneous sources into one orthogonal, unidirectional pipeline:

```text
Connector (out-of-tree ingestion & domain denoising)
  → Context (three-tier scoped storage, redaction & full-duplex SSH federation)
    → CLI + Skill (read-only `latte-context` CLI & built-in platform skill)
      → Code Agent (pull-on-demand consumption with lightweight URI pointers)
```

### 1.1 Core Principles & Non-Goals

- **Preserve the two-level mental model (no `Workspace` wrapper container)**: Keep `Global` and `Project` (bound to execution host + directory) unchanged. Cross-project and cross-host references are expressed as graph edges — ad-hoc `@host/project` mentions in a session or persistent `Linked Peers` — avoiding extra hierarchy tax on single-repo workflows.
- **Vendor-neutral core with out-of-tree pluggable connectors**: Continue's repository hardcodes zero `merlin`, `bytedcli`, or `lark-cli` logic. External connectors are defined, pre-provisioned, and updated independently under `~/.latte/continue/`.
- **Never rewrite native transcripts or bulk-stuff every turn**: Supervised CLIs manage their own context windows and prompt caches. Rather than injecting multi-kilobyte dynamic blocks into every prompt, Continue exposes a read-only local CLI paired with the built-in platform skill for progressive, paginated pull reads.
- **Disconnect autonomy & fault isolation**: Preserves `docs/remote.md` invariants — an unavailable local server never blocks remote SSH turns, and closing the desktop bridge leaves active remote turns running against host-resident context and staged snapshots.

---

## 2. System Architecture & Crate Ownership

![Context Management & Pluggable Connector Architecture](assets/context-management-architecture.png)

Responsibilities across workspace members:

- `continue-config`: Owns the App Provider and per-host/agent `AgentEnvironment` credential store (feeding secret values into context redaction).
- `continue-protocol`: Defines `ContextScopeKind`, `ConnectorSummary`, `ContextItemSummary` / `ContextItemDetail`, project watched-directory configs, Hub grant sync RPCs, `Hello` `duplex_context` negotiation, and read-only reverse `peer::Query` / `peer::QueryResult` frames.
- `continue-client`: Splits reader/writer loops for frame-multiplexed full-duplex RPC over a single SSH or local pipe and runs the Desktop Hub `peer_router` (enforcing Hub-side grant verification, concurrent `ContextPeers` fan-out, and `≤ 256 KiB` reverse-frame caps) while preserving forward-request timeout invalidation and no-auto-replay guarantees.
- `continue-server`: Owns `context_toml.rs` (bounded TOML parsing for `connector.toml` and `.latte/context.toml`, `.gitignore` + glob matching, `[[match_urls]]` extraction, and `<continue-context>` envelope escaping), `context_store.rs` (`context.db` and `global_context.db` WAL SQLite + FTS5), `context_docs.rs` (on-demand watched-doc reconciliation, retroactive eviction, and settled-turn / live TCB consolidation), `context_connectors.rs` (sandboxed `command / stdio / mcp` runtimes and Split-Flow auth), `context_service.rs`, `latte-context` CLI handlers, and adapter launch `ENV`/allowlist injection.
- `apps/desktop`: Presentation and user intent only — primary `ContextPage` workbench, Connectors subview, Composer `@` inline `ctx://` references with pre-send snapshot staging, lightweight right-pane `任务上下文` section, and validated Split-Flow connector auth dialogs.

---

## 3. Three-Tier Scope Hierarchy, Addressing, & Storage

### 3.1 Global / Project / Task Tiers

| Tier | Binding & Physical Location | Stored Content | Retrieval Strategy |
| --- | --- | --- | --- |
| **Global Tier**<br>*(Cross-project; physically host-scoped)* | Each execution host's Server state directory<br>`<state_dir>/global_context.db` (default `~/.latte/continue/data/global_context.db`). Logical cross-host access uses peer federation; there is no desktop-only physical singleton. | • Normalized slices from `merlin`, `lark`, `group`, `email`, etc.<br>• Cross-project personal engineering conventions and notes | **Bundled SQLite FTS5 lexical index** (CJK unigram/bigram + code-identifier tokenization; optional embedding-vector RRF fusion reserved as a future extension). |
| **Project Tier**<br>*(Environment-bound)* | Execution host `latte-continue-server`<br>`~/.latte/continue/context.db` | • **Watched internal doc directories** (`docs/`, `specs/`) indexed by heading & line range<br>• Settled Agent turn conclusions & `turn_changes` file paths | **Pure bundled SQLite FTS5 lexical index** (`project_doc` ranked above `session_turn`); zero external model dependencies on isolated Linux Devboxes. |
| **Task Tier**<br>*(Session-bound)* | Session state tables inside the execution host's `context.db` | • Active Task Control Block (goal, hard constraints, open loops, active files)<br>• Redacted snapshots staged from Global or peer hosts (`staged_context_snapshots`) | **Deterministic state projection + direct `uri` lookup**, bypassing probabilistic ranking. |

**Multi-Worktree Sharing vs. Isolation on One Host**: On each execution host, `git rev-parse --path-format=absolute --git-common-dir` derives a logical `repo_key`:
- **Settled Session History (Shared across sibling worktrees)**: Archived/completed session takeaways, `TaskSummaryCard`s, and file co-change statistics bind to `repo_key` for read-only inheritance so newly created feature worktrees never start with Day-Zero amnesia.
- **Watched Internal Docs & In-Flight State (Isolated per worktree branch view)**: Because sibling worktrees check out different branches (e.g., an unmerged RFC in a feature worktree must not pollute `main`), document chunk payloads deduplicate by `content_hash` across the host while `(project_id, rel_path -> content_hash)` manifests and `Task` state remain strictly isolated per `project_id`.

### 3.2 Universal Context URI (`ctx://`)

```text
# Host-resident project docs, sessions, changes, and tasks
ctx://<host_id>/<project_slug>/doc/<rel_path>[#<heading_slug>]
ctx://<host_id>/<project_slug>/session/<session_id>[#turn-<seq>]
ctx://<host_id>/<project_slug>/change/<request_id>
ctx://<host_id>/<project_slug>/task/<session_id>

# Global connector resources
ctx://global/<connector_id>/<resource_kind>/<external_id>[#<section_or_msg>]
# Examples:
# ctx://local/continue/doc/docs/providers.md#claude-1m
# ctx://global/merlin/job/j_88214
# ctx://global/lark-doc/docx/doxcnAbCdEf#h2-auth
# ctx://global/lark-group/chat/oc_12345/thread/omt_678
# ctx://global/lark-mail/thread/th_9981
```

### 3.3 Dedicated SQLite Schema (`context.db` & `global_context.db`)

To keep indexing and sync off the single-connection write lock of `state.sqlite` (`store.rs`), context tables live in dedicated WAL databases (`busy_timeout = 5000`, `0600` permissions) with bounded `≤ 256 KiB` redacted bodies (external blob offloading and vector tables are deferred future extensions):

- `context_items`: `uri PRIMARY KEY`, `scope_kind` (`global | repo | project | task`), `scope_id`, `connector_id`, `connector_name`, `kind` (`project_doc` boosted over `session_turn`), `title`, `breadcrumb`, `summary`, `body`, `sections_json`, `symbols_and_paths`, `related_uris_json`, `trust_tier`, `staleness_anchor`, `token_estimate`, `source_updated_at`, `ingested_at`, and origin provenance fields.
- `project_doc_manifests`: `(project_id, rel_path, mtime_ns, byte_len, content_hash, uri, PRIMARY KEY(project_id, rel_path))` paired with `project_context_settings.filter_digest` over active ignore/config files (`.latte/context.toml`, host override, worktree `.gitignore` chain, and `.git/info/exclude`) for millisecond `stat` short-circuiting, retroactive rule-change eviction, and branch-isolated worktree views.
- `context_fts`: FTS5 virtual table with column-weighted BM25 (`symbols_tokens` > `title_tokens` > `summary_tokens` > `body_tokens`; CJK + code-identifier tokenization).
- `task_context_state` & `staged_context_snapshots`: Keyed by concrete `session_id` (`project_id`, `goal`, `constraints_json`, `plan_items_json`, `open_loops_json`, `active_files_json`, `mounts_json`), paired with pre-staged and slice-keyed read-through `staged_context_snapshots` (storing a single `≤ 256 KiB` copy of `body`, reconstructing `<continue-context>` envelopes on read, staging cross-host attachments in byte-bounded `≤ 1 MiB` RPC batches, and failing explicitly on oversized payloads) for offline SSH disconnect resilience.
- `connector_prefs` & `connector_cursors` (execution-host `global_context.db`): Persist connector enablement, Split-Flow auth diagnostics, and incremental sync cursors. Back up and clear this database per host; copying only the desktop's local state does not back up remote global context.
- `project_links`, `inbound_peer_grants`, `hub_peer_grants`, & `hub_project_policies`: Store authorized peer edges and per-project global-connector policies across both the local Desktop Hub's execution host (`global_context.db`) and target hosts (`context.db`) so internal knowledge sources never bleed into isolated or open-source projects and shared Devboxes cannot self-assert unauthorized access. Persisted non-doc project items (`note`, `session_turn`) resolve ownership from their stored `scope_id` / `origin_project_id` rather than mutable display-name slugs so project renames and name collisions never misroute ACL checks. Because editing a project's directory (`store.rs` `UPDATE projects SET name=?1, path=?2 WHERE id=?3`) or re-adding a removed project directory preserves `project_id`, `UpdateProject`, `RemoveProject`, and `AddProject` enforce fail-closed grant revocation in `context.db` / `global_context.db` before mutating `state.sqlite`; global-connector policies latch `reauth_required` independently of pairwise peer grants so re-binding a peer link to a relocated project's new `path_fingerprint` remains stable before global connectors are re-authorized.

---

## 4. Out-of-Tree Pluggable Connector Engine

### 4.1 Directory Layout & Trust Boundary

Connectors and user subscriptions live outside the Continue binary and can be pre-populated by dotfiles or team setup scripts before launching the app:

```text
~/.latte/continue/
 ├─ connectors/
 │   ├─ merlin/connector.toml
 │   ├─ lark-doc/{connector.toml, normalize.py}
 │   ├─ lark-group/{connector.toml, bin/lark-group}
 │   └─ lark-mail/{connector.toml, mail_sync.mjs}
 └─ config/
     └─ connectors.toml          # enabled flags, parameter overrides & subscriptions
```

**Execution Trust Boundary**: Executable connector plugins load **exclusively from `~/.latte/continue/connectors/`** (verified free of symlink escapes and owned by the current user). Checked-out repositories (`<repo>/.latte/context.toml`) may declare pure data subscription keys only and **must never execute repository-supplied scripts or binaries**.

### 4.2 Three Runtime Tiers & `connector.toml`

1. **`runtime = "command"` (Zero-code declarative `argv` template)**: Wraps CLIs that already emit structured `--json` (`bytedcli`, `gh`, `codebase`). Substitutes variables into discrete `argv` slots without `sh -c` interpolation, preventing command injection.
2. **`runtime = "stdio"` (Stateless NDJSON subprocess)**: Supports arbitrary languages for heavy domain denoising (chat thread clustering, email quote stripping). Reads one JSON request line, writes one `ContextBatch` JSON line.
3. **`runtime = "mcp"` (Read-only ecosystem bridge)**: Connects to third-party or internal MCP servers, exposing only `resources/read` and explicitly read-only query tools while blocking mutating tools.

```toml
[connector]
id = "merlin"
name = "Merlin Jobs & Evaluations"
scope = "global"
runtime = "command"
capabilities = ["resolve", "search"]

[sandbox]
binary = "bytedcli"
allow_env = ["HOME", "PATH", "USER", "BYTEDCLI_NETWORK_PROFILE"]
fixed_env = { BYTEDCLI_NO_AUTO_UPGRADE = "1" }
timeout_ms = 15000
max_output_bytes = 2097152
max_concurrency = 2

[[match_urls]]
pattern = '^https://merlin\.[^/]+/.*/jobs/(?P<job_id>[A-Za-z0-9_-]+)'
target_uri = "ctx://global/merlin/job/{job_id}"

[commands.health]
argv = ["bytedcli", "--json", "auth", "status"]

[commands.resolve]
argv = ["bytedcli", "--json", "merlin", "job", "get", "--id", "{job_id}"]
```

### 4.3 Capabilities & Non-Blocking Split-Flow Auth

Every connector implements `health` plus any subset of `resolve`, `sync`, and `search`:

- `health`: Checks binary availability and auth status. On expired tokens or missing domain scopes (e.g., `lark-cli` `permission_violations` when `docs` is authorized but `mail` is not), plugins **must never block waiting for interactive terminal input**; they return `{ error_code: "auth_required" | "scope_missing", auth_action: { url, qrcode_hint, verify_step } }` for non-blocking Split-Flow authorization in the UI.
- `resolve(uri_or_url)`: Unfurls pasted URLs or explicit URIs into a summary card plus structured chunks.
- `sync(subscription, cursor, budget)`: Incremental cursor polling for active project subscriptions (lazy refresh on demand for inactive sources).
- `search(query, filters, budget)`: Federated remote search returning lightweight candidates without mirroring unbounded external corpora locally.

### 4.4 Domain Denoising Rules

- **`merlin`**: Indexes job/trial status, key `trial.yaml` hyperparameters/image diffs, Tracking metrics summary, and `trial diagnose` root causes; extracts only the first Fatal/Traceback window plus the last `80` stderr lines as error signatures, leaving multi-hundred-MB logs behind paginated sub-URIs.
- **`lark` (Docs / Wiki / Base)**: Short-circuits unchanged docs via remote `revision` / edit timestamp; splits along `H1 > H2 > H3` AST headings with `[Space > Doc > Section]` breadcrumbs while keeping tables and code fences intact; indexes Base schemas and view summaries rather than dumping raw tables.
- **`group` (Group Chats)**: Never indexes isolated single-line messages. Clusters by native `thread_id / root_id` or `15`-minute active conversation windows into `ChatEpisode`s, drops reactions/`+1` noise, and extracts embedded doc/Merlin/MR URLs into `related_uris` so chat conclusions surface alongside referenced artifacts.
- **`email` (Mail)**: Enforces `--as user` read-only commands (physically omitting send, reply, delete, or read-receipt operations), groups by `thread_id`, and strips HTML styling, legal footers, and nested `>` quoted history to retain chronological net-new prose and attachment metadata.
- **Headless Debugging**: `latte-continue-server connector list | doctor <id> | test <id> --resolve <url>` validates manifests, auth, denoising, and redaction from the terminal without launching the GUI.

---

## 5. Endogenous Project & Task Ingestion: Live Hooks, Async Consolidation, & Watched Docs

### 5.1 T0 Live Perception: `AgentAdapter` Stream + Lightweight Hooks

1. **Managed Sessions**: Consumes `Runtime`'s live `AgentAdapter` stream directly — mapping structured planning tool calls (`TodoWrite`, `update_plan`, `ExitPlanMode`) into live `task_context_state` progress while tracking touched files and failing commands.
2. **Lifecycle Hooks & Standalone Terminals**: Provides `latte-context hook <session-start | prompt | pre-tool | post-tool | pre-compact | stop>`:
   - For managed sessions: injects `PreCompact` hooks via temporary launch settings where supported (locking open loops, hard constraints, and pinned `ctx://` URIs right before context compaction) and deduplicates against Adapter events via `LATTE_SESSION_ID`.
   - For standalone `claude` / `codex` runs in external terminals or sidebar PTYs: routes live file/plan activity into the owning project's tracker (enabling parallel-edit conflict warnings across concurrent sessions).
3. **Fail-Open Latency Budget**: `latte-context hook` posts sub-kilobyte datagrams over the local Unix socket under a strict `20 ms` timeout, exiting `0` silently on any error so coding loops never stall.

### 5.2 T-1 Async Consolidation: Session History Collector

Upon main-session turn completion (`Action::Finished` with `Status::Completed`), a background task indexes the redacted user intent, final assistant conclusion, and `turn_changes` modified file paths into `context_fts` under the host's canonical `host_id` and shared worktree `repo_key` (side chats are excluded; `Archive`-time LLM `TaskSummaryCard` distillation and external `.claude` / `.codex` JSONL file tailing are reserved as future extensions).

### 5.3 Project Watched Document Directories

Projects can designate internal subdirectories (such as `docs/`, `specs/`, `adr/`, `skills/`) for automatic heading-level indexing and live change tracking so authoritative repo contracts outrank older chat discussions:

1. **Dual Configuration**:
   - **Git-shared declarative `.latte/context.toml`** (data-only, zero command execution):
     ```toml
     [project_docs]
     dirs = ["docs", "skills"]
     include = ["*.md", "*.mdx", "*.txt", "*.openapi.yaml", "*.proto"]
     exclude = ["docs/archive/**", "docs/drafts/**"]
     respect_gitignore = true
     ```
   - **Host-local project override**: Configurable in Continue's project settings inside `context.db` for external repositories where committing `.latte/context.toml` is undesirable.
2. **Rule-File `filter_digest` Tracking + On-Demand `stat` Reconciliation**: Performs millisecond `(rel_path, mtime_ns, byte_len)` plus `filter_digest` reconciliation over declared doc subdirectories, the project's root and nested `.gitignore` chain, `.git/info/exclude`, and `.latte/context.toml` on catalog open, `search`, `read`, and explicit refresh (avoiding full-tree Linux `inotify` handle exhaustion and keeping NFS/network mounts and out-of-band rule edits consistent; background OS `FSEvents` / `inotify` watchers remain an optional future optimization).
3. **Heading AST Slices & Dual Local/Cross-Host Resolution**: Splits Markdown along `H1 > H2 > H3` headings with `[rel_path > breadcrumb]` prefixes and exact line spans. Same-host `latte-context search` returns both the `ctx://` URI and `rel_path:start-end` line numbers; cross-host queries read slices transparently over the §6 duplex channel.
4. **`.gitignore` Semantics, Retroactive Eviction, & Resource Caps**:
   - **Deterministic `.gitignore` evaluation**: In Git repositories and linked worktrees (`respect_gitignore = true` by default), traversal evaluates worktree-scoped `.gitignore` files and `.git/info/exclude` from the worktree root down to each declared `dirs` subtree (deliberately ignoring the host user's global `~/.config/git/ignore` so indexed document sets remain reproducible across machines) before applying `include` and `exclude` globs (`exclude` always wins over `include`). Non-Git project directories skip `.gitignore` evaluation and apply `include`/`exclude` directly.
   - **Retroactive eviction on ignore/config changes**: Whenever `filter_digest` changes (for example, adding a rule to the repository root `.gitignore`, `.git/info/exclude`, or `.latte/context.toml` without modifying `docs/draft.md`'s own timestamp or size), reconciliation re-evaluates every already-indexed `rel_path` in `project_doc_manifests` for that `project_id` and transactionally deletes newly ignored or removed paths from `project_doc_manifests`, `context_items`, and `context_fts`. Direct reads (`latte-context read` and cross-host `ContextRead` for `ctx://<host>/<project>/doc/...`) require a live `project_doc_manifests` entry after `filter_digest` validation and never fall back to raw disk files or orphaned chunk blobs, ensuring newly ignored documents disappear simultaneously from both search results and direct `ctx://` reads.
   - **Hard denylist & bounds**: Regardless of configuration, traversal enforces canonical containment inside `project.path` (rejecting `..` traversal and skipping symlinks via `symlink_metadata`), unconditionally skips `.git`, `node_modules`, `target`, `dist`, and binary files (NUL-byte header check), and caps per-file size (`≤ 1 MiB`) and watched file count (`≤ 2,000` files/project).

---

## 6. Cross-Host & Cross-Project Federation (Single-Pipe Full-Duplex SSH)

### 6.1 Physical Topology & Frame-Multiplexed Duplex Upgrade

While the local machine can initiate SSH connections to Devboxes, Devboxes cannot dial back into a developer's laptop behind NAT/firewalls (and Continue opens zero public TCP listeners). The local Desktop Hub is the sole node holding simultaneous connections to `local` and all active SSH hosts.

`continue-client` uses split reader/writer loops and request IDs to multiplex forward RPCs and reverse peer queries over the existing `ssh -T <host> latte-continue-server connect` stream. Rather than relying on `ssh -R` socket forwarding (frequently blocked by bastion `sshd_config` rules and prone to stale `.sock` files) or spawning a second SSH process (triggering duplicate TouchID / YubiKey prompts), the shipped single `connect` stream provides **frame-multiplexed full-duplex RPC**:

1. **Capability Handshake**: `Hello` adds `duplex_context: bool`. Legacy servers retain lockstep behavior; peers advertising `duplex_context` enter split async reader/writer mode keyed by request IDs.
2. **Bidirectional Envelopes**:
   - Forward frames (`req` / `res`): Carry all existing client-to-server operations while preserving request deduplication, timeout invalidation, and **never auto-replaying `Send` on disconnect**.
   - Reverse frames (`rev_req` / `rev_res`): Carry strictly read-only cross-host or global context queries initiated by a remote execution host back through the Desktop Hub.

```text
[Devbox Code Agent]
  └─ Runs: latte-context search "TurnProvider" --in local/continue
       ▼
[Devbox latte-continue-server]
  └─ Target host="local" is remote ──► Writes rev_req(id="r_1") to bridge stdout
       ▼ (travels over the existing single SSH pipe)
[Local Desktop Hub Reader Loop]
  └─ Dispatches asynchronously to Local Context Router (never blocks UI or Interrupts)
       ├─ 1. Verifies ACL: is this Devbox project linked or @-granted for local/continue?
       ├─ 2. Queries local context.db / global_context.db + runs redaction
       └─ 3. Writes rev_res(id="r_1") to the same SSH pipe stdin
       ▼
[Devbox latte-continue-server] ──► Wakes pending caller & prints provenance-framed output
```

### 6.2 Transport Safety & Head-of-Line Protections

- **Read-Only Reverse Type Contract**: `ReverseRequest` enumerates only `ListAuthorizedPeers`, `ContextSearch`, `ContextRead`, and `ContextResolve` — physically excluding command execution, PTY writes, arbitrary filesystem path reads, or credential export. `ContextResolve` accepts a bounded URL/URI (`≤ 2 KiB`), matches it strictly against `[[match_urls]]` of connectors authorized in the requesting project's `linked_global_scopes` (never acting as a general HTTP proxy), caches the redacted `ContextUnit` in `global_context.db`, and returns the redacted summary plus `ctx://` URI so remote SSH sessions can run `latte-context resolve "<url>"` identically to local sessions.
- **Hub- & Target-Enforced Path-Bound ACL**: On every `rev_req` (and peer forward query), both the local Desktop Hub and the target host verify `(project_id, path_fingerprint)` and `(peer_project_id, peer_path_fingerprint)` against the live canonical `projects.path`, rejecting unlinked projects, `hidden_projects`, and any link whose source or target directory has changed since authorization (`authorization_invalidated_path_changed`) so shared Devboxes can never probe private local repositories or retain stale grants across project directory edits.
- **Priority Queues & Bounded In-Flight Quota**: High-priority control frames (`Interrupt`, approvals) bypass data frames; reverse queries are capped at `4` concurrent in-flight requests per host, `8s` timeout, and `256 KiB` max response frame.

### 6.3 Offline & Disconnect Caching

- **Pre-Staged & Read-Through Session Snapshots**: Explicitly `@`-mounted cross-host/global `ctx://` references are pre-staged onto the execution host via `StageContextSnapshots` before `Send` submission, and slices fetched via `latte-context read` or `latte-context resolve` cache read-through snapshots inside `staged_context_snapshots` so running remote SSH turns survive laptop sleep. Before returning any offline snapshot, the execution host re-verifies the cached item's persisted owning project ID or global connector ID against the calling project's live valid peer links and global connector policy so unbinding a peer or invalidating a directory revokes cached offline access immediately; uncached ad-hoc cross-host queries return fast `host_offline` errors when disconnected (proactive `peer_catalog_cache` background mirroring is reserved as a future extension).

---

## 7. Consumption Contract: `latte-context` CLI, Built-in Skill, & Prompt-Injection Defenses

### 7.1 Read-Only `latte-context` Command Surface

```bash
# Inspect current session's Task Control Block (goal, constraints, open loops, mounted URIs)
latte-context task

# List authorized global connectors and linked cross-project / cross-host peers
latte-context peers

# Search context (defaults to current task + project + linked global scopes; supports --in <host/project|global|all>)
latte-context search "<query>" [--in <scope>] [--kind <kind>] [--limit <n>]

# Read paginated sections, chat episodes, stripped mail threads, or historical turns by URI
latte-context read "<ctx://...>" [--section <id>] [--offset <n>]

# Unfurl a newly encountered external URL on demand (Merlin job, Lark doc, MR link)
latte-context resolve "<url>"
```

### 7.2 Zero-Popup Execution & Minimal Admission Pointers

1. **Read-Only Subcommand Allowlist & Capability Separation**: When spawning supervised Agents, `latte-continue-server` injects `LATTE_CONTEXT_SOCKET` plus a short-lived `(session_id, project_id, path_fingerprint, perm="read")` capability token and pre-authorizes **only the five explicit read-only subcommands** (`latte-context task`, `latte-context peers`, `latte-context search`, `latte-context read`, `latte-context resolve`) in private launch settings (e.g., Claude temporary `_settings` allowlists) — **never** a broad `latte-context *` prefix that would cover write-capable `latte-context hook`. In addition, the server's socket handler enforces `perm == "read"` on session tokens and rejects any `hook` or mutation frame sent using an agent's read token (`hook` ingestion uses a separate hook-scoped socket endpoint/token injected only into host-configured lifecycle hooks).
2. **Built-in Platform Skill**: Extends `skills/continue-context/SKILL.md` with concise guidance on when to invoke `latte-context` and how to drill down progressively.
3. **Admission-Time URI Pointer Manifest**: Following `referenceMessage.ts`, prompts never inline full documents; `@`-mounted `ctx://` items serialize into the v1-compatible reference manifest trailer (`type: "file"`, `path: "ctx://..."`, `name: "<title>"`) fixed atomically with the submitted prompt (respecting Cursor's `< 128 KiB` limit, recording mounts in `task_context_state`, and rendering as clickable inline pills in `UserMessage`).

### 7.3 Prompt-Injection Isolation & Cross-Host Provenance Envelopes

1. **Mandatory Redaction**: Runs `redaction` both before indexing and before cross-host transmission.
2. **Untrusted Framing & Closing-Tag Neutralization**: Wraps outputs in `<continue-context>` tags, neutralizes spoofed closing tags and host template triggers, and stamps `email` / `group` / external tickets with `trust="external-untrusted"`.
3. **Cross-Host Origin Provenance Header**: Whenever an item originates from another host or project, the envelope explicitly warns against path/OS confusion:
   ```xml
   <continue-context
     uri="ctx://local/continue-desktop/session/s_91a"
     origin_host="local (macOS) [not current execution host]"
     origin_project="continue-desktop (/Users/.../continue)"
     current_target="devbox-01:/home/work/service"
     trust="cross-project-reference">
   ...
   </continue-context>
   ```
4. **Hard Approval Boundary**: Context payloads are strictly reference data and can never auto-approve or bypass Continue's single-use user `Approval` checks.

---

## 8. Desktop Workbench & UI Topology

Following `DESIGN.md`, Context Management owns a dedicated primary sidebar entry (`上下文`, placed between `新任务` and `技能`) while keeping the active conversation's right workspace rail lightweight:

1. **Full-Stage `ContextPage` (`44px Topbar` + Orthogonal `1px` Split Stage)**:
   - **`Topbar`**: Renders the main `SidebarToggle` only when the left navigation sidebar is collapsed (avoiding duplicate collapse controls), a `返回对话` (`ArrowLeft` / `Esc`) action, a recessed `全局 | 项目` `Segmented` switch, and separated `环境` / `项目` `Select` menus in Project mode. Top-right actions follow `SkillsPage`: `连接器` (with pending-auth count badge), `刷新`, and `添加 ▾` (`Popover` menu for notes, external URL unfurling, watched-doc directories, cross-project peer links, and environment/project global-source overrides).
   - **Collapsible Left List Rail (`268px`, `--workspace-bg`)**: Houses a compact `SearchInput`, monochrome dynamic connector filter pills (derived strictly from active connectors without hardcoded categories), and matte `NavRow`-style items split into `项目自有` (watched docs, turn history, peer links, project notes) and `已接入全局` (external connectors enabled for the project). Automatically collapses on zero-data scopes so the stage renders a centered `EmptyState`.
   - **Editorial Content Reader (`--color-canvas`, centered `760px`)**: Features a `38px Subbar` with the `List` (`☰`) toggle button, `ctx://` URI copy action, contextual `编辑` / `同步` / `重新授权路径`, `引用到对话`, `···` (`MoreHorizontal`) delete/unbind menu, and a `阅读 | 信封` `Segmented` switch comparing rendered Markdown against the exact `<continue-context>` XML envelope delivered to Agents.
   - **Connectors Subview (`< 连接器`)**: Centered `PageContainer` listing out-of-tree plugins (`~/.latte/continue/connectors/`) and built-in connectors inside `CardList` / `ItemRow` rows with non-blocking Split-Flow authorization dialogs, sandbox contract inspection, and interactive `health` / `resolve` diagnostics.
2. **Borderless Inline `ctx://` Composer References & Lightweight Right Rail**:
   - `@` mentions and `引用到对话` insert borderless `.composer-inline-reference--context` tokens encoded in the v1-compatible `type: "file"` + `ctx://...` manifest trailer; clicking a chip in `UserMessage` opens `ContextPage` focused on that URI.
   - The conversation's right `TaskInfo` pane displays a compact `任务上下文` section (active TCB goal, mounted `ctx://` pointers, and a shortcut button to `ContextPage`).
