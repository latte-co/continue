//! Host-owned interactive PTYs. Output is a bounded byte ring, never persisted.
use anyhow::{Context, Result, bail};
use latte_work_protocol::{Response, TerminalInfo};
use nix::{
    sys::signal::{Signal, killpg},
    unistd::Pid,
};
use portable_pty::{Child, CommandBuilder, MasterPty, PtySize, native_pty_system};
use std::{
    collections::{HashMap, VecDeque},
    io::{Read, Write},
    path::Path,
    sync::{
        Arc, Mutex,
        atomic::{AtomicBool, AtomicU64, Ordering},
    },
    time::{Duration, Instant},
};
use tokio::sync::{mpsc, oneshot};

const MAX_TERMINALS: usize = 16;
const OUTPUT_LIMIT: usize = 1024 * 1024;
const READ_LIMIT: usize = 64 * 1024;
const INPUT_LIMIT: usize = 16 * 1024;
#[derive(Default)]
pub struct Terminals {
    entries: HashMap<String, Terminal>,
}
pub type SharedTerminals = Arc<Mutex<Terminals>>;
struct Terminal {
    info: TerminalInfo,
    initial_shell_comm: Option<String>,
    same_pgrp_busy: Arc<AtomicBool>,
    live_cwd: Arc<Mutex<Option<String>>>,
    output: Arc<Mutex<Output>>,
    control: Arc<Mutex<Control>>,
    input: mpsc::Sender<Input>,
    stopped: Arc<AtomicBool>,
}
#[derive(Default)]
struct Output {
    bytes: VecDeque<u8>,
    end: u64,
    eof: bool,
}
impl Output {
    fn append(&mut self, bytes: &[u8]) {
        self.end += bytes.len() as u64;
        self.bytes.extend(bytes);
        let excess = self.bytes.len().saturating_sub(OUTPUT_LIMIT);
        self.bytes.drain(..excess);
    }
    fn read(&self, after: f64) -> Result<(Vec<u8>, f64, bool, bool)> {
        if !after.is_finite() || after < 0.0 || after.fract() != 0.0 || after > self.end as f64 {
            bail!("无效的终端输出游标");
        }
        let start = self.end - self.bytes.len() as u64;
        let offset = (after as u64).max(start);
        let data: Vec<_> = self
            .bytes
            .iter()
            .skip((offset - start) as usize)
            .take(READ_LIMIT)
            .copied()
            .collect();
        let next = offset + data.len() as u64;
        Ok((data, next as f64, next < self.end, (after as u64) < start))
    }
}
struct Control {
    master: Box<dyn MasterPty + Send>,
    child: Box<dyn Child + Send + Sync>,
    exited: bool,
    exit_code: Option<u32>,
    closing: Option<Instant>,
}
impl Control {
    fn stop(&mut self) {
        if self.exited {
            return;
        }
        if self.closing.is_some() {
            return;
        }
        self.closing = Some(Instant::now());
        self.stop_foreground();
    }
    fn stop_foreground(&self) {
        let pid = self.child.process_id().map(|p| p as i32);
        // Let the shell reap the foreground job before asking it to exit.
        if let Some(group) = self
            .master
            .process_group_leader()
            .filter(|p| *p > 1 && Some(*p) != pid)
        {
            let _ = killpg(Pid::from_raw(group), Signal::SIGKILL);
        }
    }
    fn advance_close(&self) {
        let Some(at) = self.closing else { return };
        // A just-started job can become foreground after close was requested.
        self.stop_foreground();
        if at.elapsed() < Duration::from_millis(100) {
            return;
        }
        if let Some(pid) = self.child.process_id().filter(|pid| *pid > 1) {
            let signal = if at.elapsed() < Duration::from_millis(500) {
                Signal::SIGHUP
            } else {
                // Enforce the whole-group deadline without blocking this supervisor
                // on portable-pty's per-child hangup grace period.
                Signal::SIGKILL
            };
            let _ = killpg(Pid::from_raw(pid as i32), signal);
        }
    }
}
#[derive(Debug)]
enum WriteError {
    ForegroundBusy,
    Fatal(String),
}
struct Input {
    data: Vec<u8>,
    only_if_idle: bool,
    reply: oneshot::Sender<Result<(), WriteError>>,
}
fn size(cols: u16, rows: u16) -> Result<PtySize> {
    if !(2..=500).contains(&cols) || !(1..=300).contains(&rows) {
        bail!("终端尺寸超出范围");
    }
    Ok(PtySize {
        rows,
        cols,
        pixel_width: 0,
        pixel_height: 0,
    })
}
fn normalize_cwd(raw: &str) -> Option<String> {
    let trimmed = raw.trim();
    if !trimmed.starts_with('/') || trimmed.contains('\0') {
        return None;
    }
    let clean = if trimmed.len() > 1 {
        trimmed.trim_end_matches('/')
    } else {
        trimmed
    };
    Some(clean.to_owned())
}

fn percent_decode_path(encoded: &[u8]) -> Option<String> {
    let mut out = Vec::with_capacity(encoded.len());
    let mut i = 0;
    while i < encoded.len() {
        if encoded[i] == b'%' && i + 2 < encoded.len() {
            let hi = (encoded[i + 1] as char).to_digit(16)?;
            let lo = (encoded[i + 2] as char).to_digit(16)?;
            out.push(((hi << 4) | lo) as u8);
            i += 3;
        } else {
            out.push(encoded[i]);
            i += 1;
        }
    }
    String::from_utf8(out).ok()
}

/// Extract the latest OSC 7 (`\x1b]7;file://host/path\x07` or `\x1b\\`) working
/// directory from a PTY byte stream, keeping any incomplete trailing OSC 7 prefix
/// (bounded to 512 bytes) in `tail` across read chunks.
fn extract_osc7_cwd(tail: &mut Vec<u8>, chunk: &[u8]) -> Option<String> {
    const PREFIX: &[u8] = b"\x1b]7;file://";
    const MAX_OSC_LEN: usize = 512;

    let combined: Vec<u8> = if tail.is_empty() {
        chunk.to_vec()
    } else {
        let mut buf = std::mem::take(tail);
        buf.extend_from_slice(chunk);
        buf
    };

    let mut latest = None;
    let mut cursor = 0;
    while cursor < combined.len() {
        let Some(rel_start) = combined[cursor..]
            .windows(PREFIX.len())
            .position(|w| w == PREFIX)
        else {
            break;
        };
        let osc_start = cursor + rel_start;
        let payload_start = osc_start + PREFIX.len();
        let rest = &combined[payload_start..];
        let mut term_pos = None;
        let mut term_len = 0;
        for idx in 0..rest.len() {
            if rest[idx] == 0x07 {
                term_pos = Some(idx);
                term_len = 1;
                break;
            }
            if rest[idx] == 0x1b && idx + 1 < rest.len() && rest[idx + 1] == b'\\' {
                term_pos = Some(idx);
                term_len = 2;
                break;
            }
        }
        if let Some(end_rel) = term_pos {
            let uri_rest = &rest[..end_rel];
            if let Some(slash_idx) = uri_rest.iter().position(|&b| b == b'/')
                && let Some(decoded) = percent_decode_path(&uri_rest[slash_idx..])
                && let Some(clean) = normalize_cwd(&decoded)
            {
                latest = Some(clean);
            }
            cursor = payload_start + end_rel + term_len;
        } else {
            if combined.len() - osc_start <= MAX_OSC_LEN {
                tail.extend_from_slice(&combined[osc_start..]);
            }
            return latest;
        }
    }

    // Preserve a partial `\x1b]7;file://` prefix split right at the end of `combined`.
    let max_prefix = (PREFIX.len() - 1).min(combined.len());
    for len in (1..=max_prefix).rev() {
        if combined.ends_with(&PREFIX[..len]) {
            tail.extend_from_slice(&combined[combined.len() - len..]);
            break;
        }
    }
    latest
}

#[cfg(any(target_os = "macos", test))]
fn parse_lsof_cwd(out: &str) -> Option<String> {
    let mut saw_cwd_fd = false;
    for line in out.lines() {
        if line == "fcwd" {
            saw_cwd_fd = true;
        } else if saw_cwd_fd && let Some(path) = line.strip_prefix('n') {
            return normalize_cwd(path);
        }
    }
    None
}

#[cfg(target_os = "linux")]
fn query_process_cwd(pid: u32) -> Option<String> {
    let path = std::fs::read_link(format!("/proc/{pid}/cwd")).ok()?;
    path.is_dir()
        .then(|| path.to_string_lossy())
        .and_then(|s| normalize_cwd(&s))
}

#[cfg(target_os = "macos")]
fn query_process_cwd(pid: u32) -> Option<String> {
    use std::process::{Command, Stdio};
    let mut child = Command::new("/usr/sbin/lsof")
        .args(["-a", "-d", "cwd", "-Fn", "-p", &pid.to_string()])
        .stdin(Stdio::null())
        .stdout(Stdio::piped())
        .stderr(Stdio::null())
        .spawn()
        .ok()?;
    let deadline = Instant::now() + Duration::from_millis(400);
    loop {
        match child.try_wait() {
            Ok(Some(status)) => {
                if !status.success() {
                    return None;
                }
                let mut out = String::new();
                child.stdout.take()?.read_to_string(&mut out).ok()?;
                return parse_lsof_cwd(&out);
            }
            Ok(None) if Instant::now() < deadline => {
                std::thread::sleep(Duration::from_millis(8));
            }
            _ => {
                let _ = child.kill();
                let _ = child.wait();
                return None;
            }
        }
    }
}

#[cfg(not(any(target_os = "linux", target_os = "macos")))]
fn query_process_cwd(_pid: u32) -> Option<String> {
    None
}

fn normalize_shell_comm(raw: &str) -> &str {
    raw.trim()
        .rsplit('/')
        .next()
        .unwrap_or("")
        .trim_start_matches('-')
}

fn comm_matches(expected: &str, actual: &str) -> bool {
    fn prefix15(s: &str) -> &str {
        if s.len() <= 15 {
            return s;
        }
        let mut end = 15;
        while end > 0 && !s.is_char_boundary(end) {
            end -= 1;
        }
        &s[..end]
    }
    let e = prefix15(normalize_shell_comm(expected));
    let a = prefix15(normalize_shell_comm(actual));
    !e.is_empty() && e == a
}

#[cfg(any(target_os = "macos", test))]
fn split_ws_once(s: &str) -> Option<(&str, &str)> {
    let s = s.trim_start();
    let idx = s.find(char::is_whitespace)?;
    Some((&s[..idx], s[idx..].trim_start()))
}

#[cfg(any(target_os = "macos", test))]
fn parse_ps_group_solely_shell(
    out: &str,
    shell_pid: u32,
    expected_comm: Option<&str>,
) -> Option<(bool, String)> {
    let mut shell_comm = None;
    let mut has_other_member = false;
    for line in out.lines() {
        let trimmed = line.trim();
        if trimmed.is_empty() {
            continue;
        }
        let (pid_s, rest) = split_ws_once(trimmed)?;
        let (pgid_s, rest) = split_ws_once(rest)?;
        let (state, comm) = split_ws_once(rest)?;
        let Ok(pid) = pid_s.parse::<u32>() else {
            continue;
        };
        let Ok(pgid) = pgid_s.parse::<u32>() else {
            continue;
        };
        if pgid != shell_pid || state.starts_with('Z') {
            continue;
        }
        if pid == shell_pid {
            shell_comm = Some(normalize_shell_comm(comm).to_owned());
        } else {
            has_other_member = true;
        }
    }
    let actual_comm = shell_comm.filter(|c| !c.is_empty())?;
    let same_shell = expected_comm.is_none_or(|exp| comm_matches(exp, &actual_comm));
    Some((same_shell && !has_other_member, actual_comm))
}

#[cfg(target_os = "macos")]
fn inspect_shell_process_group(
    shell_pid: u32,
    expected_comm: Option<&str>,
) -> Option<(bool, String)> {
    use std::process::{Command, Stdio};
    let mut child = Command::new("/bin/ps")
        .args([
            "-g",
            &shell_pid.to_string(),
            "-o",
            "pid=,pgid=,state=,comm=",
        ])
        .stdin(Stdio::null())
        .stdout(Stdio::piped())
        .stderr(Stdio::null())
        .spawn()
        .ok()?;
    let deadline = Instant::now() + Duration::from_millis(300);
    loop {
        match child.try_wait() {
            Ok(Some(status)) => {
                if !status.success() {
                    return None;
                }
                let mut out = String::new();
                child.stdout.take()?.read_to_string(&mut out).ok()?;
                return parse_ps_group_solely_shell(&out, shell_pid, expected_comm);
            }
            Ok(None) if Instant::now() < deadline => {
                std::thread::sleep(Duration::from_millis(6));
            }
            _ => {
                let _ = child.kill();
                let _ = child.wait();
                return None;
            }
        }
    }
}

#[cfg(target_os = "linux")]
fn inspect_shell_process_group(
    shell_pid: u32,
    expected_comm: Option<&str>,
) -> Option<(bool, String)> {
    let raw_comm = std::fs::read_to_string(format!("/proc/{shell_pid}/comm")).ok()?;
    let actual_comm = normalize_shell_comm(&raw_comm).to_owned();
    if actual_comm.is_empty() {
        return None;
    }
    if let Some(exp) = expected_comm
        && !comm_matches(exp, &actual_comm)
    {
        return Some((false, actual_comm));
    }
    let entries = std::fs::read_dir("/proc").ok()?;
    for entry in entries.flatten() {
        let name = entry.file_name();
        let Some(pid) = name.to_str().and_then(|s| s.parse::<u32>().ok()) else {
            continue;
        };
        if pid == shell_pid {
            continue;
        }
        let Ok(stat) = std::fs::read_to_string(format!("/proc/{pid}/stat")) else {
            continue;
        };
        let Some((_, after_comm)) = stat.rsplit_once(") ") else {
            continue;
        };
        let mut fields = after_comm.split_whitespace();
        let Some(state) = fields.next() else {
            continue;
        };
        let _ppid = fields.next();
        let Some(pgrp) = fields.next().and_then(|s| s.parse::<u32>().ok()) else {
            continue;
        };
        if pgrp == shell_pid && !state.starts_with('Z') {
            return Some((false, actual_comm));
        }
    }
    Some((true, actual_comm))
}

#[cfg(not(any(target_os = "linux", target_os = "macos")))]
fn inspect_shell_process_group(
    _shell_pid: u32,
    _expected_comm: Option<&str>,
) -> Option<(bool, String)> {
    None
}

fn confirm_control_idle(control: &Control, expected_comm: Option<&str>) -> Option<bool> {
    if control.exited || control.closing.is_some() {
        return None;
    }
    let shell_pid = control.child.process_id().filter(|p| *p > 1)?;
    let leader = control
        .master
        .process_group_leader()
        .filter(|pgid| *pgid > 1)?;
    if leader != shell_pid as i32 {
        return Some(false);
    }
    let (sole_shell, _) = inspect_shell_process_group(shell_pid, expected_comm)?;
    Some(sole_shell)
}

impl Terminal {
    fn snapshot(&self, live_verify: bool) -> Result<TerminalInfo> {
        let control = self
            .control
            .lock()
            .map_err(|_| anyhow::anyhow!("终端锁异常"))?;
        let mut info = self.info.clone();
        let exited = control.exited
            && self
                .output
                .lock()
                .map_err(|_| anyhow::anyhow!("终端输出锁异常"))?
                .eof;
        info.exited = exited;
        info.exit_code = control.exit_code;
        if let Ok(guard) = self.live_cwd.lock()
            && let Some(cwd) = guard.as_ref()
        {
            info.cwd = Some(cwd.clone());
        }
        let shell_pid = control
            .child
            .process_id()
            .filter(|p| *p > 1)
            .map(|p| p as i32);
        info.foreground_busy = if !exited && control.closing.is_none() {
            match (
                shell_pid,
                control
                    .master
                    .process_group_leader()
                    .filter(|pgid| *pgid > 1),
            ) {
                (Some(pid), Some(pgid)) if pgid != pid => Some(true),
                (Some(pid), Some(_)) => {
                    if live_verify {
                        match inspect_shell_process_group(
                            pid as u32,
                            self.initial_shell_comm.as_deref(),
                        ) {
                            Some((sole_shell, _)) => {
                                self.same_pgrp_busy.store(!sole_shell, Ordering::Relaxed);
                                Some(!sole_shell)
                            }
                            None => None,
                        }
                    } else if self.initial_shell_comm.is_some() {
                        Some(self.same_pgrp_busy.load(Ordering::Relaxed))
                    } else {
                        None
                    }
                }
                _ => None,
            }
        } else {
            None
        };
        Ok(info)
    }
}
impl Drop for Terminal {
    fn drop(&mut self) {
        self.stopped.store(true, Ordering::Relaxed);
        if let Ok(mut control) = self.control.lock() {
            control.stop();
        }
    }
}
impl Terminals {
    pub fn is_open(&self, id: &str) -> bool {
        self.entries
            .get(id)
            .is_some_and(|t| t.control.lock().is_ok_and(|c| !c.exited))
    }
    pub fn has_open_for_project(&self, project_id: &str) -> bool {
        self.entries.values().any(|t| {
            t.info.project_id == project_id && t.control.lock().map_or(true, |c| !c.exited)
        })
    }
    pub fn purge_exited_for_project(&mut self, project_id: &str) -> Vec<String> {
        let ids: Vec<String> = self
            .entries
            .iter()
            .filter(|(_, t)| {
                t.info.project_id == project_id && t.control.lock().is_ok_and(|c| c.exited)
            })
            .map(|(id, _)| id.clone())
            .collect();
        for id in &ids {
            self.entries.remove(id);
        }
        ids
    }
    pub fn is_empty(&self) -> bool {
        self.entries.is_empty()
    }
    pub fn list(&self, project_id: &str) -> Result<Response> {
        let mut terminals = self
            .entries
            .values()
            .filter(|t| t.info.project_id == project_id)
            .map(|t| t.snapshot(true))
            .collect::<Result<Vec<_>>>()?;
        terminals.sort_by(|a, b| a.id.cmp(&b.id));
        Ok(Response::Terminals { terminals })
    }
    pub fn create(
        &mut self,
        project_id: String,
        path: &Path,
        preferred_cwd: Option<&Path>,
        id: String,
        cols: u16,
        rows: u16,
    ) -> Result<Response> {
        let dimensions = size(cols, rows)?;
        uuid::Uuid::parse_str(&id).context("无效的终端 ID")?;
        if let Some(existing) = self.entries.get(&id) {
            if existing.info.project_id != project_id {
                bail!("终端 ID 已属于另一个项目");
            }
            return Ok(Response::Terminal {
                terminal: existing.snapshot(false)?,
            });
        }
        if self.entries.len() >= MAX_TERMINALS {
            bail!("此 Host 最多打开 16 个终端，请先关闭不使用的终端");
        }
        let project_root = path.canonicalize().context("项目目录不存在")?;
        if !project_root.is_dir() {
            bail!("项目路径不是目录");
        }
        let cwd = preferred_cwd
            .and_then(|dir| dir.canonicalize().ok())
            .filter(|dir| dir.is_dir())
            .unwrap_or(project_root);
        let cwd_string = cwd.to_string_lossy().into_owned();
        let pair = native_pty_system().openpty(dimensions)?;
        let mut command = CommandBuilder::new_default_prog();
        command.cwd(cwd);
        command.env("TERM", "xterm-256color");
        command.env("COLORTERM", "truecolor");
        // Duplicates share O_NONBLOCK. Safe descriptor APIs avoid uninterruptible
        // I/O threads when a detached/background job retains the slave PTY.
        let fd = pair.master.as_raw_fd().context("Host 不支持 Unix PTY")?;
        let mut reader = filedescriptor::FileDescriptor::dup(&fd)?;
        reader.set_non_blocking(true)?;
        let mut writer = reader.try_clone()?;
        let child = pair
            .slave
            .spawn_command(command)
            .context("无法启动终端 Shell")?;
        drop(pair.slave);
        let initial_shell_comm = child
            .process_id()
            .filter(|p| *p > 1)
            .and_then(|pid| inspect_shell_process_group(pid, None).map(|(_, comm)| comm))
            .or_else(|| {
                std::env::var("SHELL")
                    .ok()
                    .map(|s| normalize_shell_comm(&s).to_owned())
                    .filter(|s| !s.is_empty())
            });
        let same_pgrp_busy = Arc::new(AtomicBool::new(false));
        let control = Arc::new(Mutex::new(Control {
            master: pair.master,
            child,
            exited: false,
            exit_code: None,
            closing: None,
        }));
        let output = Arc::new(Mutex::new(Output::default()));
        let live_cwd = Arc::new(Mutex::new(Some(cwd_string.clone())));
        let output_seq = Arc::new(AtomicU64::new(0));
        let (input, mut receive) = mpsc::channel::<Input>(8);
        let stopped = Arc::new(AtomicBool::new(false));
        let terminal = Terminal {
            info: TerminalInfo {
                id: id.clone(),
                project_id,
                title: std::env::var("SHELL")
                    .ok()
                    .and_then(|s| {
                        Path::new(&s)
                            .file_name()
                            .map(|n| n.to_string_lossy().into_owned())
                    })
                    .unwrap_or_else(|| "终端".into()),
                exited: false,
                exit_code: None,
                cwd: Some(cwd_string),
                foreground_busy: None,
            },
            initial_shell_comm: initial_shell_comm.clone(),
            same_pgrp_busy: same_pgrp_busy.clone(),
            live_cwd: live_cwd.clone(),
            control: control.clone(),
            output: output.clone(),
            input,
            stopped: stopped.clone(),
        };
        // Bounded queues and one reader/writer per PTY. Blocking PTY I/O never holds
        // the host dispatcher or the control lock, so close can unblock a writer.
        // Keep draining until the child exits. Stopping reads on removal can leave
        // a macOS shell stuck in tty teardown, even after SIGKILL was delivered.
        let read_stopped = Arc::new(AtomicBool::new(false));
        let read_done = read_stopped.clone();
        let reader_cwd = live_cwd.clone();
        let reader_seq = output_seq.clone();
        std::thread::spawn(move || {
            let mut buffer = [0; 8192];
            let mut osc_tail = Vec::new();
            while !read_stopped.load(Ordering::Relaxed) {
                match reader.read(&mut buffer) {
                    Ok(0) => break,
                    Ok(n) => {
                        if let Some(osc_dir) = extract_osc7_cwd(&mut osc_tail, &buffer[..n])
                            && let Ok(mut guard) = reader_cwd.lock()
                        {
                            *guard = Some(osc_dir);
                        }
                        reader_seq.fetch_add(1, Ordering::Release);
                        if let Ok(mut output) = output.lock() {
                            output.append(&buffer[..n]);
                        } else {
                            break;
                        }
                    }
                    Err(e) if e.kind() == std::io::ErrorKind::Interrupted => continue,
                    Err(e) if e.kind() == std::io::ErrorKind::WouldBlock => {
                        std::thread::sleep(Duration::from_millis(10))
                    }
                    Err(_) => break, // Linux PTYs return EIO when the slave closes.
                }
            }
            if let Ok(mut output) = output.lock() {
                output.eof = true;
            }
        });
        let write_stopped = stopped.clone();
        let write_control = control.clone();
        let write_expected_comm = initial_shell_comm.clone();
        std::thread::spawn(move || {
            let mut last_unguarded_line_at: Option<Instant> = None;
            while let Some(input) = receive.blocking_recv() {
                let deadline = Instant::now() + Duration::from_secs(2);
                let result = (|| -> Result<(), WriteError> {
                    if input.only_if_idle {
                        // Allow any just-submitted command line on this PTY to fork/claim foreground first.
                        if let Some(prev_at) = last_unguarded_line_at {
                            let settle_window = Duration::from_millis(150);
                            while prev_at.elapsed() < settle_window {
                                if write_stopped.load(Ordering::Relaxed) {
                                    return Err(WriteError::Fatal("终端已关闭或输入超时".into()));
                                }
                                let idle = write_control.lock().ok().and_then(|c| {
                                    confirm_control_idle(&c, write_expected_comm.as_deref())
                                });
                                if idle != Some(true) {
                                    return Err(WriteError::ForegroundBusy);
                                }
                                std::thread::sleep(Duration::from_millis(15));
                            }
                        }
                        let mut remaining = input.data.as_slice();
                        {
                            let c = write_control
                                .lock()
                                .map_err(|_| WriteError::Fatal("终端锁异常".into()))?;
                            if confirm_control_idle(&c, write_expected_comm.as_deref())
                                != Some(true)
                            {
                                return Err(WriteError::ForegroundBusy);
                            }
                            match writer.write(remaining) {
                                Ok(0) => {
                                    return Err(WriteError::Fatal("终端输入已关闭".into()));
                                }
                                Ok(n) => remaining = &remaining[n..],
                                Err(e)
                                    if e.kind() == std::io::ErrorKind::Interrupted
                                        || e.kind() == std::io::ErrorKind::WouldBlock => {}
                                Err(e) => return Err(WriteError::Fatal(e.to_string())),
                            }
                        }
                        while !remaining.is_empty() {
                            if write_stopped.load(Ordering::Relaxed) || Instant::now() >= deadline {
                                return Err(WriteError::Fatal("终端已关闭或输入超时".into()));
                            }
                            match writer.write(remaining) {
                                Ok(0) => return Err(WriteError::Fatal("终端输入已关闭".into())),
                                Ok(n) => remaining = &remaining[n..],
                                Err(e) if e.kind() == std::io::ErrorKind::Interrupted => (),
                                Err(e) if e.kind() == std::io::ErrorKind::WouldBlock => {
                                    std::thread::sleep(Duration::from_millis(10))
                                }
                                Err(e) => return Err(WriteError::Fatal(e.to_string())),
                            }
                        }
                        return Ok(());
                    }

                    let mut remaining = input.data.as_slice();
                    while !remaining.is_empty() {
                        if write_stopped.load(Ordering::Relaxed) || Instant::now() >= deadline {
                            return Err(WriteError::Fatal("终端已关闭或输入超时".into()));
                        }
                        match writer.write(remaining) {
                            Ok(0) => return Err(WriteError::Fatal("终端输入已关闭".into())),
                            Ok(n) => remaining = &remaining[n..],
                            Err(e) if e.kind() == std::io::ErrorKind::Interrupted => (),
                            Err(e) if e.kind() == std::io::ErrorKind::WouldBlock => {
                                std::thread::sleep(Duration::from_millis(10))
                            }
                            Err(e) => return Err(WriteError::Fatal(e.to_string())),
                        }
                    }
                    if input.data.contains(&b'\n') || input.data.contains(&b'\r') {
                        last_unguarded_line_at = Some(Instant::now());
                    }
                    Ok(())
                })();
                let fatal = matches!(result, Err(WriteError::Fatal(_)));
                let _ = input.reply.send(result);
                if fatal {
                    break;
                }
            }
        });
        let supervisor_cwd = live_cwd;
        let supervisor_seq = output_seq;
        let supervisor_expected_comm = initial_shell_comm;
        let supervisor_same_pgrp_busy = same_pgrp_busy;
        std::thread::spawn(move || {
            let mut last_probed_seq = 0_u64;
            let mut last_probe_at = Instant::now()
                .checked_sub(Duration::from_secs(1))
                .unwrap_or_else(Instant::now);
            let mut was_busy = false;
            let probing = Arc::new(AtomicBool::new(false));
            loop {
                let mut probe_pid = None;
                if let Ok(mut c) = control.lock() {
                    c.advance_close();
                    match c.child.try_wait() {
                        Ok(Some(status)) => {
                            c.exited = true;
                            c.exit_code = Some(status.exit_code());
                            // Allow final bytes to drain, then release any inherited PTY fds.
                            drop(c);
                            std::thread::sleep(Duration::from_millis(100));
                            stopped.store(true, Ordering::Relaxed);
                            read_done.store(true, Ordering::Relaxed);
                            break;
                        }
                        Ok(None) => {
                            if c.closing.is_none()
                                && let Some(pid) = c.child.process_id().filter(|p| *p > 1)
                            {
                                let now_busy = c
                                    .master
                                    .process_group_leader()
                                    .is_some_and(|pgid| pgid > 1 && pgid != pid as i32);
                                let seq = supervisor_seq.load(Ordering::Acquire);
                                let settled_from_busy = was_busy && !now_busy;
                                was_busy = now_busy;
                                if (seq != last_probed_seq || settled_from_busy)
                                    && last_probe_at.elapsed() >= Duration::from_millis(200)
                                    && !probing.swap(true, Ordering::AcqRel)
                                {
                                    last_probed_seq = seq;
                                    last_probe_at = Instant::now();
                                    probe_pid = Some(pid);
                                }
                            }
                        }
                        Err(_) => {
                            c.stop();
                            // The timed close loop cannot continue after a wait error.
                            let _ = c.child.kill();
                            c.exited = true;
                            stopped.store(true, Ordering::Relaxed);
                            read_done.store(true, Ordering::Relaxed);
                            break;
                        }
                    }
                } else {
                    break;
                }
                if let Some(pid) = probe_pid {
                    let target_cwd = supervisor_cwd.clone();
                    let probe_flag = probing.clone();
                    let exp_comm = supervisor_expected_comm.clone();
                    let busy_flag = supervisor_same_pgrp_busy.clone();
                    #[cfg(target_os = "linux")]
                    {
                        if let Some((sole_shell, _)) =
                            inspect_shell_process_group(pid, exp_comm.as_deref())
                        {
                            busy_flag.store(!sole_shell, Ordering::Relaxed);
                        }
                        if let Some(dir) = query_process_cwd(pid)
                            && let Ok(mut guard) = target_cwd.lock()
                        {
                            *guard = Some(dir);
                        }
                        probe_flag.store(false, Ordering::Release);
                    }
                    #[cfg(not(target_os = "linux"))]
                    {
                        std::thread::spawn(move || {
                            if let Some((sole_shell, _)) =
                                inspect_shell_process_group(pid, exp_comm.as_deref())
                            {
                                busy_flag.store(!sole_shell, Ordering::Relaxed);
                            }
                            if let Some(dir) = query_process_cwd(pid)
                                && let Ok(mut guard) = target_cwd.lock()
                            {
                                *guard = Some(dir);
                            }
                            probe_flag.store(false, Ordering::Release);
                        });
                    }
                }
                std::thread::sleep(Duration::from_millis(100));
            }
        });
        let info = terminal.snapshot(false)?;
        self.entries.insert(id, terminal);
        Ok(Response::Terminal { terminal: info })
    }
    fn get(&self, id: &str) -> Result<&Terminal> {
        self.entries
            .get(id)
            .context("终端已关闭或 Host 已重启，请新建终端")
    }
    pub fn read(&self, id: &str, after: f64) -> Result<Response> {
        let terminal = self.get(id)?;
        let info = terminal.snapshot(false)?;
        let output = terminal
            .output
            .lock()
            .map_err(|_| anyhow::anyhow!("终端输出锁异常"))?;
        let (data, next, has_more, truncated) = output.read(after)?;
        Ok(Response::TerminalOutput {
            terminal: info,
            data,
            next,
            has_more,
            truncated,
        })
    }
    pub fn resize(&self, id: &str, cols: u16, rows: u16) -> Result<Response> {
        let size = size(cols, rows)?;
        let control = self
            .get(id)?
            .control
            .lock()
            .map_err(|_| anyhow::anyhow!("终端锁异常"))?;
        if control.exited {
            bail!("终端已退出");
        }
        control.master.resize(size)?;
        Ok(Response::Ok)
    }
    pub fn close(&mut self, id: &str) -> Response {
        self.entries.remove(id);
        Response::Ok
    }
    pub fn close_all(&mut self) {
        self.entries.clear();
    }
}
pub async fn write(
    terminals: &SharedTerminals,
    id: &str,
    data: Vec<u8>,
    only_if_idle: bool,
) -> Result<Response> {
    if data.is_empty() || data.len() > INPUT_LIMIT {
        bail!("终端输入必须为 1–16384 字节");
    }
    let (sender, control) = {
        let terminals = terminals
            .lock()
            .map_err(|_| anyhow::anyhow!("终端锁异常"))?;
        let t = terminals.get(id)?;
        let c = t
            .control
            .lock()
            .map_err(|_| anyhow::anyhow!("终端锁异常"))?;
        if c.exited || c.closing.is_some() {
            bail!("终端已退出");
        }
        drop(c);
        (t.input.clone(), t.control.clone())
    };
    let (reply, receive) = oneshot::channel();
    sender
        .try_send(Input {
            data,
            only_if_idle,
            reply,
        })
        .map_err(|_| anyhow::anyhow!("终端输入队列已满或已关闭；输入未发送"))?;
    match tokio::time::timeout(Duration::from_secs(2), receive).await {
        Ok(Ok(Ok(()))) => Ok(Response::Ok),
        Ok(Ok(Err(WriteError::ForegroundBusy))) => {
            bail!("TERMINAL_FOREGROUND_BUSY: 终端当前正在运行前台程序")
        }
        Ok(Ok(Err(WriteError::Fatal(reason)))) => {
            if let Ok(mut c) = control.lock() {
                c.stop();
            }
            bail!("终端输入失败或超时，已停止终端；输入可能部分送达，请勿自动重试：{reason}");
        }
        result => {
            if let Ok(mut c) = control.lock() {
                c.stop();
            }
            bail!("终端输入失败或超时，已停止终端；输入可能部分送达，请勿自动重试：{result:?}");
        }
    }
}
#[cfg(test)]
mod tests {
    use super::*;
    #[test]
    fn ring_is_bounded_and_cursors_reveal_loss_without_splitting_text() {
        let mut output = Output::default();
        output.append(&vec![b'x'; OUTPUT_LIMIT + 7]);
        assert_eq!(output.bytes.len(), OUTPUT_LIMIT);
        let (data, next, more, lost) = output.read(0.0).unwrap();
        assert_eq!(data.len(), READ_LIMIT);
        assert_eq!(next, (7 + READ_LIMIT) as f64);
        assert!(more && lost);
        assert!(output.read(-1.0).is_err());
        assert!(output.read(f64::NAN).is_err());
        assert!(output.read(0.5).is_err());
        assert!(output.read((OUTPUT_LIMIT + 8) as f64).is_err());
        assert!(size(0, 24).is_err());
        assert!(size(80, 301).is_err());
    }

    #[test]
    fn osc7_and_lsof_parsers_handle_split_sequences_and_percent_encoded_paths() {
        let mut tail = Vec::new();
        assert_eq!(
            extract_osc7_cwd(&mut tail, b"hello \x1b]7;file://devbox.local/data00/my%20"),
            None
        );
        assert!(!tail.is_empty());
        assert_eq!(
            extract_osc7_cwd(&mut tail, b"proj/sub/\x07prompt$ "),
            Some("/data00/my proj/sub".to_owned())
        );
        assert!(tail.is_empty());
        assert_eq!(
            extract_osc7_cwd(&mut tail, b"\x1b]7;file:///tmp/logs\x1b\\"),
            Some("/tmp/logs".to_owned())
        );
        assert_eq!(
            parse_lsof_cwd("p1234\nfcwd\nn/Users/demo/project/\n"),
            Some("/Users/demo/project".to_owned())
        );
    }

    #[test]
    fn ps_group_parser_detects_exec_replacements_and_same_pgrp_children_while_ignoring_zombies() {
        assert_eq!(
            parse_ps_group_solely_shell("  1200  1200 Ss+  -zsh\n", 1200, Some("zsh")),
            Some((true, "zsh".to_owned()))
        );
        // `exec vim` replaces the shell process while keeping the same PID and PGID.
        assert_eq!(
            parse_ps_group_solely_shell("  1200  1200 S+   /usr/bin/vim\n", 1200, Some("zsh")),
            Some((false, "vim".to_owned()))
        );
        // Non-job-control subshell/child sharing `pgid == shell_pid` marks the group busy.
        assert_eq!(
            parse_ps_group_solely_shell(
                "  1200  1200 Ss   /bin/sh\n  1209  1200 S+   cat\n",
                1200,
                Some("sh")
            ),
            Some((false, "sh".to_owned()))
        );
        // Unreaped zombie child in the same process group does not block idle confirmation.
        assert_eq!(
            parse_ps_group_solely_shell(
                "  1200  1200 Ss+  /bin/zsh\n  1215  1200 Z+   (git)\n",
                1200,
                Some("zsh")
            ),
            Some((true, "zsh".to_owned()))
        );
    }
}
