import {
  useCallback,
  useEffect,
  useMemo,
  useRef,
  useState,
  type ReactNode,
} from "react";
import ReactMarkdown from "react-markdown";
import {
  ArrowLeft,
  AtSign,
  BookOpen,
  ChevronDown,
  Copy,
  FilePlus2,
  FileText,
  FolderOpen,
  GitFork,
  History,
  Layers,
  Link2,
  List,
  MoreHorizontal,
  Pencil,
  Plug,
  Plus,
  RefreshCw,
  ShieldAlert,
  SlidersHorizontal,
  Terminal,
  Trash2,
} from "lucide-react";
import {
  REMARK_GFM_PLUGIN,
  remarkCjkFriendlyAttention,
} from "./remarkCjkFriendly";
import { copyText } from "./clipboard";
import { message, request } from "./api";
import type { Workbench } from "./useWorkbench";
import type {
  ConnectorSummary,
  ConnectorTestResult,
  ContextItemDetail,
  ContextItemSummary,
  ContextScopeKind,
  EnvironmentContextConfig,
  ProjectContextConfig,
} from "./protocol";
import {
  Badge,
  Button,
  EmptyState,
  IconButton,
  MenuRow,
  MenuSeparator,
  NoticeBanner,
  Popover,
  SearchInput,
  Segmented,
  Select,
  Subbar,
  Topbar,
  Well,
} from "./ui";
import { ContextConnectorsView } from "./ContextConnectorsView";
import {
  ContextBindPeerDialog,
  ContextGlobalSourcesDialog,
  ContextNoteDialog,
  ContextResolveUrlDialog,
  ContextSplitFlowAuthDialog,
  ContextWatchedDocsDialog,
} from "./ContextDialogs";
import "./context.css";

function itemIcon(item: ContextItemSummary) {
  if (item.kind === "project_doc") return <BookOpen size={14} />;
  if (item.kind === "session_turn" || item.kind === "task_summary")
    return <History size={14} />;
  if (item.kind === "peer_link") return <GitFork size={14} />;
  if (item.kind === "note") return <FileText size={14} />;
  return <Terminal size={14} />;
}

export interface ContextFocusRequest {
  uri: string;
  hostId?: string;
  projectId?: string;
}

/** Main navigation page for three-tier Context & Pluggable Connectors. */
export function ContextPage({
  state,
  active,
  focusRequest,
  onClearFocusRequest,
  onClose,
  onReferenceToChat,
  onSummaryCounts,
  controls,
}: {
  state: Workbench;
  active: boolean;
  focusRequest?: ContextFocusRequest | null;
  onClearFocusRequest?: () => void;
  onClose: () => void;
  onReferenceToChat?: (item: ContextItemSummary) => void;
  onSummaryCounts?: (counts: {
    pendingAuth: number;
    invalidPeers: number;
  }) => void;
  controls?: ReactNode;
}) {
  const backRef = useRef<HTMLButtonElement>(null);
  const addBtnRef = useRef<HTMLButtonElement>(null);
  const moreBtnRef = useRef<HTMLButtonElement>(null);
  const catalogReqSeqRef = useRef(0);
  const pinnedFocusUriRef = useRef<string | null>(null);
  const wasActiveRef = useRef(false);

  const [subview, setSubview] = useState<"browse" | "connectors">("browse");
  const [scope, setScope] = useState<ContextScopeKind>(() =>
    state.projectId ? "project" : "global",
  );
  const [targetHostId, setTargetHostId] = useState<string>(state.hostId);
  const [targetProjectId, setTargetProjectId] = useState<string>(
    state.projectId,
  );

  const [searchQuery, setSearchQuery] = useState("");
  const [connectorFilter, setConnectorFilter] = useState<string>("all");
  const [listCollapsed, setListCollapsed] = useState(false);
  const [readerMode, setReaderMode] = useState<"read" | "envelope">("read");
  const [selectedUri, setSelectedUri] = useState<string>("");
  const [selectedSection, setSelectedSection] = useState<string | undefined>(
    undefined,
  );

  const [connectors, setConnectors] = useState<ConnectorSummary[]>([]);
  const [desktopGlobalConnectors, setDesktopGlobalConnectors] = useState<
    ConnectorSummary[]
  >([]);
  const [items, setItems] = useState<ContextItemSummary[]>([]);
  const [envConfig, setEnvConfig] = useState<EnvironmentContextConfig>({
    default_global_connectors: [],
  });
  const [projectConfig, setProjectConfig] =
    useState<ProjectContextConfig | null>(null);
  const [warnings, setWarnings] = useState<string[]>([]);
  const [pendingAuthCount, setPendingAuthCount] = useState(0);
  const [invalidPeerCount, setInvalidPeerCount] = useState(0);

  const [detail, setDetail] = useState<ContextItemDetail | null>(null);
  const [loading, setLoading] = useState(false);
  const [detailLoading, setDetailLoading] = useState(false);
  const [actionBusy, setActionBusy] = useState(false);
  const [connectorBusyId, setConnectorBusyId] = useState<string | null>(null);
  const [connectorTestResult, setConnectorTestResult] =
    useState<ConnectorTestResult | null>(null);
  const [pageError, setPageError] = useState("");
  const [copiedUri, setCopiedUri] = useState(false);

  const [addMenuOpen, setAddMenuOpen] = useState(false);
  const [moreMenuOpen, setMoreMenuOpen] = useState(false);
  const [noteDialog, setNoteDialog] = useState<{
    open: boolean;
    hostId: string;
    scope: ContextScopeKind;
    projectId?: string;
    projectName?: string;
    existingUri?: string;
    editing: ContextItemDetail | null;
  }>({
    open: false,
    hostId: "local",
    scope: "global",
    editing: null,
  });
  const [noteSaveError, setNoteSaveError] = useState("");
  const [resolveDialogOpen, setResolveDialogOpen] = useState(false);
  const [resolveError, setResolveError] = useState("");
  const [watchedDocsOpen, setWatchedDocsOpen] = useState(false);
  const [bindPeerOpen, setBindPeerOpen] = useState(false);
  const [globalSourcesOpen, setGlobalSourcesOpen] = useState(false);
  const [authConnector, setAuthConnector] = useState<ConnectorSummary | null>(
    null,
  );
  const [authFeedback, setAuthFeedback] = useState<{
    ok: boolean;
    message: string;
  } | null>(null);

  const hostProjects = useMemo(
    () => state.projects.filter((p) => p.hostId === targetHostId),
    [state.projects, targetHostId],
  );
  const currentProject = useMemo(
    () => hostProjects.find((p) => p.id === targetProjectId) ?? null,
    [hostProjects, targetProjectId],
  );
  const effectiveRpcHostId = scope === "global" ? "local" : targetHostId;
  const targetHostName =
    state.hosts.find((h) => h.id === targetHostId)?.name ??
    (targetHostId === "local" ? "本机" : targetHostId);

  // Sync default host/project selection and focus back button when entering ContextPage
  useEffect(() => {
    const becameActive = active && !wasActiveRef.current;
    wasActiveRef.current = active;
    if (!active) return;
    if (becameActive) {
      backRef.current?.focus({ preventScroll: true });
    }
    if (focusRequest) return;
    if (state.hostId && state.hosts.some((h) => h.id === state.hostId)) {
      setTargetHostId(state.hostId);
    }
    if (state.projectId) {
      setTargetProjectId(state.projectId);
    }
  }, [active, focusRequest, state.hostId, state.projectId, state.hosts]);

  // Document-level Escape dismissal when active and no dialog/popover is open
  const anyOverlayOpen =
    addMenuOpen ||
    moreMenuOpen ||
    noteDialog.open ||
    resolveDialogOpen ||
    watchedDocsOpen ||
    bindPeerOpen ||
    globalSourcesOpen ||
    Boolean(authConnector);

  useEffect(() => {
    if (!active || anyOverlayOpen || actionBusy) return;
    const onWindowKeyDown = (event: KeyboardEvent) => {
      if (event.key === "Escape" && !event.defaultPrevented) {
        event.preventDefault();
        if (subview === "connectors") {
          setSubview("browse");
        } else {
          onClose();
        }
      }
    };
    window.addEventListener("keydown", onWindowKeyDown);
    return () => window.removeEventListener("keydown", onWindowKeyDown);
  }, [active, anyOverlayOpen, actionBusy, subview, onClose]);

  useEffect(() => {
    if (scope !== "project") return;
    if (!hostProjects.some((p) => p.id === targetProjectId)) {
      setTargetProjectId(hostProjects[0]?.id ?? "");
    }
  }, [scope, hostProjects, targetProjectId]);

  useEffect(() => {
    if (!active || !focusRequest) return;
    setSubview("browse");
    pinnedFocusUriRef.current = focusRequest.uri;
    if (focusRequest.uri.startsWith("ctx://global/")) {
      setScope("global");
    } else {
      setScope("project");
      const nextHostId = focusRequest.hostId || state.hostId;
      if (nextHostId) setTargetHostId(nextHostId);
      if (focusRequest.projectId) {
        setTargetProjectId(focusRequest.projectId);
      } else {
        const projSeg = focusRequest.uri.slice("ctx://".length).split("/")[1];
        if (projSeg) {
          const match = state.projects.find(
            (p) =>
              p.hostId === nextHostId &&
              (p.id === projSeg ||
                projSeg.endsWith(`-${p.id.slice(0, 8)}`) ||
                p.name.toLowerCase() === projSeg.toLowerCase()),
          );
          if (match) setTargetProjectId(match.id);
        }
      }
    }
    setSelectedUri(focusRequest.uri);
    setSelectedSection(undefined);
    onClearFocusRequest?.();
  }, [active, focusRequest, onClearFocusRequest, state.hostId, state.projects]);

  const loadCatalog = useCallback(
    async (preserveSelection = true) => {
      const reqSeq = ++catalogReqSeqRef.current;
      if (!state.isHostConnected(effectiveRpcHostId)) {
        setItems([]);
        setDetail(null);
        return;
      }
      if (scope === "project" && !targetProjectId) {
        setItems([]);
        setProjectConfig(null);
        setDetail(null);
        return;
      }
      setLoading(true);
      setPageError("");
      try {
        const primaryPromise = request(effectiveRpcHostId, {
          method: "context_catalog",
          scope,
          project_id: scope === "project" ? targetProjectId : undefined,
          connector_id: connectorFilter !== "all" ? connectorFilter : undefined,
          query: searchQuery.trim() || undefined,
          limit: 120,
        });
        const desktopGlobalPromise =
          scope === "project" &&
          effectiveRpcHostId !== "local" &&
          state.isHostConnected("local")
            ? request("local", {
                method: "context_catalog",
                scope: "global",
                connector_id:
                  connectorFilter !== "all" ? connectorFilter : undefined,
                query: searchQuery.trim() || undefined,
                limit: 80,
              }).catch(() => null)
            : Promise.resolve(null);

        const [res, localGlobalRes] = await Promise.all([
          primaryPromise,
          desktopGlobalPromise,
        ]);
        if (reqSeq !== catalogReqSeqRef.current) return;
        if (res.kind !== "context_catalog") return;

        let mergedConnectors = res.connectors;
        let mergedItems = res.items;
        let effectiveEnvConfig = res.env_config;
        let effectivePendingAuth = res.pending_auth_count;
        const mergedWarnings = [...(res.warnings ?? [])];

        if (scope === "global") {
          setDesktopGlobalConnectors(res.connectors);
        } else if (effectiveRpcHostId === "local") {
          setDesktopGlobalConnectors(res.connectors);
        } else if (
          localGlobalRes &&
          localGlobalRes.kind === "context_catalog"
        ) {
          setDesktopGlobalConnectors(localGlobalRes.connectors);
          effectiveEnvConfig = localGlobalRes.env_config;
          for (const w of localGlobalRes.warnings ?? []) {
            if (!mergedWarnings.includes(w)) mergedWarnings.push(w);
          }

          const projCfg = res.project_config ?? null;
          const globallyEnabledIds = new Set(
            localGlobalRes.connectors
              .filter(
                (c) =>
                  c.enabled &&
                  (c.scope === "global" || c.id === "builtin:notes"),
              )
              .map((c) => c.id),
          );
          let allowedGlobal = new Set<string>();
          if (projCfg && projCfg.path_changed_reauth_required) {
            await request("local", {
              method: "context_hub_sync_project_policy",
              host_id: effectiveRpcHostId,
              project_id: projCfg.project_id,
              path_fingerprint: `invalidated:reauth_required:${projCfg.path_fingerprint}`,
              inherit_env_defaults: false,
              enabled_global_connectors: [],
              disabled_global_connectors: [],
              bootstrap_only: false,
            }).catch(() => undefined);
          } else if (projCfg && !projCfg.path_changed_reauth_required) {
            // Bootstrap-register SSH project on Desktop `"local"` Hub without trusting remote
            // `enabled_global_connectors` or overwriting any existing Desktop Hub policy, then
            // read the Hub-authoritative allowlist via `context_hub_verify_access`.
            await request("local", {
              method: "context_hub_sync_project_policy",
              host_id: effectiveRpcHostId,
              project_id: projCfg.project_id,
              path_fingerprint: projCfg.path_fingerprint,
              inherit_env_defaults: projCfg.inherit_env_defaults,
              enabled_global_connectors: [],
              disabled_global_connectors: projCfg.disabled_global_connectors,
              bootstrap_only: true,
            }).catch(() => undefined);
            const hubAccess = await request("local", {
              method: "context_hub_verify_access",
              origin_host_id: effectiveRpcHostId,
              origin_project_id: projCfg.project_id,
              origin_path_fingerprint: projCfg.path_fingerprint,
            }).catch(() => null);
            if (reqSeq !== catalogReqSeqRef.current) return;
            if (hubAccess && hubAccess.kind === "context_hub_access") {
              allowedGlobal = new Set<string>(
                hubAccess.allowed_global_connectors.filter((id) =>
                  globallyEnabledIds.has(id),
                ),
              );
            }
          }

          const mergedConnMap = new Map<string, ConnectorSummary>();
          for (const c of res.connectors) {
            mergedConnMap.set(c.id, c);
          }
          for (const gc of localGlobalRes.connectors) {
            if (gc.origin === "plugin" || !mergedConnMap.has(gc.id)) {
              const activeInProj = allowedGlobal.has(gc.id);
              mergedConnMap.set(
                gc.id,
                activeInProj
                  ? gc
                  : { ...gc, enabled: false, status: "disabled" },
              );
            }
          }
          mergedConnectors = Array.from(mergedConnMap.values());
          effectivePendingAuth = mergedConnectors.filter(
            (c) =>
              c.enabled &&
              (c.status === "auth_required" || c.status === "scope_missing"),
          ).length;

          const combined = [...res.items];
          for (const gi of localGlobalRes.items) {
            if (
              allowedGlobal.has(gi.connector_id) &&
              !combined.some((x) => x.uri === gi.uri)
            ) {
              combined.push(gi);
            }
          }
          mergedItems = combined;
        }

        setConnectors(mergedConnectors);
        setItems(mergedItems);
        setEnvConfig(effectiveEnvConfig);
        setProjectConfig(res.project_config ?? null);
        setWarnings(mergedWarnings);
        setPendingAuthCount(effectivePendingAuth);
        setInvalidPeerCount(res.invalid_peer_count);
        onSummaryCounts?.({
          pendingAuth: effectivePendingAuth,
          invalidPeers: res.invalid_peer_count,
        });

        setSelectedUri((prev) => {
          if (
            preserveSelection &&
            prev &&
            (mergedItems.some((i) => i.uri === prev) ||
              pinnedFocusUriRef.current === prev)
          ) {
            return prev;
          }
          return mergedItems[0]?.uri ?? "";
        });
      } catch (cause) {
        if (reqSeq === catalogReqSeqRef.current) {
          setPageError(message(cause));
        }
      } finally {
        if (reqSeq === catalogReqSeqRef.current) {
          setLoading(false);
        }
      }
    },
    [
      state,
      effectiveRpcHostId,
      scope,
      targetProjectId,
      connectorFilter,
      searchQuery,
      onSummaryCounts,
    ],
  );

  useEffect(() => {
    if (!active) return;
    const timer = setTimeout(
      () => {
        void loadCatalog(true);
      },
      searchQuery.trim() ? 140 : 0,
    );
    return () => clearTimeout(timer);
  }, [active, loadCatalog, searchQuery]);

  // Load selected item detail (route `ctx://global/...` to Desktop `"local"` even in SSH Project view)
  useEffect(() => {
    if (!active || subview !== "browse" || !selectedUri) {
      if (!selectedUri) setDetail(null);
      return;
    }
    const readHostId = selectedUri.startsWith("ctx://global/")
      ? "local"
      : effectiveRpcHostId;
    if (!state.isHostConnected(readHostId)) return;
    let cancelled = false;
    setDetailLoading(true);
    void request(readHostId, {
      method: "context_read",
      uri: selectedUri,
      project_id:
        scope === "project" && readHostId === effectiveRpcHostId
          ? targetProjectId
          : undefined,
      section: selectedSection,
    })
      .then((res) => {
        if (cancelled) return;
        if (res.kind === "context_item") {
          setDetail(res.detail);
        }
      })
      .catch((cause) => {
        if (!cancelled) setPageError(message(cause));
      })
      .finally(() => {
        if (!cancelled) setDetailLoading(false);
      });
    return () => {
      cancelled = true;
    };
  }, [
    active,
    subview,
    selectedUri,
    selectedSection,
    effectiveRpcHostId,
    scope,
    targetProjectId,
    state,
  ]);

  const { projectOwnItems, linkedGlobalItems } = useMemo(() => {
    if (scope === "global") {
      return { projectOwnItems: items, linkedGlobalItems: [] };
    }
    const own: ContextItemSummary[] = [];
    const ext: ContextItemSummary[] = [];
    for (const item of items) {
      if (
        item.scope_kind === "global" ||
        item.uri.startsWith("ctx://global/")
      ) {
        ext.push(item);
      } else {
        own.push(item);
      }
    }
    return { projectOwnItems: own, linkedGlobalItems: ext };
  }, [scope, items]);

  const hasFilters = Boolean(searchQuery.trim()) || connectorFilter !== "all";
  const zeroDataScope = !loading && items.length === 0 && !hasFilters;
  const showListRail = !listCollapsed && !zeroDataScope;

  const selectedItemSummary = useMemo(
    () => items.find((i) => i.uri === selectedUri) ?? detail?.item ?? null,
    [items, selectedUri, detail],
  );

  const selectedInvalidPeer = useMemo(() => {
    if (
      !selectedItemSummary ||
      selectedItemSummary.kind !== "peer_link" ||
      !projectConfig
    )
      return null;
    return (
      projectConfig.peers.find(
        (p) =>
          !p.valid &&
          p.peer_host_id === selectedItemSummary.origin_host_id &&
          p.peer_project_id === selectedItemSummary.origin_project_id,
      ) ?? null
    );
  }, [selectedItemSummary, projectConfig]);

  return (
    <main
      className="context-page"
      aria-label="上下文管理"
      hidden={!active}
      onKeyDown={(event) => {
        if (event.key === "Escape" && !event.defaultPrevented && !actionBusy) {
          event.preventDefault();
          event.stopPropagation();
          if (subview === "connectors") {
            setSubview("browse");
          } else {
            onClose();
          }
        }
      }}
    >
      <Topbar
        className="topbar"
        leading={
          <div className="context-topbar-leading">
            {controls}
            <IconButton
              ref={backRef}
              label={subview === "connectors" ? "返回上下文浏览" : "返回对话"}
              size="sm"
              disabled={actionBusy}
              onClick={() => {
                if (subview === "connectors") setSubview("browse");
                else onClose();
              }}
            >
              <ArrowLeft size={16} />
            </IconButton>

            {subview === "connectors" ? (
              <span className="context-topbar-title">上下文 / 连接器</span>
            ) : (
              <>
                <span className="context-topbar-title">上下文</span>
                <Segmented
                  label="上下文层级"
                  size="sm"
                  value={scope}
                  options={[
                    { value: "global", label: "全局" },
                    { value: "project", label: "项目" },
                  ]}
                  onChange={(val) => {
                    setScope(val as ContextScopeKind);
                    setConnectorFilter("all");
                    setSelectedSection(undefined);
                  }}
                />
                {scope === "project" && (
                  <div className="context-topbar-scope-chain">
                    <Select
                      label="选择执行环境"
                      size="sm"
                      variant="well"
                      className="context-topbar-select"
                      value={targetHostId}
                      options={state.hosts.map((h) => ({
                        value: h.id,
                        label: h.name || (h.id === "local" ? "本机" : h.id),
                      }))}
                      onChange={(hid) => {
                        setTargetHostId(hid);
                        setConnectorFilter("all");
                      }}
                    />
                    <span className="context-topbar-slash" aria-hidden="true">
                      /
                    </span>
                    <Select
                      label="选择项目"
                      size="sm"
                      variant="well"
                      className="context-topbar-select"
                      value={targetProjectId}
                      placeholder="暂无项目"
                      disabled={hostProjects.length === 0}
                      options={hostProjects.map((p) => ({
                        value: p.id,
                        label: p.name,
                        description: p.path,
                      }))}
                      onChange={(pid) => {
                        setTargetProjectId(pid);
                        setConnectorFilter("all");
                      }}
                    />
                  </div>
                )}
              </>
            )}
          </div>
        }
        trailing={
          <div className="context-topbar-trailing">
            {subview === "browse" && (
              <Button
                variant="subtle"
                size="sm"
                onClick={() => setSubview("connectors")}
              >
                <Plug size={14} />
                连接器
                {pendingAuthCount > 0 && (
                  <Badge tone="warning">{pendingAuthCount}</Badge>
                )}
              </Button>
            )}

            <IconButton
              label="刷新上下文索引"
              size="sm"
              disabled={loading || actionBusy}
              onClick={() => {
                setActionBusy(true);
                void request(effectiveRpcHostId, {
                  method: "context_refresh",
                  scope,
                  project_id: scope === "project" ? targetProjectId : undefined,
                })
                  .then(() => loadCatalog(true))
                  .catch((cause) => setPageError(message(cause)))
                  .finally(() => setActionBusy(false));
              }}
            >
              <RefreshCw size={15} />
            </IconButton>

            {subview === "browse" && (
              <>
                <Button
                  ref={addBtnRef}
                  variant="elevated"
                  size="sm"
                  aria-haspopup="menu"
                  aria-expanded={addMenuOpen}
                  onClick={() => setAddMenuOpen((v) => !v)}
                >
                  <Plus size={14} />
                  添加
                  <ChevronDown size={13} />
                </Button>
                <Popover
                  open={addMenuOpen}
                  label="添加或配置上下文"
                  role="menu"
                  align="end"
                  minWidth={210}
                  anchorRef={addBtnRef}
                  onClose={() => setAddMenuOpen(false)}
                >
                  <MenuRow
                    leading={<FilePlus2 size={14} />}
                    disabled={scope === "project" && !currentProject}
                    onClick={() => {
                      setAddMenuOpen(false);
                      setNoteSaveError("");
                      setNoteDialog({
                        open: true,
                        hostId:
                          scope === "global" ? "local" : effectiveRpcHostId,
                        scope,
                        projectId:
                          scope === "project" ? targetProjectId : undefined,
                        projectName:
                          scope === "project"
                            ? currentProject?.name
                            : undefined,
                        existingUri: undefined,
                        editing: null,
                      });
                    }}
                  >
                    {scope === "global" ? "新建全局笔记" : "新建项目笔记"}
                  </MenuRow>
                  <MenuRow
                    leading={<Link2 size={14} />}
                    onClick={() => {
                      setAddMenuOpen(false);
                      setResolveError("");
                      setResolveDialogOpen(true);
                    }}
                  >
                    解析外部链接…
                  </MenuRow>
                  {scope === "project" && currentProject && (
                    <>
                      <MenuSeparator />
                      <MenuRow
                        leading={<FolderOpen size={14} />}
                        onClick={() => {
                          setAddMenuOpen(false);
                          setWatchedDocsOpen(true);
                        }}
                      >
                        配置受监听文档目录…
                      </MenuRow>
                      <MenuRow
                        leading={<GitFork size={14} />}
                        onClick={() => {
                          setAddMenuOpen(false);
                          setBindPeerOpen(true);
                        }}
                      >
                        关联跨项目 / 跨环境…
                      </MenuRow>
                      <MenuRow
                        leading={<SlidersHorizontal size={14} />}
                        onClick={() => {
                          setAddMenuOpen(false);
                          setGlobalSourcesOpen(true);
                        }}
                      >
                        配置已接入全局源…
                      </MenuRow>
                    </>
                  )}
                  <MenuSeparator />
                  <MenuRow
                    leading={<Plug size={14} />}
                    onClick={() => {
                      setAddMenuOpen(false);
                      setSubview("connectors");
                    }}
                  >
                    管理连接器…
                  </MenuRow>
                </Popover>
              </>
            )}
          </div>
        }
      />

      {pageError && (
        <div style={{ padding: "10px 16px 0" }}>
          <NoticeBanner
            tone="danger"
            action={
              <Button
                variant="subtle"
                size="sm"
                onClick={() => setPageError("")}
              >
                关闭
              </Button>
            }
          >
            {pageError}
          </NoticeBanner>
        </div>
      )}

      {scope === "project" &&
        subview === "browse" &&
        projectConfig?.path_changed_reauth_required && (
          <div style={{ padding: "10px 16px 0" }}>
            <NoticeBanner
              tone="warning"
              action={
                <Button
                  variant="subtle"
                  size="sm"
                  onClick={() => setGlobalSourcesOpen(true)}
                >
                  重新确认授权
                </Button>
              }
            >
              该项目目录曾发生变更或被移除后重新添加，原有全局连接器与跨项目授权已暂停，请重新确认授权后再启用。
            </NoticeBanner>
          </div>
        )}

      {subview === "connectors" ? (
        <ContextConnectorsView
          connectors={
            desktopGlobalConnectors.length > 0
              ? desktopGlobalConnectors
              : connectors
          }
          warnings={warnings}
          busyId={connectorBusyId}
          testResult={connectorTestResult}
          onToggleEnabled={(conn, enabled) => {
            setConnectorBusyId(conn.id);
            void request("local", {
              method: "context_set_connector_enabled",
              connector_id: conn.id,
              enabled,
            })
              .then(() => loadCatalog(true))
              .catch((cause) => setPageError(message(cause)))
              .finally(() => setConnectorBusyId(null));
          }}
          onOpenAuth={(conn) => {
            setAuthFeedback(null);
            setAuthConnector(conn);
          }}
          onRunTest={(connId, resolveUrl) => {
            setConnectorBusyId(connId);
            setConnectorTestResult(null);
            void request("local", {
              method: "context_test_connector",
              connector_id: connId,
              resolve_target: resolveUrl,
            })
              .then((res) => {
                if (res.kind === "context_connector_tested") {
                  setConnectorTestResult(res.result);
                  void loadCatalog(true);
                }
              })
              .catch((cause) => setPageError(message(cause)))
              .finally(() => setConnectorBusyId(null));
          }}
        />
      ) : (
        <div className="context-split-stage">
          {/* Collapsible Left List Rail */}
          <aside
            className="context-list-rail"
            aria-label="上下文条目列表"
            hidden={!showListRail}
          >
            <div className="context-rail-header">
              <SearchInput
                size="sm"
                placeholder={
                  scope === "global"
                    ? "搜索全局上下文..."
                    : "搜索当前项目上下文..."
                }
                value={searchQuery}
                onChange={(e) => setSearchQuery(e.target.value)}
                onClear={() => setSearchQuery("")}
              />
              <div
                className="context-filter-pills"
                role="tablist"
                aria-label="按连接器筛选"
              >
                <button
                  type="button"
                  role="tab"
                  aria-selected={connectorFilter === "all"}
                  data-active={connectorFilter === "all" ? "true" : undefined}
                  className="context-filter-pill"
                  onClick={() => setConnectorFilter("all")}
                >
                  全部
                </button>
                {connectors
                  .filter((c) => c.enabled || c.item_count > 0)
                  .map((conn) => (
                    <button
                      key={conn.id}
                      type="button"
                      role="tab"
                      aria-selected={connectorFilter === conn.id}
                      data-active={
                        connectorFilter === conn.id ? "true" : undefined
                      }
                      className="context-filter-pill"
                      onClick={() => setConnectorFilter(conn.id)}
                    >
                      {conn.name}
                    </button>
                  ))}
              </div>
            </div>

            <div className="context-rail-scroll">
              {items.length === 0 ? (
                <p
                  style={{
                    padding: "18px 12px",
                    margin: 0,
                    fontSize: 12,
                    color: "var(--color-text-muted)",
                    textAlign: "center",
                  }}
                >
                  {loading ? "正在检索上下文…" : "没有匹配的上下文条目"}
                </p>
              ) : scope === "global" ? (
                <div className="context-rail-group">
                  <div className="context-rail-group-title">
                    <span>全局条目 ({items.length})</span>
                  </div>
                  {items.map((item) => (
                    <button
                      key={item.uri}
                      type="button"
                      className="context-nav-item"
                      data-active={
                        item.uri === selectedUri ? "true" : undefined
                      }
                      onClick={() => {
                        pinnedFocusUriRef.current = null;
                        setSelectedUri(item.uri);
                        setSelectedSection(undefined);
                      }}
                    >
                      <span className="context-nav-icon">{itemIcon(item)}</span>
                      <span className="context-nav-copy">
                        <span className="context-nav-title">{item.title}</span>
                        <span className="context-nav-meta">
                          {item.connector_name} · {item.breadcrumb}
                        </span>
                      </span>
                    </button>
                  ))}
                </div>
              ) : (
                <>
                  {projectOwnItems.length > 0 && (
                    <div className="context-rail-group">
                      <div className="context-rail-group-title">
                        <span>项目自有 ({projectOwnItems.length})</span>
                      </div>
                      {projectOwnItems.map((item) => (
                        <button
                          key={item.uri}
                          type="button"
                          className="context-nav-item"
                          data-active={
                            item.uri === selectedUri ? "true" : undefined
                          }
                          onClick={() => {
                            pinnedFocusUriRef.current = null;
                            setSelectedUri(item.uri);
                            setSelectedSection(undefined);
                          }}
                        >
                          <span className="context-nav-icon">
                            {itemIcon(item)}
                          </span>
                          <span className="context-nav-copy">
                            <span className="context-nav-title">
                              {item.title}
                            </span>
                            <span className="context-nav-meta">
                              {item.connector_name}
                              {item.rel_path ? ` · ${item.rel_path}` : ""}
                            </span>
                          </span>
                        </button>
                      ))}
                    </div>
                  )}
                  {linkedGlobalItems.length > 0 && (
                    <div className="context-rail-group">
                      <div className="context-rail-group-title">
                        <span>已接入全局 ({linkedGlobalItems.length})</span>
                      </div>
                      {linkedGlobalItems.map((item) => (
                        <button
                          key={item.uri}
                          type="button"
                          className="context-nav-item"
                          data-active={
                            item.uri === selectedUri ? "true" : undefined
                          }
                          onClick={() => {
                            pinnedFocusUriRef.current = null;
                            setSelectedUri(item.uri);
                            setSelectedSection(undefined);
                          }}
                        >
                          <span className="context-nav-icon">
                            {itemIcon(item)}
                          </span>
                          <span className="context-nav-copy">
                            <span className="context-nav-title">
                              {item.title}
                            </span>
                            <span className="context-nav-meta">
                              {item.connector_name} · 全局共享
                            </span>
                          </span>
                        </button>
                      ))}
                    </div>
                  )}
                </>
              )}
            </div>
          </aside>

          {/* Right Editorial Content Reader */}
          <section
            className="context-reader-pane"
            aria-label="上下文正文阅读器"
          >
            {zeroDataScope ? (
              <div className="context-empty-stage">
                <EmptyState
                  icon={<Layers size={22} />}
                  title={
                    scope === "global"
                      ? "全局上下文尚无条目"
                      : currentProject
                        ? `项目「${currentProject.name}」尚无已索引上下文`
                        : "当前环境暂无已添加的项目"
                  }
                  description={
                    scope === "global"
                      ? "可添加跨项目个人工程规范笔记，或通过扩展连接器解析外部任务与文档链接。"
                      : currentProject
                        ? `受监听目录（${projectConfig?.watched_dirs.join(", ") || "docs, specs, adr, skills"}）中的 Markdown 文档与已完成的对话结论将自动沉淀至此处。`
                        : "请先在左侧边栏添加项目目录，或切换至「全局」查看跨项目共享上下文。"
                  }
                  action={
                    <div className="context-empty-actions">
                      {(scope === "global" || currentProject) && (
                        <Button
                          variant="primary"
                          size="sm"
                          onClick={() => {
                            setNoteSaveError("");
                            setNoteDialog({
                              open: true,
                              hostId:
                                scope === "global"
                                  ? "local"
                                  : effectiveRpcHostId,
                              scope,
                              projectId:
                                scope === "project"
                                  ? targetProjectId
                                  : undefined,
                              projectName:
                                scope === "project"
                                  ? currentProject?.name
                                  : undefined,
                              existingUri: undefined,
                              editing: null,
                            });
                          }}
                        >
                          <FilePlus2 size={14} />
                          {scope === "global" ? "新建全局笔记" : "新建项目笔记"}
                        </Button>
                      )}
                      {scope === "project" && currentProject && (
                        <Button
                          variant="elevated"
                          size="sm"
                          onClick={() => setWatchedDocsOpen(true)}
                        >
                          <FolderOpen size={14} />
                          配置受监听目录
                        </Button>
                      )}
                      <Button
                        variant="subtle"
                        size="sm"
                        onClick={() => {
                          setResolveError("");
                          setResolveDialogOpen(true);
                        }}
                      >
                        <Link2 size={14} />
                        解析外部链接
                      </Button>
                    </div>
                  }
                />
              </div>
            ) : (
              <>
                <Subbar style={{ justifyContent: "space-between" }}>
                  <div className="context-subbar-leading">
                    <IconButton
                      label={showListRail ? "隐藏条目列表" : "展开条目列表"}
                      size="sm"
                      active={showListRail}
                      onClick={() => setListCollapsed((v) => !v)}
                    >
                      <List size={15} />
                    </IconButton>
                    {selectedItemSummary && (
                      <>
                        <span
                          className="context-uri-label"
                          title={selectedItemSummary.uri}
                        >
                          {selectedItemSummary.uri}
                          {selectedSection ? `#${selectedSection}` : ""}
                        </span>
                        <IconButton
                          label={copiedUri ? "已复制 URI" : "复制 ctx:// URI"}
                          size="sm"
                          onClick={() => {
                            const fullUri = selectedSection
                              ? `${selectedItemSummary.uri}#${selectedSection}`
                              : selectedItemSummary.uri;
                            void copyText(fullUri).then(() => {
                              setCopiedUri(true);
                              setTimeout(() => setCopiedUri(false), 1400);
                            });
                          }}
                        >
                          <Copy size={13} />
                        </IconButton>
                      </>
                    )}
                  </div>
                  {selectedItemSummary ? (
                    <div className="context-subbar-trailing">
                      {invalidPeerCount > 0 && selectedInvalidPeer && (
                        <Button
                          variant="primary"
                          size="sm"
                          disabled={actionBusy}
                          onClick={() => {
                            if (!currentProject) return;
                            const peerProj = state.projects.find(
                              (p) =>
                                p.hostId === selectedInvalidPeer.peer_host_id &&
                                p.id === selectedInvalidPeer.peer_project_id,
                            );
                            setActionBusy(true);
                            const rebind = async () => {
                              let peerFp =
                                selectedInvalidPeer.peer_path_fingerprint;
                              if (
                                state.isHostConnected(
                                  selectedInvalidPeer.peer_host_id,
                                )
                              ) {
                                const peerCat = await request(
                                  selectedInvalidPeer.peer_host_id,
                                  {
                                    method: "context_catalog",
                                    scope: "project",
                                    project_id:
                                      selectedInvalidPeer.peer_project_id,
                                    limit: 0,
                                  },
                                );
                                if (
                                  peerCat.kind === "context_catalog" &&
                                  peerCat.project_config
                                ) {
                                  peerFp =
                                    peerCat.project_config.path_fingerprint;
                                }
                              }
                              const bindRes = await request(
                                effectiveRpcHostId,
                                {
                                  method: "context_bind_peer",
                                  project_id: currentProject.id,
                                  peer_host_id:
                                    selectedInvalidPeer.peer_host_id,
                                  peer_host_name:
                                    selectedInvalidPeer.peer_host_name,
                                  peer_project_id:
                                    selectedInvalidPeer.peer_project_id,
                                  peer_project_name:
                                    peerProj?.name ??
                                    selectedInvalidPeer.peer_project_name,
                                  peer_project_path:
                                    peerProj?.path ??
                                    selectedInvalidPeer.peer_project_path,
                                  peer_path_fingerprint: peerFp,
                                },
                              );
                              const originFp =
                                bindRes.kind === "context_project_config"
                                  ? bindRes.config.path_fingerprint
                                  : (projectConfig?.path_fingerprint ?? "");
                              if (originFp && peerFp) {
                                const syncPayload = {
                                  method: "context_hub_sync_grant" as const,
                                  origin_host_id: effectiveRpcHostId,
                                  origin_project_id: currentProject.id,
                                  origin_path_fingerprint: originFp,
                                  target_host_id:
                                    selectedInvalidPeer.peer_host_id,
                                  target_project_id:
                                    selectedInvalidPeer.peer_project_id,
                                  target_path_fingerprint: peerFp,
                                  revoke: false,
                                };
                                if (state.isHostConnected("local")) {
                                  await request("local", syncPayload);
                                }
                                if (
                                  selectedInvalidPeer.peer_host_id !==
                                    "local" &&
                                  selectedInvalidPeer.peer_host_id !==
                                    effectiveRpcHostId &&
                                  state.isHostConnected(
                                    selectedInvalidPeer.peer_host_id,
                                  )
                                ) {
                                  await request(
                                    selectedInvalidPeer.peer_host_id,
                                    syncPayload,
                                  );
                                }
                              }
                            };
                            void rebind()
                              .then(() => loadCatalog(true))
                              .catch((cause) => setPageError(message(cause)))
                              .finally(() => setActionBusy(false));
                          }}
                        >
                          <ShieldAlert size={13} />
                          重新授权路径
                        </Button>
                      )}

                      {selectedItemSummary.editable && detail && (
                        <Button
                          variant="subtle"
                          size="sm"
                          disabled={actionBusy}
                          onClick={() => {
                            const isGlobalNote =
                              selectedItemSummary.scope_kind === "global" ||
                              selectedItemSummary.uri.startsWith(
                                "ctx://global/",
                              );
                            const ownerHostId = isGlobalNote
                              ? "local"
                              : selectedItemSummary.origin_host_id ||
                                effectiveRpcHostId;
                            const ownerScope: ContextScopeKind = isGlobalNote
                              ? "global"
                              : "project";
                            const ownerProjectId = isGlobalNote
                              ? undefined
                              : selectedItemSummary.origin_project_id ||
                                targetProjectId;
                            const ownerProjectName = isGlobalNote
                              ? undefined
                              : selectedItemSummary.origin_project_name ||
                                currentProject?.name;
                            setActionBusy(true);
                            setNoteSaveError("");
                            void request(ownerHostId, {
                              method: "context_read",
                              uri: selectedItemSummary.uri,
                              project_id: ownerProjectId,
                              full_body: true,
                            })
                              .then((res) => {
                                if (res.kind !== "context_item") {
                                  throw new Error("无法加载完整笔记正文");
                                }
                                setNoteDialog({
                                  open: true,
                                  hostId: ownerHostId,
                                  scope: ownerScope,
                                  projectId: ownerProjectId,
                                  projectName: ownerProjectName,
                                  existingUri: res.detail.item.uri,
                                  editing: res.detail,
                                });
                              })
                              .catch((cause) => setPageError(message(cause)))
                              .finally(() => setActionBusy(false));
                          }}
                        >
                          <Pencil size={13} />
                          编辑
                        </Button>
                      )}

                      {selectedItemSummary.uri.startsWith("ctx://global/") &&
                        !selectedItemSummary.editable && (
                          <Button
                            variant="subtle"
                            size="sm"
                            disabled={actionBusy}
                            onClick={() => {
                              setActionBusy(true);
                              void request("local", {
                                method: "context_refresh",
                                scope: "global",
                                uri: selectedItemSummary.uri,
                              })
                                .then((res) => {
                                  if (res.kind === "context_item") {
                                    setDetail(res.detail);
                                  }
                                  return loadCatalog(true);
                                })
                                .catch((cause) => setPageError(message(cause)))
                                .finally(() => setActionBusy(false));
                            }}
                          >
                            <RefreshCw size={13} />
                            同步
                          </Button>
                        )}

                      {onReferenceToChat && (
                        <Button
                          variant="elevated"
                          size="sm"
                          onClick={() => {
                            onReferenceToChat(selectedItemSummary);
                            onClose();
                          }}
                        >
                          <AtSign size={13} />
                          引用到对话
                        </Button>
                      )}

                      <IconButton
                        ref={moreBtnRef}
                        label="更多操作"
                        size="sm"
                        aria-haspopup="menu"
                        aria-expanded={moreMenuOpen}
                        onClick={() => setMoreMenuOpen((v) => !v)}
                      >
                        <MoreHorizontal size={15} />
                      </IconButton>
                      <Popover
                        open={moreMenuOpen}
                        label="上下文条目操作"
                        role="menu"
                        align="end"
                        minWidth={190}
                        anchorRef={moreBtnRef}
                        onClose={() => setMoreMenuOpen(false)}
                      >
                        <MenuRow
                          leading={<Copy size={14} />}
                          onClick={() => {
                            setMoreMenuOpen(false);
                            void copyText(selectedItemSummary.uri);
                          }}
                        >
                          复制 ctx:// URI
                        </MenuRow>
                        {detail && (
                          <MenuRow
                            leading={<FileText size={14} />}
                            onClick={() => {
                              setMoreMenuOpen(false);
                              void copyText(detail.envelope);
                            }}
                          >
                            复制来源信封全文
                          </MenuRow>
                        )}
                        {selectedItemSummary.deletable && (
                          <>
                            <MenuSeparator />
                            <MenuRow
                              leading={<Trash2 size={14} />}
                              danger
                              onClick={() => {
                                setMoreMenuOpen(false);
                                const delHost =
                                  selectedItemSummary.uri.startsWith(
                                    "ctx://global/",
                                  )
                                    ? "local"
                                    : effectiveRpcHostId;
                                setActionBusy(true);
                                const runDelete = async () => {
                                  await request(delHost, {
                                    method: "context_delete_item",
                                    uri: selectedItemSummary.uri,
                                    project_id:
                                      scope === "project"
                                        ? targetProjectId
                                        : undefined,
                                  });
                                  if (
                                    selectedItemSummary.kind === "peer_link" &&
                                    targetProjectId &&
                                    selectedItemSummary.origin_host_id &&
                                    selectedItemSummary.origin_project_id
                                  ) {
                                    const revokePayload = {
                                      method: "context_hub_sync_grant" as const,
                                      origin_host_id: effectiveRpcHostId,
                                      origin_project_id: targetProjectId,
                                      origin_path_fingerprint: "",
                                      target_host_id:
                                        selectedItemSummary.origin_host_id,
                                      target_project_id:
                                        selectedItemSummary.origin_project_id,
                                      target_path_fingerprint: "",
                                      revoke: true,
                                    };
                                    if (state.isHostConnected("local")) {
                                      await request(
                                        "local",
                                        revokePayload,
                                      ).catch(() => undefined);
                                    }
                                    if (
                                      selectedItemSummary.origin_host_id !==
                                        "local" &&
                                      selectedItemSummary.origin_host_id !==
                                        effectiveRpcHostId &&
                                      state.isHostConnected(
                                        selectedItemSummary.origin_host_id,
                                      )
                                    ) {
                                      await request(
                                        selectedItemSummary.origin_host_id,
                                        revokePayload,
                                      ).catch(() => undefined);
                                    }
                                  }
                                };
                                void runDelete()
                                  .then(() => loadCatalog(false))
                                  .catch((cause) =>
                                    setPageError(message(cause)),
                                  )
                                  .finally(() => setActionBusy(false));
                              }}
                            >
                              {selectedItemSummary.kind === "peer_link"
                                ? "解除此项目关联"
                                : selectedItemSummary.kind === "note"
                                  ? "删除此笔记"
                                  : "移除此上下文条目"}
                            </MenuRow>
                          </>
                        )}
                      </Popover>

                      <Segmented
                        label="视图模式"
                        size="sm"
                        value={readerMode}
                        options={[
                          { value: "read", label: "阅读" },
                          { value: "envelope", label: "信封" },
                        ]}
                        onChange={(v) =>
                          setReaderMode(v as "read" | "envelope")
                        }
                      />
                    </div>
                  ) : null}
                </Subbar>

                <div className="context-reader-scroll">
                  {!selectedItemSummary ? (
                    <EmptyState
                      icon={<FileText size={20} />}
                      title="在左侧选择一个上下文条目进行查阅"
                      description="支持按章节切分预览 Markdown 文档，或切换「信封」核对投递给 Agent 的 <continue-context> 隔离边界。"
                    />
                  ) : (
                    <article className="context-reader-article">
                      <h1 className="context-article-title">
                        {selectedItemSummary.title}
                      </h1>
                      <div className="context-article-meta">
                        <span>{selectedItemSummary.connector_name}</span>
                        <span>·</span>
                        <span>{selectedItemSummary.breadcrumb}</span>
                        <span>·</span>
                        <span>
                          ~{selectedItemSummary.token_estimate} tokens
                        </span>
                        {selectedItemSummary.line_start &&
                          selectedItemSummary.line_end && (
                            <>
                              <span>·</span>
                              <span>
                                L{selectedItemSummary.line_start}–
                                {selectedItemSummary.line_end}
                              </span>
                            </>
                          )}
                      </div>

                      <Well className="context-provenance-strip">
                        <span>
                          信任等级：
                          <code>
                            {selectedItemSummary.trust_tier.replace(/_/g, "-")}
                          </code>
                          {selectedItemSummary.staleness_anchor
                            ? ` · 锚点 ${selectedItemSummary.staleness_anchor}`
                            : ""}
                        </span>
                        <span>
                          按需拉取：
                          <code>
                            latte-context read &quot;{selectedItemSummary.uri}
                            &quot;
                          </code>
                        </span>
                      </Well>

                      {detail && detail.sections.length > 1 && (
                        <div
                          className="context-sections-bar"
                          aria-label="文档章节切片"
                        >
                          <button
                            type="button"
                            className="context-section-chip"
                            data-active={!selectedSection ? "true" : undefined}
                            onClick={() => setSelectedSection(undefined)}
                          >
                            全文
                          </button>
                          {detail.sections.map((sec) => (
                            <button
                              key={sec.id}
                              type="button"
                              className="context-section-chip"
                              data-active={
                                selectedSection === sec.id ? "true" : undefined
                              }
                              onClick={() => setSelectedSection(sec.id)}
                            >
                              {sec.heading}
                            </button>
                          ))}
                        </div>
                      )}

                      {detailLoading && !detail ? (
                        <p
                          style={{
                            color: "var(--color-text-muted)",
                            fontSize: 13,
                          }}
                        >
                          正在读取上下文内容…
                        </p>
                      ) : detail ? (
                        readerMode === "envelope" ? (
                          <pre className="context-envelope-pre">
                            {detail.envelope}
                          </pre>
                        ) : (
                          <div className="context-markdown-body markdown">
                            <ReactMarkdown
                              remarkPlugins={[
                                REMARK_GFM_PLUGIN,
                                remarkCjkFriendlyAttention,
                              ]}
                              components={{
                                a: ({ children, href }) => (
                                  <span title={href}>{children}</span>
                                ),
                                img: ({ alt }) => <span>{alt || "图片"}</span>,
                              }}
                            >
                              {detail.body}
                            </ReactMarkdown>
                          </div>
                        )
                      ) : null}
                    </article>
                  )}
                </div>
              </>
            )}
          </section>
        </div>
      )}

      {/* Dialogs */}
      <ContextNoteDialog
        open={noteDialog.open}
        scope={noteDialog.scope}
        projectName={noteDialog.projectName}
        editing={noteDialog.editing}
        busy={actionBusy}
        error={noteSaveError}
        onClose={() => {
          setNoteSaveError("");
          setNoteDialog((prev) => ({
            ...prev,
            open: false,
            existingUri: undefined,
            editing: null,
          }));
        }}
        onSave={({ noteId, title, body }) => {
          setActionBusy(true);
          setNoteSaveError("");
          void request(noteDialog.hostId, {
            method: "context_upsert_note",
            scope: noteDialog.scope,
            project_id:
              noteDialog.scope === "project" ? noteDialog.projectId : undefined,
            note_id: noteId,
            existing_uri: noteDialog.existingUri,
            title,
            body,
          })
            .then((res) => {
              setNoteDialog((prev) => ({
                ...prev,
                open: false,
                existingUri: undefined,
                editing: null,
              }));
              if (res.kind === "context_item") {
                setSelectedUri(res.detail.item.uri);
                setDetail(res.detail);
              }
              return loadCatalog(true);
            })
            .catch((cause) => setNoteSaveError(message(cause)))
            .finally(() => setActionBusy(false));
        }}
      />

      <ContextResolveUrlDialog
        open={resolveDialogOpen}
        busy={actionBusy}
        error={resolveError}
        onClose={() => setResolveDialogOpen(false)}
        onResolve={(url) => {
          setActionBusy(true);
          setResolveError("");
          void request("local", {
            method: "context_resolve_url",
            url_or_uri: url,
          })
            .then((res) => {
              setResolveDialogOpen(false);
              if (res.kind === "context_item") {
                setScope("global");
                setSelectedUri(res.detail.item.uri);
                setDetail(res.detail);
              }
              return loadCatalog(true);
            })
            .catch((cause) => setResolveError(message(cause)))
            .finally(() => setActionBusy(false));
        }}
      />

      <ContextWatchedDocsDialog
        open={watchedDocsOpen}
        config={projectConfig}
        busy={actionBusy}
        onClose={() => setWatchedDocsOpen(false)}
        onSave={(input) => {
          if (!targetProjectId) return;
          setActionBusy(true);
          void request(targetHostId, {
            method: "context_save_project_config",
            input: {
              project_id: targetProjectId,
              watched_dirs: input.clearHostOverride
                ? undefined
                : input.watchedDirs,
              include_globs: input.clearHostOverride
                ? undefined
                : input.includeGlobs,
              exclude_globs: input.clearHostOverride
                ? undefined
                : input.excludeGlobs,
              respect_gitignore: input.clearHostOverride
                ? undefined
                : input.respectGitignore,
              clear_host_override: Boolean(input.clearHostOverride),
            },
          })
            .then(() => {
              setWatchedDocsOpen(false);
              return loadCatalog(true);
            })
            .catch((cause) => setPageError(message(cause)))
            .finally(() => setActionBusy(false));
        }}
      />

      <ContextBindPeerDialog
        open={bindPeerOpen}
        currentHostId={targetHostId}
        currentProject={currentProject}
        hosts={state.hosts}
        projects={state.projects}
        busy={actionBusy}
        onClose={() => setBindPeerOpen(false)}
        onBind={(peerProj, peerHostName) => {
          if (!targetProjectId) return;
          setActionBusy(true);
          const bindWithFingerprint = async () => {
            let peerFp = "";
            if (state.isHostConnected(peerProj.hostId)) {
              const peerCat = await request(peerProj.hostId, {
                method: "context_catalog",
                scope: "project",
                project_id: peerProj.id,
                limit: 0,
              });
              if (
                peerCat.kind === "context_catalog" &&
                peerCat.project_config
              ) {
                peerFp = peerCat.project_config.path_fingerprint;
              }
            }
            const bindRes = await request(targetHostId, {
              method: "context_bind_peer",
              project_id: targetProjectId,
              peer_host_id: peerProj.hostId,
              peer_host_name: peerHostName,
              peer_project_id: peerProj.id,
              peer_project_name: peerProj.name,
              peer_project_path: peerProj.path,
              peer_path_fingerprint: peerFp,
            });
            const originFp =
              bindRes.kind === "context_project_config"
                ? bindRes.config.path_fingerprint
                : (projectConfig?.path_fingerprint ?? "");
            if (originFp && peerFp) {
              const syncPayload = {
                method: "context_hub_sync_grant" as const,
                origin_host_id: targetHostId,
                origin_project_id: targetProjectId,
                origin_path_fingerprint: originFp,
                target_host_id: peerProj.hostId,
                target_project_id: peerProj.id,
                target_path_fingerprint: peerFp,
                revoke: false,
              };
              if (state.isHostConnected("local")) {
                await request("local", syncPayload);
              }
              if (
                peerProj.hostId !== "local" &&
                peerProj.hostId !== targetHostId &&
                state.isHostConnected(peerProj.hostId)
              ) {
                await request(peerProj.hostId, syncPayload);
              }
            }
          };
          void bindWithFingerprint()
            .then(() => {
              setBindPeerOpen(false);
              return loadCatalog(true);
            })
            .catch((cause) => setPageError(message(cause)))
            .finally(() => setActionBusy(false));
        }}
      />

      <ContextGlobalSourcesDialog
        open={globalSourcesOpen}
        hostName={targetHostName}
        connectors={
          desktopGlobalConnectors.length > 0
            ? desktopGlobalConnectors
            : connectors
        }
        envConfig={envConfig}
        projectConfig={projectConfig}
        busy={actionBusy}
        onClose={() => setGlobalSourcesOpen(false)}
        onSave={(input) => {
          if (!targetProjectId) return;
          setActionBusy(true);
          const savePolicies = async () => {
            await request("local", {
              method: "context_save_env_defaults",
              default_global_connectors: input.envDefaults,
            });
            if (targetHostId !== "local") {
              await request(targetHostId, {
                method: "context_save_env_defaults",
                default_global_connectors: input.envDefaults,
              }).catch(() => undefined);
            }
            const projRes = await request(targetHostId, {
              method: "context_save_project_config",
              input: {
                project_id: targetProjectId,
                clear_host_override: false,
                inherit_env_defaults: input.inheritEnvDefaults,
                enabled_global_connectors: input.enabledGlobalConnectors,
                disabled_global_connectors: input.disabledGlobalConnectors,
              },
            });
            const fp =
              projRes.kind === "context_project_config"
                ? projRes.config.path_fingerprint
                : (projectConfig?.path_fingerprint ?? "");
            if (fp && state.isHostConnected("local")) {
              await request("local", {
                method: "context_hub_sync_project_policy",
                host_id: targetHostId,
                project_id: targetProjectId,
                path_fingerprint: fp,
                inherit_env_defaults: input.inheritEnvDefaults,
                enabled_global_connectors: input.enabledGlobalConnectors,
                disabled_global_connectors: input.disabledGlobalConnectors,
                bootstrap_only: false,
              });
            }
          };
          void savePolicies()
            .then(() => {
              setGlobalSourcesOpen(false);
              return loadCatalog(true);
            })
            .catch((cause) => setPageError(message(cause)))
            .finally(() => setActionBusy(false));
        }}
      />

      <ContextSplitFlowAuthDialog
        open={Boolean(authConnector)}
        connector={authConnector}
        verifying={Boolean(
          authConnector && connectorBusyId === authConnector.id,
        )}
        feedback={authFeedback}
        onClose={() => setAuthConnector(null)}
        onVerify={(cid) => {
          setConnectorBusyId(cid);
          setAuthFeedback(null);
          void request("local", {
            method: "context_test_connector",
            connector_id: cid,
          })
            .then((res) => {
              if (res.kind === "context_connector_tested") {
                setAuthFeedback({
                  ok: res.result.ok,
                  message: res.result.message,
                });
                if (res.result.ok) {
                  setTimeout(() => setAuthConnector(null), 900);
                }
              }
              return loadCatalog(true);
            })
            .catch((cause) =>
              setAuthFeedback({ ok: false, message: message(cause) }),
            )
            .finally(() => setConnectorBusyId(null));
        }}
      />
    </main>
  );
}
