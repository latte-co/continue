import { useState } from "react";
import {
  BookOpen,
  ChevronDown,
  ChevronRight,
  FileText,
  GitFork,
  History,
  KeyRound,
  Play,
  Plug,
  Terminal,
} from "lucide-react";
import {
  Badge,
  Button,
  CardList,
  EmptyState,
  InputGroup,
  ItemRow,
  NoticeBanner,
  PageContainer,
  Section,
  SectionHeader,
  Switch,
  TextInput,
} from "./ui";
import type {
  ConnectorStatusKind,
  ConnectorSummary,
  ConnectorTestResult,
} from "./protocol";

function connectorStatusBadge(status: ConnectorStatusKind) {
  switch (status) {
    case "connected":
      return <Badge tone="success">已连接</Badge>;
    case "disabled":
      return <Badge tone="neutral">已停用</Badge>;
    case "auth_required":
      return <Badge tone="warning">待登录</Badge>;
    case "scope_missing":
      return <Badge tone="warning">缺少 Scope</Badge>;
    case "error":
      return <Badge tone="danger">执行异常</Badge>;
  }
}

function connectorIcon(conn: ConnectorSummary) {
  if (conn.id === "builtin:project-docs") return <BookOpen size={16} />;
  if (conn.id === "builtin:turn-history") return <History size={16} />;
  if (conn.id === "builtin:peer-projects") return <GitFork size={16} />;
  if (conn.id === "builtin:notes") return <FileText size={16} />;
  if (conn.runtime === "command") return <Terminal size={16} />;
  return <Plug size={16} />;
}

export function ContextConnectorsView({
  connectors,
  warnings,
  busyId,
  testResult,
  onToggleEnabled,
  onOpenAuth,
  onRunTest,
}: {
  connectors: ConnectorSummary[];
  warnings: string[];
  busyId: string | null;
  testResult: ConnectorTestResult | null;
  onToggleEnabled: (connector: ConnectorSummary, enabled: boolean) => void;
  onOpenAuth: (connector: ConnectorSummary) => void;
  onRunTest: (connectorId: string, resolveUrl?: string) => void;
}) {
  const [expandedId, setExpandedId] = useState<string | null>(null);
  const [probeUrl, setProbeUrl] = useState("");

  const plugins = connectors.filter((c) => c.origin === "plugin");
  const builtins = connectors.filter((c) => c.origin === "builtin");

  const renderRow = (conn: ConnectorSummary) => {
    const expanded = expandedId === conn.id;
    const isBusy = busyId === conn.id;
    const needsAuth =
      conn.enabled &&
      (conn.status === "auth_required" || conn.status === "scope_missing");
    const isCoreBuiltin =
      conn.origin === "builtin" && conn.id !== "builtin:notes";

    return (
      <div key={conn.id}>
        <ItemRow
          icon={
            <span className="context-connector-icon-tile">
              {connectorIcon(conn)}
            </span>
          }
          title={conn.name}
          badge={
            <>
              <Badge tone="neutral">{conn.runtime}</Badge>
              {connectorStatusBadge(conn.status)}
              {conn.item_count > 0 && (
                <Badge tone="neutral">{conn.item_count} 条</Badge>
              )}
            </>
          }
          subtitle={conn.status_message || conn.description}
          actions={
            <>
              {needsAuth && (
                <Button
                  variant="primary"
                  size="sm"
                  onClick={(e) => {
                    e.stopPropagation();
                    onOpenAuth(conn);
                  }}
                >
                  <KeyRound size={13} />
                  授权
                </Button>
              )}
              <Button
                variant="subtle"
                size="sm"
                onClick={() => {
                  setExpandedId(expanded ? null : conn.id);
                  setProbeUrl("");
                }}
              >
                {expanded ? (
                  <ChevronDown size={14} />
                ) : (
                  <ChevronRight size={14} />
                )}
                契约
              </Button>
              {!isCoreBuiltin && (
                <Switch
                  checked={conn.enabled}
                  disabled={isBusy}
                  label={`启用 ${conn.name}`}
                  onChange={(next) => onToggleEnabled(conn, next)}
                />
              )}
            </>
          }
        />
        {expanded && (
          <div className="context-connector-detail-box">
            <div className="context-kv-grid">
              <span className="context-kv-key">连接器 ID</span>
              <span className="context-kv-val">{conn.id}</span>
              <span className="context-kv-key">能力声明</span>
              <span className="context-kv-val">
                {conn.capabilities.join(", ")}
              </span>
              {conn.manifest_path && (
                <>
                  <span className="context-kv-key">清单路径</span>
                  <span className="context-kv-val">{conn.manifest_path}</span>
                </>
              )}
              {conn.sandbox && (
                <>
                  <span className="context-kv-key">沙箱限额</span>
                  <span className="context-kv-val">
                    timeout={conn.sandbox.timeout_ms}ms · max_output=
                    {Math.round(conn.sandbox.max_output_bytes / 1024)}KiB ·
                    allow_env=[{conn.sandbox.allow_env.join(", ")}]
                  </span>
                </>
              )}
              {conn.match_urls.length > 0 && (
                <>
                  <span className="context-kv-key">URL 匹配规则</span>
                  <span className="context-kv-val">
                    {conn.match_urls
                      .map((r) => `${r.pattern} → ${r.target_uri}`)
                      .join("\n")}
                  </span>
                </>
              )}
            </div>

            <div style={{ display: "flex", alignItems: "center", gap: 8 }}>
              <Button
                variant="elevated"
                size="sm"
                disabled={isBusy}
                onClick={() => onRunTest(conn.id)}
              >
                <Play size={13} />
                {isBusy ? "探测中…" : "运行健康检查"}
              </Button>
              {conn.origin === "plugin" && (
                <InputGroup style={{ flex: 1 }}>
                  <TextInput
                    size="sm"
                    monospace
                    placeholder="输入匹配 URL 测试 resolve 降噪与脱敏…"
                    value={probeUrl}
                    onChange={(e) => setProbeUrl(e.target.value)}
                  />
                  <Button
                    variant="subtle"
                    size="sm"
                    disabled={isBusy || !probeUrl.trim()}
                    onClick={() => onRunTest(conn.id, probeUrl.trim())}
                  >
                    测试解析
                  </Button>
                </InputGroup>
              )}
            </div>

            {testResult && testResult.connector_id === conn.id && (
              <NoticeBanner tone={testResult.ok ? "success" : "warning"}>
                {testResult.message}（{testResult.elapsed_ms} ms）
              </NoticeBanner>
            )}
          </div>
        )}
      </div>
    );
  };

  return (
    <div className="context-connectors-scroll">
      <PageContainer>
        {warnings.map((w, idx) => (
          <NoticeBanner key={idx} tone="warning">
            {w}
          </NoticeBanner>
        ))}

        <Section>
          <SectionHeader
            title="扩展连接器"
            meta="~/.latte/continue/connectors/"
            count={plugins.length}
          />
          {plugins.length === 0 ? (
            <EmptyState
              icon={<Plug size={20} />}
              title="尚未安装树外扩展连接器"
              description="在 ~/.latte/continue/connectors/<id>/connector.toml 放置连接器清单即可接入外部任务、文档、群聊或邮件源。"
            />
          ) : (
            <CardList>{plugins.map(renderRow)}</CardList>
          )}
        </Section>

        <Section>
          <SectionHeader
            title="平台内置"
            meta="本地 SQLite FTS5"
            count={builtins.length}
          />
          <CardList>{builtins.map(renderRow)}</CardList>
        </Section>
      </PageContainer>
    </div>
  );
}
