import React, { type ErrorInfo, type ReactNode } from "react";
import { reportFrontendError } from "./errorReporting";
import { Button, StateBlock } from "./ui";

interface Props {
  children: ReactNode;
}

interface State {
  error: Error | null;
}

export class AppErrorBoundary extends React.Component<Props, State> {
  override state: State = { error: null };

  static getDerivedStateFromError(error: Error): State {
    return { error };
  }

  override componentDidCatch(error: Error, info: ErrorInfo): void {
    const combinedStack = [error.stack, info.componentStack]
      .filter(Boolean)
      .join("\n");
    reportFrontendError(
      "react.error_boundary",
      error.message || error.name || "React render error",
      combinedStack,
    );
  }

  private handleReset = () => {
    this.setState({ error: null });
  };

  override render(): ReactNode {
    if (this.state.error) {
      return (
        <div
          style={{
            display: "flex",
            alignItems: "center",
            justifyContent: "center",
            minHeight: "100vh",
            padding: "24px",
            background: "var(--color-bg-app)",
          }}
        >
          <StateBlock
            kind="error"
            action={
              <Button size="sm" onClick={this.handleReset}>
                重新加载界面
              </Button>
            }
          >
            界面渲染出现异常：{this.state.error.message || "未知错误"}
          </StateBlock>
        </div>
      );
    }
    return this.props.children;
  }
}
