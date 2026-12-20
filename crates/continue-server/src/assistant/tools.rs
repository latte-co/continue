//! Closed control-plane toolset for Assistant Brains (`memory_*`, `project_inspect`, `task_inspect`, `propose_task_plan`, `post_to_user`).
use super::http_llm::{BrainToolCall, BrainToolSpec};
use crate::{Service, files, redaction::Redactor, runtime::db};
use anyhow::{Context, Result, bail};
use continue_protocol::{AssistantEventKind, EventKind, ProposedTaskItem, Response};
use serde_json::{Value, json};
use std::path::Path;

const MAX_TOOL_OUTPUT_BYTES: usize = 16 * 1024;

pub(crate) struct ToolExecutionOutcome {
    pub tool_output: String,
    pub ui_summary: String,
    pub is_error: bool,
    pub concludes_turn: bool,
}

pub(crate) fn v1_tool_specs() -> Vec<BrainToolSpec> {
    vec![
        BrainToolSpec {
            name: "memory_read",
            description: "读取当前助理的持久记忆或指令文件（INSTRUCTIONS.md、MEMORY.md、notes/<topic>.md），不传 rel_path 时列出可用文件并返回 MEMORY.md。",
            input_schema: json!({
                "type": "object",
                "properties": {
                    "rel_path": {
                        "type": "string",
                        "description": "可选：INSTRUCTIONS.md、MEMORY.md 或 notes/<topic>.md"
                    }
                }
            }),
        },
        BrainToolSpec {
            name: "memory_update",
            description: "更新当前助理的 MEMORY.md 或 notes/<topic>.md（INSTRUCTIONS.md 只读，需附带 expected_sha256 防止并发覆盖）。",
            input_schema: json!({
                "type": "object",
                "required": ["rel_path", "content"],
                "properties": {
                    "rel_path": {
                        "type": "string",
                        "description": "MEMORY.md 或 notes/<topic>.md"
                    },
                    "content": {
                        "type": "string",
                        "description": "完整的 Markdown 内容（MEMORY.md 上限 32 KiB）"
                    },
                    "expected_sha256": {
                        "type": "string",
                        "description": "读取时返回的 sha256 校验值"
                    }
                }
            }),
        },
        BrainToolSpec {
            name: "project_inspect",
            description: "只读探查当前已授权且目录指纹有效的项目：支持 list_files、read_file、git_status、git_log、search。",
            input_schema: json!({
                "type": "object",
                "required": ["project_id", "action"],
                "properties": {
                    "project_id": { "type": "string" },
                    "action": {
                        "type": "string",
                        "enum": ["list_files", "read_file", "git_status", "git_log", "search"]
                    },
                    "path": {
                        "type": "string",
                        "description": "项目内相对路径（用于 list_files 或 read_file，默认根目录）"
                    },
                    "query": {
                        "type": "string",
                        "description": "用于 search 的文本关键词"
                    }
                }
            }),
        },
        BrainToolSpec {
            name: "task_inspect",
            description: "读取当前环境上已授权或由本助理托管的任务会话状态、变更归属可信度、文件改动摘要与最近回复。",
            input_schema: json!({
                "type": "object",
                "required": ["session_id"],
                "properties": {
                    "session_id": { "type": "string" }
                }
            }),
        },
        BrainToolSpec {
            name: "propose_task_plan",
            description: "向用户提交包含 1 至 8 项执行子任务的结构化计划卡片（PlanConfirm 模式），等待用户勾选并批准后由后台自动派发。",
            input_schema: json!({
                "type": "object",
                "required": ["title", "items"],
                "properties": {
                    "title": {
                        "type": "string",
                        "description": "任务计划总体标题"
                    },
                    "explanation": {
                        "type": "string",
                        "description": "可选：向用户说明拆解思路的简短文字"
                    },
                    "items": {
                        "type": "array",
                        "minItems": 1,
                        "maxItems": 8,
                        "items": {
                            "type": "object",
                            "required": ["item_id", "title", "goal_prompt", "done_when"],
                            "properties": {
                                "item_id": { "type": "string" },
                                "project_id": { "type": "string" },
                                "title": { "type": "string" },
                                "agent": { "type": "string" },
                                "goal_prompt": { "type": "string" },
                                "done_when": { "type": "string" },
                                "depends_on_item_id": { "type": "string" }
                            }
                        }
                    }
                }
            }),
        },
        BrainToolSpec {
            name: "post_to_user",
            description: "向用户发布当前轮次的 Markdown 总结或答复并结束本轮唤醒。",
            input_schema: json!({
                "type": "object",
                "required": ["markdown"],
                "properties": {
                    "markdown": { "type": "string" }
                }
            }),
        },
    ]
}

pub(crate) async fn execute_brain_tool(
    service: &Service,
    assistant_id: &str,
    turn_id: &str,
    call: &BrainToolCall,
    redactor: &Redactor,
) -> ToolExecutionOutcome {
    let res: Result<(String, String, bool)> = match call.name.as_str() {
        "memory_read" => exec_memory_read(service, assistant_id, &call.input),
        "memory_update" => exec_memory_update(service, assistant_id, &call.input),
        "project_inspect" => exec_project_inspect(service, assistant_id, &call.input).await,
        "task_inspect" => exec_task_inspect(service, assistant_id, &call.input),
        "propose_task_plan" => {
            exec_propose_task_plan(service, assistant_id, turn_id, &call.input, redactor)
        }
        "post_to_user" => exec_post_to_user(service, assistant_id, turn_id, &call.input, redactor),
        other => Err(anyhow::anyhow!("未知的控制面工具：{other}")),
    };

    match res {
        Ok((raw_out, summary, concludes_turn)) => ToolExecutionOutcome {
            tool_output: continue_log::clip_utf8(&redactor.text(&raw_out), MAX_TOOL_OUTPUT_BYTES),
            ui_summary: continue_log::clip_utf8(&redactor.text(&summary), 360),
            is_error: false,
            concludes_turn,
        },
        Err(error) => {
            let msg = redactor.text(&error.to_string());
            ToolExecutionOutcome {
                tool_output: format!("工具执行错误：{msg}"),
                ui_summary: continue_log::clip_utf8(&msg, 360),
                is_error: true,
                concludes_turn: false,
            }
        }
    }
}

fn exec_memory_read(
    service: &Service,
    assistant_id: &str,
    input: &Value,
) -> Result<(String, String, bool)> {
    let rel = input
        .get("rel_path")
        .and_then(Value::as_str)
        .map(str::trim)
        .filter(|s| !s.is_empty());
    db(&service.database, |d| {
        let files_list = d.list_assistant_note_files(&service.state_dir, assistant_id)?;
        let target = rel.unwrap_or("MEMORY.md");
        let resp = d.read_assistant_memory_file(&service.state_dir, assistant_id, target, true)?;
        let Response::AssistantMemoryFile {
            rel_path,
            content,
            sha256,
            read_only,
        } = resp
        else {
            bail!("读取记忆文件返回了异常响应");
        };
        let payload = json!({
            "available_files": files_list,
            "rel_path": rel_path,
            "sha256": sha256,
            "read_only": read_only,
            "content": content,
        });
        Ok((
            serde_json::to_string_pretty(&payload)?,
            format!("已读取记忆文件 {target}"),
            false,
        ))
    })
}

fn exec_memory_update(
    service: &Service,
    assistant_id: &str,
    input: &Value,
) -> Result<(String, String, bool)> {
    let rel_path = input
        .get("rel_path")
        .and_then(Value::as_str)
        .context("缺少 rel_path")?;
    let content = input
        .get("content")
        .and_then(Value::as_str)
        .context("缺少 content")?;
    let expected_sha = input.get("expected_sha256").and_then(Value::as_str);
    db(&service.database, |d| {
        let resp = d.write_assistant_memory_file(
            &service.state_dir,
            assistant_id,
            rel_path,
            content,
            expected_sha,
            true,
        )?;
        let Response::AssistantMemoryFile {
            rel_path: saved_path,
            sha256,
            ..
        } = resp
        else {
            bail!("更新记忆文件返回了异常响应");
        };
        Ok((
            json!({ "ok": true, "rel_path": saved_path, "sha256": sha256 }).to_string(),
            format!("已更新记忆文件 {saved_path}"),
            false,
        ))
    })
}

async fn exec_project_inspect(
    service: &Service,
    assistant_id: &str,
    input: &Value,
) -> Result<(String, String, bool)> {
    let project_id = input
        .get("project_id")
        .and_then(Value::as_str)
        .context("缺少 project_id")?;
    let action = input
        .get("action")
        .and_then(Value::as_str)
        .context("缺少 action")?;
    let rel = input
        .get("path")
        .and_then(Value::as_str)
        .map(str::trim)
        .unwrap_or("");

    let (project, _) = db(&service.database, |d| {
        d.verify_assistant_project_access(assistant_id, project_id)
    })?;
    let root = std::path::PathBuf::from(&project.path);
    let state_dir = service.state_dir.clone();

    match action {
        "list_files" => {
            let rel_owned = rel.to_owned();
            let root_clone = root.clone();
            let entries = tokio::task::spawn_blocking(move || {
                files::list_in_state(&root_clone, &rel_owned, Some(&state_dir))
            })
            .await??;
            let items: Vec<Value> = entries
                .into_iter()
                .take(200)
                .map(|e| json!({ "path": e.path, "directory": e.directory }))
                .collect();
            Ok((
                serde_json::to_string_pretty(&items)?,
                format!(
                    "已浏览项目「{}」目录 {}",
                    project.name,
                    if rel.is_empty() { "." } else { rel }
                ),
                false,
            ))
        }
        "read_file" => {
            if rel.is_empty() {
                bail!("read_file 需要提供项目内相对文件路径 path");
            }
            let (text, truncated) = files::read_in_state(&root, rel, Some(&state_dir)).await?;
            let clipped = continue_log::clip_utf8(&text, 12 * 1024);
            Ok((
                json!({
                    "project": project.name,
                    "path": rel,
                    "truncated": truncated || clipped.len() < text.len(),
                    "content": clipped,
                })
                .to_string(),
                format!("已读取项目「{}」文件 {rel}", project.name),
                false,
            ))
        }
        "git_status" => match files::changes_in_state(&root, Some(&state_dir)).await {
            Ok((changes, truncated)) => {
                let list: Vec<Value> = changes
                    .into_iter()
                    .take(150)
                    .map(|c| json!({ "status": c.status, "section": c.section, "path": c.path }))
                    .collect();
                Ok((
                    json!({ "project": project.name, "truncated": truncated, "changes": list })
                        .to_string(),
                    format!("已检查项目「{}」Git 工作区状态", project.name),
                    false,
                ))
            }
            Err(err) if err.is::<files::NotGitRepository>() => Ok((
                json!({ "project": project.name, "git_repository": false }).to_string(),
                format!("项目「{}」为普通目录（非 Git 仓库）", project.name),
                false,
            )),
            Err(err) => Err(err),
        },
        "git_log" => match files::git(&root, &["log", "-n", "15", "--oneline"]).await {
            Ok((log_text, _)) => Ok((
                log_text,
                format!("已读取项目「{}」最近 Git 提交", project.name),
                false,
            )),
            Err(err) if err.is::<files::NotGitRepository>() => Ok((
                "此项目不是 Git 仓库".into(),
                format!("项目「{}」非 Git 仓库", project.name),
                false,
            )),
            Err(err) => Err(err),
        },
        "search" => {
            let query = input
                .get("query")
                .and_then(Value::as_str)
                .map(str::trim)
                .filter(|q| !q.is_empty())
                .context("search 需要提供非空关键词 query")?
                .to_owned();
            let query_summary = query.clone();
            let matches = tokio::task::spawn_blocking(move || {
                bounded_project_search(&root, &query, &state_dir)
            })
            .await??;
            Ok((
                serde_json::to_string_pretty(&matches)?,
                format!(
                    "已在项目「{}」检索“{query_summary}”（{} 条命中）",
                    project.name,
                    matches.len()
                ),
                false,
            ))
        }
        other => bail!("不支持的 project_inspect action：{other}"),
    }
}

fn bounded_project_search(root: &Path, query: &str, state_dir: &Path) -> Result<Vec<Value>> {
    let canonical_root = root.canonicalize()?;
    if files::is_protected_internal_path(&canonical_root, Some(&canonical_root), Some(state_dir)) {
        bail!("拒绝访问内部状态或凭据路径");
    }
    let mut stack = vec![canonical_root.clone()];
    let mut visited_files = 0usize;
    let mut hits = Vec::new();
    while let Some(dir) = stack.pop() {
        if hits.len() >= 40 || visited_files >= 400 {
            break;
        }
        let Ok(rd) = std::fs::read_dir(&dir) else {
            continue;
        };
        for entry in rd.flatten() {
            if hits.len() >= 40 || visited_files >= 400 {
                break;
            }
            let name = entry.file_name().to_string_lossy().into_owned();
            if matches!(
                name.as_str(),
                ".git" | "node_modules" | "target" | "dist" | ".DS_Store"
            ) {
                continue;
            }
            let Ok(ft) = entry.file_type() else {
                continue;
            };
            if ft.is_symlink() {
                continue;
            }
            let path = entry.path();
            let canonical = path.canonicalize().unwrap_or_else(|_| path.clone());
            if !canonical.starts_with(&canonical_root)
                || files::is_protected_internal_path(
                    &canonical,
                    Some(&canonical_root),
                    Some(state_dir),
                )
            {
                continue;
            }
            if ft.is_dir() {
                stack.push(canonical);
            } else if ft.is_file() {
                let Ok(meta) = entry.metadata() else {
                    continue;
                };
                if meta.len() > 256 * 1024 {
                    continue;
                }
                visited_files += 1;
                let Ok(bytes) = std::fs::read(&canonical) else {
                    continue;
                };
                if bytes.contains(&0) {
                    continue;
                }
                let text = String::from_utf8_lossy(&bytes);
                let rel = canonical
                    .strip_prefix(&canonical_root)
                    .unwrap_or(&canonical)
                    .to_string_lossy()
                    .into_owned();
                for (line_idx, line) in text.lines().enumerate() {
                    if line.contains(query) {
                        hits.push(json!({
                            "path": rel,
                            "line": line_idx + 1,
                            "snippet": continue_log::clip_utf8(line.trim(), 200),
                        }));
                        if hits.len() >= 40 {
                            break;
                        }
                    }
                }
            }
        }
    }
    Ok(hits)
}

fn exec_task_inspect(
    service: &Service,
    assistant_id: &str,
    input: &Value,
) -> Result<(String, String, bool)> {
    let session_id = input
        .get("session_id")
        .and_then(Value::as_str)
        .context("缺少 session_id")?;
    db(&service.database, |d| {
        let mut session = d.session(session_id)?;
        d.project_session_recovery(&mut session)?;
        let managed = d.get_managed_task(session_id).ok();
        let authorized_by_management = managed
            .as_ref()
            .is_some_and(|m| m.assistant_id == assistant_id);
        if !authorized_by_management {
            let _ = d.verify_assistant_project_access(assistant_id, &session.project_id)?;
        }
        let (events, _) = d.events(session_id, 0.0)?;
        let mut recent_texts = Vec::new();
        let mut pending_approval = None;
        for ev in events.iter().rev().take(30) {
            match &ev.event {
                EventKind::Text { text } if recent_texts.len() < 3 => {
                    recent_texts.push(continue_log::clip_utf8(text, 1500));
                }
                EventKind::Approval {
                    request_id,
                    tool,
                    reason,
                    ..
                } if pending_approval.is_none() => {
                    pending_approval = Some(json!({
                        "request_id": request_id,
                        "tool": tool,
                        "reason": reason,
                    }));
                }
                _ => {}
            }
        }
        recent_texts.reverse();
        let payload = json!({
            "session_id": session.id,
            "title": session.title,
            "agent": session.agent,
            "status": session.status,
            "stewardship_mode": session.stewardship_mode,
            "managed_task": managed,
            "pending_approval": pending_approval,
            "recent_assistant_messages": recent_texts,
        });
        Ok((
            serde_json::to_string_pretty(&payload)?,
            format!("已检视任务会话「{}」", session.title),
            false,
        ))
    })
}

fn exec_propose_task_plan(
    service: &Service,
    assistant_id: &str,
    turn_id: &str,
    input: &Value,
    redactor: &Redactor,
) -> Result<(String, String, bool)> {
    let title = input
        .get("title")
        .and_then(Value::as_str)
        .context("缺少计划标题 title")?;
    let explanation = input
        .get("explanation")
        .and_then(Value::as_str)
        .map(str::trim)
        .filter(|s| !s.is_empty());
    let raw_items = input
        .get("items")
        .and_then(Value::as_array)
        .context("缺少计划任务列表 items")?;
    let default_agent = db(&service.database, |d| {
        Ok(d.get_assistant_config(&service.state_dir, assistant_id)?
            .0
            .default_worker_agent)
    })?;

    let mut items = Vec::with_capacity(raw_items.len());
    for (idx, item_val) in raw_items.iter().enumerate() {
        let item_id = item_val
            .get("item_id")
            .and_then(Value::as_str)
            .filter(|s| !s.trim().is_empty())
            .map(str::to_owned)
            .unwrap_or_else(|| format!("task-{}", idx + 1));
        let project_id = item_val
            .get("project_id")
            .and_then(Value::as_str)
            .map(str::trim)
            .filter(|s| !s.is_empty())
            .map(str::to_owned);
        let item_title = item_val
            .get("title")
            .and_then(Value::as_str)
            .context("子任务缺少 title")?
            .to_owned();
        let agent = item_val
            .get("agent")
            .and_then(Value::as_str)
            .map(str::trim)
            .filter(|s| !s.is_empty())
            .unwrap_or(&default_agent)
            .to_owned();
        let goal_prompt = item_val
            .get("goal_prompt")
            .and_then(Value::as_str)
            .context("子任务缺少 goal_prompt")?
            .to_owned();
        let done_when = item_val
            .get("done_when")
            .and_then(Value::as_str)
            .unwrap_or("完成任务目标并通过相关检查")
            .to_owned();
        let depends_on_item_id = item_val
            .get("depends_on_item_id")
            .and_then(Value::as_str)
            .map(str::trim)
            .filter(|s| !s.is_empty())
            .map(str::to_owned);
        items.push(ProposedTaskItem {
            item_id,
            project_id,
            project_name: None,
            title: redactor.text(&item_title),
            agent,
            goal_prompt: redactor.text(&goal_prompt),
            done_when: redactor.text(&done_when),
            depends_on_item_id,
        });
    }

    db(&service.database, |d| {
        if let Some(exp) = explanation {
            d.append_assistant_event(
                assistant_id,
                Some(turn_id),
                &AssistantEventKind::AssistantText {
                    turn_id: turn_id.to_owned(),
                    text: redactor.text(exp),
                },
            )?;
        }
        let count = items.len();
        let clean_title = redactor.text(title);
        let decision = d.record_task_plan_decision(assistant_id, turn_id, &clean_title, items)?;
        Ok((
            serde_json::to_string(&decision)?,
            format!("已提交任务计划「{clean_title}」（{count} 项任务，等待确认）"),
            true,
        ))
    })
}

fn exec_post_to_user(
    service: &Service,
    assistant_id: &str,
    turn_id: &str,
    input: &Value,
    redactor: &Redactor,
) -> Result<(String, String, bool)> {
    let markdown = input
        .get("markdown")
        .and_then(Value::as_str)
        .map(str::trim)
        .filter(|s| !s.is_empty())
        .context("post_to_user 需要非空的 markdown 内容")?;
    let clean = redactor.text(markdown);
    db(&service.database, |d| {
        d.append_assistant_event(
            assistant_id,
            Some(turn_id),
            &AssistantEventKind::AssistantText {
                turn_id: turn_id.to_owned(),
                text: clean.clone(),
            },
        )?;
        Ok((
            json!({ "posted": true }).to_string(),
            "已向用户发送总结回复".into(),
            true,
        ))
    })
}
