import { execFileSync, spawn } from "node:child_process";
import fs from "node:fs";
import path from "node:path";
import readline from "node:readline";
import { fileURLToPath } from "node:url";

const HERE = path.dirname(fileURLToPath(import.meta.url));
const REPO_ROOT = path.resolve(HERE, "../../..");

const CONTROL_METHODS = new Set([
  "open_agent_session",
  "close_agent_session",
  "confirm_side_writes_ended",
  "confirm_agent_closed",
  "update_project",
  "send",
  "send_queued",
  "resume_message_queue",
  "take_queued_message",
  "dispatch_queued_message",
  "reorder_message_queue",
  "edit_queued_message",
  "cancel_queued_message",
  "clear_message_queue",
  "approve",
  "answer_question",
  "cancel",
]);

const METADATA_METHODS = new Set([
  "skills",
  "skill_detail",
  "set_skill_state",
  "install_skill",
  "import_skill_files",
  "skill_info",
  "agent_commands",
  "agent_permissions",
  "models",
  "models_for_provider",
  "read_file",
  "subagent_transcript",
  "diff",
  "changes",
  "change_diff",
  "last_turn_changes",
  "git_repositories",
  "git_info",
  "git_commits",
  "git_review",
  "git_review_diff",
  "terminal_workdir",
]);

const SYNC_METHODS = new Set([
  "sync_session_states",
  "subscribe_host",
  "set_focus_session",
]);

const PROVIDER_CONFIG_METHODS = new Set([
  "send",
  "send_queued",
  "dispatch_queued_message",
  "resume_message_queue",
  "open_agent_session",
  "rename_session",
  "subagent_history",
]);

function laneForRequest(request) {
  if (request.method === "archive_session" && request.archived === true) {
    return "control";
  }
  if (CONTROL_METHODS.has(request.method)) return "control";
  if (METADATA_METHODS.has(request.method)) return "metadata";
  if (SYNC_METHODS.has(request.method)) return "sync";
  return "read";
}

function sanitizedEnv(overrides = {}) {
  const clean = { ...process.env };
  for (const key of Object.keys(clean)) {
    if (key.startsWith("GIT_")) {
      delete clean[key];
    }
  }
  delete clean.OPENCODE_CONFIG_CONTENT;
  return { ...clean, ...overrides };
}

function resolveServerBinary() {
  if (process.env.CONTINUE_SERVER_BIN) {
    return path.resolve(process.env.CONTINUE_SERVER_BIN);
  }
  const targetDir = process.env.CARGO_TARGET_DIR
    ? path.resolve(process.env.CARGO_TARGET_DIR)
    : path.join(REPO_ROOT, "target");
  const candidate = path.join(targetDir, "debug", "latte-continue-server");
  if (!fs.existsSync(candidate)) {
    throw new Error(
      `latte-continue-server binary not found at ${candidate}; build it first with \`cargo build -p continue-server --locked\``,
    );
  }
  return candidate;
}

class JsonLineLane {
  constructor(binary, stateDir, env) {
    this.child = spawn(binary, ["connect", "--state-dir", stateDir], {
      env,
      stdio: ["pipe", "pipe", "pipe"],
    });
    this.stderr = "";
    this.closed = false;
    this.queue = Promise.resolve();
    this.pending = [];

    this.child.stderr.setEncoding("utf8");
    this.child.stderr.on("data", (chunk) => {
      this.stderr += chunk;
    });

    this.rl = readline.createInterface({ input: this.child.stdout });
    this.rl.on("line", (line) => {
      const waiter = this.pending.shift();
      if (!waiter) return;
      try {
        waiter.resolve(JSON.parse(line));
      } catch (error) {
        waiter.reject(
          new Error(`invalid JSON from latte-continue-server: ${line}`),
        );
      }
    });

    const failPending = (reason) => {
      this.closed = true;
      while (this.pending.length > 0) {
        this.pending.shift().reject(new Error(reason));
      }
    };
    this.child.on("error", (err) => failPending(err.message));
    this.child.on("exit", (code, signal) =>
      failPending(
        `HOST_CONNECTION_LOST:bridge exited (code=${code}, signal=${signal}): ${this.stderr.trim()}`,
      ),
    );
  }

  request(payload) {
    const task = this.queue.then(
      () =>
        new Promise((resolve, reject) => {
          if (this.closed) {
            reject(new Error("HOST_CONNECTION_LOST:bridge closed"));
            return;
          }
          this.pending.push({ resolve, reject });
          this.child.stdin.write(`${JSON.stringify(payload)}\n`, (err) => {
            if (!err) return;
            const idx = this.pending.findIndex((p) => p.resolve === resolve);
            if (idx >= 0) this.pending.splice(idx, 1);
            reject(new Error(`HOST_CONNECTION_LOST:${err.message}`));
          });
        }),
    );
    this.queue = task.catch(() => undefined);
    return task;
  }

  close() {
    this.closed = true;
    try {
      this.rl.close();
      this.child.stdin.end();
      this.child.kill("SIGTERM");
    } catch {
      /* Ignore already-exited bridge process. */
    }
  }
}

export class RealServerBridge {
  constructor({ binary, stateDir, homeDir, projectDir, daemon, env }) {
    this.binary = binary;
    this.stateDir = stateDir;
    this.homeDir = homeDir;
    this.projectDir = projectDir;
    this.daemon = daemon;
    this.env = env;
    this.lanes = new Map();
    this.hello = null;
    this.attachedPages = new Map();
    this.detachedRecords = new Map();
    this.pendingDocks = new Map();
    this.pendingParentActions = new Map();
  }

  static async start() {
    const binary = resolveServerBinary();
    // Keep stateDir short under /tmp so macOS Unix socket paths never exceed 104 bytes.
    const stateDir = fs.mkdtempSync("/tmp/ce-s-");
    const homeDir = fs.mkdtempSync("/tmp/ce-h-");
    const projectDir = fs.mkdtempSync("/tmp/ce-p-");
    const claudeConfigDir = path.join(stateDir, "claude-config");
    fs.mkdirSync(claudeConfigDir, { recursive: true });

    // Initialize a real Git repository in projectDir so Git review & files use real data.
    fs.writeFileSync(
      path.join(projectDir, "README.md"),
      "# Fullstack Project\nBaseline line.\n",
      "utf8",
    );
    const gitEnv = sanitizedEnv({
      HOME: homeDir,
      GIT_CONFIG_NOSYSTEM: "1",
      GIT_CONFIG_GLOBAL: "/dev/null",
    });
    const git = (args) =>
      execFileSync("git", args, {
        cwd: projectDir,
        env: gitEnv,
        stdio: "ignore",
      });
    git(["init", "-q", "-b", "main"]);
    git(["config", "user.name", "Fullstack E2E"]);
    git(["config", "user.email", "fullstack@example.test"]);
    git(["add", "README.md"]);
    git(["-c", "commit.gpgsign=false", "commit", "-qm", "initial baseline"]);

    const fixtures = path.join(
      REPO_ROOT,
      "crates/continue-server/tests/fixtures",
    );
    const env = sanitizedEnv({
      HOME: homeDir,
      CLAUDE_CONFIG_DIR: claudeConfigDir,
      CONTINUE_AGENT_ENV: "inherit",
      CONTINUE_CLAUDE: path.join(fixtures, "claude.py"),
      CONTINUE_CODEX: path.join(fixtures, "codex.py"),
      CONTINUE_TRAEX: path.join(fixtures, "traex.py"),
      CONTINUE_OPENCODE: path.join(fixtures, "opencode.py"),
      CONTINUE_CURSOR: path.join(fixtures, "cursor.py"),
    });

    const daemon = spawn(binary, ["serve", "--state-dir", stateDir], {
      env,
      stdio: "ignore",
    });

    const socketPath = path.join(stateDir, "control.sock");
    const deadline = Date.now() + 10_000;
    while (!fs.existsSync(socketPath)) {
      if (daemon.exitCode !== null) {
        throw new Error(
          `latte-continue-server exited early with code ${daemon.exitCode}`,
        );
      }
      if (Date.now() > deadline) {
        daemon.kill("SIGKILL");
        throw new Error(`timed out waiting for ${socketPath}`);
      }
      await new Promise((r) => setTimeout(r, 25));
    }

    const bridge = new RealServerBridge({
      binary,
      stateDir,
      homeDir,
      projectDir,
      daemon,
      env,
    });
    bridge.hello = await bridge.ensureLane("read").then((l) => l.hello);
    await bridge.request({
      method: "add_project",
      name: "fullstack-demo",
      path: projectDir,
    });
    return bridge;
  }

  async ensureLane(name) {
    let entry = this.lanes.get(name);
    if (entry && !entry.lane.closed) return entry;
    const lane = new JsonLineLane(this.binary, this.stateDir, this.env);
    const hello = await lane.request({ method: "hello", version: 1 });
    entry = { lane, hello };
    this.lanes.set(name, entry);
    return entry;
  }

  async request(payload) {
    const outgoing =
      PROVIDER_CONFIG_METHODS.has(payload.method) && payload.provider == null
        ? { ...payload, provider: { kind: "cli" } }
        : payload;
    const { lane } = await this.ensureLane(laneForRequest(outgoing));
    return lane.request(outgoing);
  }

  async install(page, windowLabel = "main") {
    this.attachedPages.set(windowLabel, page);
    await page.exposeBinding(
      "__continueMockInvoke",
      async (_source, cmd, args = {}) => {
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

    await page.addInitScript((label) => {
      const callbacks = new Map();
      const listeners = new Map();
      let nextId = 1;

      function isWorkbenchLabel(candidate) {
        if (!candidate) return false;
        if (candidate === "main") return true;
        return /^detached-[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i.test(
          candidate,
        );
      }

      function matchesTauriEventTarget(listenerTarget, emitTarget) {
        const kind = listenerTarget?.kind ?? "Any";
        if (kind === "Any") return true;
        if (emitTarget.mode === "global") return true;
        if (emitTarget.mode === "workbench-broadcast") {
          return kind === "Webview" && isWorkbenchLabel(listenerTarget.label);
        }
        if (kind === "Webview" || kind === "AnyLabel") {
          return listenerTarget.label === emitTarget.label;
        }
        return false;
      }

      function transformCallback(callback, once = false) {
        const id = nextId++;
        callbacks.set(id, (data) => {
          if (once) callbacks.delete(id);
          return callback?.(data);
        });
        return id;
      }

      function unregisterCallback(id) {
        callbacks.delete(id);
      }

      function runCallback(id, data) {
        callbacks.get(id)?.(data);
      }

      function deliverEvent(event, payload, emitTarget) {
        for (const entry of [...(listeners.get(event) ?? [])]) {
          if (matchesTauriEventTarget(entry.target, emitTarget)) {
            runCallback(entry.id, { event, id: entry.id, payload });
          }
        }
      }

      async function invoke(cmd, args = {}) {
        if (cmd === "plugin:event|listen") {
          const event = String(args.event ?? "");
          const handler = Number(args.handler);
          const rawTarget = args.target;
          const target =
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
              : (rawTarget?.label ?? "");
          deliverEvent(event, args.payload, {
            mode: "targeted-webview",
            label: targetLabel,
          });
          return null;
        }
        const result = await window.__continueMockInvoke(cmd, args);
        if (!result.ok) throw result.error;
        return result.value;
      }

      Object.assign(window, {
        __continueDeliverTauriEvent: (
          event,
          payload,
          emitTarget = { mode: "global" },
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
          unregisterListener(_event, id) {
            unregisterCallback(id);
          },
        },
      });
    }, windowLabel);
  }

  async emitToWindow(label, event, payload) {
    const emitTarget = { mode: "targeted-webview", label };
    for (const page of Array.from(this.attachedPages.values())) {
      if (page.isClosed()) continue;
      await page
        .evaluate(
          ([ev, data, target]) => {
            window.__continueDeliverTauriEvent?.(ev, data, target);
          },
          [event, payload, emitTarget],
        )
        .catch(() => undefined);
    }
  }

  async emitToAllWindows(event, payload) {
    const emitTarget = { mode: "workbench-broadcast" };
    for (const page of Array.from(this.attachedPages.values())) {
      if (page.isClosed()) continue;
      await page
        .evaluate(
          ([ev, data, target]) => {
            window.__continueDeliverTauriEvent?.(ev, data, target);
          },
          [event, payload, emitTarget],
        )
        .catch(() => undefined);
    }
  }

  getDetachedSummaries() {
    const list = [];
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
          projectId:
            p.parentProjectId && p.parentProjectId.length > 0
              ? p.parentProjectId
              : (p.project?.id ?? null),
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

  async handleInvoke(cmd, args, callerLabel = "main") {
    if (cmd === "load_hosts") return [];
    if (cmd === "list_detached_windows") return this.getDetachedSummaries();
    if (cmd === "open_detached_window") {
      const payload = structuredClone(args.payload);
      const label = `detached-${globalThis.crypto.randomUUID()}`;
      const handoffId = globalThis.crypto.randomUUID();
      payload.handoffId = handoffId;
      this.detachedRecords.set(label, {
        payload,
        sourceLabel: callerLabel,
        handoffId,
      });
      const windows = this.getDetachedSummaries();
      await this.emitToAllWindows("continue:detached-windows-changed", windows);
      return { label, reused: false, handoffId, windows };
    }
    if (cmd === "detached_window_init") {
      const label = String(args.label ?? "");
      if (label !== callerLabel) {
        throw new Error("仅允许独立窗口读取自身初始化上下文");
      }
      const rec = this.detachedRecords.get(label);
      return rec ? structuredClone(rec.payload) : null;
    }
    if (cmd === "ack_detached_window_init") {
      const rec = this.detachedRecords.get(callerLabel);
      if (rec) {
        delete rec.payload.handoffId;
        delete rec.payload.initialDraft;
        delete rec.payload.sideDrafts;
        delete rec.payload.pendingSend;
        delete rec.payload.sideAdmissions;
        delete rec.payload.initialSideDraft;
        delete rec.payload.initialSideAdmission;
        if (rec.handoffId) {
          const hid = rec.handoffId;
          rec.handoffId = undefined;
          await this.emitToWindow(
            rec.sourceLabel,
            "continue:detached-handoff-acked",
            { handoffId: hid, label: callerLabel },
          );
        }
      }
      return null;
    }
    if (cmd === "focus_detached_window") {
      const label = String(args.label ?? "");
      return label === "main" || this.detachedRecords.has(label);
    }
    if (cmd === "update_detached_window_meta") {
      const rec = this.detachedRecords.get(callerLabel);
      if (rec) {
        if (typeof args.title === "string" && args.title.trim()) {
          if (rec.payload.kind === "task") rec.payload.title = args.title;
          else rec.payload.tabTitle = args.title;
        }
        if (rec.payload.kind === "tab" && args.tab) {
          rec.payload.tab = args.tab;
        }
        await this.emitToAllWindows(
          "continue:detached-windows-changed",
          this.getDetachedSummaries(),
        );
      }
      return null;
    }
    if (cmd === "rebind_detached_workspace") {
      const rebound = args.payload;
      const affected = [];
      for (const [label, rec] of this.detachedRecords.entries()) {
        if (
          rec.payload.kind === "tab" &&
          rec.payload.workspaceId === rebound.oldWorkspaceId &&
          rec.payload.hostId === rebound.hostId
        ) {
          rec.payload.workspaceId = rebound.workspaceId;
          rec.payload.parentProjectId = rebound.parentProjectId;
          if (rebound.project) rec.payload.project = rebound.project;
          rec.payload.sessionId = rebound.sessionId;
          rec.payload.session = rebound.session;
          affected.push(label);
        }
      }
      for (const targetLabel of affected) {
        await this.emitToWindow(
          targetLabel,
          "continue:detached-workspace-rebound",
          rebound,
        );
      }
      if (affected.length > 0) {
        await this.emitToAllWindows(
          "continue:detached-windows-changed",
          this.getDetachedSummaries(),
        );
      }
      return null;
    }
    if (cmd === "update_detached_workspace_context") {
      const ctx = args.payload;
      const affected = [];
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
      for (const targetLabel of affected) {
        await this.emitToWindow(
          targetLabel,
          "continue:detached-workspace-context-updated",
          ctx,
        );
      }
      if (affected.length > 0) {
        await this.emitToAllWindows(
          "continue:detached-windows-changed",
          this.getDetachedSummaries(),
        );
      }
      return null;
    }
    if (cmd === "dock_detached_window") {
      const req = args.request;
      const eventName =
        req.kind === "task" ? "continue:dock-task" : "continue:dock-tab";
      const dockId = globalThis.crypto.randomUUID();
      const ackPromise = new Promise((resolve, reject) => {
        const timer = setTimeout(() => {
          this.pendingDocks.delete(dockId);
          reject(
            new Error("主窗口尚未就绪，未能确认接收草稿与状态，请稍后重试"),
          );
        }, 3000);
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
      ackPromise.catch(() => undefined);
      await this.emitToWindow("main", eventName, { dockId, request: req });
      await ackPromise;
      this.detachedRecords.delete(callerLabel);
      await this.emitToAllWindows(
        "continue:detached-windows-changed",
        this.getDetachedSummaries(),
      );
      return null;
    }
    if (cmd === "ack_dock_detached_window") {
      const waiter = this.pendingDocks.get(String(args.dockId ?? ""));
      if (waiter) {
        this.pendingDocks.delete(String(args.dockId ?? ""));
        if (args.error) waiter.reject(new Error(String(args.error)));
        else waiter.resolve();
      }
      return null;
    }
    if (cmd === "dispatch_detached_parent_action") {
      const payload = args.payload;
      if (payload?.awaitAck) {
        const ackId = `ack-${Date.now()}-${Math.random().toString(36).slice(2, 8)}`;
        const ackPromise = new Promise((resolve, reject) => {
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
        await this.emitToWindow("main", "continue:detached-parent-action", {
          ...payload,
          ackId,
        });
        await ackPromise;
        return null;
      }
      await this.emitToWindow(
        "main",
        "continue:detached-parent-action",
        payload,
      );
      return null;
    }
    if (cmd === "ack_detached_parent_action") {
      const waiter = this.pendingParentActions.get(String(args.ackId ?? ""));
      if (waiter) {
        this.pendingParentActions.delete(String(args.ackId ?? ""));
        if (args.error) waiter.reject(new Error(String(args.error)));
        else waiter.resolve();
      }
      return null;
    }
    if (
      cmd === "ack_detached_close_handling" ||
      cmd === "cancel_detached_window_close"
    ) {
      return null;
    }
    if (cmd === "confirm_detached_window_close") {
      this.detachedRecords.delete(callerLabel);
      await this.emitToAllWindows(
        "continue:detached-windows-changed",
        this.getDetachedSummaries(),
      );
      return null;
    }
    if (cmd === "save_hosts") return [];
    if (cmd === "disconnect_host") return null;
    if (cmd === "choose_project_folder") return this.projectDir;
    if (cmd === "connect_host") {
      const { hello } = await this.ensureLane("read");
      // The Playwright bridge uses sequential JSON-line `connect` lanes without a native
      // push-event task, so advertise polling mode to the browser while keeping all other
      // real server capabilities (including incremental_sync and binary_base64) intact.
      return {
        ...hello,
        multiplexed_rpc: false,
        long_poll: false,
        event_stream: false,
      };
    }
    if (cmd === "provider_request" || cmd === "agent_providers") {
      return { kind: "providers", providers: [], bindings: [] };
    }
    if (cmd === "agent_environments") return {};
    if (cmd === "save_agent_environment") return args.environment ?? {};
    if (cmd === "host_request") {
      return this.request(args.request);
    }
    return { kind: "ok" };
  }

  readProjectFile(relativePath) {
    const full = path.join(this.projectDir, relativePath);
    return fs.existsSync(full) ? fs.readFileSync(full, "utf8") : null;
  }

  writeProjectFile(relativePath, content) {
    fs.writeFileSync(path.join(this.projectDir, relativePath), content, "utf8");
  }

  readStateFile(relativePath) {
    const full = path.join(this.stateDir, relativePath);
    return fs.existsSync(full) ? fs.readFileSync(full, "utf8") : null;
  }

  async close() {
    for (const { lane } of this.lanes.values()) {
      lane.close();
    }
    this.lanes.clear();

    if (this.daemon.exitCode === null) {
      this.daemon.kill("SIGTERM");
      const deadline = Date.now() + 5_000;
      while (this.daemon.exitCode === null && Date.now() < deadline) {
        await new Promise((r) => setTimeout(r, 30));
      }
      if (this.daemon.exitCode === null) {
        this.daemon.kill("SIGKILL");
      }
    }

    for (const dir of [this.stateDir, this.homeDir, this.projectDir]) {
      fs.rmSync(dir, { recursive: true, force: true });
    }
  }
}

export async function verifyGitEnvIsolation() {
  const callerRepo = fs.mkdtempSync("/tmp/ce-caller-");
  const cleanGitEnv = sanitizedEnv({
    GIT_CONFIG_NOSYSTEM: "1",
    GIT_CONFIG_GLOBAL: "/dev/null",
  });
  const callerGit = (args) =>
    execFileSync("git", args, {
      cwd: callerRepo,
      env: cleanGitEnv,
      encoding: "utf8",
    }).trim();

  const saved = {
    GIT_DIR: process.env.GIT_DIR,
    GIT_WORK_TREE: process.env.GIT_WORK_TREE,
    GIT_INDEX_FILE: process.env.GIT_INDEX_FILE,
    GIT_COMMON_DIR: process.env.GIT_COMMON_DIR,
  };
  let server = null;
  try {
    fs.writeFileSync(
      path.join(callerRepo, "caller.txt"),
      "untouched\n",
      "utf8",
    );
    callerGit(["init", "-q", "-b", "main"]);
    callerGit(["config", "user.name", "Caller"]);
    callerGit(["config", "user.email", "caller@example.test"]);
    callerGit(["add", "caller.txt"]);
    callerGit(["-c", "commit.gpgsign=false", "commit", "-qm", "caller base"]);
    const headBefore = callerGit(["rev-parse", "HEAD"]);

    process.env.GIT_DIR = path.join(callerRepo, ".git");
    process.env.GIT_WORK_TREE = callerRepo;
    process.env.GIT_INDEX_FILE = path.join(callerRepo, ".git", "index");
    process.env.GIT_COMMON_DIR = path.join(callerRepo, ".git");

    server = await RealServerBridge.start();

    const fixtureHead = execFileSync("git", ["rev-parse", "HEAD"], {
      cwd: server.projectDir,
      env: cleanGitEnv,
      encoding: "utf8",
    }).trim();

    return {
      callerHeadUnchanged: callerGit(["rev-parse", "HEAD"]) === headBefore,
      callerCommitCount: Number(callerGit(["rev-list", "--count", "HEAD"])),
      callerUserName: callerGit(["config", "--local", "user.name"]),
      callerStatus: callerGit(["status", "--short"]),
      fixtureHasDistinctHead:
        fixtureHead.length === 40 && fixtureHead !== headBefore,
    };
  } finally {
    for (const [key, val] of Object.entries(saved)) {
      if (val === undefined) delete process.env[key];
      else process.env[key] = val;
    }
    if (server) await server.close();
    fs.rmSync(callerRepo, { recursive: true, force: true });
  }
}
