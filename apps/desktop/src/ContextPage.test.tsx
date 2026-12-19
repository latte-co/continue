// @vitest-environment jsdom
import {
  cleanup,
  fireEvent,
  render,
  screen,
  waitFor,
} from "@testing-library/react";
import { afterEach, describe, expect, it, vi } from "vitest";
import { useState } from "react";
import { ContextPage } from "./ContextPage";
import { Composer } from "./Composer";
import { sanitizeSplitFlowAuthUrl } from "./ContextDialogs";
import type { Workbench } from "./useWorkbench";
import type { Request, Response } from "./protocol";

afterEach(cleanup);

const mockRequest =
  vi.fn<(hostId: string, req: Request) => Promise<Response>>();

vi.mock("./api", () => ({
  request: (hostId: string, req: Request) => mockRequest(hostId, req),
  chooseReferencePath: vi.fn(),
  message: (err: unknown) => (err instanceof Error ? err.message : String(err)),
}));

function stubWorkbench(): Workbench {
  return {
    hostId: "local",
    projectId: "proj-1",
    hosts: [{ id: "local", name: "本机", ssh: null, server_path: null }],
    projects: [
      {
        id: "proj-1",
        hostId: "local",
        name: "continue",
        path: "/Users/dev/continue",
      },
    ],
    isHostConnected: () => true,
  } as unknown as Workbench;
}

describe("ContextPage", () => {
  it("renders orthogonal split stage, toggles list rail and envelope view, and mounts to chat", async () => {
    mockRequest.mockImplementation(async (_hostId, req) => {
      if (req.method === "context_catalog") {
        if (req.scope === "global") {
          return {
            kind: "context_catalog",
            connectors: [
              {
                id: "builtin:notes",
                name: "自定义笔记",
                description: "个人规范",
                origin: "builtin",
                runtime: "builtin",
                scope: "global",
                capabilities: ["read", "write"],
                enabled: true,
                status: "connected",
                item_count: 0,
                match_urls: [],
              },
            ],
            items: [],
            env_config: { default_global_connectors: ["builtin:notes"] },
            pending_auth_count: 0,
            invalid_peer_count: 0,
            warnings: [],
          };
        }
        return {
          kind: "context_catalog",
          connectors: [
            {
              id: "builtin:project-docs",
              name: "项目文档",
              description: "受监听文档",
              origin: "builtin",
              runtime: "builtin",
              scope: "project",
              capabilities: ["watch", "read"],
              enabled: true,
              status: "connected",
              item_count: 1,
              match_urls: [],
            },
          ],
          items: [
            {
              uri: "ctx://local/continue/doc/docs/spec.md",
              scope_kind: "project",
              scope_id: "proj-1",
              connector_id: "builtin:project-docs",
              connector_name: "项目文档",
              kind: "project_doc",
              title: "Duplex Transport Spec",
              breadcrumb: "docs/spec.md",
              summary: "Max 4 concurrent reverse queries",
              rel_path: "docs/spec.md",
              line_start: 1,
              line_end: 12,
              trust_tier: "project_authoritative",
              token_estimate: 42,
              source_updated_at: 1000,
              ingested_at: 1000,
              editable: false,
              deletable: false,
              cached_fallback: false,
            },
          ],
          env_config: { default_global_connectors: [] },
          project_config: {
            project_id: "proj-1",
            project_name: "continue",
            project_path: "/Users/dev/continue",
            path_fingerprint: "fp1",
            watched_dirs: ["docs"],
            include_globs: ["*.md"],
            exclude_globs: [],
            respect_gitignore: true,
            has_repo_toml: true,
            has_host_override: false,
            filter_digest: "fd1",
            indexed_doc_count: 1,
            indexed_turn_count: 0,
            inherit_env_defaults: true,
            enabled_global_connectors: [],
            disabled_global_connectors: [],
            peers: [],
          },
          pending_auth_count: 0,
          invalid_peer_count: 0,
          warnings: [],
        };
      }
      if (req.method === "context_read") {
        return {
          kind: "context_item",
          detail: {
            item: {
              uri: req.uri,
              scope_kind: "project",
              scope_id: "proj-1",
              connector_id: "builtin:project-docs",
              connector_name: "项目文档",
              kind: "project_doc",
              title: "Duplex Transport Spec",
              breadcrumb: "docs/spec.md",
              summary: "Max 4 concurrent reverse queries",
              trust_tier: "project_authoritative",
              token_estimate: 42,
              source_updated_at: 1000,
              ingested_at: 1000,
              editable: false,
              deletable: false,
              cached_fallback: false,
            },
            body: "# Duplex Transport\nMax 4 concurrent reverse queries.",
            envelope:
              '<continue-context uri="ctx://local/continue/doc/docs/spec.md">\n# Duplex Transport\n</continue-context>',
            sections: [],
            related_uris: [],
            truncated: false,
          },
        };
      }
      return { kind: "ok" };
    });

    const onClose = vi.fn();
    const onReference = vi.fn();

    render(
      <ContextPage
        state={stubWorkbench()}
        active
        onClose={onClose}
        onReferenceToChat={onReference}
      />,
    );

    await waitFor(() =>
      expect(
        screen.getAllByText("Duplex Transport Spec").length,
      ).toBeGreaterThan(0),
    );

    // Switch to Envelope view
    fireEvent.click(screen.getByRole("radio", { name: "信封" }));
    expect(screen.getByText(/<continue-context/)).toBeTruthy();

    // Collapse left list rail via single Subbar List button
    const toggleBtn = screen.getByRole("button", { name: "隐藏条目列表" });
    fireEvent.click(toggleBtn);
    expect(screen.getByRole("button", { name: "展开条目列表" })).toBeTruthy();

    // Reference to chat triggers callback & closes overlay
    fireEvent.click(screen.getByRole("button", { name: "引用到对话" }));
    expect(onReference).toHaveBeenCalledTimes(1);
    expect(onClose).toHaveBeenCalledTimes(1);

    // Switch to zero-data Global scope -> auto-hides list rail and renders EmptyState
    fireEvent.click(screen.getByRole("radio", { name: "全局" }));
    await waitFor(() =>
      expect(screen.getByText("全局上下文尚无条目")).toBeTruthy(),
    );

    // Navigate into Connectors subview and back
    fireEvent.click(screen.getByRole("button", { name: /连接器/ }));
    expect(screen.getByText("上下文 / 连接器")).toBeTruthy();
    expect(screen.getByText("平台内置")).toBeTruthy();
    fireEvent.click(screen.getByRole("button", { name: "返回上下文浏览" }));
    expect(screen.getByText("全局上下文尚无条目")).toBeTruthy();

    // Pressing Escape at document level dismisses ContextPage immediately
    fireEvent.keyDown(window, { key: "Escape" });
    expect(onClose).toHaveBeenCalledTimes(2);
  });

  it("validates Split-Flow auth_action URLs against unsafe schemes and merges Desktop global connectors on SSH projects", async () => {
    expect(sanitizeSplitFlowAuthUrl("javascript:alert(1)")).toBeNull();
    expect(sanitizeSplitFlowAuthUrl("file:///etc/passwd")).toBeNull();
    expect(
      sanitizeSplitFlowAuthUrl("http://evil.example.com/oauth"),
    ).toBeNull();
    expect(
      sanitizeSplitFlowAuthUrl("https://user:secret@auth.example.com/login"),
    ).toBeNull();
    expect(sanitizeSplitFlowAuthUrl("https://auth.example.com/oauth")).toBe(
      "https://auth.example.com/oauth",
    );
    expect(
      sanitizeSplitFlowAuthUrl("http://127.0.0.1:1455/auth/callback"),
    ).toBe("http://127.0.0.1:1455/auth/callback");

    const sshWorkbench = {
      hostId: "devbox",
      projectId: "p-ssh",
      hosts: [
        { id: "local", name: "本机", ssh: null, server_path: null },
        { id: "devbox", name: "Devbox 01", ssh: "devbox", server_path: null },
      ],
      projects: [
        {
          id: "p-ssh",
          hostId: "devbox",
          name: "inference-srv",
          path: "/home/work/inference-srv",
        },
      ],
      isHostConnected: () => true,
    } as unknown as Workbench;

    const hubPolicySyncCalls: Request[] = [];
    mockRequest.mockImplementation(async (hostId, req) => {
      if (req.method === "context_hub_sync_project_policy") {
        hubPolicySyncCalls.push(req);
        return { kind: "ok" };
      }
      if (req.method === "context_hub_verify_access") {
        return {
          kind: "context_hub_access",
          allowed_global_connectors: ["merlin"],
          authorized_target_project_ids: [],
          project_policy_registered: true,
        };
      }
      if (req.method === "context_catalog") {
        if (hostId === "local" && req.scope === "global") {
          return {
            kind: "context_catalog",
            connectors: [
              {
                id: "merlin",
                name: "Merlin Jobs",
                description: "训练任务诊断",
                origin: "plugin",
                runtime: "command",
                scope: "global",
                capabilities: ["health", "resolve"],
                enabled: true,
                status: "connected",
                item_count: 1,
                match_urls: [],
              },
            ],
            items: [
              {
                uri: "ctx://global/merlin/job/j_88214",
                scope_kind: "global",
                scope_id: "global",
                connector_id: "merlin",
                connector_name: "Merlin Jobs",
                kind: "external_slice",
                title: "Merlin j_88214 CUDA OOM",
                breadcrumb: "Merlin Jobs · j_88214",
                summary: "Peak 78.4 GiB",
                trust_tier: "external_verified",
                token_estimate: 60,
                source_updated_at: 1000,
                ingested_at: 1000,
                editable: false,
                deletable: true,
                cached_fallback: false,
              },
            ],
            env_config: { default_global_connectors: ["merlin"] },
            pending_auth_count: 0,
            invalid_peer_count: 0,
            warnings: [],
          };
        }
        return {
          kind: "context_catalog",
          connectors: [
            {
              id: "builtin:project-docs",
              name: "项目文档",
              description: "受监听文档",
              origin: "builtin",
              runtime: "builtin",
              scope: "project",
              capabilities: ["watch", "read"],
              enabled: true,
              status: "connected",
              item_count: 0,
              match_urls: [],
            },
          ],
          items: [],
          env_config: { default_global_connectors: ["builtin:notes"] },
          project_config: {
            project_id: "p-ssh",
            project_name: "inference-srv",
            project_path: "/home/work/inference-srv",
            path_fingerprint: "fp-ssh-1",
            watched_dirs: ["docs"],
            include_globs: ["*.md"],
            exclude_globs: [],
            respect_gitignore: true,
            has_repo_toml: false,
            has_host_override: false,
            filter_digest: "fd-ssh",
            indexed_doc_count: 0,
            indexed_turn_count: 0,
            inherit_env_defaults: true,
            enabled_global_connectors: [],
            disabled_global_connectors: [],
            peers: [],
          },
          pending_auth_count: 0,
          invalid_peer_count: 0,
          warnings: [],
        };
      }
      if (req.method === "context_read") {
        return {
          kind: "context_item",
          detail: {
            item: {
              uri: req.uri,
              scope_kind: "global",
              scope_id: "global",
              connector_id: "merlin",
              connector_name: "Merlin Jobs",
              kind: "external_slice",
              title: "Merlin j_88214 CUDA OOM",
              breadcrumb: "Merlin Jobs · j_88214",
              summary: "Peak 78.4 GiB",
              trust_tier: "external_verified",
              token_estimate: 60,
              source_updated_at: 1000,
              ingested_at: 1000,
              editable: false,
              deletable: true,
              cached_fallback: false,
            },
            body: "Peak 78.4 GiB",
            envelope:
              '<continue-context uri="ctx://global/merlin/job/j_88214">\nPeak 78.4 GiB\n</continue-context>',
            sections: [],
            related_uris: [],
            truncated: false,
          },
        };
      }
      return { kind: "ok" };
    });

    render(<ContextPage state={sshWorkbench} active onClose={() => {}} />);

    await waitFor(() =>
      expect(
        screen.getAllByText("Merlin j_88214 CUDA OOM").length,
      ).toBeGreaterThan(0),
    );
    expect(screen.getByRole("tab", { name: "Merlin Jobs" })).toBeTruthy();
    expect(hubPolicySyncCalls.length).toBeGreaterThan(0);
  });

  it("filters Composer @ global suggestions on SSH projects according to inherit_env_defaults isolation", async () => {
    let inheritDefaults = false;
    mockRequest.mockImplementation(async (hostId, req): Promise<Response> => {
      if (req.method === "files") {
        return { kind: "files", entries: [] };
      }
      if (req.method === "agent_commands") {
        return { kind: "agent_commands", commands: [] };
      }
      if (req.method === "skills") {
        return { kind: "skills", skills: [], warnings: [], truncated: false };
      }
      if (req.method === "context_hub_verify_access") {
        return {
          kind: "context_hub_access",
          allowed_global_connectors: inheritDefaults ? ["merlin"] : [],
          authorized_target_project_ids: [],
          project_policy_registered: true,
        };
      }
      if (req.method === "context_catalog") {
        if (hostId === "local" && req.scope === "global") {
          return {
            kind: "context_catalog",
            connectors: [],
            items: [
              {
                uri: "ctx://global/merlin/job/j_88214",
                scope_kind: "global",
                scope_id: "global",
                connector_id: "merlin",
                connector_name: "Merlin Jobs",
                kind: "external_slice",
                title: "Merlin j_88214 CUDA OOM",
                breadcrumb: "Merlin Jobs · j_88214",
                summary: "Peak 78.4 GiB",
                trust_tier: "external_verified",
                token_estimate: 60,
                source_updated_at: 1000,
                ingested_at: 1000,
                editable: false,
                deletable: true,
                cached_fallback: false,
              },
            ],
            env_config: { default_global_connectors: ["merlin"] },
            pending_auth_count: 0,
            invalid_peer_count: 0,
            warnings: [],
          };
        }
        return {
          kind: "context_catalog",
          connectors: [],
          items: [
            {
              uri: "ctx://ssh-devbox/inference-srv/doc/docs/sla.md",
              scope_kind: "project",
              scope_id: "p-ssh",
              connector_id: "builtin:project-docs",
              connector_name: "项目文档",
              kind: "project_doc",
              title: "docs/sla.md",
              breadcrumb: "inference-srv · docs/sla.md",
              summary: "SLA Spec",
              trust_tier: "project_derived",
              token_estimate: 20,
              source_updated_at: 1000,
              ingested_at: 1000,
              editable: false,
              deletable: false,
              cached_fallback: false,
            },
          ],
          env_config: { default_global_connectors: ["builtin:notes"] },
          project_config: {
            project_id: "p-ssh",
            project_name: "inference-srv",
            project_path: "/home/work/inference-srv",
            path_fingerprint: "fp-ssh-1",
            watched_dirs: ["docs"],
            include_globs: ["*.md"],
            exclude_globs: [],
            respect_gitignore: true,
            has_repo_toml: false,
            has_host_override: false,
            filter_digest: "fd-ssh",
            indexed_doc_count: 1,
            indexed_turn_count: 0,
            inherit_env_defaults: true,
            enabled_global_connectors: ["merlin"],
            disabled_global_connectors: [],
            peers: [],
          },
          pending_auth_count: 0,
          invalid_peer_count: 0,
          warnings: [],
        };
      }
      return { kind: "ok" };
    });

    function typeMentionTrigger() {
      const input = screen.getByRole("textbox", { name: "任务输入" });
      if (input instanceof HTMLTextAreaElement) {
        fireEvent.change(input, {
          target: { value: "@", selectionStart: 1, selectionEnd: 1 },
        });
        return;
      }
      const first = input.appendChild(document.createTextNode("@"));
      const range = document.createRange();
      range.setStart(first, 1);
      range.collapse(true);
      window.getSelection()?.removeAllRanges();
      window.getSelection()?.addRange(range);
      fireEvent.input(input);
    }

    function SshComposerHarness() {
      const [val, setVal] = useState("");
      return (
        <Composer
          agent="claude"
          hostId="ssh-devbox"
          projectId="p-ssh"
          connected
          disabled={false}
          sending={false}
          sideChat={false}
          hidden={false}
          enableContextMentions
          value={val}
          onChange={setVal}
          onSubmit={async () => true}
          onOpenSubagents={() => {}}
          placeholder="任务"
          toolbar={(submit) => <button onClick={submit}>发送</button>}
        />
      );
    }

    // 1. Isolated SSH project (`inherit_env_defaults = false`): MUST NOT leak Desktop `merlin` item!
    const first = render(<SshComposerHarness />);
    typeMentionTrigger();
    await waitFor(() => expect(screen.getByText("docs/sla.md")).toBeTruthy());
    expect(screen.queryByText("Merlin j_88214 CUDA OOM")).toBeNull();
    first.unmount();

    // 2. Default SSH project (`inherit_env_defaults = true`): MUST surface Desktop `merlin` item!
    inheritDefaults = true;
    render(<SshComposerHarness />);
    typeMentionTrigger();
    await waitFor(() =>
      expect(screen.getByText("Merlin j_88214 CUDA OOM")).toBeTruthy(),
    );
  });
});
