import type { Page } from "@playwright/test";
import type { Host } from "../src/api";
import type {
  AgentEnvironment,
  Event,
  EventKind,
  FileEntry,
  GitChange,
  Project,
  Provider,
  Request,
  Response,
  Session,
} from "../src/protocol";

export interface RecordedHostRequest {
  hostId: string;
  request: Request;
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
  recordedRequests: RecordedHostRequest[] = [];
  connectAttempts = 0;
  disconnectedHosts = new Set<string>();
  nextTurnMode: "complete" | "approval" = "complete";

  private seq = 1;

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

  async install(page: Page): Promise<void> {
    await page.exposeBinding(
      "__continueMockInvoke",
      async (_source, cmd: string, args: Record<string, unknown> = {}) => {
        try {
          return { ok: true, value: this.handleInvoke(cmd, args) };
        } catch (cause) {
          return {
            ok: false,
            error: cause instanceof Error ? cause.message : String(cause),
          };
        }
      },
    );

    await page.addInitScript(() => {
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
        __TAURI_INTERNALS__: {
          invoke,
          transformCallback,
          unregisterCallback,
          runCallback,
          callbacks,
          metadata: {
            currentWindow: { label: "main" },
            currentWebview: { windowLabel: "main", label: "main" },
          },
        },
        __TAURI_EVENT_PLUGIN_INTERNALS__: {
          unregisterListener(_event: string, id: number) {
            unregisterCallback(id);
          },
        },
      });
    });
  }

  private handleInvoke(
    cmd: string,
    args: Record<string, unknown>,
  ):
    | Response
    | Host[]
    | string[]
    | AgentEnvironment
    | Record<string, AgentEnvironment>
    | null {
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
          project_id: req.project_id,
          title: "新对话",
          agent: req.agent,
        });
        return { kind: "session", session: created };
      }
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
        const s = this.sessions.get(req.session_id);
        if (!s)
          return { kind: "error", code: "not_found", message: "会话不存在" };
        this.appendEvent(req.session_id, {
          kind: "user",
          request_id: req.request_id,
          text: req.text,
        });
        if (this.nextTurnMode === "approval") {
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
      case "message_queue":
        return {
          kind: "message_queue",
          entries: [],
          paused: false,
          reason: null,
        };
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
      case "git_info":
        return {
          kind: "git_info",
          info: {
            branch: "main",
            head: "bef4785",
            default_base: "origin/main",
            refs: [{ name: "main", full_name: "refs/heads/main" }],
            truncated: false,
            repositories: [{ path: "", name: "continue", kind: "root" }],
          },
        };
      case "terminals":
        return { kind: "terminals", terminals: [] };
      case "skills":
        return {
          kind: "skills",
          skills: [
            {
              id: "platform:continue-context",
              name: "continue-context",
              description: "Built-in Continue context skill",
              scope: "platform",
              state: "enabled",
              directory: null,
              origin: "Continue",
            },
          ],
          warnings: [],
          truncated: false,
        };
      default:
        return { kind: "ok" };
    }
  }
}
