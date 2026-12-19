import { useEffect, useState } from "react";
import App from "./App";
import { DetachedTabWindow } from "./DetachedTabWindow";
import { DetachedTaskWindow } from "./DetachedTaskWindow";
import { message } from "./api";
import {
  confirmDetachedWindowClose,
  fetchDetachedWindowInit,
  readDetachedWindowLabelFromLocation,
  type DetachedWindowPayload,
} from "./detachedWindows";
import { Button, StateBlock } from "./ui";

export function WindowRoot() {
  const [detachedLabel] = useState(readDetachedWindowLabelFromLocation);
  if (!detachedLabel) {
    return <App />;
  }
  return <DetachedWindowBoot label={detachedLabel} />;
}

function DetachedWindowBoot({ label }: { label: string }) {
  const [payload, setPayload] = useState<DetachedWindowPayload | null>(null);
  const [error, setError] = useState("");
  const [loading, setLoading] = useState(true);

  useEffect(() => {
    let disposed = false;
    void fetchDetachedWindowInit(label)
      .then((data) => {
        if (disposed) return;
        if (!data) {
          setError("独立窗口初始化上下文已失效，可关闭此窗口后重新拆分。");
        } else {
          setPayload(data);
        }
      })
      .catch((cause) => {
        if (!disposed) setError(message(cause));
      })
      .finally(() => {
        if (!disposed) setLoading(false);
      });
    return () => {
      disposed = true;
    };
  }, [label]);

  if (loading) {
    return <div className="app sidebar-collapsed detached-window" />;
  }
  if (error || !payload) {
    return (
      <div className="app sidebar-collapsed detached-window detached-boot-error">
        <StateBlock
          kind="error"
          action={
            <Button
              variant="subtle"
              size="sm"
              onClick={() => {
                void confirmDetachedWindowClose().catch(() => window.close());
              }}
            >
              关闭窗口
            </Button>
          }
        >
          {error || "未找到独立窗口内容"}
        </StateBlock>
      </div>
    );
  }
  if (payload.kind === "task") {
    return <DetachedTaskWindow payload={payload} />;
  }
  return <DetachedTabWindow windowLabel={label} payload={payload} />;
}
