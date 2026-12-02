import { describe, expect, it } from "vitest";
import { referencePrompt } from "./referenceMessage";
import type { Event, EventKind } from "./protocol";
import {
  buildSessionPathIndex,
  createSessionPathIndexReader,
  createSessionPathResolver,
  extractShellCdOutcome,
  type DirectoryProber,
  type DirectoryProbeResult,
} from "./sessionPathResolver";

function makeEvents(sessionId: string, ...items: EventKind[]): Event[] {
  return items.map((event, idx) => ({
    seq: idx + 1,
    session_id: sessionId,
    at: idx * 1000,
    event,
  }));
}

function mockFilesystem(
  tree: Record<string, Record<string, "file" | "dir">>,
): DirectoryProber {
  return async (dir: string): Promise<DirectoryProbeResult> => {
    const clean = dir.replace(/^\/+|\/+$/g, "");
    const folder = tree[clean];
    if (!folder) {
      return { missing: true, truncated: false, entries: new Map() };
    }
    return {
      missing: false,
      truncated: false,
      entries: new Map(Object.entries(folder)),
    };
  };
}

describe("sessionPathResolver", () => {
  it("extracts subshell and chained cd targets without leaking subshell cwd", () => {
    const subshells = extractShellCdOutcome(
      '(cd bench-a && make test) && (set -e && cd "bench b" && pytest)',
      { kind: "project", dir: "" },
      false,
      "/data00/projects/evaluation",
    );
    expect(subshells.visitedDirs).toEqual([
      { kind: "project", dir: "bench-a" },
      { kind: "project", dir: "bench b" },
    ]);
    expect(subshells.outerCwd).toEqual({ kind: "project", dir: "" });
    expect(subshells.changedOuterCwd).toBe(false);

    const chained = extractShellCdOutcome(
      "FOO=1 cd packages && pushd web/app && npm test",
      { kind: "project", dir: "" },
      false,
      "/repo",
    );
    expect(chained.visitedDirs).toEqual([
      { kind: "project", dir: "packages" },
      { kind: "project", dir: "packages/web/app" },
    ]);
    expect(chained.outerCwd).toEqual({
      kind: "project",
      dir: "packages/web/app",
    });
    expect(chained.changedOuterCwd).toBe(true);
  });

  it("resolves SHARE.md to the session cd subdirectory when missing at workspace root", async () => {
    const events = makeEvents(
      "s1",
      { kind: "user", request_id: "r1", text: "整理结论" },
      {
        kind: "tool",
        id: "t1",
        name: "Bash",
        input: { command: "cd game-policy-bench && python3 summarize.py" },
      },
      { kind: "tool_result", id: "t1", content: "ok", is_error: false },
      { kind: "text", text: "现在 `SHARE.md` 只保留核心结论。" },
    );
    const index = buildSessionPathIndex(events, "/data00/projects/evaluation");
    const probeDir = mockFilesystem({
      "": { "README.md": "file", "game-policy-bench": "dir" },
      "game-policy-bench": { "SHARE.md": "file" },
    });
    const resolver = createSessionPathResolver({ index, probeDir });

    const resolved = await resolver.resolve(
      { kind: "projectPath", path: "SHARE.md", line: "12-20" },
      "s1:1",
    );
    expect(resolved).toEqual({
      kind: "projectPath",
      path: "game-policy-bench/SHARE.md",
      line: "12-20",
    });
  });

  it("keeps workspace-root files at the root even while cd is inside a subdirectory", async () => {
    const events = makeEvents(
      "s1",
      { kind: "user", request_id: "r1", text: "跑子目录测试" },
      {
        kind: "tool",
        id: "t1",
        name: "Bash",
        input: { command: "(cd crates/latte-work-server && cargo test)" },
      },
      { kind: "tool_result", id: "t1", content: "ok", is_error: false },
    );
    const index = buildSessionPathIndex(events, "/repo");
    const probeDir = mockFilesystem({
      "": { Makefile: "file", crates: "dir" },
      "crates/latte-work-server": { "Cargo.toml": "file" },
    });
    const resolver = createSessionPathResolver({ index, probeDir });

    await expect(
      resolver.resolve({ kind: "projectPath", path: "Makefile" }, "s1:1"),
    ).resolves.toEqual({ kind: "projectPath", path: "Makefile" });
    await expect(
      resolver.resolve({ kind: "projectPath", path: "Cargo.toml" }, "s1:1"),
    ).resolves.toEqual({
      kind: "projectPath",
      path: "crates/latte-work-server/Cargo.toml",
    });
  });

  it("ignores failed cd tool calls and avoids double-prefixing already-scoped paths", async () => {
    const events = makeEvents(
      "s1",
      { kind: "user", request_id: "r1", text: "检查目录" },
      {
        kind: "tool",
        id: "bad",
        name: "Bash",
        input: { command: "cd wrong-bench && ls" },
      },
      {
        kind: "tool_result",
        id: "bad",
        content: "No such file or directory",
        is_error: true,
      },
      {
        kind: "tool",
        id: "ok",
        name: "Bash",
        input: { command: "cd game-policy-bench && ls" },
      },
      { kind: "tool_result", id: "ok", content: "SHARE.md", is_error: false },
    );
    const index = buildSessionPathIndex(events, "/data00/projects/evaluation");
    const probeDir = mockFilesystem({
      "": { "wrong-bench": "dir", "game-policy-bench": "dir" },
      "wrong-bench": { "SHARE.md": "file" },
      "game-policy-bench": { "SHARE.md": "file" },
    });
    const resolver = createSessionPathResolver({ index, probeDir });

    await expect(
      resolver.resolve({ kind: "projectPath", path: "SHARE.md" }, "s1:1"),
    ).resolves.toEqual({
      kind: "projectPath",
      path: "game-policy-bench/SHARE.md",
    });

    await expect(
      resolver.resolve(
        { kind: "projectPath", path: "game-policy-bench/SHARE.md" },
        "s1:1",
      ),
    ).resolves.toEqual({
      kind: "projectPath",
      path: "game-policy-bench/SHARE.md",
    });
  });

  it("resolves synchronously and via disk from user @directory references, file edits, and shell/glob observations", async () => {
    const promptWithDir = referencePrompt("看下这个目录", [
      {
        name: "game-policy-bench",
        path: "/data00/projects/evaluation/game-policy-bench",
        directory: true,
        inlineOffset: 6,
      },
    ]);
    const events = makeEvents(
      "s1",
      { kind: "user", request_id: "r1", text: promptWithDir },
      {
        kind: "tool",
        id: "e1",
        name: "Edit",
        input: {
          file_path: "/data00/projects/evaluation/game-policy-bench/SHARE.md",
        },
      },
      { kind: "tool_result", id: "e1", content: "updated", is_error: false },
      {
        kind: "tool",
        id: "g1",
        name: "Glob",
        input: { pattern: "**/NOTES.md" },
      },
      {
        kind: "tool_result",
        id: "g1",
        content: "/data00/projects/evaluation/other-bench/NOTES.md\n",
        is_error: false,
      },
    );
    const index = buildSessionPathIndex(events, "/data00/projects/evaluation");
    const probeDir = mockFilesystem({
      "": { "game-policy-bench": "dir", "other-bench": "dir" },
      "game-policy-bench": { "SHARE.md": "file", "DESIGN.md": "file" },
      "other-bench": { "NOTES.md": "file" },
    });
    const resolver = createSessionPathResolver({ index, probeDir });

    // Explicitly edited file resolves immediately even on synchronous lookup.
    expect(
      resolver.resolveSync({ kind: "projectPath", path: "SHARE.md" }, "s1:1"),
    ).toEqual({
      kind: "projectPath",
      path: "game-policy-bench/SHARE.md",
    });

    // Unedited sibling inside the @directory resolves via disk verification.
    await expect(
      resolver.resolve({ kind: "projectPath", path: "DESIGN.md" }, "s1:1"),
    ).resolves.toEqual({
      kind: "projectPath",
      path: "game-policy-bench/DESIGN.md",
    });

    // Path observed in Glob output resolves via disk verification.
    await expect(
      resolver.resolve({ kind: "projectPath", path: "NOTES.md" }, "s1:1"),
    ).resolves.toEqual({
      kind: "projectPath",
      path: "other-bench/NOTES.md",
    });
  });

  it("scopes cd resolution per turn and breaks root vs subdir ties using turn evidence", async () => {
    const events = makeEvents(
      "s1",
      // Turn 1 (`s1:1`): works in bench-a
      { kind: "user", request_id: "r1", text: "先看 bench-a" },
      {
        kind: "tool",
        id: "t1",
        name: "Bash",
        input: { command: "(cd bench-a && ls)" },
      },
      { kind: "tool_result", id: "t1", content: "SHARE.md", is_error: false },
      { kind: "text", text: "见 `SHARE.md` 与 `README.md`。" },
      // Turn 2 (`s1:5`): works in bench-b, explicitly reads root README.md
      { kind: "user", request_id: "r2", text: "再看 bench-b 和根 README" },
      {
        kind: "tool",
        id: "t2",
        name: "Bash",
        input: { command: "(cd bench-b && ls)" },
      },
      { kind: "tool_result", id: "t2", content: "SHARE.md", is_error: false },
      {
        kind: "tool",
        id: "t3",
        name: "Read",
        input: { file_path: "/repo/README.md" },
      },
      { kind: "tool_result", id: "t3", content: "# Root", is_error: false },
      { kind: "text", text: "见 `SHARE.md` 与 `README.md`。" },
    );
    const index = buildSessionPathIndex(events, "/repo");
    const probeDir = mockFilesystem({
      "": { "README.md": "file", "bench-a": "dir", "bench-b": "dir" },
      "bench-a": { "SHARE.md": "file", "README.md": "file" },
      "bench-b": { "SHARE.md": "file", "README.md": "file" },
    });
    const resolver = createSessionPathResolver({ index, probeDir });

    await expect(
      resolver.resolve({ kind: "projectPath", path: "SHARE.md" }, "s1:1"),
    ).resolves.toEqual({ kind: "projectPath", path: "bench-a/SHARE.md" });
    await expect(
      resolver.resolve({ kind: "projectPath", path: "README.md" }, "s1:1"),
    ).resolves.toEqual({ kind: "projectPath", path: "bench-a/README.md" });

    await expect(
      resolver.resolve({ kind: "projectPath", path: "SHARE.md" }, "s1:5"),
    ).resolves.toEqual({ kind: "projectPath", path: "bench-b/SHARE.md" });
    await expect(
      resolver.resolve({ kind: "projectPath", path: "README.md" }, "s1:5"),
    ).resolves.toEqual({ kind: "projectPath", path: "README.md" });
  });

  it("supports external worktree cd outside projectRoot, ExitWorktree reset,parent fallback, and streaming index reuse", async () => {
    const reader = createSessionPathIndexReader();
    const baseEvents = makeEvents(
      "parent",
      { kind: "user", request_id: "r1", text: "切到外部 worktree" },
      {
        kind: "tool",
        id: "w1",
        name: "Bash",
        input: { command: "cd ../.oh-my-code/worktree/continue/feat && make" },
      },
      { kind: "tool_result", id: "w1", content: "ok", is_error: false },
    );
    const index1 = reader(baseEvents, "/workspace/continue");
    const streamingEvents: Event[] = [
      ...baseEvents,
      {
        seq: 4,
        session_id: "parent",
        at: 4000,
        event: { kind: "text", text: "正在整理 `SHARE.md`…" },
      },
      {
        seq: 5,
        session_id: "parent",
        at: 5000,
        event: { kind: "state", status: "completed", message: null },
      },
    ];
    // Pure text/state deltas reuse the exact SessionPathIndex object reference.
    const index2 = reader(streamingEvents, "/workspace/continue");
    expect(index2).toBe(index1);

    const probeDir = mockFilesystem({
      "": { "Cargo.toml": "file" },
    });
    const resolver = createSessionPathResolver({
      index: index2,
      probeDir,
    });
    await expect(
      resolver.resolve({ kind: "projectPath", path: "SHARE.md" }, "parent:1"),
    ).resolves.toEqual({
      kind: "externalPath",
      path: "/workspace/.oh-my-code/worktree/continue/feat/SHARE.md",
    });

    // Side chat inherits parent cd context via fallbackIndex when its own transcript has none.
    const sideIndex = buildSessionPathIndex(
      makeEvents("side", { kind: "user", request_id: "s1", text: "解释一下" }),
      "/data00/projects/evaluation",
    );
    const parentSubdirIndex = buildSessionPathIndex(
      makeEvents(
        "parent2",
        { kind: "user", request_id: "p1", text: "进入子目录" },
        {
          kind: "tool",
          id: "p-cd",
          name: "EnterWorktree",
          input: { name: "feat-branch" },
        },
        { kind: "tool_result", id: "p-cd", content: "ok", is_error: false },
      ),
      "/data00/projects/evaluation",
    );
    const sideResolver = createSessionPathResolver({
      index: sideIndex,
      fallbackIndex: parentSubdirIndex,
      probeDir: mockFilesystem({
        "": { ".claude": "dir" },
        ".claude/worktrees/feat-branch": { "SHARE.md": "file" },
      }),
    });
    await expect(
      sideResolver.resolve({ kind: "projectPath", path: "SHARE.md" }, "side:1"),
    ).resolves.toEqual({
      kind: "projectPath",
      path: ".claude/worktrees/feat-branch/SHARE.md",
    });

    // ExitWorktree resets active turn preference back to workspace root when both exist.
    const exitedIndex = buildSessionPathIndex(
      makeEvents(
        "s3",
        { kind: "user", request_id: "r3", text: "退出 worktree" },
        {
          kind: "tool",
          id: "enter",
          name: "EnterWorktree",
          input: { name: "feat-branch" },
        },
        { kind: "tool_result", id: "enter", content: "ok", is_error: false },
        {
          kind: "tool",
          id: "exit",
          name: "ExitWorktree",
          input: {},
        },
        { kind: "tool_result", id: "exit", content: "ok", is_error: false },
      ),
      "/data00/projects/evaluation",
    );
    const exitedResolver = createSessionPathResolver({
      index: exitedIndex,
      probeDir: mockFilesystem({
        "": { "README.md": "file" },
        ".claude/worktrees/feat-branch": { "README.md": "file" },
      }),
    });
    await expect(
      exitedResolver.resolve(
        { kind: "projectPath", path: "README.md" },
        "s3:1",
      ),
    ).resolves.toEqual({ kind: "projectPath", path: "README.md" });
  });
});
