// @vitest-environment jsdom
import { afterEach, expect, it, vi } from "vitest";
import {
  cleanup,
  fireEvent,
  render,
  screen,
  waitFor,
} from "@testing-library/react";
import { ProviderSettings } from "./ProviderSettings";
import { AgentSettings } from "./AgentSettings";
import type { Workbench } from "./useWorkbench";
const { invoke } = vi.hoisted(() => ({ invoke: vi.fn() }));
vi.mock("@tauri-apps/api/core", () => ({ invoke }));
afterEach(() => {
  cleanup();
  vi.clearAllMocks();
});
it("stores per-model 1M support through rename, deletion and reopening without altering IDs or credentials", async () => {
  let provider = {
    id: "p",
    name: "Context modes",
    protocol: "anthropic_messages",
    base_url: "https://example.test",
    model: "large",
    models: ["large", "small"],
    model_labels: {},
    models_1m: ["large"],
    auth: "api_key",
    has_credential: true,
    revision: "r1",
  };
  invoke.mockImplementation(async (_command, { request }) => {
    if (request.method === "save_provider")
      provider = { ...provider, ...request.provider, credential: undefined };
    return { kind: "providers", providers: [provider], bindings: [] };
  });
  render(<ProviderSettings active onBusy={() => {}} />);
  fireEvent.click(await screen.findByRole("button", { name: "编辑" }));
  expect(
    (
      screen.getByRole("checkbox", {
        name: "模型 1 支持 1M 上下文",
      }) as HTMLInputElement
    ).checked,
  ).toBe(true);
  expect(
    (
      screen.getByRole("checkbox", {
        name: "模型 2 支持 1M 上下文",
      }) as HTMLInputElement
    ).checked,
  ).toBe(false);
  fireEvent.change(screen.getByLabelText("模型 ID 1"), {
    target: { value: "renamed" },
  });
  fireEvent.click(
    screen.getByRole("checkbox", { name: "模型 2 支持 1M 上下文" }),
  );
  fireEvent.click(screen.getByRole("button", { name: "删除模型 2" }));
  fireEvent.click(screen.getByRole("button", { name: "保存 Provider" }));
  await screen.findByText("Provider 已保存；下次发送时生效。");
  expect(invoke).toHaveBeenCalledWith("provider_request", {
    request: {
      method: "save_provider",
      provider: expect.objectContaining({
        model: "renamed",
        models: ["renamed"],
        models_1m: ["renamed"],
        credential: null,
      }),
    },
  });
  fireEvent.click(screen.getByRole("button", { name: "编辑" }));
  expect(
    (
      screen.getByRole("checkbox", {
        name: "模型 1 支持 1M 上下文",
      }) as HTMLInputElement
    ).checked,
  ).toBe(true);
  fireEvent.click(
    screen.getByRole("checkbox", { name: "模型 1 支持 1M 上下文" }),
  );
  fireEvent.click(screen.getByRole("button", { name: "保存 Provider" }));
  await screen.findByText("Provider 已保存；下次发送时生效。");
  expect(invoke).toHaveBeenLastCalledWith("provider_request", {
    request: {
      method: "save_provider",
      provider: expect.objectContaining({ models_1m: [], credential: null }),
    },
  });
});
it("keeps explicit 1m IDs intact and clears Claude-specific support when changing protocols", async () => {
  invoke.mockResolvedValue({ kind: "providers", providers: [], bindings: [] });
  render(<ProviderSettings active onBusy={() => {}} />);
  fireEvent.click(await screen.findByRole("button", { name: "添加 Provider" }));
  fireEvent.change(screen.getByLabelText("名称"), {
    target: { value: "Context modes" },
  });
  fireEvent.change(screen.getByLabelText("Base URL"), {
    target: { value: "https://example.test" },
  });
  fireEvent.click(screen.getByRole("button", { name: "添加模型" }));
  fireEvent.change(screen.getByLabelText("模型 ID 1"), {
    target: { value: "custom[1M]" },
  });
  const check = screen.getByRole("checkbox", {
    name: "模型 1 支持 1M 上下文",
  }) as HTMLInputElement;
  expect(check.checked).toBe(true);
  expect(check.disabled).toBe(true);
  fireEvent.change(screen.getByLabelText("模型 ID 1"), {
    target: { value: "custom" },
  });
  fireEvent.click(check);
  fireEvent.click(screen.getByRole("combobox", { name: "接口协议" }));
  fireEvent.click(
    screen.getByRole("option", { name: "OpenAI Chat Completions" }),
  );
  expect(screen.queryByRole("checkbox")).toBeNull();
  fireEvent.click(screen.getByRole("button", { name: "保存 Provider" }));
  await waitFor(() =>
    expect(invoke).toHaveBeenCalledWith("provider_request", {
      request: {
        method: "save_provider",
        provider: expect.objectContaining({
          model: "custom",
          models_1m: [],
          protocol: "openai_chat",
        }),
      },
    }),
  );
});
it("manages App Providers while every Server is unavailable", async () => {
  invoke.mockImplementation(async (command, { request }) => {
    if (command !== "provider_request") throw new Error("Server unavailable");
    return {
      kind: "providers",
      providers:
        request.method === "save_provider"
          ? [
              {
                ...request.provider,
                id: "saved",
                has_credential: true,
                revision: "r",
                credential: undefined,
              },
            ]
          : [],
      bindings: [],
    };
  });
  render(<ProviderSettings active onBusy={() => {}} />);
  fireEvent.click(await screen.findByRole("button", { name: "添加 Provider" }));
  fireEvent.change(screen.getByLabelText("名称"), {
    target: { value: "App-only" },
  });
  fireEvent.change(screen.getByLabelText("Base URL"), {
    target: { value: "https://example.test" },
  });
  fireEvent.change(screen.getByLabelText("API Key"), {
    target: { value: "test-key" },
  });
  fireEvent.click(screen.getByRole("button", { name: "添加模型" }));
  fireEvent.change(screen.getByLabelText("模型 ID 1"), {
    target: { value: "model-two" },
  });
  fireEvent.click(screen.getByRole("button", { name: "添加模型" }));
  fireEvent.change(screen.getByLabelText("模型 ID 2"), {
    target: { value: "remove-me" },
  });
  fireEvent.click(screen.getByRole("button", { name: "删除模型 2" }));
  fireEvent.click(screen.getByRole("button", { name: "保存 Provider" }));
  await screen.findByText("App-only");
  expect(invoke).toHaveBeenCalledWith("provider_request", {
    request: {
      method: "save_provider",
      provider: expect.objectContaining({
        model: "model-two",
        models: ["model-two"],
      }),
    },
  });
  fireEvent.click(screen.getByRole("button", { name: "删除" }));
  fireEvent.click(screen.getByRole("button", { name: "确认删除" }));
  await waitFor(() => expect(screen.queryByText("App-only")).toBeNull());
  expect(
    invoke.mock.calls.every(([command]) => command === "provider_request"),
  ).toBe(true);
  expect(invoke).toHaveBeenCalledWith("provider_request", {
    request: { method: "delete_provider", id: "saved" },
  });
});
it.each([
  ["claude", "Claude Code", "anthropic_messages"],
  ["traex", "Traex", "anthropic_messages"],
  ["traex", "Traex", "openai_chat"],
  ["traex", "Traex", "openai_responses"],
])(
  "loads and saves remote %s %s %s associations without the local Server",
  async (agent, name, protocol) => {
    const remote = {
      id: "devbox",
      name: "Devbox",
      ssh: "devbox",
      server_path: null,
    };
    invoke.mockImplementation(async (command, args) => {
      if (command === "agent_environments") return {};
      if (command === "connect_host") {
        if (args.host.id === "local")
          throw new Error("Local Server unavailable");
        return {
          kind: "hello",
          server_id: "remote",
          agents: [
            {
              id: agent,
              name,
              detail: "Remote",
              provider_protocols:
                agent === "traex"
                  ? ["anthropic_messages", "openai_chat", "openai_responses"]
                  : ["anthropic_messages"],
            },
          ],
        };
      }
      if (command === "agent_providers" || command === "bind_agent_provider")
        return {
          kind: "providers",
          providers: [
            {
              id: "test-provider",
              name: "Test Provider",
              protocol,
              base_url: "https://example.test",
              model: "model",
              models: [],
              auth: "bearer",
              has_credential: true,
              revision: "r",
            },
          ],
          bindings:
            command === "bind_agent_provider"
              ? [{ agent, provider_id: "test-provider" }]
              : [],
        };
      throw new Error("Unexpected call");
    });
    render(
      <AgentSettings
        state={{ host: remote, hosts: [remote] } as Workbench}
        active
        onBusy={() => {}}
      />,
    );
    fireEvent.click(
      await screen.findByRole("button", { name: `编辑 ${name}` }),
    );
    const save = screen.getByRole("button", { name: "保存" });
    expect((save as HTMLButtonElement).disabled).toBe(true);
    fireEvent.click(
      screen.getByRole("combobox", { name: `${name} 关联 Provider` }),
    );
    fireEvent.click(screen.getByRole("option", { name: /Test Provider/ }));
    fireEvent.click(save);
    await screen.findByText("关联已保存；下次发送消息时使用最新配置。");
    expect(invoke).toHaveBeenCalledWith("bind_agent_provider", {
      hostId: "devbox",
      agent,
      providerId: "test-provider",
    });
    expect(
      invoke.mock.calls.filter(([command]) => command === "connect_host"),
    ).toEqual([["connect_host", { host: remote, password: undefined }]]);
  },
);
it("retains an unsaved Provider form while settings are hidden, without saving credentials", async () => {
  invoke.mockResolvedValue({ kind: "providers", providers: [], bindings: [] });
  const view = render(<ProviderSettings active onBusy={() => {}} />);
  fireEvent.click(await screen.findByRole("button", { name: "添加 Provider" }));
  fireEvent.change(screen.getByLabelText("名称"), {
    target: { value: "unsaved" },
  });
  fireEvent.change(screen.getByLabelText("API Key"), {
    target: { value: "fixture-key" },
  });
  view.rerender(<ProviderSettings active={false} onBusy={() => {}} />);
  view.rerender(<ProviderSettings active onBusy={() => {}} />);
  await waitFor(() =>
    expect((screen.getByLabelText("名称") as HTMLInputElement).value).toBe(
      "unsaved",
    ),
  );
  expect((screen.getByLabelText("API Key") as HTMLInputElement).value).toBe(
    "fixture-key",
  );
  expect(
    invoke.mock.calls.every(
      ([command, args]) =>
        command === "provider_request" && args.request.method === "providers",
    ),
  ).toBe(true);
});
it("saves an empty API Key as no authentication without an auth selector", async () => {
  invoke.mockResolvedValue({ kind: "providers", providers: [], bindings: [] });
  render(<ProviderSettings active onBusy={() => {}} />);
  fireEvent.click(await screen.findByRole("button", { name: "添加 Provider" }));
  expect(screen.queryByLabelText("认证方式")).toBeNull();
  fireEvent.change(screen.getByLabelText("名称"), {
    target: { value: "Local" },
  });
  fireEvent.change(screen.getByLabelText("Base URL"), {
    target: { value: "http://localhost:8000" },
  });
  expect(screen.queryByLabelText("默认模型 ID")).toBeNull();
  fireEvent.click(screen.getByRole("button", { name: "添加模型" }));
  fireEvent.change(screen.getByLabelText("模型 ID 1"), {
    target: { value: "model" },
  });
  fireEvent.change(screen.getByLabelText("API Key"), {
    target: { value: "temporary" },
  });
  fireEvent.change(screen.getByLabelText("API Key"), { target: { value: "" } });
  fireEvent.click(screen.getByRole("button", { name: "保存 Provider" }));
  await waitFor(() =>
    expect(invoke).toHaveBeenCalledWith("provider_request", {
      request: {
        method: "save_provider",
        provider: expect.objectContaining({ auth: "none", credential: null }),
      },
    }),
  );
});
it("merges fetched models without replacing custom names and saves ID/name mappings", async () => {
  const provider = {
    id: "p",
    name: "Named",
    protocol: "anthropic_messages",
    base_url: "https://example.test",
    model: "one",
    models: ["one"],
    model_labels: { one: "My name" },
    auth: "api_key",
  };
  invoke.mockImplementation(async (command) =>
    command === "fetch_provider_models"
      ? [
          { id: "one", name: "Backend name" },
          { id: "two", name: "Second" },
        ]
      : { kind: "providers", providers: [provider], bindings: [] },
  );
  render(<ProviderSettings active onBusy={() => {}} />);
  fireEvent.click(await screen.findByRole("button", { name: "编辑" }));
  fireEvent.click(screen.getByRole("button", { name: "获取可用模型" }));
  await waitFor(() =>
    expect(
      (screen.getByLabelText("显示名称 2") as HTMLInputElement).value,
    ).toBe("Second"),
  );
  expect((screen.getByLabelText("显示名称 1") as HTMLInputElement).value).toBe(
    "My name",
  );
  fireEvent.click(screen.getByRole("button", { name: "保存 Provider" }));
  await waitFor(() =>
    expect(invoke).toHaveBeenCalledWith("provider_request", {
      request: {
        method: "save_provider",
        provider: expect.objectContaining({
          models: ["one", "two"],
          model_labels: { one: "My name", two: "Second" },
          credential: null,
        }),
      },
    }),
  );
});
it("keeps the edited catalog after a model discovery failure", async () => {
  invoke.mockImplementation(async (command) => {
    if (command === "fetch_provider_models") throw new Error("HTTP 401");
    return { kind: "providers", providers: [], bindings: [] };
  });
  render(<ProviderSettings active onBusy={() => {}} />);
  fireEvent.click(await screen.findByRole("button", { name: "添加 Provider" }));
  fireEvent.change(screen.getByLabelText("Base URL"), {
    target: { value: "https://example.test" },
  });
  fireEvent.click(screen.getByRole("button", { name: "添加模型" }));
  fireEvent.change(screen.getByLabelText("模型 ID 1"), {
    target: { value: "manual" },
  });
  fireEvent.click(screen.getByRole("button", { name: "获取可用模型" }));
  await screen.findByText("HTTP 401");
  expect((screen.getByLabelText("模型 ID 1") as HTMLInputElement).value).toBe(
    "manual",
  );
});

it("shows deletion for a bound provider and requires confirmation", async () => {
  invoke.mockResolvedValue({
    kind: "providers",
    providers: [
      {
        id: "bound",
        name: "Bound provider",
        protocol: "anthropic_messages",
        base_url: "http://localhost",
        model: "one",
        models: ["one"],
        model_labels: {},
        auth: "none",
        has_credential: false,
        revision: "1",
      },
    ],
    bindings: [{ agent: "claude", provider_id: "bound" }],
  });
  render(<ProviderSettings active onBusy={() => {}} />);
  fireEvent.click(await screen.findByRole("button", { name: "删除" }));
  expect(screen.getByText("删除后将解除所有 Agent 关联。")).toBeTruthy();
  expect(invoke).not.toHaveBeenCalledWith("provider_request", {
    request: { method: "delete_provider", id: "bound" },
  });
  fireEvent.click(screen.getByRole("button", { name: "确认删除" }));
  await waitFor(() =>
    expect(invoke).toHaveBeenCalledWith("provider_request", {
      request: { method: "delete_provider", id: "bound" },
    }),
  );
});

it("configures provider environment scope and warns when narrowing removes bound environments", async () => {
  const hosts = [
    { id: "local", name: "本机", ssh: null, server_path: null },
    { id: "ssh-dev", name: "Devbox", ssh: "dev@box", server_path: null },
    { id: "ssh-gpu", name: "GPU-1", ssh: "gpu@box", server_path: null },
  ];
  invoke.mockImplementation(async (command, { request }) => {
    if (command !== "provider_request") throw new Error("unexpected");
    if (request.method === "save_provider") {
      return {
        kind: "providers",
        providers: [
          {
            ...request.provider,
            id: request.provider.id ?? "p-scoped",
            has_credential: true,
            revision: "r2",
            credential: undefined,
          },
        ],
        bindings: [
          { host_id: "local", agent: "claude", provider_id: "p-scoped" },
        ],
      };
    }
    return {
      kind: "providers",
      providers: [
        {
          id: "p-scoped",
          name: "Team Provider",
          protocol: "anthropic_messages",
          base_url: "https://provider.example.test",
          model: "claude-sonnet-4-5",
          models: ["claude-sonnet-4-5"],
          model_labels: {},
          auth: "api_key",
          has_credential: true,
          revision: "r1",
          environments: { mode: "all" },
        },
      ],
      bindings: [
        { host_id: "local", agent: "claude", provider_id: "p-scoped" },
        { host_id: "ssh-dev", agent: "claude", provider_id: "p-scoped" },
      ],
    };
  });

  render(<ProviderSettings active hosts={hosts} onBusy={() => {}} />);
  await screen.findByText("Team Provider");
  expect(screen.getByText("全部环境")).toBeTruthy();

  fireEvent.click(screen.getByRole("button", { name: "编辑" }));
  fireEvent.click(screen.getByRole("radio", { name: "指定环境" }));
  // All known hosts start checked when switching from All -> Selected.
  const devboxCheck = screen.getByRole("checkbox", {
    name: "Devbox (dev@box)",
  }) as HTMLInputElement;
  const gpuCheck = screen.getByRole("checkbox", {
    name: "GPU-1 (gpu@box)",
  }) as HTMLInputElement;
  expect(devboxCheck.checked).toBe(true);
  expect(gpuCheck.checked).toBe(true);

  // Unchecking Devbox triggers the auto-unbind warning banner for Devbox.
  fireEvent.click(devboxCheck);
  fireEvent.click(gpuCheck);
  expect(
    screen.getByText(/保存后将自动解除以下环境的默认 Agent 绑定：Devbox/),
  ).toBeTruthy();

  fireEvent.click(screen.getByRole("button", { name: "保存 Provider" }));
  await waitFor(() =>
    expect(invoke).toHaveBeenCalledWith("provider_request", {
      request: {
        method: "save_provider",
        provider: expect.objectContaining({
          id: "p-scoped",
          environments: { mode: "selected", host_ids: ["local"] },
        }),
      },
    }),
  );
  expect(await screen.findByText("仅本机")).toBeTruthy();
});
