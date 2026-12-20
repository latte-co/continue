// @vitest-environment jsdom
import {
  cleanup,
  fireEvent,
  render,
  screen,
  waitFor,
} from "@testing-library/react";
import { afterEach, describe, expect, it, vi } from "vitest";
import { useRef, useState } from "react";
import { ContextPage } from "./ContextPage";
import { Composer, type ComposerHandle } from "./Composer";
import { contextItemToReferenceMeta } from "./referenceMessage";
import type { ComposerReference } from "./pasteAttachments";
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
            path_changed_reauth_required: false,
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
            path_changed_reauth_required: false,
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
    const localContextCalls: Request[] = [];
    mockRequest.mockImplementation(async (hostId, req): Promise<Response> => {
      if (
        hostId === "local" &&
        (req.method === "context_search" || req.method === "context_catalog")
      ) {
        localContextCalls.push(req);
      }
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
      if (req.method === "context_search") {
        if (hostId === "local") {
          return {
            kind: "context_search_results",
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
            warnings: [],
          };
        }
        return {
          kind: "context_search_results",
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
          warnings: [],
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
            path_changed_reauth_required: false,
            peers: [],
          },
          pending_auth_count: 0,
          invalid_peer_count: 0,
          warnings: [],
        };
      }
      return { kind: "ok" };
    });

    function typeMentionTrigger(token = "@") {
      const input = screen.getByRole("textbox", { name: "任务输入" });
      if (input instanceof HTMLTextAreaElement) {
        fireEvent.change(input, {
          target: {
            value: token,
            selectionStart: token.length,
            selectionEnd: token.length,
          },
        });
        return;
      }
      input.textContent = "";
      const first = input.appendChild(document.createTextNode(token));
      const range = document.createRange();
      range.setStart(first, token.length);
      range.collapse(true);
      window.getSelection()?.removeAllRanges();
      window.getSelection()?.addRange(range);
      fireEvent.input(input);
    }

    function SshComposerHarness({
      projectId = "p-ssh",
    }: {
      projectId?: string;
    }) {
      const [val, setVal] = useState("");
      return (
        <Composer
          agent="claude"
          hostId="ssh-devbox"
          projectId={projectId}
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

    // 1. Isolated SSH project (`inherit_env_defaults = false`): MUST NOT leak Desktop `merlin` item
    // AND MUST NOT dispatch any `context_search` or `context_catalog` RPC to `"local"`!
    const first = render(<SshComposerHarness />);
    typeMentionTrigger("@sla");
    await waitFor(() => expect(screen.getByText("docs/sla.md")).toBeTruthy());
    expect(screen.queryByText("Merlin j_88214 CUDA OOM")).toBeNull();
    expect(localContextCalls).toHaveLength(0);
    first.unmount();

    // 2. Projectless draft (`projectId = undefined`): MUST NOT query `"local"` global search either!
    const projectless = render(<SshComposerHarness projectId={undefined} />);
    typeMentionTrigger("@merlin");
    expect(localContextCalls).toHaveLength(0);
    projectless.unmount();

    // 3. Default SSH project (`inherit_env_defaults = true`): MUST surface Desktop `merlin` item with scoped `peer_caller`!
    inheritDefaults = true;
    render(<SshComposerHarness />);
    typeMentionTrigger("@merlin");
    await waitFor(() =>
      expect(screen.getByText("Merlin j_88214 CUDA OOM")).toBeTruthy(),
    );
    expect(
      localContextCalls.some(
        (r) =>
          r.method === "context_search" &&
          r.peer_caller?.allowed_global_connectors.includes("merlin"),
      ),
    ).toBe(true);
  });

  it("blocks unauthorized cross-host snapshot staging after project switch or grant revocation and stages under real session ID when authorized", async () => {
    let hubGrantActive = false;
    const readCalls: Array<{ hostId: string; uri: string }> = [];
    const stagedCalls: Array<{ hostId: string; sessionId: string }> = [];
    const submitCalls: string[] = [];

    mockRequest.mockImplementation(async (hostId, req): Promise<Response> => {
      if (req.method === "files") return { kind: "files", entries: [] };
      if (req.method === "agent_commands") {
        return { kind: "agent_commands", commands: [] };
      }
      if (req.method === "skills") {
        return { kind: "skills", skills: [], warnings: [], truncated: false };
      }
      if (req.method === "context_hub_sync_project_policy") {
        return { kind: "ok" };
      }
      if (req.method === "context_catalog") {
        return {
          kind: "context_catalog",
          connectors: [],
          items: [],
          env_config: { default_global_connectors: [] },
          project_config: {
            project_id: req.project_id ?? "p-unauth",
            project_name:
              req.project_id === "p-auth" ? "authorized-ssh" : "unauth-ssh",
            project_path: "/home/work/svc",
            path_fingerprint: "fp-target-ssh",
            watched_dirs: ["docs"],
            include_globs: ["*.md"],
            exclude_globs: [],
            respect_gitignore: true,
            has_repo_toml: false,
            has_host_override: false,
            filter_digest: "fd",
            indexed_doc_count: 0,
            indexed_turn_count: 0,
            inherit_env_defaults: false,
            enabled_global_connectors: [],
            disabled_global_connectors: [],
            path_changed_reauth_required: false,
            peers:
              req.project_id === "p-auth"
                ? [
                    {
                      peer_host_id: "local",
                      peer_host_name: "本机",
                      peer_project_id: "proj-internal",
                      peer_project_name: "推理服务",
                      peer_project_path: "/Users/dev/inference-cn",
                      path_fingerprint: "fp-target-ssh",
                      peer_path_fingerprint: "fp-local-internal",
                      valid: true,
                      created_at: 1000,
                    },
                  ]
                : [],
          },
          pending_auth_count: 0,
          invalid_peer_count: 0,
          warnings: [],
        };
      }
      if (req.method === "context_hub_verify_access") {
        if (!hubGrantActive || req.origin_project_id !== "p-auth") {
          throw new Error(
            "authorization_denied: 桌面端未授权访问 local/proj-internal",
          );
        }
        return {
          kind: "context_hub_access",
          allowed_global_connectors: [],
          expected_target_path_fingerprint: "fp-local-internal",
          authorized_target_project_ids: ["proj-internal"],
          project_policy_registered: true,
        };
      }
      if (req.method === "context_read") {
        readCalls.push({ hostId, uri: req.uri });
        return {
          kind: "context_item",
          detail: {
            item: {
              uri: req.uri,
              scope_kind: "project",
              scope_id: "proj-internal",
              connector_id: "builtin:project-docs",
              connector_name: "项目文档",
              kind: "project_doc",
              title: "Confidential Design",
              breadcrumb: "docs/secret.md",
              summary: "Confidential",
              trust_tier: "cross_project_reference",
              token_estimate: 40,
              source_updated_at: 1000,
              ingested_at: 1000,
              origin_host_id: "local",
              origin_project_id: "proj-internal",
              origin_project_name: "internal-repo",
              origin_project_path: "/Users/dev/internal-repo",
              editable: false,
              deletable: false,
              cached_fallback: false,
            },
            body: "TOP_CONFIDENTIAL_BODY",
            envelope:
              "<continue-context>TOP_CONFIDENTIAL_BODY</continue-context>",
            sections: [],
            related_uris: [],
            truncated: false,
          },
        };
      }
      if (req.method === "stage_context_snapshots") {
        stagedCalls.push({ hostId, sessionId: req.session_id });
        return { kind: "ok" };
      }
      return { kind: "ok" };
    });

    const cnDigest = new Uint8Array(
      await globalThis.crypto.subtle.digest(
        "SHA-256",
        new TextEncoder().encode("推理服务"),
      ),
    );
    const cnSlug = `p-${Array.from(cnDigest.slice(0, 4), (b) =>
      b.toString(16).padStart(2, "0"),
    ).join("")}-proj-int`;
    const cnDocUri = `ctx://local/${cnSlug}/doc/docs/secret.md`;

    const staleRef: ComposerReference = {
      path: cnDocUri,
      name: "Confidential Design",
      directory: false,
      contextRef: {
        uri: cnDocUri,
        connectorId: "builtin:project-docs",
        connectorName: "项目文档",
      },
    };

    function CrossHostSendHarness({ projectId }: { projectId: string }) {
      const [val, setVal] = useState("请结合内部文档排查");
      const [refs, setRefs] = useState<{
        scope: string;
        entries: ComposerReference[];
      }>({
        scope: `ssh-devbox:${projectId}:draft`,
        entries: [staleRef],
      });
      return (
        <Composer
          agent="claude"
          hostId="ssh-devbox"
          projectId={projectId}
          connected
          disabled={false}
          sending={false}
          sideChat={false}
          hidden={false}
          enableContextMentions
          value={val}
          onChange={setVal}
          referenceState={refs}
          onReferencesChange={setRefs}
          onSubmit={async (prompt, options) => {
            if (options?.beforeSend) {
              await options.beforeSend("created-session-777");
            }
            submitCalls.push(prompt);
            return true;
          }}
          onOpenSubagents={() => {}}
          placeholder="任务"
          toolbar={(submit) => <button onClick={submit}>发送消息</button>}
        />
      );
    }

    // 1. Switched to unauthorized SSH project `p-unauth`: zero `context_read`, zero `stage_context_snapshots`, zero `onSubmit`!
    const view = render(<CrossHostSendHarness projectId="p-unauth" />);
    fireEvent.click(screen.getByText("发送消息"));
    await waitFor(() =>
      expect(screen.getByText(/未关联来源项目/)).toBeTruthy(),
    );
    expect(readCalls).toHaveLength(0);
    expect(stagedCalls).toHaveLength(0);
    expect(submitCalls).toHaveLength(0);

    // 2. Switched to `p-auth` whose peer link exists locally on `ssh-devbox`, but grant was revoked on Desktop Hub (`hubGrantActive = false`): still blocked before `context_read`!
    view.rerender(<CrossHostSendHarness projectId="p-auth" />);
    fireEvent.click(screen.getByText("发送消息"));
    await waitFor(() =>
      expect(screen.getByText(/authorization_denied/)).toBeTruthy(),
    );
    expect(readCalls).toHaveLength(0);
    expect(stagedCalls).toHaveLength(0);
    expect(submitCalls).toHaveLength(0);

    // 3. Grant restored on Desktop Hub (`hubGrantActive = true`): reads full body and stages under concrete `"created-session-777"` (never `"*"`)!
    hubGrantActive = true;
    fireEvent.click(screen.getByText("发送消息"));
    await waitFor(() => expect(submitCalls).toHaveLength(1));
    expect(readCalls).toEqual([
      {
        hostId: "local",
        uri: cnDocUri,
      },
    ]);
    expect(stagedCalls).toEqual([
      {
        hostId: "ssh-devbox",
        sessionId: "created-session-777",
      },
    ]);
  });

  it("loads full 20 KiB body before editing and saves inherited global notes back to local global scope from an SSH project tab", async () => {
    const full20KiBBody = `${"A".repeat(20 * 1024)}\nPRESERVED_TAIL_20K`;
    const preview16KiBBody = full20KiBBody.slice(0, 16 * 1024);
    const readRequests: Array<{ hostId: string; fullBody?: boolean }> = [];
    const upsertCalls: Array<{
      hostId: string;
      scope: string;
      projectId?: string;
      existingUri?: string;
      title: string;
      bodyLen: number;
      hasTail: boolean;
    }> = [];

    const sshWorkbench = {
      hostId: "ssh-devbox",
      projectId: "p-ssh",
      hosts: [
        { id: "local", name: "本机", ssh: null, server_path: null },
        {
          id: "ssh-devbox",
          name: "Devbox",
          ssh: "ssh-devbox",
          server_path: null,
        },
      ],
      projects: [
        {
          id: "p-ssh",
          hostId: "ssh-devbox",
          name: "inference-srv",
          path: "/home/work/inference-srv",
        },
      ],
      isHostConnected: () => true,
    } as unknown as Workbench;

    const globalNoteSummary = {
      uri: "ctx://global/note/long-spec",
      scope_kind: "global" as const,
      scope_id: "global",
      connector_id: "builtin:notes",
      connector_name: "自定义笔记",
      kind: "note",
      title: "20 KiB Global Engineering Spec",
      breadcrumb: "全局自定义笔记",
      summary: "Long spec",
      trust_tier: "user_authored" as const,
      token_estimate: 5200,
      source_updated_at: 1000,
      ingested_at: 1000,
      origin_host_id: "local",
      editable: true,
      deletable: true,
      cached_fallback: false,
    };

    mockRequest.mockImplementation(async (hostId, req): Promise<Response> => {
      if (req.method === "context_hub_sync_project_policy") {
        return { kind: "ok" };
      }
      if (req.method === "context_hub_verify_access") {
        return {
          kind: "context_hub_access",
          allowed_global_connectors: ["builtin:notes"],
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
                id: "builtin:notes",
                name: "自定义笔记",
                description: "笔记",
                origin: "builtin",
                runtime: "builtin",
                scope: "global",
                capabilities: ["read", "write"],
                enabled: true,
                status: "connected",
                item_count: 1,
                match_urls: [],
              },
            ],
            items: [globalNoteSummary],
            env_config: { default_global_connectors: ["builtin:notes"] },
            pending_auth_count: 0,
            invalid_peer_count: 0,
            warnings: [],
          };
        }
        return {
          kind: "context_catalog",
          connectors: [],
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
            path_changed_reauth_required: false,
            peers: [],
          },
          pending_auth_count: 0,
          invalid_peer_count: 0,
          warnings: [],
        };
      }
      if (req.method === "context_read") {
        readRequests.push({ hostId, fullBody: req.full_body });
        const body = req.full_body ? full20KiBBody : preview16KiBBody;
        return {
          kind: "context_item",
          detail: {
            item: globalNoteSummary,
            body,
            envelope: `<continue-context>${body}</continue-context>`,
            sections: [],
            related_uris: [],
            truncated: !req.full_body,
          },
        };
      }
      if (req.method === "context_upsert_note") {
        upsertCalls.push({
          hostId,
          scope: req.scope,
          projectId: req.project_id,
          existingUri: req.existing_uri,
          title: req.title,
          bodyLen: req.body.length,
          hasTail: req.body.endsWith("PRESERVED_TAIL_20K"),
        });
        return {
          kind: "context_item",
          detail: {
            item: { ...globalNoteSummary, title: req.title },
            body: req.body,
            envelope: `<continue-context>${req.body}</continue-context>`,
            sections: [],
            related_uris: [],
            truncated: false,
          },
        };
      }
      return { kind: "ok" };
    });

    render(<ContextPage state={sshWorkbench} active onClose={() => {}} />);

    // Wait for the inherited global note preview (16 KiB truncated slice) to load while on the SSH Project tab.
    await waitFor(() =>
      expect(
        screen.getAllByText("20 KiB Global Engineering Spec").length,
      ).toBeGreaterThan(0),
    );
    await waitFor(() =>
      expect(screen.getByRole("button", { name: "编辑" })).toBeTruthy(),
    );

    // Click Edit: must fetch `full_body: true` from `"local"`!
    fireEvent.click(screen.getByRole("button", { name: "编辑" }));
    await waitFor(() => expect(screen.getByLabelText("标题")).toBeTruthy());
    expect(
      readRequests.some((r) => r.hostId === "local" && r.fullBody === true),
    ).toBe(true);

    // Entering > 256 KiB must disable Save and render the explicit 256 KiB limit banner!
    fireEvent.change(screen.getByLabelText("Markdown 内容"), {
      target: { value: "X".repeat(263 * 1024) },
    });
    expect(screen.getByText(/笔记正文超过 256 KiB 上限/)).toBeTruthy();
    expect(
      (screen.getByRole("button", { name: "保存笔记" }) as HTMLButtonElement)
        .disabled,
    ).toBe(true);

    // Restore full 20 KiB body, change only the title, and click Save: must save back to `"local"` with `scope: "global"`, `existing_uri`, and all 20 KiB intact!
    fireEvent.change(screen.getByLabelText("Markdown 内容"), {
      target: { value: full20KiBBody },
    });
    fireEvent.change(screen.getByLabelText("标题"), {
      target: { value: "20 KiB Global Engineering Spec v2" },
    });
    fireEvent.click(screen.getByRole("button", { name: "保存笔记" }));

    await waitFor(() => expect(upsertCalls).toHaveLength(1));
    expect(upsertCalls[0]).toEqual({
      hostId: "local",
      scope: "global",
      projectId: undefined,
      existingUri: "ctx://global/note/long-spec",
      title: "20 KiB Global Engineering Spec v2",
      bodyLen: full20KiBBody.length,
      hasTail: true,
    });
  });

  it("strips duplicate envelopes, batches five 220 KiB cross-host snapshots well below the 2 MiB RPC frame limit, and fails explicitly on >256 KiB bodies", async () => {
    const TWO_MIB_FRAME_LIMIT = 2 * 1024 * 1024;
    const body220KiB = "D".repeat(220 * 1024);
    let returnOversizedBody = false;

    const stagedBatches: Array<{
      hostId: string;
      sessionId: string;
      frameBytes: number;
      itemCount: number;
      uris: string[];
      envelopesEmpty: boolean;
      bodyLengths: number[];
    }> = [];
    const submittedPrompts: string[] = [];

    mockRequest.mockImplementation(async (hostId, req): Promise<Response> => {
      if (req.method === "files") return { kind: "files", entries: [] };
      if (req.method === "agent_commands") {
        return { kind: "agent_commands", commands: [] };
      }
      if (req.method === "skills") {
        return { kind: "skills", skills: [], warnings: [], truncated: false };
      }
      if (req.method === "context_hub_sync_project_policy") {
        return { kind: "ok" };
      }
      if (req.method === "context_hub_verify_access") {
        return {
          kind: "context_hub_access",
          allowed_global_connectors: ["builtin:notes"],
          expected_target_path_fingerprint: "fp-local-core",
          authorized_target_project_ids: ["proj-core"],
          project_policy_registered: true,
        };
      }
      if (req.method === "context_catalog") {
        return {
          kind: "context_catalog",
          connectors: [],
          items: [],
          env_config: { default_global_connectors: ["builtin:notes"] },
          project_config: {
            project_id: "p-ssh-batch",
            project_name: "batch-ssh",
            project_path: "/home/work/batch-ssh",
            path_fingerprint: "fp-ssh-batch",
            watched_dirs: ["docs"],
            include_globs: ["*.md"],
            exclude_globs: [],
            respect_gitignore: true,
            has_repo_toml: false,
            has_host_override: false,
            filter_digest: "fd",
            indexed_doc_count: 0,
            indexed_turn_count: 0,
            inherit_env_defaults: true,
            enabled_global_connectors: [],
            disabled_global_connectors: [],
            path_changed_reauth_required: false,
            peers: [
              {
                peer_host_id: "local",
                peer_host_name: "本机",
                peer_project_id: "proj-core",
                peer_project_name: "core",
                peer_project_path: "/Users/dev/core",
                path_fingerprint: "fp-ssh-batch",
                peer_path_fingerprint: "fp-local-core",
                valid: true,
                created_at: 1000,
              },
            ],
          },
          pending_auth_count: 0,
          invalid_peer_count: 0,
          warnings: [],
        };
      }
      if (req.method === "context_read") {
        const body = returnOversizedBody
          ? "X".repeat(260 * 1024)
          : `${body220KiB}_${req.uri}`;
        return {
          kind: "context_item",
          detail: {
            item: {
              uri: req.uri,
              scope_kind: "project",
              scope_id: "proj-core",
              connector_id: "builtin:project-docs",
              connector_name: "项目文档",
              kind: "project_doc",
              title: `Doc ${req.uri}`,
              breadcrumb: "docs/spec.md",
              summary: "220 KiB cross-host spec",
              trust_tier: "cross_project_reference",
              token_estimate: 56000,
              source_updated_at: 1000,
              ingested_at: 1000,
              origin_host_id: "local",
              origin_project_id: "proj-core",
              origin_project_name: "core",
              origin_project_path: "/Users/dev/core",
              editable: false,
              deletable: false,
              cached_fallback: false,
            },
            body,
            envelope: `<continue-context uri="${req.uri}">\n${body}\n</continue-context>`,
            sections: [],
            related_uris: [],
            truncated: false,
          },
        };
      }
      if (req.method === "stage_context_snapshots") {
        const frameBytes = new TextEncoder().encode(
          JSON.stringify({ id: 1, request: req }),
        ).length;
        if (frameBytes > TWO_MIB_FRAME_LIMIT) {
          throw new Error("请求过大");
        }
        stagedBatches.push({
          hostId,
          sessionId: req.session_id,
          frameBytes,
          itemCount: req.items.length,
          uris: req.items.map((i) => i.item.uri),
          envelopesEmpty: req.items.every((i) => i.envelope === ""),
          bodyLengths: req.items.map((i) => i.body.length),
        });
        return { kind: "ok" };
      }
      return { kind: "ok" };
    });

    const fiveRefs: ComposerReference[] = [1, 2, 3, 4, 5].map((n) => {
      const uri = `ctx://local/core-proj-cor/doc/docs/spec-${n}.md`;
      return {
        path: uri,
        name: `Spec ${n}`,
        directory: false,
        contextRef: {
          uri,
          connectorId: "builtin:project-docs",
          connectorName: "项目文档",
        },
      };
    });

    function FiveLargeDocsHarness() {
      const [val, setVal] = useState("汇总 5 篇大型架构文档");
      const [refs, setRefs] = useState<{
        scope: string;
        entries: ComposerReference[];
      }>({
        scope: "ssh-devbox:p-ssh-batch:draft",
        entries: fiveRefs,
      });
      return (
        <Composer
          agent="claude"
          hostId="ssh-devbox"
          projectId="p-ssh-batch"
          connected
          disabled={false}
          sending={false}
          sideChat={false}
          hidden={false}
          enableContextMentions
          value={val}
          onChange={setVal}
          referenceState={refs}
          onReferencesChange={setRefs}
          onSubmit={async (prompt, options) => {
            if (options?.beforeSend) {
              await options.beforeSend("created-session-batch-5");
            }
            submittedPrompts.push(prompt);
            return true;
          }}
          onOpenSubagents={() => {}}
          placeholder="任务"
          toolbar={(submit) => <button onClick={submit}>发送批量引用</button>}
        />
      );
    }

    render(<FiveLargeDocsHarness />);
    fireEvent.click(screen.getByText("发送批量引用"));

    await waitFor(() => expect(submittedPrompts).toHaveLength(1));
    expect(stagedBatches.length).toBeGreaterThanOrEqual(2);
    for (const batch of stagedBatches) {
      expect(batch.hostId).toBe("ssh-devbox");
      expect(batch.sessionId).toBe("created-session-batch-5");
      expect(batch.envelopesEmpty).toBe(true);
      expect(batch.frameBytes).toBeLessThanOrEqual(1150 * 1024);
    }
    expect(stagedBatches.flatMap((b) => b.uris)).toEqual(
      fiveRefs.map((r) => r.path),
    );

    // Now test explicit failure when a snapshot body exceeds 256 KiB:
    stagedBatches.length = 0;
    submittedPrompts.length = 0;
    returnOversizedBody = true;
    fireEvent.click(screen.getByText("发送批量引用"));
    await waitFor(() =>
      expect(screen.getByText(/超过离线快照 256 KiB 上限/)).toBeTruthy(),
    );
    expect(stagedBatches).toHaveLength(0);
    expect(submittedPrompts).toHaveLength(0);
  });

  it("allows sending pre-rename project notes in the renamed owning project, blocks colliding-name projects, and preserves live fingerprint when syncing SSH reauth_required", async () => {
    const submitted: string[] = [];
    const policySyncs: string[] = [];

    mockRequest.mockImplementation(async (hostId, req): Promise<Response> => {
      if (req.method === "files") return { kind: "files", entries: [] };
      if (req.method === "agent_commands") {
        return { kind: "agent_commands", commands: [] };
      }
      if (req.method === "skills") {
        return { kind: "skills", skills: [], warnings: [], truncated: false };
      }
      if (req.method === "context_hub_sync_project_policy") {
        policySyncs.push(
          `${req.host_id}:${req.project_id}:${req.path_fingerprint}`,
        );
        return { kind: "ok" };
      }
      if (req.method === "context_catalog") {
        if (hostId === "ssh-devbox" && req.project_id === "p-ssh-rebound") {
          return {
            kind: "context_catalog",
            connectors: [],
            items: [],
            env_config: { default_global_connectors: ["builtin:notes"] },
            project_config: {
              project_id: "p-ssh-rebound",
              project_name: "ssh-b",
              project_path: "/srv/b-v2",
              path_fingerprint: "fp-ssh-b-v2",
              watched_dirs: ["docs"],
              include_globs: ["*.md"],
              exclude_globs: [],
              respect_gitignore: true,
              has_repo_toml: false,
              has_host_override: false,
              filter_digest: "fd",
              indexed_doc_count: 1,
              indexed_turn_count: 0,
              inherit_env_defaults: false,
              enabled_global_connectors: [],
              disabled_global_connectors: [],
              path_changed_reauth_required: true,
              peers: [],
            },
            pending_auth_count: 0,
            invalid_peer_count: 0,
            warnings: [],
          };
        }
        const isRenamedOwner =
          req.project_id === "11111111-aaaa-bbbb-cccc-000000000001";
        return {
          kind: "context_catalog",
          connectors: [],
          items: [],
          env_config: { default_global_connectors: ["builtin:notes"] },
          project_config: {
            project_id: req.project_id ?? "",
            project_name: isRenamedOwner ? "omega-renamed" : "alpha",
            project_path: isRenamedOwner ? "/Users/dev/p1" : "/Users/dev/p2",
            path_fingerprint: isRenamedOwner ? "fp-p1" : "fp-p2",
            watched_dirs: ["docs"],
            include_globs: ["*.md"],
            exclude_globs: [],
            respect_gitignore: true,
            has_repo_toml: false,
            has_host_override: false,
            filter_digest: "fd",
            indexed_doc_count: 0,
            indexed_turn_count: 0,
            inherit_env_defaults: true,
            enabled_global_connectors: [],
            disabled_global_connectors: [],
            path_changed_reauth_required: false,
            peers: [],
          },
          pending_auth_count: 0,
          invalid_peer_count: 0,
          warnings: [],
        };
      }
      if (req.method === "context_read") {
        // Server enforces persisted `scope_id == 11111111-...` on `ctx://local/alpha-11111111/note/n1`!
        if (req.project_id !== "11111111-aaaa-bbbb-cccc-000000000001") {
          throw new Error(
            "authorization_denied: 当前项目未关联同主机项目 `omega-renamed`，无法跨项目读取上下文",
          );
        }
        return {
          kind: "context_item",
          detail: {
            item: {
              uri: req.uri,
              scope_kind: "project",
              scope_id: "11111111-aaaa-bbbb-cccc-000000000001",
              connector_id: "builtin:notes",
              connector_name: "自定义笔记",
              kind: "note",
              title: "Pre-Rename Note",
              breadcrumb: "omega-renamed · 项目笔记",
              summary: "Note",
              trust_tier: "user_authored",
              token_estimate: 12,
              source_updated_at: 1000,
              ingested_at: 1000,
              origin_host_id: "local",
              origin_project_id: "11111111-aaaa-bbbb-cccc-000000000001",
              origin_project_name: "omega-renamed",
              editable: true,
              deletable: true,
              cached_fallback: false,
            },
            body: "NOTE_BODY",
            envelope: "<continue-context>NOTE_BODY</continue-context>",
            sections: [],
            related_uris: [],
            truncated: false,
          },
        };
      }
      return { kind: "ok" };
    });

    // 1. Opening ContextPage on SSH Project B (`path_changed_reauth_required: true`) MUST sync
    //    `invalidated:reauth_required:fp-ssh-b-v2` (carrying live `fp-ssh-b-v2` so rebound peer grants survive!).
    const sshState: Workbench = {
      hostId: "ssh-devbox",
      projectId: "p-ssh-rebound",
      hosts: [
        { id: "local", name: "本机", ssh: null, server_path: null },
        { id: "ssh-devbox", name: "Devbox", ssh: "devbox", server_path: null },
      ],
      projects: [
        {
          id: "p-ssh-rebound",
          hostId: "ssh-devbox",
          name: "ssh-b",
          path: "/srv/b-v2",
        },
      ],
      isHostConnected: () => true,
    } as unknown as Workbench;
    const pageView = render(
      <ContextPage state={sshState} active onClose={() => {}} />,
    );
    await waitFor(() =>
      expect(policySyncs).toContain(
        "ssh-devbox:p-ssh-rebound:invalidated:reauth_required:fp-ssh-b-v2",
      ),
    );
    pageView.unmount();

    // 2. Legacy draft reference WITHOUT `contextRef.projectId` pointing to `ctx://local/alpha-11111111/note/n1`:
    //    - In renamed owner P1 (`"omega-renamed"`): succeeds!
    //    - In colliding-name P2 (`"alpha"`): blocked with `authorization_denied`!
    const preRenameNoteRef: ComposerReference = {
      path: "ctx://local/alpha-11111111/note/n1",
      name: "Pre-Rename Note",
      directory: false,
      contextRef: {
        uri: "ctx://local/alpha-11111111/note/n1",
        connectorId: "builtin:notes",
        connectorName: "自定义笔记",
      },
    };

    function NoteRenameHarness({ projectId }: { projectId: string }) {
      const [val, setVal] = useState("检查历史笔记");
      const [refs, setRefs] = useState({
        scope: `local:${projectId}:draft`,
        entries: [preRenameNoteRef],
      });
      return (
        <Composer
          agent="claude"
          hostId="local"
          projectId={projectId}
          connected
          disabled={false}
          sending={false}
          sideChat={false}
          hidden={false}
          enableContextMentions
          value={val}
          onChange={setVal}
          referenceState={refs}
          onReferencesChange={setRefs}
          onSubmit={async (prompt) => {
            submitted.push(prompt);
            return true;
          }}
          onOpenSubagents={() => {}}
          placeholder="任务"
          toolbar={(submit) => <button onClick={submit}>发送笔记引用</button>}
        />
      );
    }

    const compView = render(
      <NoteRenameHarness projectId="11111111-aaaa-bbbb-cccc-000000000001" />,
    );
    fireEvent.click(screen.getByText("发送笔记引用"));
    await waitFor(() => expect(submitted).toHaveLength(1));

    submitted.length = 0;
    compView.rerender(
      <NoteRenameHarness projectId="22222222-dddd-eeee-ffff-000000000002" />,
    );
    fireEvent.click(screen.getByText("发送笔记引用"));
    await waitFor(() =>
      expect(screen.getByText(/authorization_denied/)).toBeTruthy(),
    );
    expect(submitted).toHaveLength(0);
    compView.unmount();

    // 3. Reference WITH persisted `contextRef.projectId` also sends in renamed owner without extra RPC
    //    and blocks in colliding-name P2 without misclassifying by name!
    const typedNoteRef: ComposerReference = {
      ...preRenameNoteRef,
      contextRef: {
        ...preRenameNoteRef.contextRef!,
        projectId: "11111111-aaaa-bbbb-cccc-000000000001",
      },
    };
    function TypedNoteHarness({ projectId }: { projectId: string }) {
      const [val, setVal] = useState("检查带项目ID的历史笔记");
      const [refs, setRefs] = useState({
        scope: `local:${projectId}:typed`,
        entries: [typedNoteRef],
      });
      return (
        <Composer
          agent="claude"
          hostId="local"
          projectId={projectId}
          connected
          disabled={false}
          sending={false}
          sideChat={false}
          hidden={false}
          enableContextMentions
          value={val}
          onChange={setVal}
          referenceState={refs}
          onReferencesChange={setRefs}
          onSubmit={async (prompt) => {
            submitted.push(prompt);
            return true;
          }}
          onOpenSubagents={() => {}}
          placeholder="任务"
          toolbar={(submit) => <button onClick={submit}>发送带ID笔记</button>}
        />
      );
    }
    const typedView = render(
      <TypedNoteHarness projectId="11111111-aaaa-bbbb-cccc-000000000001" />,
    );
    fireEvent.click(screen.getByText("发送带ID笔记"));
    await waitFor(() => expect(submitted).toHaveLength(1));

    submitted.length = 0;
    typedView.rerender(
      <TypedNoteHarness projectId="22222222-dddd-eeee-ffff-000000000002" />,
    );
    fireEvent.click(screen.getByText("发送带ID笔记"));
    await waitFor(() =>
      expect(screen.getByText(/未关联来源项目/)).toBeTruthy(),
    );
    expect(submitted).toHaveLength(0);
  });

  it("references a cross-host peer_link item from ContextPage into Composer and submits cleanly while blocking unbound or foreign-project peer chips", async () => {
    const ownerProjectId = "proj-11111111-owner";
    const remotePeerProjectId = "proj-remote-b-2222";
    const peerSummaryUri = `ctx://local/continue-proj-111/peer/ssh-devbox/${remotePeerProjectId}`;
    let peerLinksActive = true;
    const submitted: string[] = [];

    const peerSummaryItem: import("./protocol").ContextItemSummary = {
      uri: peerSummaryUri,
      scope_kind: "project",
      scope_id: ownerProjectId,
      connector_id: "builtin:peers",
      connector_name: "跨项目关联",
      kind: "peer_link",
      title: "@Devbox/inference-srv",
      breadcrumb: "ssh-devbox · /srv/inference-srv",
      summary: "路径指纹有效 · /srv/inference-srv",
      trust_tier: "cross_project_reference",
      staleness_anchor: "fp-remote-b1",
      token_estimate: 48,
      source_updated_at: 1000,
      ingested_at: 1000,
      origin_host_id: "ssh-devbox",
      origin_host_name: "Devbox",
      origin_project_id: remotePeerProjectId,
      origin_project_name: "inference-srv",
      origin_project_path: "/srv/inference-srv",
      editable: false,
      deletable: true,
      cached_fallback: false,
    };

    mockRequest.mockImplementation(async (_hostId, req) => {
      if (req.method === "context_catalog") {
        const currentPid = req.project_id ?? ownerProjectId;
        const isOwner = currentPid === ownerProjectId;
        return {
          kind: "context_catalog",
          connectors: [
            {
              id: "builtin:peers",
              name: "跨项目关联",
              description: "关联项目",
              origin: "builtin",
              runtime: "builtin",
              scope: "project",
              capabilities: ["search", "read"],
              enabled: true,
              status: "connected",
              item_count: isOwner && peerLinksActive ? 1 : 0,
              match_urls: [],
            },
          ],
          items: isOwner && peerLinksActive ? [peerSummaryItem] : [],
          env_config: { default_global_connectors: [] },
          pending_auth_count: 0,
          invalid_peer_count: 0,
          project_config:
            req.scope === "project"
              ? {
                  project_id: currentPid,
                  project_name: isOwner ? "continue" : "other-proj",
                  project_path: isOwner
                    ? "/Users/dev/continue"
                    : "/Users/dev/other",
                  path_fingerprint: isOwner ? "fp-owner-1" : "fp-other-2",
                  watched_dirs: ["docs"],
                  include_globs: ["**/*.md"],
                  exclude_globs: [],
                  respect_gitignore: true,
                  has_repo_toml: false,
                  has_host_override: false,
                  filter_digest: "fd",
                  indexed_doc_count: 0,
                  indexed_turn_count: 0,
                  inherit_env_defaults: true,
                  enabled_global_connectors: [],
                  disabled_global_connectors: [],
                  path_changed_reauth_required: false,
                  peers:
                    isOwner && peerLinksActive
                      ? [
                          {
                            path_fingerprint: "fp-owner-1",
                            peer_host_id: "ssh-devbox",
                            peer_host_name: "Devbox",
                            peer_project_id: remotePeerProjectId,
                            peer_project_name: "inference-srv",
                            peer_project_path: "/srv/inference-srv",
                            peer_path_fingerprint: "fp-remote-b123456",
                            created_at: 1000,
                            valid: true,
                          },
                        ]
                      : [],
                }
              : undefined,
          warnings: [],
        };
      }
      if (req.method === "context_read" && req.uri === peerSummaryUri) {
        return {
          kind: "context_item",
          detail: {
            item: peerSummaryItem,
            body: "# @Devbox/inference-srv\n- Status: 路径指纹有效",
            envelope: `<continue-context uri="${peerSummaryUri}">peer summary</continue-context>`,
            sections: [],
            related_uris: [],
            truncated: false,
          },
        };
      }
      return { kind: "ok" };
    });

    // Verify `contextItemToReferenceMeta` binds `peer_link` ownership to `(local, ownerProjectId)`
    // instead of the pointed-to remote target `(ssh-devbox, remotePeerProjectId)`.
    const meta = contextItemToReferenceMeta(peerSummaryItem);
    expect(meta.hostId).toBe("local");
    expect(meta.projectId).toBe(ownerProjectId);

    const state: Workbench = {
      hostId: "local",
      projectId: ownerProjectId,
      hosts: [
        { id: "local", name: "本机", ssh: null, server_path: null },
        { id: "ssh-devbox", name: "Devbox", ssh: "devbox", server_path: null },
      ],
      projects: [
        {
          id: ownerProjectId,
          hostId: "local",
          name: "continue",
          path: "/Users/dev/continue",
        },
      ],
      isHostConnected: () => true,
    } as unknown as Workbench;

    function StageToComposerHarness({ projectId }: { projectId: string }) {
      const [pageOpen, setPageOpen] = useState(true);
      const [val, setVal] = useState("结合跨主机关联项目排查");
      const [refs, setRefs] = useState<{
        scope: string;
        entries: ComposerReference[];
      }>({
        scope: `local:${ownerProjectId}:claude:/Users/dev/continue`,
        entries: [],
      });
      const composerRef = useRef<ComposerHandle | null>(null);
      return (
        <div>
          {pageOpen && (
            <ContextPage
              state={state}
              active
              onClose={() => setPageOpen(false)}
              onReferenceToChat={(item) => {
                setRefs((prev) => ({
                  scope: prev.scope,
                  entries: [
                    ...prev.entries,
                    {
                      path: item.uri,
                      name: item.title || item.uri,
                      directory: false,
                      contextRef: contextItemToReferenceMeta(item),
                    },
                  ],
                }));
              }}
            />
          )}
          <Composer
            ref={composerRef}
            agent="claude"
            hostId="local"
            projectId={projectId}
            projectPath="/Users/dev/continue"
            connected
            disabled={false}
            sending={false}
            sideChat={false}
            hidden={false}
            enableContextMentions
            value={val}
            onChange={setVal}
            referenceState={refs}
            onReferencesChange={setRefs}
            onSubmit={async (prompt) => {
              submitted.push(prompt);
              return true;
            }}
            onOpenSubagents={() => {}}
            placeholder="任务"
            toolbar={(submit) => (
              <>
                <button
                  onClick={() =>
                    composerRef.current?.insertContextItem?.(peerSummaryItem)
                  }
                >
                  直接插入关联芯片
                </button>
                <button onClick={submit}>发送关联引用</button>
              </>
            )}
          />
        </div>
      );
    }

    const view = render(<StageToComposerHarness projectId={ownerProjectId} />);

    // 1. Click "引用到对话" on the cross-host `peer_link` item in ContextPage, then submit in Composer!
    await waitFor(() =>
      expect(
        screen.getAllByText("@Devbox/inference-srv").length,
      ).toBeGreaterThan(0),
    );
    fireEvent.click(screen.getByText("引用到对话"));
    fireEvent.click(screen.getByText("发送关联引用"));
    await waitFor(() => expect(submitted).toHaveLength(1));
    expect(submitted[0]).toContain(peerSummaryUri);
    expect(submitted[0]).toContain(`p=${encodeURIComponent(ownerProjectId)}`);

    // 2. Re-attach via Composer's `insertContextItem` handle (`@` mention attachment path), then switch
    //    to another project (`remotePeerProjectId`): Composer MUST reject foreign-project peer summary!
    fireEvent.click(screen.getByText("直接插入关联芯片"));
    submitted.length = 0;
    view.rerender(<StageToComposerHarness projectId={remotePeerProjectId} />);
    fireEvent.click(screen.getByText("发送关联引用"));
    await waitFor(() =>
      expect(screen.getByText(/不属于当前项目/)).toBeTruthy(),
    );
    expect(submitted).toHaveLength(0);

    // 3. Switch back to `ownerProjectId` after unbinding `ssh-devbox / proj-remote-b-2222`:
    //    Composer MUST block sending the stale unbound peer_link chip!
    peerLinksActive = false;
    view.rerender(<StageToComposerHarness projectId={ownerProjectId} />);
    fireEvent.click(screen.getByText("发送关联引用"));
    await waitFor(() =>
      expect(screen.getByText(/当前项目未关联目标项目/)).toBeTruthy(),
    );
    expect(submitted).toHaveLength(0);
  });
});
