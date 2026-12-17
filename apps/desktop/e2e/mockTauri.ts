import type { Page } from "@playwright/test";
import type { Host } from "../src/api";
import type {
  DetachedParentActionPayload,
  DetachedWindowBoundsHint,
  DetachedWindowPayload,
  DetachedWindowSummary,
  DockBackRequest,
  OpenDetachedWindowResult,
} from "../src/detachedWindows";
import type {
  AgentEnvironment,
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
  terminals = new Map<string, MockTerminalState>();
  queuesBySession = new Map<
    string,
    { entries: QueuedMessage[]; paused: boolean; reason: string | null }
  >();
  recordedRequests: RecordedHostRequest[] = [];
  connectAttempts = 0;
  disconnectedHosts = new Set<string>();
  nextTurnMode: "complete" | "approval" | "running" = "complete";
  delayAdmission = false;
  focusedWindowLabels: string[] = [];
  closedDetachedLabels: string[] = [];
  lastOpenedBounds?: DetachedWindowBoundsHint;

  private attachedPages = new Map<string, Page>();
  private detachedRecords = new Map<
    string,
    { payload: DetachedWindowPayload; closingRequested?: boolean }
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
    if (!this.events.has(session.id)) this.events.set(session.id, []);
    return session;
  }

  async install(page: Page, windowLabel = "main"): Promise<void> {
    this.attachedPages.set(windowLabel, page);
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
      const callbacks = new Map<number, (data: unknown) => unknown>();
      const listeners = new Map<string, number[]>();
      let nextId = 1;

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

      async function invoke(cmd: string, args: Record<string, unknown> = {}) {
        if (cmd === "plugin:event|listen") {
          const event = String(args.event ?? "");
          const handler = Number(args.handler);
          const list = listeners.get(event) ?? [];
          list.push(handler);
          listeners.set(event, list);
          return handler;
        }
        if (cmd === "plugin:event|unlisten") {
          const event = String(args.event ?? "");
          const id = Number(args.eventId ?? args.id);
          const list = listeners.get(event);
          if (list) {
            const idx = list.indexOf(id);
            if (idx >= 0) list.splice(idx, 1);
          }
          return null;
        }
        if (cmd === "plugin:event|emit") {
          const event = String(args.event ?? "");
          for (const handler of listeners.get(event) ?? []) {
            runCallback(handler, { event, id: handler, payload: args.payload });
          }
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
        __continueDeliverTauriEvent: (event: string, payload: unknown) => {
          for (const handler of listeners.get(event) ?? []) {
            runCallback(handler, { event, id: handler, payload });
          }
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

  async emitToWindow(
    label: string,
    event: string,
    payload: unknown,
  ): Promise<void> {
    const page = this.attachedPages.get(label);
    if (!page || page.isClosed()) return;
    await page
      .evaluate(
        ([ev, data]) => {
          const deliver = (
            window as unknown as {
              __continueDeliverTauriEvent?: (
                name: string,
                val: unknown,
              ) => void;
            }
          ).__continueDeliverTauriEvent;
          deliver?.(ev, data);
        },
        [event, payload] as const,
      )
      .catch(() => undefined);
  }

  async emitToAllWindows(event: string, payload: unknown): Promise<void> {
    for (const label of Array.from(this.attachedPages.keys())) {
      await this.emitToWindow(label, event, payload);
    }
  }

  async requestDetachedTabClose(label: string): Promise<void> {
    await this.emitToWindow(
      label,
      "continue:detached-tab-close-requested",
      null,
    );
  }

  async closeDetachedTaskWindow(label: string): Promise<void> {
    this.detachedRecords.delete(label);
    this.closedDetachedLabels.push(label);
    await this.emitToAllWindows(
      "continue:detached-windows-changed",
      this.getDetachedSummaries(),
    );
  }

  getDetachedSummaries(): DetachedWindowSummary[] {
    const list: DetachedWindowSummary[] = [];
    for (const [label, rec] of this.detachedRecords.entries()) {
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
        list.push({
          label,
          kind: "tab",
          hostId: p.hostId,
          projectId: p.project?.id ?? null,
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
    if (cmd === "list_detached_windows") {
      return this.getDetachedSummaries();
    }
    if (cmd === "open_detached_window") {
      const payload = args.payload as DetachedWindowPayload;
      this.lastOpenedBounds = args.bounds as
        DetachedWindowBoundsHint | undefined;
      for (const [existingLabel, rec] of this.detachedRecords.entries()) {
        if (
          payload.kind === "task" &&
          rec.payload.kind === "task" &&
          rec.payload.hostId === payload.hostId &&
          rec.payload.sessionId === payload.sessionId
        ) {
          this.focusedWindowLabels.push(existingLabel);
          const windows = this.getDetachedSummaries();
          await this.emitToAllWindows(
            "continue:detached-windows-changed",
            windows,
          );
          return { label: existingLabel, reused: true, windows };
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
          await this.emitToWindow(
            existingLabel,
            "continue:detached-tab-updated",
            payload.tab,
          );
          const windows = this.getDetachedSummaries();
          await this.emitToAllWindows(
            "continue:detached-windows-changed",
            windows,
          );
          return { label: existingLabel, reused: true, windows };
        }
      }
      const label = `detached-${globalThis.crypto.randomUUID()}`;
      this.detachedRecords.set(label, { payload: structuredClone(payload) });
      const windows = this.getDetachedSummaries();
      await this.emitToAllWindows("continue:detached-windows-changed", windows);
      return { label, reused: false, windows };
    }
    if (cmd === "detached_window_init") {
      const label = String(args.label ?? "");
      if (label !== callerLabel) {
        throw new Error("仅允许独立窗口读取自身初始化上下文");
      }
      const rec = this.detachedRecords.get(label);
      if (!rec) return null;
      const snapshot = structuredClone(rec.payload);
      if (rec.payload.kind === "task") {
        delete rec.payload.initialDraft;
        delete rec.payload.sideDrafts;
      } else {
        delete rec.payload.initialSideDraft;
      }
      return snapshot;
    }
    if (cmd === "focus_detached_window") {
      const label = String(args.label ?? "");
      const exists = label === "main" || this.detachedRecords.has(label);
      if (exists) this.focusedWindowLabels.push(label);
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
          if (typeof args.tabId === "string" && args.tabId) {
            rec.payload.tabId = args.tabId;
          }
          if (args.tab && typeof args.tab === "object") {
            rec.payload.tab = args.tab as DetachedWindowPayload & {
              kind: "tab";
            } extends { tab: infer T }
              ? T
              : never;
          }
        }
        await this.emitToAllWindows(
          "continue:detached-windows-changed",
          this.getDetachedSummaries(),
        );
      }
      return null;
    }
    if (cmd === "dock_detached_window") {
      const req = args.request as DockBackRequest;
      this.detachedRecords.delete(callerLabel);
      this.closedDetachedLabels.push(callerLabel);
      if (req.kind === "task") {
        this.focusedWindowLabels.push("main");
        await this.emitToWindow("main", "continue:dock-task", req);
      } else {
        let targetLabel = "main";
        if (req.sessionId) {
          for (const [l, rec] of this.detachedRecords.entries()) {
            if (
              rec.payload.kind === "task" &&
              rec.payload.hostId === req.hostId &&
              rec.payload.sessionId === req.sessionId
            ) {
              targetLabel = l;
              break;
            }
          }
        }
        this.focusedWindowLabels.push(targetLabel);
        await this.emitToWindow(targetLabel, "continue:dock-tab", req);
      }
      await this.emitToAllWindows(
        "continue:detached-windows-changed",
        this.getDetachedSummaries(),
      );
      return null;
    }
    if (cmd === "dispatch_detached_parent_action") {
      const payload = args.payload as DetachedParentActionPayload;
      let targetLabel = "main";
      if (payload.sessionId) {
        for (const [l, rec] of this.detachedRecords.entries()) {
          if (
            rec.payload.kind === "task" &&
            rec.payload.hostId === payload.hostId &&
            rec.payload.sessionId === payload.sessionId
          ) {
            targetLabel = l;
            break;
          }
        }
      }
      if (payload.focusParent) this.focusedWindowLabels.push(targetLabel);
      await this.emitToWindow(
        targetLabel,
        "continue:detached-parent-action",
        payload,
      );
      return null;
    }
    if (cmd === "confirm_detached_window_close") {
      this.detachedRecords.delete(callerLabel);
      this.closedDetachedLabels.push(callerLabel);
      await this.emitToAllWindows(
        "continue:detached-windows-changed",
        this.getDetachedSummaries(),
      );
      return null;
    }
    if (cmd === "load_hosts") return this.remoteHosts;
    if (cmd === "save_hosts") {
      this.remoteHosts = (args.hosts as Host[]) ?? [];
      return this.remoteHosts.map((h) => h.id);
    }
    if (cmd === "disconnect_host") return null;
    if (cmd === "connect_host") {
      this.connectAttempts += 1;
      const host = args.host as Host;
      if (this.disconnectedHosts.has(host.id)) {
        throw new Error(`HOST_CONNECTION_LOST:${host.name} 连接不可用`);
      }
      return {
        kind: "hello",
        version: 1,
        server_id: `server-${host.id}`,
        composer_predictions: false,
        agents: [
          {
            id: "claude",
            name: "Claude Code",
            available: true,
            provider_protocols: ["anthropic_messages"],
            detail: "Claude fixture 2.0",
          },
        ],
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
          (s) => s.project_id === req.project_id && !s.parent_session_id,
        );
        return { kind: "sessions", sessions: list };
      }
      case "pinned_sessions":
        return {
          kind: "sessions",
          sessions: [...this.sessions.values()].filter(
            (s) => s.pinned_at !== null,
          ),
        };
      case "recent_sessions":
        return {
          kind: "recent_sessions",
          sessions: [...this.sessions.values()]
            .filter((s) => !s.archived && !s.parent_session_id)
            .map((session) => ({ session, updated_at: session.created_at })),
          next: null,
        };
      case "create_session": {
        const id = `sess-${this.sessions.size + 1}`;
        const created = this.seedSession({
          id,
          project_id: req.project_id ?? `ws-session:${id}`,
          workspace_kind: req.project_id ? "project" : "general",
          title: "新对话",
          agent: req.agent,
        });
        return { kind: "session", session: created };
      }
      case "list_scheduled_tasks":
        return { kind: "scheduled_tasks", tasks: [] };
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
        return found
          ? { kind: "session", session: found }
          : { kind: "error", code: "not_found", message: "会话不存在" };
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
        if (!s)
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
        if (!s)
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
        if (!s)
          return { kind: "error", code: "not_found", message: "会话不存在" };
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
      default:
        return { kind: "ok" };
    }
  }
}
