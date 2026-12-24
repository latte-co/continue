//! Wire types for three-tier Context Management (`Global / Project / Task`) and pluggable Connectors.
use serde::{Deserialize, Serialize};
use ts_rs::TS;

/// Storage and visibility tier of a context item or connector.
#[derive(Debug, Clone, Copy, Default, PartialEq, Eq, Serialize, Deserialize, TS)]
#[serde(rename_all = "snake_case")]
pub enum ContextScopeKind {
    /// Cross-project tier stored in each execution host's state directory (`global_context.db`);
    /// peer federation provides logical cross-host access rather than one physical desktop database.
    #[default]
    Global,
    /// Shared across sibling Git worktrees on the same host via canonical `git-common-dir`.
    Repo,
    /// Isolated to a single `(host_id, project_id)` worktree directory view.
    Project,
    /// Ephemeral or session-bound Task Control Block and staged working mounts.
    Task,
}

impl ContextScopeKind {
    pub const fn as_str(self) -> &'static str {
        match self {
            Self::Global => "global",
            Self::Repo => "repo",
            Self::Project => "project",
            Self::Task => "task",
        }
    }
}

/// Provenance trust classification stamped onto `<continue-context>` envelopes.
#[derive(Debug, Clone, Copy, Default, PartialEq, Eq, Serialize, Deserialize, TS)]
#[serde(rename_all = "snake_case")]
pub enum ContextTrustTier {
    /// Watched repository documents (`docs/`, `specs/`, `skills/`) inside the active worktree.
    ProjectAuthoritative,
    /// Derived turn history, modified file digests, and settled `TaskSummaryCard`s.
    ProjectDerived,
    /// User-authored global or project notes and explicit task constraints.
    #[default]
    UserAuthored,
    /// Cross-project or cross-host peer context retrieved across an authorized link.
    CrossProjectReference,
    /// Structured telemetry or verified metadata from an external R&D system (e.g., job status).
    ExternalVerified,
    /// Collaboration prose (chats, emails, third-party issues) requiring strict prompt-injection framing.
    ExternalUntrusted,
}

impl ContextTrustTier {
    /// Kebab-case trust attribute value rendered inside `<continue-context trust="...">`.
    pub const fn as_envelope_str(self) -> &'static str {
        match self {
            Self::ProjectAuthoritative => "project-authoritative",
            Self::ProjectDerived => "project-derived",
            Self::UserAuthored => "user-authored",
            Self::CrossProjectReference => "cross-project-reference",
            Self::ExternalVerified => "external-verified",
            Self::ExternalUntrusted => "external-untrusted",
        }
    }
}

/// Whether a connector ships inside Continue or loads out-of-tree from `~/.latte/continue/connectors/`.
#[derive(Debug, Clone, Copy, Default, PartialEq, Eq, Serialize, Deserialize, TS)]
#[serde(rename_all = "snake_case")]
pub enum ConnectorOrigin {
    #[default]
    Builtin,
    Plugin,
}

/// Execution runtime contract declared by a connector.
#[derive(Debug, Clone, Copy, Default, PartialEq, Eq, Serialize, Deserialize, TS)]
#[serde(rename_all = "snake_case")]
pub enum ConnectorRuntimeKind {
    #[default]
    Builtin,
    /// Discrete `argv` template without shell interpolation.
    Command,
    /// Stateless single-line NDJSON request/response subprocess.
    Stdio,
    /// Read-only Model Context Protocol resource/tool bridge.
    Mcp,
}

/// Operational and authentication state of a connector.
#[derive(Debug, Clone, Copy, Default, PartialEq, Eq, Serialize, Deserialize, TS)]
#[serde(rename_all = "snake_case")]
pub enum ConnectorStatusKind {
    #[default]
    Connected,
    Disabled,
    AuthRequired,
    ScopeMissing,
    Error,
}

/// Non-blocking Split-Flow authentication guidance returned by a connector's `health` or `resolve` probe.
#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize, TS)]
pub struct ConnectorAuthAction {
    #[serde(default, skip_serializing_if = "Option::is_none")]
    #[ts(optional)]
    pub url: Option<String>,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    #[ts(optional)]
    pub qrcode_hint: Option<String>,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    #[ts(optional)]
    pub missing_scope: Option<String>,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    #[ts(optional)]
    pub verify_hint: Option<String>,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    #[ts(optional)]
    pub command_hint: Option<String>,
}

/// Declarative URL matching rule mapping pasted external links onto canonical `ctx://` URIs.
#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize, TS)]
pub struct ConnectorUrlRule {
    pub pattern: String,
    pub target_uri: String,
}

/// Read-only inspection summary of a plugin connector's execution sandbox.
#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize, TS)]
pub struct ConnectorSandboxSummary {
    #[serde(default, skip_serializing_if = "Option::is_none")]
    #[ts(optional)]
    pub binary: Option<String>,
    #[serde(default)]
    pub allow_env: Vec<String>,
    #[ts(type = "number")]
    pub timeout_ms: u64,
    #[ts(type = "number")]
    pub max_output_bytes: u64,
    pub max_concurrency: u32,
}

/// Summary descriptor for a built-in or out-of-tree context connector.
#[derive(Debug, Clone, Serialize, Deserialize, TS)]
pub struct ConnectorSummary {
    pub id: String,
    pub name: String,
    pub description: String,
    pub origin: ConnectorOrigin,
    pub runtime: ConnectorRuntimeKind,
    pub scope: ContextScopeKind,
    pub capabilities: Vec<String>,
    pub enabled: bool,
    pub status: ConnectorStatusKind,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    #[ts(optional)]
    pub status_message: Option<String>,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    #[ts(optional)]
    pub auth_action: Option<ConnectorAuthAction>,
    pub item_count: u32,
    #[serde(default)]
    pub match_urls: Vec<ConnectorUrlRule>,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    #[ts(optional)]
    pub manifest_path: Option<String>,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    #[ts(optional)]
    pub sandbox: Option<ConnectorSandboxSummary>,
}

/// Heading or episode slice addressable inside a `ContextItemDetail`.
#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize, TS)]
pub struct ContextSectionSummary {
    pub id: String,
    pub heading: String,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    #[ts(optional)]
    pub line_start: Option<u32>,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    #[ts(optional)]
    pub line_end: Option<u32>,
}

/// Lightweight list and search projection of an indexed context unit.
#[derive(Debug, Clone, Serialize, Deserialize, TS)]
pub struct ContextItemSummary {
    pub uri: String,
    pub scope_kind: ContextScopeKind,
    pub scope_id: String,
    pub connector_id: String,
    pub connector_name: String,
    pub kind: String,
    pub title: String,
    pub breadcrumb: String,
    pub summary: String,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    #[ts(optional)]
    pub rel_path: Option<String>,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    #[ts(optional)]
    pub line_start: Option<u32>,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    #[ts(optional)]
    pub line_end: Option<u32>,
    pub trust_tier: ContextTrustTier,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    #[ts(optional)]
    pub staleness_anchor: Option<String>,
    pub token_estimate: u32,
    pub source_updated_at: f64,
    pub ingested_at: f64,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    #[ts(optional)]
    pub origin_host_id: Option<String>,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    #[ts(optional)]
    pub origin_host_name: Option<String>,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    #[ts(optional)]
    pub origin_project_id: Option<String>,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    #[ts(optional)]
    pub origin_project_name: Option<String>,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    #[ts(optional)]
    pub origin_project_path: Option<String>,
    #[serde(default)]
    pub editable: bool,
    #[serde(default)]
    pub deletable: bool,
    #[serde(default)]
    pub cached_fallback: bool,
}

/// Full redacted content and `<continue-context>` provenance envelope for one `ctx://` unit.
#[derive(Debug, Clone, Serialize, Deserialize, TS)]
pub struct ContextItemDetail {
    pub item: ContextItemSummary,
    pub body: String,
    pub envelope: String,
    #[serde(default)]
    pub sections: Vec<ContextSectionSummary>,
    #[serde(default)]
    pub related_uris: Vec<String>,
    #[serde(default)]
    pub truncated: bool,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    #[ts(optional)]
    pub next_offset: Option<u32>,
}

/// Result of running a connector `health` probe or `test --resolve` diagnostic.
#[derive(Debug, Clone, Serialize, Deserialize, TS)]
pub struct ConnectorTestResult {
    pub connector_id: String,
    pub ok: bool,
    pub status: ConnectorStatusKind,
    pub message: String,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    #[ts(optional)]
    pub auth_action: Option<ConnectorAuthAction>,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    #[ts(optional)]
    pub resolved_item: Option<ContextItemDetail>,
    #[ts(type = "number")]
    pub elapsed_ms: u64,
}

/// Path-fingerprint-bound cross-project / cross-host `Linked Peer` edge.
#[derive(Debug, Clone, Serialize, Deserialize, TS)]
pub struct ContextPeerLink {
    pub peer_host_id: String,
    pub peer_host_name: String,
    pub peer_project_id: String,
    pub peer_project_name: String,
    pub peer_project_path: String,
    pub path_fingerprint: String,
    pub peer_path_fingerprint: String,
    pub valid: bool,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    #[ts(optional)]
    pub invalidation_reason: Option<String>,
    pub created_at: f64,
}

/// Effective watched-document, global-connector isolation, and peer-link settings for one project.
#[derive(Debug, Clone, Serialize, Deserialize, TS)]
pub struct ProjectContextConfig {
    pub project_id: String,
    pub project_name: String,
    pub project_path: String,
    pub path_fingerprint: String,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    #[ts(optional)]
    pub repo_key: Option<String>,
    pub watched_dirs: Vec<String>,
    pub include_globs: Vec<String>,
    pub exclude_globs: Vec<String>,
    pub respect_gitignore: bool,
    pub has_repo_toml: bool,
    pub has_host_override: bool,
    pub filter_digest: String,
    pub indexed_doc_count: u32,
    pub indexed_turn_count: u32,
    pub inherit_env_defaults: bool,
    pub enabled_global_connectors: Vec<String>,
    pub disabled_global_connectors: Vec<String>,
    #[serde(default)]
    pub path_changed_reauth_required: bool,
    pub peers: Vec<ContextPeerLink>,
}

/// Mutation payload for updating a project's host-local watched-doc override and global connector filters.
#[derive(Debug, Clone, Serialize, Deserialize, TS)]
pub struct ProjectContextConfigInput {
    pub project_id: String,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    #[ts(optional)]
    pub watched_dirs: Option<Vec<String>>,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    #[ts(optional)]
    pub include_globs: Option<Vec<String>>,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    #[ts(optional)]
    pub exclude_globs: Option<Vec<String>>,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    #[ts(optional)]
    pub respect_gitignore: Option<bool>,
    #[serde(default)]
    pub clear_host_override: bool,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    #[ts(optional)]
    pub inherit_env_defaults: Option<bool>,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    #[ts(optional)]
    pub enabled_global_connectors: Option<Vec<String>>,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    #[ts(optional)]
    pub disabled_global_connectors: Option<Vec<String>>,
}

/// Environment-level default global connector inheritance configuration on one execution host.
#[derive(Debug, Clone, Default, Serialize, Deserialize, TS)]
pub struct EnvironmentContextConfig {
    pub default_global_connectors: Vec<String>,
}

/// Active `ctx://` working mount pinned onto a conversation's Task Control Block.
#[derive(Debug, Clone, Serialize, Deserialize, TS)]
pub struct TaskContextMount {
    pub uri: String,
    pub title: String,
    pub connector_id: String,
    pub connector_name: String,
    pub trust_tier: ContextTrustTier,
    pub pinned_at: f64,
}

/// Session-bound Task Control Block (`TCB`) inspected by `latte-context task` and the right workspace rail.
#[derive(Debug, Clone, Serialize, Deserialize, TS)]
pub struct TaskContextState {
    pub session_id: String,
    pub project_id: String,
    pub goal: String,
    pub constraints: Vec<String>,
    pub plan_items: Vec<String>,
    pub open_loops: Vec<String>,
    pub active_files: Vec<String>,
    pub mounts: Vec<TaskContextMount>,
    pub updated_at: f64,
}

/// Partial update to a session's Task Control Block and working mounts.
#[derive(Debug, Clone, Serialize, Deserialize, TS)]
pub struct TaskContextPatch {
    pub session_id: String,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    #[ts(optional)]
    pub goal: Option<String>,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    #[ts(optional)]
    pub constraints: Option<Vec<String>>,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    #[ts(optional)]
    pub plan_items: Option<Vec<String>>,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    #[ts(optional)]
    pub open_loops: Option<Vec<String>>,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    #[ts(optional)]
    pub mount_uris: Option<Vec<String>>,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    #[ts(optional)]
    pub unmount_uris: Option<Vec<String>>,
}

/// Provenance and path-fingerprint proof attached to cross-host context queries for dual Hub + Target ACL verification.
#[derive(Debug, Clone, Serialize, Deserialize, TS)]
pub struct ContextPeerGrantCaller {
    pub origin_host_id: String,
    pub origin_host_name: String,
    pub origin_project_id: String,
    pub origin_project_name: String,
    pub origin_project_path: String,
    pub origin_path_fingerprint: String,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    #[ts(optional)]
    pub expected_target_path_fingerprint: Option<String>,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    #[ts(optional)]
    pub authorized_target_project_id: Option<String>,
    #[serde(default)]
    pub allowed_global_connectors: Vec<String>,
}
