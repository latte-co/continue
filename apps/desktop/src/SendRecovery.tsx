import { useCallback, useEffect, useRef, useState } from "react";
import { Button, Dialog } from "./ui";

/**
 * Ask before replacing an ambiguous request identity. The old request may
 * already be durable, so this is deliberately separate from automatic retry.
 */
export function useIndependentSendConfirmation() {
  const resolver = useRef<((confirmed: boolean) => void) | null>(null);
  const [open, setOpen] = useState(false);

  const cancel = useCallback(() => {
    const resolve = resolver.current;
    resolver.current = null;
    setOpen(false);
    resolve?.(false);
  }, []);

  const confirm = useCallback(() => {
    if (resolver.current) return Promise.resolve(false);
    return new Promise<boolean>((resolve) => {
      resolver.current = resolve;
      setOpen(true);
    });
  }, []);

  const accept = useCallback(() => {
    const resolve = resolver.current;
    resolver.current = null;
    setOpen(false);
    resolve?.(true);
  }, []);

  useEffect(
    () => () => {
      resolver.current?.(false);
      resolver.current = null;
    },
    [],
  );

  const dialog = (
    <Dialog
      open={open}
      title="将作为另一条新消息发送？"
      description="上一条消息的接收结果仍未确认，并且发送内容或配置已经改变。原请求可能已经执行；继续发送会使用新的请求 ID，可能产生第二次 Agent 任务。"
      onClose={cancel}
      footer={
        <>
          <Button variant="subtle" onClick={cancel}>
            返回核对
          </Button>
          <Button variant="danger" onClick={accept}>
            确认作为新消息发送
          </Button>
        </>
      }
    >
      <p className="send-recovery-hint">
        建议先查看当前对话和队列；相同内容与配置的重试仍会核对原请求，不会自动重发。
      </p>
    </Dialog>
  );

  return { confirmIndependentSend: confirm, independentSendDialog: dialog };
}
