import { useEffect, useRef, useState } from "react";
import { MoreHorizontal } from "lucide-react";
import { SessionActions } from "./SessionActions";
import type { AssistantsState } from "./useAssistants";
import type { Workbench } from "./useWorkbench";
import { IconButton } from "./ui";

import type { HostedSession } from "./sessionNavigation";

export function SessionMenuButton({
  state,
  assistants,
  isDetachedTaskWindow = false,
  onDetachTask,
  onDockTaskBack,
  onCreateSchedule,
  onOpenAssistant,
}: {
  state: Workbench;
  assistants?: AssistantsState;
  isDetachedTaskWindow?: boolean;
  onDetachTask?: () => void;
  onDockTaskBack?: () => void;
  onCreateSchedule?: (session: HostedSession) => void;
  onOpenAssistant?: (hostId: string, assistantId: string) => void;
}) {
  const trigger = useRef<HTMLButtonElement>(null);
  const scope = JSON.stringify([state.hostId, state.session?.id]);
  const [anchor, setAnchor] = useState<{
    scope: string;
    point: { x: number; y: number };
  } | null>(null);
  useEffect(() => setAnchor(null), [scope]);
  const open = anchor?.scope === scope;
  const session = state.session
    ? { ...state.session, hostId: state.hostId }
    : undefined;
  return (
    <>
      <IconButton
        ref={trigger}
        size="sm"
        active={open}
        className="panel-toggle"
        label="当前对话操作"
        title={session ? "当前对话操作" : "发送消息后可操作当前对话"}
        aria-haspopup="menu"
        aria-expanded={open}
        disabled={!session}
        onClick={() => {
          if (open) {
            setAnchor(null);
            return;
          }
          const button = trigger.current!;
          button.focus();
          const rect = button.getBoundingClientRect();
          setAnchor({ scope, point: { x: rect.right, y: rect.bottom + 4 } });
        }}
      >
        <MoreHorizontal size={15.5} />
      </IconButton>
      {open && session && anchor && (
        <SessionActions
          key={scope}
          session={session}
          agentState={state.agentSessionState(session)}
          state={state}
          point={anchor.point}
          align="end"
          trigger={trigger.current}
          isDetachedTaskWindow={isDetachedTaskWindow}
          onDetachTask={onDetachTask}
          onDockTaskBack={onDockTaskBack}
          close={() => setAnchor(null)}
          assistants={assistants}
          onCreateSchedule={onCreateSchedule}
          onOpenAssistant={onOpenAssistant}
        />
      )}
    </>
  );
}
