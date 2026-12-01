import type { Event } from "./protocol";

export interface SubagentTranscriptSnapshot {
  events: Event[];
  prompt: string | null;
  incomplete: boolean;
  readingMore: boolean;
  page: number;
}

export interface SubagentReadingPosition {
  top: number;
  follow: boolean;
}

export interface CachedSubagentTranscript {
  hostId: string;
  sessionId: string;
  taskId: string;
  serverId?: string;
  eventsBySeq: Map<number, Event>;
  eventSizes: Map<number, number>;
  eventsBytes: number;
  size: number;
  after: number | null;
  source: string | null;
  snapshot: SubagentTranscriptSnapshot;
  settledCompleted: boolean;
  settledRevision?: number;
  connectionVersion: number;
}

interface SessionSubagentUiState {
  hostId: string;
  sessionId: string;
  positions: Map<string, SubagentReadingPosition>;
  processMemory: Map<string, Map<string, boolean>>;
}

const DEFAULT_MAX_ENTRIES = 64;
const DEFAULT_MAX_BYTES = 64 * 1024 * 1024;
const MAX_UI_SESSIONS = 32;

function entryKey(hostId: string, sessionId: string, taskId: string) {
  return JSON.stringify([hostId, sessionId, taskId]);
}

function sessionKey(hostId: string, sessionId: string) {
  return JSON.stringify([hostId, sessionId]);
}

export class SubagentTranscriptCache {
  private entries = new Map<string, CachedSubagentTranscript>();
  private uiStates = new Map<string, SessionSubagentUiState>();
  private totalSize = 0;

  constructor(
    private maxEntries = DEFAULT_MAX_ENTRIES,
    private maxSize = DEFAULT_MAX_BYTES,
  ) {}

  get(
    hostId: string,
    sessionId: string,
    taskId: string,
    serverId?: string,
  ): CachedSubagentTranscript | undefined {
    const key = entryKey(hostId, sessionId, taskId);
    const entry = this.entries.get(key);
    if (!entry) return undefined;
    const currentServerId = serverId || undefined;
    if (
      currentServerId &&
      entry.serverId &&
      entry.serverId !== currentServerId
    ) {
      this.clearHost(hostId, currentServerId);
      return undefined;
    }
    this.entries.delete(key);
    this.entries.set(key, entry);
    return entry;
  }

  applyPage(params: {
    hostId: string;
    sessionId: string;
    taskId: string;
    serverId?: string;
    connectionVersion: number;
    response: {
      events: Event[];
      prompt?: string | null;
      incomplete: boolean;
      has_more: boolean;
      source_has_more: boolean;
      source: string;
      after: number | null;
    };
    settledCompleted: boolean;
    settledRevision?: number;
  }): SubagentTranscriptSnapshot {
    const {
      hostId,
      sessionId,
      taskId,
      connectionVersion,
      response,
      settledCompleted,
      settledRevision,
    } = params;
    const currentServerId = params.serverId || undefined;
    const previous = this.get(hostId, sessionId, taskId, currentServerId);
    const key = entryKey(hostId, sessionId, taskId);
    const sameSource = previous?.source === response.source;
    const eventsBySeq =
      previous && sameSource ? previous.eventsBySeq : new Map<number, Event>();
    const eventSizes =
      previous && sameSource ? previous.eventSizes : new Map<number, number>();
    let eventsBytes = previous && sameSource ? previous.eventsBytes : 0;
    let mutated = !previous || !sameSource;

    for (const event of response.events) {
      const nextBytes = JSON.stringify(event).length * 2;
      eventsBytes += nextBytes - (eventSizes.get(event.seq) ?? 0);
      eventsBySeq.set(event.seq, event);
      eventSizes.set(event.seq, nextBytes);
      mutated = true;
    }

    const events =
      mutated || !previous
        ? [...eventsBySeq.values()].sort((a, b) => a.seq - b.seq)
        : previous.snapshot.events;
    const prompt = response.prompt ?? null;
    const readingMore = response.has_more || response.source_has_more;
    const snapshot: SubagentTranscriptSnapshot = {
      events,
      prompt,
      incomplete: response.incomplete,
      readingMore,
      page: (previous?.snapshot.page ?? 0) + 1,
    };
    const size = eventsBytes + (prompt ? prompt.length * 2 : 0);

    this.totalSize -= previous?.size ?? 0;
    this.entries.delete(key);

    if (size <= this.maxSize) {
      this.entries.set(key, {
        hostId,
        sessionId,
        taskId,
        serverId: currentServerId ?? previous?.serverId,
        eventsBySeq,
        eventSizes,
        eventsBytes,
        size,
        after: response.after,
        source: response.source,
        snapshot,
        settledCompleted,
        settledRevision: settledCompleted ? settledRevision : undefined,
        connectionVersion,
      });
      this.totalSize += size;
      while (
        this.entries.size > this.maxEntries ||
        this.totalSize > this.maxSize
      ) {
        const oldest = this.entries.keys().next().value!;
        this.totalSize -= this.entries.get(oldest)!.size;
        this.entries.delete(oldest);
      }
    }

    return snapshot;
  }

  private ensureUiState(
    hostId: string,
    sessionId: string,
  ): SessionSubagentUiState {
    const key = sessionKey(hostId, sessionId);
    let state = this.uiStates.get(key);
    if (state) {
      this.uiStates.delete(key);
      this.uiStates.set(key, state);
      return state;
    }
    state = {
      hostId,
      sessionId,
      positions: new Map(),
      processMemory: new Map(),
    };
    this.uiStates.set(key, state);
    while (this.uiStates.size > MAX_UI_SESSIONS) {
      const oldest = this.uiStates.keys().next().value!;
      this.uiStates.delete(oldest);
    }
    return state;
  }

  getReadingPosition(
    hostId: string,
    sessionId: string,
    taskId: string,
  ): SubagentReadingPosition | undefined {
    return this.uiStates
      .get(sessionKey(hostId, sessionId))
      ?.positions.get(taskId);
  }

  setReadingPosition(
    hostId: string,
    sessionId: string,
    taskId: string,
    position: SubagentReadingPosition,
  ) {
    const state = this.ensureUiState(hostId, sessionId);
    state.positions.delete(taskId);
    state.positions.set(taskId, position);
    while (state.positions.size > this.maxEntries) {
      const oldest = state.positions.keys().next().value!;
      state.positions.delete(oldest);
    }
  }

  getProcessMemory(
    hostId: string,
    sessionId: string,
    taskId: string,
  ): Map<string, boolean> {
    const state = this.ensureUiState(hostId, sessionId);
    let map = state.processMemory.get(taskId);
    if (!map) {
      map = new Map();
      state.processMemory.set(taskId, map);
      while (state.processMemory.size > this.maxEntries) {
        const oldest = state.processMemory.keys().next().value!;
        state.processMemory.delete(oldest);
      }
    }
    return map;
  }

  clearSession(hostId: string, sessionId: string) {
    for (const [key, entry] of this.entries) {
      if (entry.hostId === hostId && entry.sessionId === sessionId) {
        this.totalSize -= entry.size;
        this.entries.delete(key);
      }
    }
    this.uiStates.delete(sessionKey(hostId, sessionId));
  }

  clearHost(hostId: string, keepServerId?: string) {
    let evicted = false;
    for (const [key, entry] of this.entries) {
      if (
        entry.hostId === hostId &&
        (!keepServerId || entry.serverId !== keepServerId)
      ) {
        this.totalSize -= entry.size;
        this.entries.delete(key);
        evicted = true;
      }
    }
    if (!keepServerId || evicted) {
      for (const [key, state] of this.uiStates) {
        if (state.hostId === hostId) {
          this.uiStates.delete(key);
        }
      }
    }
  }

  clearAll() {
    this.entries.clear();
    this.uiStates.clear();
    this.totalSize = 0;
  }
}

export const subagentTranscriptCache = new SubagentTranscriptCache();

export function clearSubagentSessionCache(hostId: string, sessionId: string) {
  subagentTranscriptCache.clearSession(hostId, sessionId);
}

export function clearSubagentHostCache(hostId: string, keepServerId?: string) {
  subagentTranscriptCache.clearHost(hostId, keepServerId);
}

export function clearAllSubagentTranscriptCache() {
  subagentTranscriptCache.clearAll();
}
