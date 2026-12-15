---
name: Continue Schedules
description: Create, preview, list, update, pause, resume, run, and delete durable host-managed scheduled tasks across local and SSH hosts using `latte-continue schedule`.
---
# Continue Schedules (`latte-continue schedule`)

Continue provides durable, host-managed scheduled tasks via the built-in `latte-continue schedule` CLI (aliases: `cron`, `sched`). Tasks persist across restarts on both the local machine and remote SSH hosts and appear directly in the Continue **Scheduled Tasks** view.

## Guidelines & Safety

- Always prefer `latte-continue schedule` over ephemeral in-process timers or shell `sleep`/`cron` workarounds.
- Before creating or updating a schedule, run `latte-continue schedule preview` (or verify the returned summary and next fire times) and confirm the human-readable cadence and timezone to the user.
- **Project scope defaults to none (`--project none`)**: leave `--project` omitted (or `none`) for general tasks such as digests, reminders, or monitoring. Pass `--project current` only when the task needs access to the current conversation's repository directory.
- **Session context (`--session-mode`)**:
  - `new` (default): creates a fresh conversation for each run.
  - `dedicated`: reuses one dedicated conversation across runs to preserve memory.
  - `current`: appends scheduled turns to this conversation.
- Scheduled tasks created from a conversation inherit the current conversation's agent, model, effort, permission mode, and provider selection. Privilege escalation, side-chat mutations, and recursive schedule creation inside a scheduled run are enforced and rejected by the host daemon.

## Commands

- Preview and validate a schedule expression (read-only):
  `latte-continue schedule preview (--cron "<5-field>" | --every "<15m|2h|1d>" | --at "<ISO8601|YYYY-MM-DD HH:MM>") [--tz "<IANA>"] [--count <n>] [--json]`
- List scheduled tasks on the current host (read-only):
  `latte-continue schedule list [--scope all|session|project] [--status enabled|paused|all] [--json]`
- Inspect a scheduled task and its recent runs (read-only):
  `latte-continue schedule show <task_id> [--runs <n>] [--json]`
- List run history for a scheduled task (read-only):
  `latte-continue schedule runs <task_id> [--limit <n>] [--json]`
- Create a scheduled task:
  `latte-continue schedule create --name "<title>" --prompt "<instruction>" (--cron "<expr>" | --every "<dur>" | --at "<time>") [--tz "<IANA>"] [--project none|current] [--session-mode new|dedicated|current] [--overlap skip|queue|allow] [--misfire skip|run_once] [--timeout <secs>] [--max-runs <n>] [--paused] [--json]`
- Update an existing scheduled task:
  `latte-continue schedule update <task_id> [--name "<title>"] [--prompt "<instruction>"] [--cron "<expr>" | --every "<dur>" | --at "<time>"] [--tz "<IANA>"] [--project none|current] [--session-mode new|dedicated|current] [--overlap skip|queue|allow] [--misfire skip|run_once] [--timeout <secs>] [--json]`
- Pause, resume, manually trigger, or delete a scheduled task:
  `latte-continue schedule pause <task_id> [--json]`
  `latte-continue schedule resume <task_id> [--json]`
  `latte-continue schedule run <task_id> [--json]`
  `latte-continue schedule delete <task_id> [--json]`
