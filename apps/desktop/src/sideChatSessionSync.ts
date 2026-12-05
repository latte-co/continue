import type { Session } from "./protocol";
import { setSideChatTitle, workspaceKey } from "./workspaceState";

type Listener = (hostId: string, parentId: string, session: Session) => void;

const listeners = new Set<Listener>();
const latestSessions = new Map<string, Session>();
const MAX_LATEST_SESSIONS = 128;

function sessionSyncKey(hostId: string, parentId: string, sideId: string) {
  return JSON.stringify([hostId, parentId, sideId]);
}

export function publishSideChatSession(
  hostId: string,
  parentId: string,
  session: Session,
) {
  const key = sessionSyncKey(hostId, parentId, session.id);
  latestSessions.delete(key);
  latestSessions.set(key, session);
  while (latestSessions.size > MAX_LATEST_SESSIONS) {
    const oldest = latestSessions.keys().next().value;
    if (oldest === undefined) break;
    latestSessions.delete(oldest);
  }
  setSideChatTitle(
    workspaceKey(parentId),
    session.id,
    session.title,
    session.custom_title,
  );
  for (const listener of listeners) {
    listener(hostId, parentId, session);
  }
}

export function readPublishedSideChatSession(
  hostId: string,
  parentId: string,
  sideId: string,
): Session | undefined {
  return latestSessions.get(sessionSyncKey(hostId, parentId, sideId));
}

export function subscribeSideChatSession(listener: Listener): () => void {
  listeners.add(listener);
  return () => {
    listeners.delete(listener);
  };
}
