import type { Host } from "./api";
import type { Provider, ProviderEnvironmentScope } from "./protocol";

export function normalizeProviderScope(
  scope?: ProviderEnvironmentScope,
): ProviderEnvironmentScope {
  if (!scope || scope.mode === "all") {
    return { mode: "all" };
  }
  const unique = Array.from(
    new Set(scope.host_ids.map((id) => id.trim()).filter(Boolean)),
  ).sort();
  return { mode: "selected", host_ids: unique };
}

export function isProviderEnabledForHost(
  provider: Pick<Provider, "environments">,
  hostId: string,
): boolean {
  const scope = provider.environments;
  if (!scope || scope.mode === "all") return true;
  return scope.host_ids.includes(hostId);
}

export function isScopeEnabledForHost(
  scope: ProviderEnvironmentScope | undefined,
  hostId: string,
): boolean {
  if (!scope || scope.mode === "all") return true;
  return scope.host_ids.includes(hostId);
}

export function formatProviderScopeLabel(
  scope: ProviderEnvironmentScope | undefined,
  hosts: Host[],
): string {
  if (!scope || scope.mode === "all") {
    return "全部环境";
  }
  const ids = Array.from(new Set(scope.host_ids.filter(Boolean)));
  if (ids.length === 0) {
    return "未启用环境";
  }
  if (ids.length === 1) {
    const id = ids[0];
    if (id === "local") return "仅本机";
    const host = hosts.find((h) => h.id === id);
    return host ? `仅 ${host.name}` : "1 个环境";
  }
  return `${ids.length} 个环境`;
}
