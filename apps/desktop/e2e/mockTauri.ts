import type { Page } from "@playwright/test";
import type { Host } from "../src/api";
import type {
  DetachedCloseRequestPayload,
  DetachedHandoffAckPayload,
  DetachedParentActionPayload,
  DetachedWindowBoundsHint,
  DetachedWindowPayload,
  DetachedWindowSummary,
  DetachedWorkspaceContextPayload,
  DetachedWorkspaceReboundPayload,
  DockBackRequest,
  DockEventEnvelope,
  OpenDetachedWindowResult,
} from "../src/detachedWindows";
import { isDetachedWindowLabel } from "../src/detachedWindows";
import type {
  AgentEnvironment,
  AgentInfo,
  ConnectorSummary,
  ContextItemDetail,
  Event,
  EventKind,
  FileEntry,
  GitChange,
  ManagedSkill,
  Project,
  Provider,
  QueuedMessage,
  Request,
  Response,
  Session,
  TerminalInfo,
} from "../src/protocol";

export interface RecordedHostRequest {
  hostId: string;
  request: Request;
}

export interface MockTerminalState {
  info: TerminalInfo;
  buffer: number[];
  cols: number;
  rows: number;
  lineBuffer: string;
}

export class MockWorkbenchHost {
  remoteHosts: Host[] = [];
  projectsByHost = new Map<string, Project[]>([
    [
      "local",
      [
        {
          id: "proj-continue",
          name: "continue",
          path: "/Users/dev/continue",
        },
      ],
    ],
  ]);
  sessions = new Map<string, Session>();
  events = new Map<string, Event[]>();
  filesByDir = new Map<string, FileEntry[]>([
    [
      "",
      [
        { name: "README.md", path: "README.md", directory: false },
        { name: "src", path: "src", directory: true },
      ],
    ],
    ["src", [{ name: "App.tsx", path: "src/App.tsx", directory: false }]],
  ]);
  fileContents = new Map<string, string>([
    ["README.md", "# Continue\nModular E2E architecture.\n"],
    ["src/App.tsx", "export default function App() { return null; }\n"],
  ]);
  gitChanges: GitChange[] = [
    {
      path: "README.md",
      previous_path: null,
      section: "unstaged",
      status: "M",
    },
  ];
  providers: Provider[] = [];
  skills: ManagedSkill[] = [
    {
      id: "platform:continue-context",
      name: "continue-context",
      description: "Built-in Continue context skill",
      scope: "platform",
      state: "enabled",
      directory: null,
      origin: "Continue",
    },
  ];
  contextConnectors: ConnectorSummary[] = [
    {
      id: "builtin:notes",
      name: "自定义笔记",
      description: "跨项目工程规范与自定义 Markdown 上下文卡片",
      origin: "builtin",
      runtime: "builtin",
      scope: "global",
      capabilities: ["read", "search", "write"],
      enabled: true,
      status: "connected",
      item_count: 1,
      match_urls: [],
    },
    {
      id: "builtin:project-docs",
      name: "项目文档",
      description: "自动追踪受监听仓库目录",
      origin: "builtin",
      runtime: "builtin",
      scope: "project",
      capabilities: ["watch", "read", "search"],
      enabled: true,
      status: "connected",
      item_count: 1,
      match_urls: [],
    },
  ];
  contextItems = new Map<string, ContextItemDetail>([
    [
      "ctx://global/note/rust-safety",
      {
        item: {
          uri: "ctx://global/note/rust-safety",
          scope_kind: "global",
          scope_id: "global",
          connector_id: "builtin:notes",
          connector_name: "自定义笔记",
          kind: "note",
          title: "Rust 2024 安全与错误处理约定",
          breadcrumb: "全局自定义笔记",
          summary: "禁用 unsafe；开启 Clippy 警告拒绝。",
          trust_tier: "user_authored",
          token_estimate: 32,
          source_updated_at: 1000,
          ingested_at: 1000,
          editable: true,
          deletable: true,
          cached_fallback: false,
        },
        body: "# Rust 2024 安全约定\n- 禁用 unsafe\n- 优先有界 I/O",
        envelope:
          '<continue-context\n  uri="ctx://global/note/rust-safety"\n  connector="builtin:notes"\n  trust="user-authored">\n# Rust 2024 安全约定\n- 禁用 unsafe\n- 优先有界 I/O\n</continue-context>',
        sections: [],
        related_uris: [],
        truncated: false,
      },
    ],
    [
      "ctx://local/continue/doc/docs/architecture.md",
      {
        item: {
          uri: "ctx://local/continue/doc/docs/architecture.md",
          scope_kind: "project",
          scope_id: "proj-continue",
          connector_id: "builtin:project-docs",
          connector_name: "项目文档",
          kind: "project_doc",
          title: "Continue Architecture",
          breadcrumb: "docs/architecture.md > Duplex Channel",
          summary: "Single-pipe full-duplex SSH transport.",
          rel_path: "docs/architecture.md",
          line_start: 1,
          line_end: 18,
          trust_tier: "project_authoritative",
          staleness_anchor: "a1b2c3d4",
          token_estimate: 64,
          source_updated_at: 1000,
          ingested_at: 1000,
          origin_host_id: "local",
          origin_host_name: "本机",
          origin_project_id: "proj-continue",
          origin_project_name: "continue",
          origin_project_path: "/Users/dev/continue",
          editable: false,
          deletable: false,
          cached_fallback: false,
        },
        body: "# Continue Architecture\n\n## Duplex Channel\nReverse queries capped at 4 concurrent in-flight.",
        envelope:
          '<continue-context\n  uri="ctx://local/continue/doc/docs/architecture.md"\n  connector="builtin:project-docs"\n  trust="project-authoritative">\n# Continue Architecture\n\n## Duplex Channel\nReverse queries capped at 4 concurrent in-flight.\n</continue-context>',
        sections: [
          {
            id: "continue-architecture",
            heading: "Continue Architecture",
            line_start: 1,
            line_end: 4,
          },
          {
            id: "duplex-channel",
            heading: "Duplex Channel",
            line_start: 3,
            line_end: 4,
          },
        ],
        related_uris: [],
        truncated: false,
      },
    ],
  ]);
  terminals = new Map<string, MockTerminalState>();
  queuesBySession = new Map<
    string,
    { entries: QueuedMessage[]; paused: boolean; reason: string | null }
  >();
  recordedRequests: RecordedHostRequest[] = [];
  connectAttempts = 0;
  connectedHostsLog: Array<{ callerLabel: string; host: Host }> = [];
  agentsByHost = new Map<string, AgentInfo[]>();
  loadHostsDelayMs = 0;
  disconnectedHosts = new Set<string>();
  nextTurnMode: "complete" | "approval" | "running" = "complete";
  delayAdmission = false;
  createSessionDelayMs = 0;
  failNextSendConnectionLost = false;
  failNextCloseTerminal = false;
  dropDockEvents = false;
  dockTimeoutMs = 1200;
  focusedWindowLabels: string[] = [];
  closedDetachedLabels: string[] = [];
  lastOpenedBounds?: DetachedWindowBoundsHint;

  private attachedPages = new Map<string, Page>();
  private sessionHosts = new Map<string, string>();
  private browserChildWebviews = new Map<string, Set<string>>();
  private pendingDocks = new Map<
    string,
    { resolve: () => void; reject: (error: Error) => void }
  >();
  private pendingParentActions = new Map<
    string,
    { resolve: () => void; reject: (error: Error) => void }
  >();
  private detachedRecords = new Map<
    string,
    {
      payload: DetachedWindowPayload;
      sourceLabel: string;
      handoffId?: string;
      closingRequested: boolean;
      closeApproved: boolean;
      closeSeq: number;
      closeJsHandledSeq: number;
    }
  >();

  private seq = 1;
  private queueRevision = 1;
  private terminalCounter = 1;
  private encoder = new TextEncoder();
  private decoder = new TextDecoder();

  appendTerminalOutput(terminalId: string, text: string): void {
    const term = this.terminals.get(terminalId);
    if (!term) return;
    term.buffer.push(...this.encoder.encode(text));
  }

  appendEvent(sessionId: string, kind: EventKind): Event {
    const entry: Event = {
      seq: this.seq++,
      session_id: sessionId,
      at: Date.now() / 1000,
      event: kind,
    };
    const list = this.events.get(sessionId) ?? [];
    list.push(entry);
    this.events.set(sessionId, list);
    return entry;
  }

  seedSession(
    partial: Partial<Session> & { id: string; project_id: string },
    hostId = "local",
  ): Session {
    const session: Session = {
      title: "New Task",
      agent: "claude",
      native_id: "native-1",
      model: "claude-sonnet-4-5",
      effort: null,
      permission_mode: null,
      status: "ready",
      created_at: 1000,
      custom_title: false,
      title_requested: false,
      pinned_at: null,
      unread: false,
      archived: false,
      agent_session_open: true,
      agent_session_busy: false,
      ...partial,
    };
    this.sessions.set(session.id, session);
    this.sessionHosts.set(session.id, hostId);
    if (!this.events.has(session.id)) this.events.set(session.id, []);
    return session;
  }

  getChildBrowserWebviews(windowLabel: string): string[] {
    return Array.from(this.browserChildWebviews.get(windowLabel) ?? []);
  }

  isWorkbenchWindowAlive(label: string): boolean {
    if (label !== "main" && !isDetachedWindowLabel(label)) return false;
    if (label === "main") return true;
    const rec = this.detachedRecords.get(label);
    return Boolean(rec && !rec.closeApproved);
  }

  isWindowInitAcked(label: string): boolean {
    const rec = this.detachedRecords.get(label);
    return Boolean(rec && !rec.handoffId);
  }

  async install(page: Page, windowLabel = "main"): Promise<void> {
    this.attachedPages.set(windowLabel, page);
    page.on("close", () => {
      if (this.attachedPages.get(windowLabel) === page) {
        this.attachedPages.delete(windowLabel);
      }
    });
    await page.exposeBinding(
      "__continueMockInvoke",
      async (_source, cmd: string, args: Record<string, unknown> = {}) => {
        try {
          return {
            ok: true,
            value: await this.handleInvoke(cmd, args, windowLabel),
          };
        } catch (cause) {
          return {
            ok: false,
            error: cause instanceof Error ? cause.message : String(cause),
          };
        }
      },
    );

    await page.addInitScript((label: string) => {
      type ListenerTarget = {
        kind?: string;
        label?: string;
      };
      type EmitTarget =
        | { mode: "global" }
        | { mode: "workbench-broadcast" }
        | { mode: "targeted-webview"; label: string };
      type ListenerEntry = {
        id: number;
        target: ListenerTarget;
      };

      const callbacks = new Map<number, (data: unknown) => unknown>();
      const listeners = new Map<string, ListenerEntry[]>();
      let nextId = 1;

      function isWorkbenchLabel(candidate: string | undefined): boolean {
        if (!candidate) return false;
        if (candidate === "main") return true;
        return /^detached-[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i.test(
          candidate,
        );
      }

      // Replicates tauri 2.11.6 `crates/tauri/src/event/listener.rs` `match_any_or_filter`:
      // `*target == EventTarget::Any || filter(target)`!
      // Any untargeted JS `listen()` registers `{ kind: "Any" }` and therefore receives
      // targeted `emit_to` events across ALL open windows unless explicitly bound to
      // `{ target: { kind: "Webview", label } }`.
      function matchesTauriEventTarget(
        listenerTarget: ListenerTarget,
        emitTarget: EmitTarget,
      ): boolean {
        const kind = listenerTarget?.kind ?? "Any";
        if (kind === "Any") {
          return true;
        }
        if (emitTarget.mode === "global") {
          return true;
        }
        if (emitTarget.mode === "workbench-broadcast") {
          return kind === "Webview" && isWorkbenchLabel(listenerTarget.label);
        }
        // Targeted `EventTarget::webview(targetLabel)`
        if (kind === "Webview" || kind === "AnyLabel") {
          return listenerTarget.label === emitTarget.label;
        }
        return false;
      }

      function transformCallback(
        callback?: (data: unknown) => unknown,
        once = false,
      ): number {
        const id = nextId++;
        callbacks.set(id, (data) => {
          if (once) callbacks.delete(id);
          return callback?.(data);
        });
        return id;
      }

      function unregisterCallback(id: number) {
        callbacks.delete(id);
      }

      function runCallback(id: number, data: unknown) {
        callbacks.get(id)?.(data);
      }

      function deliverEvent(
        event: string,
        payload: unknown,
        emitTarget: EmitTarget,
      ) {
        for (const entry of [...(listeners.get(event) ?? [])]) {
          if (matchesTauriEventTarget(entry.target, emitTarget)) {
            runCallback(entry.id, { event, id: entry.id, payload });
          }
        }
      }

      async function invoke(cmd: string, args: Record<string, unknown> = {}) {
        if (cmd === "plugin:event|listen") {
          const event = String(args.event ?? "");
          const handler = Number(args.handler);
          const rawTarget = args.target as ListenerTarget | undefined;
          const target: ListenerTarget =
            rawTarget && typeof rawTarget === "object" && rawTarget.kind
              ? { kind: String(rawTarget.kind), label: rawTarget.label }
              : { kind: "Any" };
          const list = listeners.get(event) ?? [];
          list.push({ id: handler, target });
          listeners.set(event, list);
          return handler;
        }
        if (cmd === "plugin:event|unlisten") {
          const event = String(args.event ?? "");
          const id = Number(args.eventId ?? args.id);
          const list = listeners.get(event);
          if (list) {
            const idx = list.findIndex((item) => item.id === id);
            if (idx >= 0) list.splice(idx, 1);
          }
          return null;
        }
        if (cmd === "plugin:event|emit") {
          const event = String(args.event ?? "");
          deliverEvent(event, args.payload, { mode: "global" });
          return null;
        }
        if (cmd === "plugin:event|emit_to") {
          const event = String(args.event ?? "");
          const rawTarget = args.target;
          const targetLabel =
            typeof rawTarget === "string"
              ? rawTarget
              : ((rawTarget as { label?: string } | undefined)?.label ?? "");
          deliverEvent(event, args.payload, {
            mode: "targeted-webview",
            label: targetLabel,
          });
          return null;
        }
        const bridge = (
          window as unknown as {
            __continueMockInvoke: (
              command: string,
              payload: Record<string, unknown>,
            ) => Promise<
              { ok: true; value: unknown } | { ok: false; error: string }
            >;
          }
        ).__continueMockInvoke;
        const result = await bridge(cmd, args);
        if (!result.ok) throw result.error;
        return result.value;
      }

      Object.assign(window, {
        __continueDeliverTauriEvent: (
          event: string,
          payload: unknown,
          emitTarget: EmitTarget = { mode: "global" },
        ) => {
          deliverEvent(event, payload, emitTarget);
        },
        __TAURI_INTERNALS__: {
          invoke,
          transformCallback,
          unregisterCallback,
          runCallback,
          callbacks,
          metadata: {
            currentWindow: { label },
            currentWebview: { windowLabel: label, label },
          },
        },
        __TAURI_EVENT_PLUGIN_INTERNALS__: {
          unregisterListener(_event: string, id: number) {
            unregisterCallback(id);
          },
        },
      });
    }, windowLabel);
  }

  private scheduleEmit(work: () => Promise<void>): void {
    setTimeout(() => {
      void work();
    }, 0);
  }

  /**
   * Simulates Tauri 2.11.6 `app.emit_to(EventTarget::webview(label), event, payload)` by
   * evaluating the event filter across EVERY open window/page (catching any untargeted
   * `EventTarget::Any` listener leak across sibling windows).
   */
  async emitToWindow(
    label: string,
    event: string,
    payload: unknown,
  ): Promise<void> {
    const emitTarget = { mode: "targeted-webview" as const, label };
    for (const page of Array.from(this.attachedPages.values())) {
      if (page.isClosed()) continue;
      await page
        .evaluate(
          ([ev, data, target]) => {
            const deliver = (
              window as unknown as {
                __continueDeliverTauriEvent?: (
                  name: string,
                  val: unknown,
                  et: { mode: "targeted-webview"; label: string },
                ) => void;
              }
            ).__continueDeliverTauriEvent;
            deliver?.(ev, data, target);
          },
          [event, payload, emitTarget] as const,
        )
        .catch(() => undefined);
    }
  }

  /**
   * Simulates single-pass `app.emit_filter(event, payload, is_workbench_webview)`:
   * each open page evaluates the broadcast filter once (no N-times multiplication).
   */
  async emitToAllWindows(event: string, payload: unknown): Promise<void> {
    const emitTarget = { mode: "workbench-broadcast" as const };
    for (const page of Array.from(this.attachedPages.values())) {
      if (page.isClosed()) continue;
      await page
        .evaluate(
          ([ev, data, target]) => {
            const deliver = (
              window as unknown as {
                __continueDeliverTauriEvent?: (
                  name: string,
                  val: unknown,
                  et: { mode: "workbench-broadcast" },
                ) => void;
              }
            ).__continueDeliverTauriEvent;
            deliver?.(ev, data, target);
          },
          [event, payload, emitTarget] as const,
        )
        .catch(() => undefined);
    }
  }

  async requestDetachedTabClose(label: string): Promise<void> {
    const rec = this.detachedRecords.get(label);
    if (!rec) return;
    const alreadyRequested = rec.closingRequested;
    if (!alreadyRequested) {
      rec.closeSeq += 1;
      rec.closingRequested = true;
    }
    if (!alreadyRequested) {
      const payload: DetachedCloseRequestPayload = { seq: rec.closeSeq };
      await this.emitToWindow(
        label,
        "continue:detached-tab-close-requested",
        payload,
      );
    }
  }

  async closeDetachedTaskWindow(label: string): Promise<void> {
    this.attachedPages.delete(label);
    this.browserChildWebviews.delete(label);
    this.detachedRecords.delete(label);
    await this.emitToAllWindows(
      "continue:detached-windows-changed",
      this.getDetachedSummaries(),
    );
    this.closedDetachedLabels.push(label);
  }

  getDetachedSummaries(): DetachedWindowSummary[] {
    const list: DetachedWindowSummary[] = [];
    for (const [label, rec] of this.detachedRecords.entries()) {
      if (rec.closeApproved) continue;
      const p = rec.payload;
      if (p.kind === "task") {
        list.push({
          label,
          kind: "task",
          hostId: p.hostId,
          projectId: p.projectId || null,
          sessionId: p.sessionId,
          workspaceId: p.sessionId,
          tabId: null,
          tabKind: null,
          title: p.title,
        });
      } else {
        const tabProjectId =
          p.parentProjectId && p.parentProjectId.length > 0
            ? p.parentProjectId
            : (p.project?.id ?? null);
        list.push({
          label,
          kind: "tab",
          hostId: p.hostId,
          projectId: tabProjectId,
          sessionId: p.sessionId ?? null,
          workspaceId: p.workspaceId,
          tabId: p.tabId,
          tabKind: p.tabKind,
          title: p.tabTitle,
        });
      }
    }
    return list;
  }

  private async handleInvoke(
    cmd: string,
    args: Record<string, unknown>,
    callerLabel = "main",
  ): Promise<
    | Response
    | Host[]
    | string[]
    | boolean
    | AgentEnvironment
    | Record<string, AgentEnvironment>
    | DetachedWindowSummary[]
    | DetachedWindowPayload
    | OpenDetachedWindowResult
    | null
  > {
    if (cmd === "browser_create") {
      const id = String(args.id ?? "");
      if (id) {
        const set = this.browserChildWebviews.get(callerLabel) ?? new Set();
        set.add(`browser-${id}`);
        this.browserChildWebviews.set(callerLabel, set);
      }
      return null;
    }
    if (cmd === "browser_close") {
      const id = String(args.id ?? "");
      if (id) {
        const set = this.browserChildWebviews.get(callerLabel);
        set?.delete(`browser-${id}`);
        if (set && set.size === 0) {
          this.browserChildWebviews.delete(callerLabel);
        }
      }
      return null;
    }
    if (cmd === "list_detached_windows") {
      return this.getDetachedSummaries();
    }
    if (cmd === "open_detached_window") {
      const payload = args.payload as DetachedWindowPayload;
      this.lastOpenedBounds = args.bounds as
        DetachedWindowBoundsHint | undefined;
      for (const [existingLabel, rec] of this.detachedRecords.entries()) {
        if (rec.closingRequested || rec.closeApproved) continue;
        if (!this.isWorkbenchWindowAlive(existingLabel)) continue;
        if (
          payload.kind === "task" &&
          rec.payload.kind === "task" &&
          rec.payload.hostId === payload.hostId &&
          rec.payload.sessionId === payload.sessionId
        ) {
          this.focusedWindowLabels.push(existingLabel);
          const windows = this.getDetachedSummaries();
          this.scheduleEmit(() =>
            this.emitToAllWindows("continue:detached-windows-changed", windows),
          );
          return {
            label: existingLabel,
            reused: true,
            handoffId: null,
            windows,
          };
        }
        if (
          payload.kind === "tab" &&
          rec.payload.kind === "tab" &&
          rec.payload.workspaceId === payload.workspaceId &&
          rec.payload.tabId === payload.tabId
        ) {
          rec.payload = {
            ...rec.payload,
            tab: payload.tab,
            tabTitle: payload.tabTitle || rec.payload.tabTitle,
          };
          this.focusedWindowLabels.push(existingLabel);
          const windows = this.getDetachedSummaries();
          this.scheduleEmit(async () => {
            await this.emitToWindow(
              existingLabel,
              "continue:detached-tab-updated",
              payload.tab,
            );
            await this.emitToAllWindows(
              "continue:detached-windows-changed",
              windows,
            );
          });
          return {
            label: existingLabel,
            reused: true,
            handoffId: null,
            windows,
          };
        }
      }
      const label = `detached-${globalThis.crypto.randomUUID()}`;
      const handoffId = globalThis.crypto.randomUUID();
      const cloned = structuredClone(payload);
      cloned.handoffId = handoffId;
      this.detachedRecords.set(label, {
        payload: cloned,
        sourceLabel: callerLabel,
        handoffId,
        closingRequested: false,
        closeApproved: false,
        closeSeq: 0,
        closeJsHandledSeq: 0,
      });
      const windows = this.getDetachedSummaries();
      this.scheduleEmit(() =>
        this.emitToAllWindows("continue:detached-windows-changed", windows),
      );
      return { label, reused: false, handoffId, windows };
    }
    if (cmd === "detached_window_init") {
      const label = String(args.label ?? "");
      if (!isDetachedWindowLabel(label) || label !== callerLabel) {
        throw new Error("仅允许独立窗口读取自身初始化上下文");
      }
      const rec = this.detachedRecords.get(label);
      if (!rec) return null;
      return structuredClone(rec.payload);
    }
    if (cmd === "ack_detached_window_init") {
      if (!isDetachedWindowLabel(callerLabel)) {
        throw new Error("仅允许独立窗口确认自身初始化完成");
      }
      const rec = this.detachedRecords.get(callerLabel);
      if (!rec) return null;
      if (rec.payload.kind === "task") {
        delete rec.payload.handoffId;
        delete rec.payload.initialDraft;
        delete rec.payload.sideDrafts;
        delete rec.payload.pendingSend;
        delete rec.payload.sideAdmissions;
      } else {
        delete rec.payload.handoffId;
        delete rec.payload.initialSideDraft;
        delete rec.payload.initialSideAdmission;
      }
      const expected =
        typeof args.handoffId === "string" && args.handoffId.length > 0
          ? args.handoffId
          : null;
      if (rec.handoffId && (!expected || expected === rec.handoffId)) {
        const hid = rec.handoffId;
        rec.handoffId = undefined;
        const ackPayload: DetachedHandoffAckPayload = {
          handoffId: hid,
          label: callerLabel,
        };
        const sourceLabel = rec.sourceLabel;
        this.scheduleEmit(() =>
          this.emitToWindow(
            sourceLabel,
            "continue:detached-handoff-acked",
            ackPayload,
          ),
        );
      }
      return null;
    }
    if (cmd === "focus_detached_window") {
      const label = String(args.label ?? "");
      const exists = this.isWorkbenchWindowAlive(label);
      if (exists) {
        this.focusedWindowLabels.push(label);
      } else if (label !== "main") {
        const summaries = this.getDetachedSummaries();
        this.scheduleEmit(() =>
          this.emitToAllWindows("continue:detached-windows-changed", summaries),
        );
      }
      return exists;
    }
    if (cmd === "update_detached_window_meta") {
      const rec = this.detachedRecords.get(callerLabel);
      if (rec) {
        if (typeof args.title === "string" && args.title.trim()) {
          if (rec.payload.kind === "task") rec.payload.title = args.title;
          else rec.payload.tabTitle = args.title;
        }
        if (rec.payload.kind === "tab") {
          if (
            typeof args.tabId === "string" &&
            args.tabId &&
            args.tabId !== rec.payload.tabId
          ) {
            throw new Error("独立标签窗口不允许切换为其他标签身份");
          }
          if (args.tab && typeof args.tab === "object") {
            const candidateId = (args.tab as { id?: string }).id;
            if (candidateId && candidateId !== rec.payload.tabId) {
              throw new Error("独立标签窗口不允许切换为其他标签身份");
            }
            rec.payload.tab = args.tab as DetachedWindowPayload & {
              kind: "tab";
            } extends { tab: infer T }
              ? T
              : never;
          }
        }
        const summaries = this.getDetachedSummaries();
        this.scheduleEmit(() =>
          this.emitToAllWindows("continue:detached-windows-changed", summaries),
        );
      }
      return null;
    }
    if (cmd === "rebind_detached_workspace") {
      const rebound = args.payload as DetachedWorkspaceReboundPayload;
      const affected: string[] = [];
      for (const [label, rec] of this.detachedRecords.entries()) {
        if (
          rec.payload.kind === "tab" &&
          rec.payload.workspaceId === rebound.oldWorkspaceId &&
          rec.payload.hostId === rebound.hostId
        ) {
          rec.payload.workspaceId = rebound.workspaceId;
          rec.payload.parentProjectId = rebound.parentProjectId;
          if (rebound.project) {
            rec.payload.project = rebound.project;
          }
          rec.payload.sessionId = rebound.sessionId;
          rec.payload.session = rebound.session;
          affected.push(label);
        }
      }
      if (affected.length > 0) {
        const summaries = this.getDetachedSummaries();
        this.scheduleEmit(async () => {
          for (const targetLabel of affected) {
            await this.emitToWindow(
              targetLabel,
              "continue:detached-workspace-rebound",
              rebound,
            );
          }
          await this.emitToAllWindows(
            "continue:detached-windows-changed",
            summaries,
          );
        });
      }
      return null;
    }
    if (cmd === "update_detached_workspace_context") {
      const ctx = args.payload as DetachedWorkspaceContextPayload;
      const affected: string[] = [];
      for (const [label, rec] of this.detachedRecords.entries()) {
        if (
          rec.payload.kind === "tab" &&
          rec.payload.workspaceId === ctx.workspaceId &&
          !rec.payload.sessionId
        ) {
          rec.payload.hostId = ctx.hostId;
          rec.payload.hostName = ctx.hostName;
          rec.payload.host = ctx.host;
          rec.payload.parentProjectId = ctx.parentProjectId;
          rec.payload.project = ctx.project;
          affected.push(label);
        }
      }
      if (affected.length > 0) {
        const summaries = this.getDetachedSummaries();
        this.scheduleEmit(async () => {
          for (const targetLabel of affected) {
            await this.emitToWindow(
              targetLabel,
              "continue:detached-workspace-context-updated",
              ctx,
            );
          }
          await this.emitToAllWindows(
            "continue:detached-windows-changed",
            summaries,
          );
        });
      }
      return null;
    }
    if (cmd === "dock_detached_window") {
      const req = args.request as DockBackRequest;
      let targetLabel = "main";
      let eventName = "continue:dock-task";
      if (req.kind === "tab") {
        eventName = "continue:dock-tab";
        if (req.sessionId) {
          for (const [l, rec] of this.detachedRecords.entries()) {
            if (
              !rec.closingRequested &&
              !rec.closeApproved &&
              rec.payload.kind === "task" &&
              rec.payload.hostId === req.hostId &&
              rec.payload.sessionId === req.sessionId
            ) {
              targetLabel = l;
              break;
            }
          }
        }
      }
      if (!this.isWorkbenchWindowAlive(targetLabel)) {
        throw new Error("目标主窗口当前不可用，请稍后重试");
      }
      const dockId = globalThis.crypto.randomUUID();
      const ackPromise = new Promise<void>((resolve, reject) => {
        const timer = setTimeout(() => {
          this.pendingDocks.delete(dockId);
          reject(
            new Error("主窗口尚未就绪，未能确认接收草稿与状态，请稍后重试"),
          );
        }, this.dockTimeoutMs);
        this.pendingDocks.set(dockId, {
          resolve: () => {
            clearTimeout(timer);
            resolve();
          },
          reject: (err) => {
            clearTimeout(timer);
            reject(err);
          },
        });
      });
      void ackPromise.catch(() => undefined);

      const envelope: DockEventEnvelope = { dockId, request: req };
      if (!this.dropDockEvents) {
        this.scheduleEmit(() =>
          this.emitToWindow(targetLabel, eventName, envelope),
        );
      }
      await ackPromise;

      this.attachedPages.delete(callerLabel);
      this.browserChildWebviews.delete(callerLabel);
      this.detachedRecords.delete(callerLabel);
      this.focusedWindowLabels.push(targetLabel);
      const summaries = this.getDetachedSummaries();
      this.scheduleEmit(() =>
        this.emitToAllWindows("continue:detached-windows-changed", summaries),
      );
      this.closedDetachedLabels.push(callerLabel);
      return null;
    }
    if (cmd === "ack_dock_detached_window") {
      const dockId = String(args.dockId ?? "");
      const waiter = this.pendingDocks.get(dockId);
      if (waiter) {
        this.pendingDocks.delete(dockId);
        const err =
          typeof args.error === "string" && args.error.trim().length > 0
            ? args.error.trim()
            : null;
        if (err) waiter.reject(new Error(err));
        else waiter.resolve();
      }
      return null;
    }
    if (cmd === "dispatch_detached_parent_action") {
      const payload = args.payload as DetachedParentActionPayload;
      const actionType = payload.action?.type;
      if (actionType === "openSession") {
        const action = payload.action as Extract<
          DetachedParentActionPayload["action"],
          { type: "openSession" }
        >;
        const targetHost = action.hostId || payload.hostId;
        const targetSid = action.sessionId || payload.sessionId;
        if (targetSid) {
          for (const [l, rec] of this.detachedRecords.entries()) {
            if (
              !rec.closingRequested &&
              !rec.closeApproved &&
              rec.payload.kind === "task" &&
              rec.payload.hostId === targetHost &&
              rec.payload.sessionId === targetSid
            ) {
              this.focusedWindowLabels.push(l);
              return null;
            }
          }
        }
        this.scheduleEmit(() =>
          this.emitToWindow("main", "continue:detached-parent-action", payload),
        );
        this.focusedWindowLabels.push("main");
        return null;
      }
      if (actionType === "openScheduleDetail") {
        this.scheduleEmit(() =>
          this.emitToWindow("main", "continue:detached-parent-action", payload),
        );
        this.focusedWindowLabels.push("main");
        return null;
      }
      if (actionType === "openSideChat") {
        const action = payload.action as Extract<
          DetachedParentActionPayload["action"],
          { type: "openSideChat" }
        >;
        if (action.sideId) {
          const sideTabId = `sideChat:${action.sideId}`;
          for (const [l, rec] of this.detachedRecords.entries()) {
            if (
              !rec.closingRequested &&
              !rec.closeApproved &&
              rec.payload.kind === "tab" &&
              rec.payload.workspaceId === payload.workspaceId &&
              rec.payload.tabId === sideTabId
            ) {
              this.focusedWindowLabels.push(l);
              return null;
            }
          }
        }
      }

      let targetLabel = "main";
      if (payload.sessionId) {
        for (const [l, rec] of this.detachedRecords.entries()) {
          if (
            !rec.closingRequested &&
            !rec.closeApproved &&
            rec.payload.kind === "task" &&
            rec.payload.hostId === payload.hostId &&
            rec.payload.sessionId === payload.sessionId
          ) {
            targetLabel = l;
            break;
          }
        }
      }
      if (payload.awaitAck) {
        const ackId = `ack-${Date.now()}-${Math.random().toString(36).slice(2, 8)}`;
        const ackPromise = new Promise<void>((resolve, reject) => {
          const timer = setTimeout(() => {
            this.pendingParentActions.delete(ackId);
            reject(
              new Error("主窗口尚未就绪，未能确认接收画布标注，请稍后重试"),
            );
          }, 3000);
          this.pendingParentActions.set(ackId, {
            resolve: () => {
              clearTimeout(timer);
              resolve();
            },
            reject: (err) => {
              clearTimeout(timer);
              reject(err);
            },
          });
        });
        this.scheduleEmit(() =>
          this.emitToWindow(targetLabel, "continue:detached-parent-action", {
            ...payload,
            ackId,
          }),
        );
        await ackPromise;
        if (payload.focusParent) this.focusedWindowLabels.push(targetLabel);
        return null;
      }
      this.scheduleEmit(() =>
        this.emitToWindow(
          targetLabel,
          "continue:detached-parent-action",
          payload,
        ),
      );
      if (payload.focusParent) this.focusedWindowLabels.push(targetLabel);
      return null;
    }
    if (cmd === "ack_detached_parent_action") {
      const ackId = String(args.ackId ?? "");
      const waiter = this.pendingParentActions.get(ackId);
      if (waiter) {
        this.pendingParentActions.delete(ackId);
        const err =
          typeof args.error === "string" && args.error.trim().length > 0
            ? args.error.trim()
            : null;
        if (err) waiter.reject(new Error(err));
        else waiter.resolve();
      }
      return null;
    }
    if (cmd === "ack_detached_close_handling") {
      const rec = this.detachedRecords.get(callerLabel);
      if (rec) {
        const seq = Number(args.seq ?? 0);
        rec.closeJsHandledSeq = Math.max(rec.closeJsHandledSeq, seq);
      }
      return null;
    }
    if (cmd === "cancel_detached_window_close") {
      const rec = this.detachedRecords.get(callerLabel);
      if (rec) {
        rec.closingRequested = false;
      }
      return null;
    }
    if (cmd === "confirm_detached_window_close") {
      this.attachedPages.delete(callerLabel);
      this.browserChildWebviews.delete(callerLabel);
      this.detachedRecords.delete(callerLabel);
      const summaries = this.getDetachedSummaries();
      this.scheduleEmit(() =>
        this.emitToAllWindows("continue:detached-windows-changed", summaries),
      );
      this.closedDetachedLabels.push(callerLabel);
      return null;
    }
    if (cmd === "load_hosts") {
      if (this.loadHostsDelayMs > 0) {
        await new Promise((r) => setTimeout(r, this.loadHostsDelayMs));
      }
      return structuredClone(this.remoteHosts);
    }
    if (cmd === "save_hosts") {
      this.remoteHosts = (args.hosts as Host[]) ?? [];
      return this.remoteHosts.map((h) => h.id);
    }
    if (cmd === "disconnect_host") return null;
    if (cmd === "connect_host") {
      this.connectAttempts += 1;
      const host = args.host as Host;
      this.connectedHostsLog.push({
        callerLabel,
        host: structuredClone(host),
      });
      if (this.disconnectedHosts.has(host.id)) {
        throw new Error(`HOST_CONNECTION_LOST:${host.name} 连接不可用`);
      }
      const agents = this.agentsByHost.get(host.id) ?? [
        {
          id: "claude",
          name: "Claude Code",
          available: true,
          provider_protocols: ["anthropic_messages"],
          detail: "Claude fixture 2.0",
        },
      ];
      return {
        kind: "hello",
        version: 1,
        server_id: `server-${host.id}`,
        composer_predictions: false,
        agents,
        permission_settings: true,
        custom_agent_environment: true,
        history_window: true,
        skill_management: true,
        skill_file_import: true,
        change_preview: true,
        side_chat_controls: true,
        claude_side_chat: true,
        side_chat_inherit_permission: true,
        peer_sessions: false,
        incremental_sync: false,
        binary_base64: false,
        multiplexed_rpc: false,
        long_poll: false,
        event_stream: false,
        managed_workspaces: true,
        scheduled_tasks: true,
        duplex_context: true,
        assistant_agents: true,
        offline_provider_sync: true,
      };
    }
    if (cmd === "provider_request" || cmd === "agent_providers") {
      return { kind: "providers", providers: this.providers, bindings: [] };
    }
    if (cmd === "agent_environments") {
      return {};
    }
    if (cmd === "save_agent_environment") {
      return (args.environment as AgentEnvironment) ?? {};
    }
    if (cmd === "host_request") {
      const hostId = String(args.hostId ?? "local");
      const req = args.request as Request;
      this.recordedRequests.push({ hostId, request: req });
      if (
        this.failNextSendConnectionLost &&
        (req.method === "send" || req.method === "send_queued")
      ) {
        this.failNextSendConnectionLost = false;
        throw new Error("HOST_CONNECTION_LOST:发送确认响应中断");
      }
      if (this.createSessionDelayMs > 0 && req.method === "create_session") {
        await new Promise((r) => setTimeout(r, this.createSessionDelayMs));
      }
      if (this.disconnectedHosts.has(hostId)) {
        throw new Error("HOST_CONNECTION_LOST:与主机的连接已断开");
      }
      return this.handleHostRequest(hostId, req);
    }
    return { kind: "ok" };
  }

  private handleHostRequest(hostId: string, req: Request): Response {
    switch (req.method) {
      case "projects":
        return {
          kind: "projects",
          projects: this.projectsByHost.get(hostId) ?? [],
        };
      case "sessions": {
        const list = [...this.sessions.values()].filter(
          (s) =>
            (this.sessionHosts.get(s.id) ?? "local") === hostId &&
            s.project_id === req.project_id &&
            !s.parent_session_id,
        );
        return { kind: "sessions", sessions: list };
      }
      case "pinned_sessions":
        return {
          kind: "sessions",
          sessions: [...this.sessions.values()].filter(
            (s) =>
              (this.sessionHosts.get(s.id) ?? "local") === hostId &&
              s.pinned_at !== null,
          ),
        };
      case "recent_sessions":
        return {
          kind: "recent_sessions",
          sessions: [...this.sessions.values()]
            .filter(
              (s) =>
                (this.sessionHosts.get(s.id) ?? "local") === hostId &&
                !s.archived &&
                !s.parent_session_id,
            )
            .map((session) => ({ session, updated_at: session.created_at })),
          next: null,
        };
      case "create_session": {
        const id = `sess-${this.sessions.size + 1}`;
        const created = this.seedSession(
          {
            id,
            project_id: req.project_id ?? `ws-session:${id}`,
            workspace_kind: req.project_id ? "project" : "general",
            workspace_path: req.project_id ? undefined : `/tmp/ws-${id}`,
            title: "新对话",
            agent: req.agent,
          },
          hostId,
        );
        return { kind: "session", session: created };
      }
      case "list_scheduled_tasks":
        return { kind: "scheduled_tasks", tasks: [] };
      case "list_assistants":
        return { kind: "assistants", assistants: [] };
      case "preview_schedule":
        return {
          kind: "schedule_preview",
          preview: {
            valid: true,
            summary: "定期触发",
            timezone: req.timezone,
            next_runs: [Math.floor(Date.now() / 1000) + 3600],
          },
        };
      case "session": {
        const found = this.sessions.get(req.session_id);
        const ownerHost = this.sessionHosts.get(req.session_id) ?? "local";
        return found && ownerHost === hostId
          ? { kind: "session", session: found }
          : { kind: "error", code: "not_found", message: "会话不存在" };
      }
      case "open_side_chat": {
        const parent = this.sessions.get(req.session_id);
        if (
          !parent ||
          (this.sessionHosts.get(req.session_id) ?? "local") !== hostId
        ) {
          return { kind: "error", code: "not_found", message: "父会话不存在" };
        }
        const sideId = req.side_id ?? `side-${this.sessions.size + 1}`;
        const existing = this.sessions.get(sideId);
        if (existing) {
          return { kind: "session", session: { ...existing } };
        }
        const side = this.seedSession(
          {
            id: sideId,
            project_id: parent.project_id,
            parent_session_id: parent.id,
            title: "任务分支",
            agent: parent.agent,
            model: parent.model,
            status: "ready",
          },
          hostId,
        );
        return { kind: "session", session: { ...side } };
      }
      case "side_chat_history": {
        const list = [...this.sessions.values()].filter(
          (s) =>
            (this.sessionHosts.get(s.id) ?? "local") === hostId &&
            s.parent_session_id === req.session_id,
        );
        return { kind: "side_chat_history", sessions: list, next: null };
      }
      case "side_chats": {
        const list = [...this.sessions.values()].filter(
          (s) =>
            (this.sessionHosts.get(s.id) ?? "local") === hostId &&
            s.parent_session_id === req.session_id,
        );
        return { kind: "sessions", sessions: list };
      }
      case "rename_session": {
        const target = this.sessions.get(req.session_id);
        if (!target) {
          return { kind: "error", code: "not_found", message: "会话不存在" };
        }
        target.title = req.title;
        target.custom_title = true;
        return { kind: "session", session: { ...target } };
      }
      case "open_agent_session":
      case "close_agent_session":
        return { kind: "ok" };
      case "mark_session_unread": {
        const s = this.sessions.get(req.session_id);
        if (!s)
          return { kind: "error", code: "not_found", message: "会话不存在" };
        s.unread = req.unread;
        return { kind: "session", session: { ...s } };
      }
      case "history": {
        const s = this.sessions.get(req.session_id);
        if (!s || (this.sessionHosts.get(req.session_id) ?? "local") !== hostId)
          return { kind: "error", code: "not_found", message: "会话不存在" };
        return {
          kind: "history",
          session: { ...s },
          events: [...(this.events.get(req.session_id) ?? [])],
          has_more: false,
          needs_earlier: false,
          before: null,
        };
      }
      case "poll": {
        const s = this.sessions.get(req.session_id);
        if (!s || (this.sessionHosts.get(req.session_id) ?? "local") !== hostId)
          return { kind: "error", code: "not_found", message: "会话不存在" };
        const after = req.after ?? 0;
        const events = (this.events.get(req.session_id) ?? []).filter(
          (e) => e.seq > after,
        );
        return {
          kind: "events",
          session: { ...s },
          events,
          has_more: false,
        };
      }
      case "send":
      case "send_queued": {
        if (this.delayAdmission)
          return {
            kind: "error",
            code: "admission_unknown",
            message: "会话接收结果待确认",
          };
        const s = this.sessions.get(req.session_id);
        if (!s || (this.sessionHosts.get(req.session_id) ?? "local") !== hostId)
          return { kind: "error", code: "not_found", message: "会话不存在" };
        const alreadyAdmitted = (this.events.get(req.session_id) ?? []).some(
          (ev) =>
            ev.event.kind === "user" && ev.event.request_id === req.request_id,
        );
        if (alreadyAdmitted) {
          return { kind: "accepted", duplicate: true };
        }
        if (req.method === "send_queued" && s.status === "running") {
          const queue = this.queuesBySession.get(req.session_id) ?? {
            entries: [],
            paused: false,
            reason: null,
          };
          queue.entries.push({
            request_id: req.request_id,
            text: req.text,
            model: req.model ?? s.model,
            effort: req.effort ?? s.effort,
            permission_mode: req.permission_mode ?? s.permission_mode,
            revision: this.queueRevision++,
            created_at: Date.now() / 1000,
          });
          this.queuesBySession.set(req.session_id, queue);
          return { kind: "message_queued", duplicate: false };
        }
        this.appendEvent(req.session_id, {
          kind: "user",
          request_id: req.request_id,
          text: req.text,
        });
        if (this.nextTurnMode === "running") {
          s.status = "running";
          s.agent_session_busy = true;
          this.appendEvent(req.session_id, {
            kind: "state",
            status: "running",
            message: null,
          });
        } else if (this.nextTurnMode === "approval") {
          s.status = "waiting";
          s.agent_session_busy = true;
          this.appendEvent(req.session_id, {
            kind: "tool",
            id: "tool-1",
            name: "Bash",
            input: { command: "cargo test -p continue-protocol" },
          });
          this.appendEvent(req.session_id, {
            kind: "approval",
            request_id: "approval-1",
            tool_use_id: "tool-1",
            tool: "Bash",
            input: { command: "cargo test -p continue-protocol" },
          });
        } else {
          s.status = "completed";
          s.agent_session_busy = false;
          this.appendEvent(req.session_id, {
            kind: "text",
            text: `已收到并完成处理：${req.text.split("\n")[0]}`,
          });
          this.appendEvent(req.session_id, {
            kind: "state",
            status: "completed",
            message: null,
          });
        }
        return { kind: "accepted", duplicate: false };
      }
      case "approve": {
        const s = this.sessions.get(req.session_id);
        if (!s)
          return { kind: "error", code: "not_found", message: "会话不存在" };
        this.appendEvent(req.session_id, {
          kind: "approval_resolved",
          request_id: req.request_id,
          allow: req.allow,
        });
        this.appendEvent(req.session_id, {
          kind: "tool_result",
          id: "tool-1",
          content: req.allow ? "test result: ok" : "permission denied",
          is_error: !req.allow,
        });
        this.appendEvent(req.session_id, {
          kind: "text",
          text: req.allow
            ? "命令审批通过，测试全部绿灯。"
            : "已按要求拒绝执行命令。",
        });
        s.status = "completed";
        s.agent_session_busy = false;
        this.appendEvent(req.session_id, {
          kind: "state",
          status: "completed",
          message: null,
        });
        return { kind: "ok" };
      }
      case "models":
      case "models_for_provider":
        return {
          kind: "models",
          models: ["claude-sonnet-4-5", "claude-opus-4-6"],
          provider: null,
          default_model: "claude-sonnet-4-5",
          effort_levels: ["low", "medium", "high"],
          model_labels: {
            "claude-sonnet-4-5": "Claude Sonnet 4.5",
            "claude-opus-4-6": "Claude Opus 4.6",
          },
        };
      case "agent_permissions":
        return {
          kind: "agent_permissions",
          modes: [
            {
              id: "default",
              label: "默认权限",
              description: "敏感工具需要审批",
              elevated: false,
            },
          ],
        };
      case "agent_commands":
        return { kind: "agent_commands", commands: [] };
      case "message_queue": {
        const queue = this.queuesBySession.get(req.session_id) ?? {
          entries: [],
          paused: false,
          reason: null,
        };
        return {
          kind: "message_queue",
          entries: [...queue.entries],
          paused: queue.paused,
          reason: queue.reason,
        };
      }
      case "cancel_queued_message": {
        const queue = this.queuesBySession.get(req.session_id) ?? {
          entries: [],
          paused: false,
          reason: null,
        };
        queue.entries = queue.entries.filter(
          (entry) => entry.request_id !== req.request_id,
        );
        this.queuesBySession.set(req.session_id, queue);
        return {
          kind: "message_queue",
          entries: [...queue.entries],
          paused: queue.paused,
          reason: queue.reason,
        };
      }
      case "clear_message_queue": {
        this.queuesBySession.set(req.session_id, {
          entries: [],
          paused: false,
          reason: null,
        });
        return {
          kind: "message_queue",
          entries: [],
          paused: false,
          reason: null,
        };
      }
      case "resume_message_queue": {
        const queue = this.queuesBySession.get(req.session_id) ?? {
          entries: [],
          paused: false,
          reason: null,
        };
        queue.paused = false;
        queue.reason = null;
        this.queuesBySession.set(req.session_id, queue);
        return {
          kind: "message_queue",
          entries: [...queue.entries],
          paused: false,
          reason: null,
        };
      }
      case "subagents":
        return { kind: "subagents", tasks: [], truncated: false };
      case "sources":
        return { kind: "sources", entries: [], truncated: false };
      case "last_turn_changes":
        return { kind: "last_turn_changes", changes: null };
      case "files":
        return {
          kind: "files",
          entries: this.filesByDir.get(req.path ?? "") ?? [],
        };
      case "read_file":
        return {
          kind: "content",
          text: this.fileContents.get(req.path) ?? "",
          truncated: false,
        };
      case "preview_source": {
        const text = this.fileContents.get(req.path);
        if (text === undefined) {
          return {
            kind: "error",
            code: "request_failed",
            message: `文件不存在：${req.path}`,
          };
        }
        const raw = new TextEncoder().encode(text);
        const offset = Math.max(0, Number(req.offset ?? 0));
        const end = Math.min(raw.length, offset + 65536);
        const slice = raw.subarray(offset, end);
        return {
          kind: "source_preview",
          mime_type: req.path.endsWith(".json")
            ? "application/json"
            : req.path.endsWith(".html") || req.path.endsWith(".htm")
              ? "text/html"
              : "text/plain",
          size: raw.length,
          next: end,
          has_more: end < raw.length,
          data: Array.from(slice),
        };
      }
      case "changes":
        return {
          kind: "changes",
          entries: this.gitChanges,
          truncated: false,
        };
      case "change_diff":
        return {
          kind: "content",
          text: `@@ -1,1 +1,2 @@\n # Continue\n+Modular E2E architecture.\n`,
          truncated: false,
        };
      case "git_repositories":
        return {
          kind: "git_repositories",
          repositories: [{ path: "", name: "continue", kind: "root" }],
          truncated: false,
        };
      case "git_info":
        return {
          kind: "git_info",
          info: {
            branch: "main",
            head: "bef4785",
            default_base: "origin/main",
            refs: [
              { name: "origin/main", full_name: "refs/remotes/origin/main" },
              { name: "main", full_name: "refs/heads/main" },
            ],
            truncated: false,
            repositories: [{ path: "", name: "continue", kind: "root" }],
          },
        };
      case "git_commits":
        return {
          kind: "git_commits",
          head: "bef4785",
          commits: [{ oid: "bef4785", subject: "modular E2E baseline" }],
          has_more: false,
        };
      case "git_review":
        return {
          kind: "git_review",
          review: {
            base: "bef4785",
            head: "0a1c79b",
            entries: [
              {
                path: "README.md",
                previous_path: null,
                status: "M",
                added: 1,
                removed: 0,
                binary: false,
                untracked: false,
              },
            ],
            added: 1,
            removed: 0,
            truncated: false,
          },
        };
      case "git_review_diff":
        return {
          kind: "content",
          text: `@@ -1,1 +1,2 @@\n # Continue\n+Modular E2E architecture.\n`,
          truncated: false,
        };
      case "terminals":
        return {
          kind: "terminals",
          terminals: [...this.terminals.values()]
            .filter((t) => t.info.project_id === req.project_id)
            .map((t) => ({ ...t.info })),
        };
      case "create_terminal": {
        const existing = this.terminals.get(req.terminal_id);
        if (existing) {
          return { kind: "terminal", terminal: { ...existing.info } };
        }
        const project = (this.projectsByHost.get(hostId) ?? []).find(
          (p) => p.id === req.project_id,
        );
        const info: TerminalInfo = {
          id: req.terminal_id,
          project_id: req.project_id,
          title: `终端 ${this.terminalCounter++}`,
          exited: false,
          exit_code: null,
          cwd: project?.path ?? "/Users/dev/continue",
        };
        const state: MockTerminalState = {
          info,
          buffer: Array.from(
            this.encoder.encode(
              "\x1b[1;38;2;200;168;130mContinue Terminal Ready\x1b[0m\r\n$ ",
            ),
          ),
          cols: req.cols,
          rows: req.rows,
          lineBuffer: "",
        };
        this.terminals.set(req.terminal_id, state);
        return { kind: "terminal", terminal: { ...info } };
      }
      case "read_terminal": {
        const state = this.terminals.get(req.terminal_id);
        if (!state) {
          return { kind: "error", code: "not_found", message: "终端不存在" };
        }
        const start = Math.max(0, Math.min(req.after, state.buffer.length));
        return {
          kind: "terminal_output",
          terminal: { ...state.info },
          data: state.buffer.slice(start),
          next: state.buffer.length,
          has_more: false,
          truncated: false,
        };
      }
      case "write_terminal": {
        const state = this.terminals.get(req.terminal_id);
        if (!state) {
          return { kind: "error", code: "not_found", message: "终端不存在" };
        }
        const text = this.decoder.decode(Uint8Array.from(req.data));
        for (const ch of text) {
          if (ch === "\r" || ch === "\n") {
            const cmd = state.lineBuffer.trim();
            state.lineBuffer = "";
            if (cmd === "exit") {
              state.info.exited = true;
              state.info.exit_code = 0;
              this.appendTerminalOutput(req.terminal_id, "\r\nlogout\r\n");
            } else {
              this.appendTerminalOutput(
                req.terminal_id,
                `\r\nACK:${cmd}\r\n$ `,
              );
            }
          } else {
            state.lineBuffer += ch;
            this.appendTerminalOutput(req.terminal_id, ch);
          }
        }
        return { kind: "ok" };
      }
      case "resize_terminal": {
        const state = this.terminals.get(req.terminal_id);
        if (!state) {
          return { kind: "error", code: "not_found", message: "终端不存在" };
        }
        state.cols = req.cols;
        state.rows = req.rows;
        return { kind: "ok" };
      }
      case "close_terminal": {
        if (this.failNextCloseTerminal) {
          return {
            kind: "error",
            code: "request_failed",
            message: "远程终端关闭失败：SSH 连接中断",
          };
        }
        this.terminals.delete(req.terminal_id);
        return { kind: "ok" };
      }
      case "skills":
        return {
          kind: "skills",
          skills: this.skills.map((s) => ({ ...s })),
          warnings: [],
          truncated: false,
        };
      case "skill_detail": {
        const target = this.skills.find((s) => s.id === req.id);
        if (!target) {
          return { kind: "error", code: "not_found", message: "Skill 不存在" };
        }
        return {
          kind: "skill_detail",
          skill: { ...target },
          markdown:
            "---\nname: continue-context\ndescription: Built-in Continue context skill\n---\n# Continue Context\n",
        };
      }
      case "set_skill_state": {
        const target = this.skills.find((s) => s.id === req.id);
        if (!target) {
          return { kind: "error", code: "not_found", message: "Skill 不存在" };
        }
        target.state = req.state;
        return {
          kind: "skills",
          skills: this.skills.map((s) => ({ ...s })),
          warnings: [],
          truncated: false,
        };
      }
      case "context_catalog": {
        const all = Array.from(this.contextItems.values()).map((d) => d.item);
        const filtered = all.filter((item) => {
          if (req.scope === "global" && item.scope_kind !== "global")
            return false;
          if (req.connector_id && item.connector_id !== req.connector_id)
            return false;
          if (
            req.query &&
            !`${item.title} ${item.summary} ${item.uri}`
              .toLowerCase()
              .includes(req.query.toLowerCase())
          )
            return false;
          return true;
        });
        const proj =
          (this.projectsByHost.get(hostId) ?? []).find(
            (p) => p.id === req.project_id,
          ) ?? null;
        return {
          kind: "context_catalog",
          connectors: this.contextConnectors,
          items: filtered,
          env_config: { default_global_connectors: ["builtin:notes"] },
          project_config: proj
            ? {
                project_id: proj.id,
                project_name: proj.name,
                project_path: proj.path,
                path_fingerprint: "fp-mock-continue",
                watched_dirs: ["docs", "skills"],
                include_globs: ["*.md"],
                exclude_globs: [],
                respect_gitignore: true,
                has_repo_toml: true,
                has_host_override: false,
                filter_digest: "fd-mock",
                indexed_doc_count: 1,
                indexed_turn_count: 0,
                inherit_env_defaults: true,
                enabled_global_connectors: [],
                disabled_global_connectors: [],
                path_changed_reauth_required: false,
                peers: [],
              }
            : undefined,
          pending_auth_count: 0,
          invalid_peer_count: 0,
          warnings: [],
        };
      }
      case "context_search": {
        const q = req.query.toLowerCase();
        const items = Array.from(this.contextItems.values())
          .map((d) => d.item)
          .filter((i) =>
            `${i.title} ${i.summary} ${i.uri}`.toLowerCase().includes(q),
          );
        return {
          kind: "context_search_results",
          items,
          warnings: [],
        };
      }
      case "context_read": {
        const found = this.contextItems.get(req.uri);
        if (!found) {
          return {
            kind: "error",
            code: "context_not_found",
            message: `未找到上下文条目 ${req.uri}`,
          };
        }
        return { kind: "context_item", detail: found };
      }
      case "context_upsert_note": {
        const slug =
          (req.note_id ??
            req.title
              .toLowerCase()
              .replace(/[^a-z0-9]+/g, "-")
              .replace(/^-|-$/g, "")) ||
          "note-1";
        const uri =
          req.scope === "global"
            ? `ctx://global/note/${slug}`
            : `ctx://${hostId}/continue/note/${slug}`;
        const detail: ContextItemDetail = {
          item: {
            uri,
            scope_kind: req.scope,
            scope_id:
              req.scope === "global"
                ? "global"
                : (req.project_id ?? "proj-continue"),
            connector_id: "builtin:notes",
            connector_name: "自定义笔记",
            kind: "note",
            title: req.title,
            breadcrumb: req.scope === "global" ? "全局自定义笔记" : "项目笔记",
            summary: req.body.split("\n")[0] || req.title,
            trust_tier: "user_authored",
            token_estimate: Math.max(8, Math.round(req.body.length / 4)),
            source_updated_at: 2000,
            ingested_at: 2000,
            editable: true,
            deletable: true,
            cached_fallback: false,
          },
          body: req.body,
          envelope: `<continue-context\n  uri="${uri}"\n  connector="builtin:notes"\n  trust="user-authored">\n${req.body}\n</continue-context>`,
          sections: [],
          related_uris: [],
          truncated: false,
        };
        this.contextItems.set(uri, detail);
        return { kind: "context_item", detail };
      }
      case "context_delete_item": {
        this.contextItems.delete(req.uri);
        return { kind: "ok" };
      }
      case "context_get_task_state":
        return {
          kind: "context_task_state",
          state: {
            session_id: req.session_id,
            project_id: "proj-continue",
            goal: "",
            constraints: [],
            plan_items: [],
            open_loops: [],
            active_files: [],
            mounts: [],
            updated_at: 0,
          },
        };
      case "context_hub_verify_access":
        return {
          kind: "context_hub_access",
          allowed_global_connectors: ["builtin:notes"],
          authorized_target_project_ids: [],
          project_policy_registered: true,
        };
      default:
        return { kind: "ok" };
    }
  }
}
