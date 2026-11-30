//! Read-only Codex skill lookup matching Codex CLI's scope ordering and `[[skills.config]]` rules.
use anyhow::{Result, bail};
use latte_work_protocol::{AgentEnvironment, SkillInfo};
use std::{
    collections::{HashSet, VecDeque},
    io::Read,
    path::{Path, PathBuf},
};

const CONFIG_FILE_LIMIT: u64 = 256 * 1024;
const DIR_SCAN_CEILING: usize = 4096;
const DIR_ENTRY_LIMIT: usize = 512;
const WALK_DIR_LIMIT: usize = 2048;
const WALK_DEPTH_LIMIT: usize = 6;

#[derive(Debug, Clone)]
pub(super) struct SkillConfigRule {
    path: Option<PathBuf>,
    name: Option<String>,
    enabled: bool,
}

impl SkillConfigRule {
    fn matches(&self, skill_md: &Path, info_name: &str) -> bool {
        match (&self.path, &self.name) {
            (Some(rule_path), Some(rule_name)) => rule_path == skill_md && rule_name == info_name,
            (Some(rule_path), None) => rule_path == skill_md,
            (None, Some(rule_name)) => rule_name == info_name,
            (None, None) => false,
        }
    }
}

fn is_skill_enabled(rules: &[SkillConfigRule], skill_md: &Path, info_name: &str) -> bool {
    let mut enabled = true;
    for rule in rules {
        if rule.matches(skill_md, info_name) {
            enabled = rule.enabled;
        }
    }
    enabled
}

pub(super) fn is_valid_lookup_name(name: &str) -> bool {
    !name.is_empty()
        && name.len() <= 256
        && !name.starts_with('.')
        && !name
            .chars()
            .any(|c| c.is_whitespace() || c.is_control() || matches!(c, '/' | '\\'))
}

fn is_valid_command_name(name: &str) -> bool {
    !name.is_empty()
        && name.len() <= 256
        && name != "."
        && name != ".."
        && !name
            .chars()
            .any(|c| c.is_whitespace() || c.is_control() || matches!(c, '/' | '\\'))
}

fn effective_command_name<'a>(
    raw_name: &'a super::claude_skills::FrontmatterField,
    canonical_slug: &'a str,
) -> Option<&'a str> {
    match raw_name {
        super::claude_skills::FrontmatterField::Invalid => None,
        super::claude_skills::FrontmatterField::MissingOrNull => {
            is_valid_command_name(canonical_slug).then_some(canonical_slug)
        }
        super::claude_skills::FrontmatterField::Scalar(name) => {
            if name.is_empty() {
                is_valid_command_name(canonical_slug).then_some(canonical_slug)
            } else {
                is_valid_command_name(name).then_some(name.as_str())
            }
        }
    }
}

#[derive(Clone, Copy, Debug, PartialEq, Eq)]
pub(crate) struct FileStamp {
    len: u64,
    modified: Option<std::time::SystemTime>,
    #[cfg(unix)]
    dev: u64,
    #[cfg(unix)]
    ino: u64,
}

impl FileStamp {
    fn capture(path: &Path) -> Option<Self> {
        let meta = std::fs::metadata(path).ok()?;
        if !meta.is_file() {
            return None;
        }
        #[cfg(unix)]
        use std::os::unix::fs::MetadataExt;
        Some(Self {
            len: meta.len(),
            modified: meta.modified().ok(),
            #[cfg(unix)]
            dev: meta.dev(),
            #[cfg(unix)]
            ino: meta.ino(),
        })
    }
}

#[derive(Clone, PartialEq, Eq)]
struct CommandSkillScope {
    agent: String,
    project_path: PathBuf,
    environment: AgentEnvironment,
}

struct CachedSkillCatalog {
    scope: CommandSkillScope,
    git_head: Option<Vec<u8>>,
    paths: std::collections::HashMap<String, (PathBuf, Option<FileStamp>)>,
}

#[derive(Default)]
pub struct CommandSkillCache {
    entries: VecDeque<CachedSkillCatalog>,
}

impl CommandSkillCache {
    const CAPACITY: usize = 64;

    pub(crate) fn record_blocking(
        cache: &std::sync::Mutex<Self>,
        agent: &str,
        project_path: &Path,
        environment: &AgentEnvironment,
        raw_paths: std::collections::HashMap<String, String>,
    ) {
        let normalized = project_path
            .canonicalize()
            .unwrap_or_else(|_| project_path.to_path_buf());
        let git_head = git_head_snapshot(&normalized);
        let paths = raw_paths
            .into_iter()
            .map(|(name, raw_path)| {
                let pb = PathBuf::from(raw_path);
                let stamp = FileStamp::capture(&pb);
                (name, (pb, stamp))
            })
            .collect();
        let scope = CommandSkillScope {
            agent: agent.to_owned(),
            project_path: normalized,
            environment: environment.clone(),
        };
        if let Ok(mut guard) = cache.lock() {
            guard.entries.retain(|entry| entry.scope != scope);
            if guard.entries.len() >= Self::CAPACITY {
                guard.entries.pop_front();
            }
            guard.entries.push_back(CachedSkillCatalog {
                scope,
                git_head,
                paths,
            });
        }
    }

    pub(crate) fn lookup_blocking(
        cache: &std::sync::Mutex<Self>,
        agent: &str,
        project_path: &Path,
        environment: &AgentEnvironment,
        name: &str,
    ) -> Option<(PathBuf, Option<FileStamp>)> {
        let normalized = project_path
            .canonicalize()
            .unwrap_or_else(|_| project_path.to_path_buf());
        let current_head = git_head_snapshot(&normalized);
        let mut guard = cache.lock().ok()?;
        let idx = guard.entries.iter().rposition(|entry| {
            entry.scope.agent == agent
                && entry.scope.project_path == normalized
                && &entry.scope.environment == environment
        })?;
        if guard.entries[idx].git_head != current_head {
            guard.entries.remove(idx);
            return None;
        }
        guard.entries[idx].paths.get(name).cloned()
    }

    pub fn clear(&mut self) {
        self.entries.clear();
    }
}

fn read_bounded_bytes(path: &Path, limit: usize) -> Option<Vec<u8>> {
    let file = std::fs::File::open(path).ok()?;
    let meta = file.metadata().ok()?;
    if !meta.is_file() || meta.len() > limit as u64 {
        return None;
    }
    let mut buf = Vec::new();
    file.take(limit as u64 + 1).read_to_end(&mut buf).ok()?;
    (buf.len() <= limit).then_some(buf)
}

fn git_head_snapshot(project: &Path) -> Option<Vec<u8>> {
    let mut dot_git_pair = None;
    for ancestor in project.ancestors().take(32) {
        let candidate = ancestor.join(".git");
        if candidate.exists() {
            dot_git_pair = Some((ancestor, candidate));
            break;
        }
    }
    let (repo_root, dot_git) = dot_git_pair?;
    let git_dir = if dot_git.is_dir() {
        dot_git
    } else {
        let raw = String::from_utf8(read_bounded_bytes(&dot_git, 4096)?).ok()?;
        let rel = raw.trim().strip_prefix("gitdir:")?.trim();
        let p = Path::new(rel);
        if p.is_absolute() {
            p.to_path_buf()
        } else {
            repo_root.join(p)
        }
    };
    let head_bytes = read_bounded_bytes(&git_dir.join("HEAD"), 4096)?;
    let mut snapshot = head_bytes.clone();
    snapshot.push(b'\n');
    if let Ok(head_str) = std::str::from_utf8(&head_bytes)
        && let Some(ref_rel) = head_str.trim().strip_prefix("ref:").map(str::trim)
        && !ref_rel.starts_with('/')
        && !ref_rel
            .split('/')
            .any(|seg| seg.is_empty() || seg == "." || seg == "..")
    {
        let common_dir = read_bounded_bytes(&git_dir.join("commondir"), 4096)
            .and_then(|b| String::from_utf8(b).ok())
            .map(|s| {
                let trimmed = s.trim();
                let p = Path::new(trimmed);
                if p.is_absolute() {
                    p.to_path_buf()
                } else {
                    git_dir.join(p)
                }
            })
            .unwrap_or_else(|| git_dir.clone());
        if let Some(oid) = read_bounded_bytes(&git_dir.join(ref_rel), 256)
            .or_else(|| read_bounded_bytes(&common_dir.join(ref_rel), 256))
        {
            snapshot.extend_from_slice(&oid);
        } else if let Ok(meta) = std::fs::metadata(common_dir.join("packed-refs")) {
            snapshot.extend_from_slice(&meta.len().to_le_bytes());
            if let Ok(modified) = meta.modified()
                && let Ok(dur) = modified.duration_since(std::time::UNIX_EPOCH)
            {
                snapshot.extend_from_slice(&dur.as_nanos().to_le_bytes());
            }
        }
    }
    Some(snapshot)
}

pub(super) fn inspect_verified_native_path(
    agent: &str,
    environment: &AgentEnvironment,
    skill_md: &Path,
    requested: &str,
    expected_stamp: Option<FileStamp>,
) -> Option<SkillInfo> {
    if !is_valid_lookup_name(requested)
        || !skill_md.is_absolute()
        || skill_md.file_name().and_then(|s| s.to_str()) != Some("SKILL.md")
        || !is_native_path_enabled(agent, environment, skill_md, requested)
    {
        return None;
    }
    let dir = skill_md.parent()?;
    let canon_dir = dir.canonicalize().ok()?;
    let canon_slug = canon_dir.file_name()?.to_str()?;
    let (info, raw_name) = super::claude_skills::inspect_with_raw_name(&canon_dir, requested)
        .ok()
        .flatten()?;
    let still_matches = match &raw_name {
        super::claude_skills::FrontmatterField::Scalar(_)
        | super::claude_skills::FrontmatterField::MissingOrNull => {
            effective_command_name(&raw_name, canon_slug) == Some(requested)
        }
        super::claude_skills::FrontmatterField::Invalid => {
            expected_stamp.is_some() && FileStamp::capture(skill_md) == expected_stamp
        }
    };
    still_matches.then_some(info)
}

pub(super) fn is_native_path_enabled(
    agent: &str,
    environment: &AgentEnvironment,
    skill_md: &Path,
    command_name: &str,
) -> bool {
    let Ok(canon_md) = skill_md.canonicalize() else {
        return false;
    };
    let home = crate::agent_environment::configured_variable("HOME", environment)
        .filter(|v| !v.is_empty())
        .map(PathBuf::from);
    let codex_home = crate::agent_environment::configured_variable("CODEX_HOME", environment)
        .filter(|v| !v.is_empty())
        .map(PathBuf::from)
        .or_else(|| {
            if agent == "codex" {
                home.as_ref().map(|h| h.join(".codex"))
            } else {
                None
            }
        });
    let mut config_files = Vec::new();
    if agent == "codex" {
        config_files.push(PathBuf::from("/etc/codex/config.toml"));
    }
    if let Some(codex_home) = &codex_home {
        config_files.push(codex_home.join("config.toml"));
    }
    if agent == "traex" {
        if let Some(traex_home) =
            crate::agent_environment::configured_variable("TRAEX_HOME", environment)
                .filter(|v| !v.is_empty())
                .map(PathBuf::from)
        {
            config_files.push(traex_home.join("config.toml"));
        } else if let Some(home) = &home {
            config_files.extend([".trae/config.toml", ".traex/config.toml"].map(|r| home.join(r)));
        }
    }
    let rules = load_config_rules(&config_files, home.as_deref());
    is_skill_enabled(&rules, &canon_md, command_name)
}

fn inspect_candidate(
    dir_path: &Path,
    requested: &str,
    seen_skill_md: &mut HashSet<PathBuf>,
) -> Result<Option<Candidate>> {
    let canon_dir = match dir_path.canonicalize() {
        Ok(path) => path,
        Err(e) if e.kind() == std::io::ErrorKind::NotFound => return Ok(None),
        Err(e) => return Err(e.into()),
    };
    let Some(canon_slug) = canon_dir.file_name().and_then(|s| s.to_str()) else {
        return Ok(None);
    };
    let Some((info, raw_name)) =
        super::claude_skills::inspect_with_raw_name(&canon_dir, canon_slug)?
    else {
        return Ok(None);
    };
    let Some(command_name) = effective_command_name(&raw_name, canon_slug) else {
        return Ok(None);
    };
    if command_name != requested {
        return Ok(None);
    }
    let Ok(skill_md) = canon_dir.join("SKILL.md").canonicalize() else {
        return Ok(None);
    };
    if !seen_skill_md.insert(skill_md.clone()) {
        return Ok(None);
    }
    Ok(Some(Candidate {
        skill_md,
        command_name: command_name.to_owned(),
        info,
    }))
}

#[derive(Debug)]
struct Candidate {
    skill_md: PathBuf,
    command_name: String,
    info: SkillInfo,
}

pub(crate) fn find(
    project: &Path,
    name: &str,
    environment: &AgentEnvironment,
) -> Result<Option<SkillInfo>> {
    if !is_valid_lookup_name(name) {
        bail!("Skill 名称无效");
    }
    let home = crate::agent_environment::configured_variable("HOME", environment)
        .filter(|v| !v.is_empty())
        .map(PathBuf::from);
    let codex_home = crate::agent_environment::configured_variable("CODEX_HOME", environment)
        .filter(|v| !v.is_empty())
        .map(PathBuf::from)
        .or_else(|| home.as_ref().map(|h| h.join(".codex")));

    let mut config_files = vec![PathBuf::from("/etc/codex/config.toml")];
    if let Some(codex_home) = &codex_home {
        config_files.push(codex_home.join("config.toml"));
    }
    let rules = load_config_rules(&config_files, home.as_deref());

    let mut repo_roots = Vec::new();
    for parent in project.ancestors().take(32) {
        repo_roots.push((parent.join(".agents/skills"), false));
        repo_roots.push((parent.join(".codex/skills"), false));
        if parent.join(".git").exists() {
            break;
        }
    }

    let mut user_roots = Vec::new();
    if let Some(codex_home) = &codex_home {
        user_roots.push((codex_home.join("skills"), true));
    }
    if let Some(home) = &home {
        user_roots.push((home.join(".agents/skills"), false));
    }

    let mut system_roots = Vec::new();
    if let Some(codex_home) = &codex_home {
        system_roots.push((codex_home.join("skills/.system"), false));
    }

    for scope_roots in [&repo_roots, &user_roots, &system_roots] {
        if let Some(info) = find_enabled_in_roots(scope_roots, name, &rules)? {
            return Ok(Some(info));
        }
    }
    Ok(None)
}

pub(super) fn find_enabled_in_roots(
    scope_roots: &[(PathBuf, bool)],
    name: &str,
    rules: &[SkillConfigRule],
) -> Result<Option<SkillInfo>> {
    let mut candidates = collect_scope_candidates(scope_roots, name)?;
    candidates.sort_by(|a, b| a.skill_md.cmp(&b.skill_md));
    for candidate in candidates {
        if is_skill_enabled(rules, &candidate.skill_md, &candidate.command_name) {
            return Ok(Some(candidate.info));
        }
    }
    Ok(None)
}

pub(super) fn load_config_rules(
    config_files: &[PathBuf],
    home: Option<&Path>,
) -> Vec<SkillConfigRule> {
    let mut rules = Vec::new();
    for path in config_files {
        let Ok(canonical) = path.canonicalize() else {
            continue;
        };
        let Ok(file) = std::fs::File::open(&canonical) else {
            continue;
        };
        let Ok(meta) = file.metadata() else {
            continue;
        };
        if !meta.is_file() || meta.len() > CONFIG_FILE_LIMIT {
            continue;
        }
        let mut bytes = Vec::new();
        if file
            .take(CONFIG_FILE_LIMIT + 1)
            .read_to_end(&mut bytes)
            .is_err()
            || bytes.len() as u64 > CONFIG_FILE_LIMIT
        {
            continue;
        }
        let Ok(text) = String::from_utf8(bytes) else {
            continue;
        };
        rules.extend(parse_skills_config_toml(&text, home));
    }
    rules
}

fn collect_scope_candidates(roots: &[(PathBuf, bool)], requested: &str) -> Result<Vec<Candidate>> {
    let mut seen_skill_md = HashSet::new();
    let mut out = Vec::new();

    for (root, skip_system) in roots {
        if !(*skip_system && requested == ".system")
            && let Some(candidate) =
                inspect_candidate(&root.join(requested), requested, &mut seen_skill_md)?
        {
            out.push(candidate);
        }

        let mut visited_dirs = HashSet::new();
        if let Ok(canon_root) = root.canonicalize() {
            visited_dirs.insert(canon_root);
        }
        let mut queue = VecDeque::from([(root.clone(), 0_usize)]);
        let mut walked = 0_usize;
        while let Some((dir, depth)) = queue.pop_front() {
            if walked >= WALK_DIR_LIMIT {
                break;
            }
            walked += 1;
            let Ok(listing) = std::fs::read_dir(&dir) else {
                continue;
            };
            let mut entries: Vec<_> = listing
                .take(DIR_SCAN_CEILING)
                .filter_map(Result::ok)
                .collect();
            entries.sort_by_key(std::fs::DirEntry::file_name);
            entries.truncate(DIR_ENTRY_LIMIT);
            for entry in entries {
                let Some(entry_name) = entry.file_name().to_str().map(str::to_owned) else {
                    continue;
                };
                if entry_name.starts_with('.')
                    || matches!(entry_name.as_str(), "node_modules" | "target")
                {
                    continue;
                }
                let entry_path = entry.path();
                if let Ok(Some(candidate)) =
                    inspect_candidate(&entry_path, requested, &mut seen_skill_md)
                {
                    out.push(candidate);
                }
                if depth + 1 < WALK_DEPTH_LIMIT
                    && std::fs::metadata(&entry_path).is_ok_and(|meta| meta.is_dir())
                    && let Ok(canon_dir) = entry_path.canonicalize()
                    && visited_dirs.insert(canon_dir)
                {
                    queue.push_back((entry_path, depth + 1));
                }
            }
        }
    }
    Ok(out)
}

fn normalize_rule_path(raw: &str, home: Option<&Path>) -> Option<PathBuf> {
    if raw.is_empty() {
        return None;
    }
    let expanded = if raw == "~" {
        home.map(Path::to_path_buf)
            .unwrap_or_else(|| PathBuf::from(raw))
    } else if let Some(rest) = raw.strip_prefix("~/") {
        home.map(|h| h.join(rest))
            .unwrap_or_else(|| PathBuf::from(raw))
    } else {
        PathBuf::from(raw)
    };
    Some(std::fs::canonicalize(&expanded).unwrap_or(expanded))
}

#[derive(Default)]
struct RawRule {
    path: Option<String>,
    name: Option<String>,
    enabled: Option<bool>,
}

impl RawRule {
    fn finish(self, home: Option<&Path>) -> Option<SkillConfigRule> {
        let enabled = self.enabled?;
        let path = self
            .path
            .as_deref()
            .and_then(|p| normalize_rule_path(p, home));
        let name = self.name.filter(|n| !n.is_empty());
        if path.is_none() && name.is_none() {
            return None;
        }
        Some(SkillConfigRule {
            path,
            name,
            enabled,
        })
    }
}

#[derive(Debug, Clone, PartialEq, Eq)]
enum Token {
    LBracket,
    RBracket,
    LBrace,
    RBrace,
    Equals,
    Comma,
    Dot,
    Newline,
    Str(String),
    Bare(String),
}

enum TomlVal {
    Str(String),
    Bool(bool),
    Array(Vec<TomlVal>),
    Table(Vec<(Vec<String>, TomlVal)>),
    Other,
}

fn tokenize_toml(input: &str) -> Vec<Token> {
    let chars: Vec<char> = input.trim_start_matches('\u{feff}').chars().collect();
    let mut i = 0;
    let mut tokens = Vec::new();
    while i < chars.len() {
        match chars[i] {
            ' ' | '\t' | '\r' => i += 1,
            '\n' => {
                tokens.push(Token::Newline);
                i += 1;
            }
            '#' => {
                while i < chars.len() && chars[i] != '\n' {
                    i += 1;
                }
            }
            '[' => {
                tokens.push(Token::LBracket);
                i += 1;
            }
            ']' => {
                tokens.push(Token::RBracket);
                i += 1;
            }
            '{' => {
                tokens.push(Token::LBrace);
                i += 1;
            }
            '}' => {
                tokens.push(Token::RBrace);
                i += 1;
            }
            '=' => {
                tokens.push(Token::Equals);
                i += 1;
            }
            ',' => {
                tokens.push(Token::Comma);
                i += 1;
            }
            '.' => {
                tokens.push(Token::Dot);
                i += 1;
            }
            '"' => {
                if i + 2 < chars.len() && chars[i + 1] == '"' && chars[i + 2] == '"' {
                    i += 3;
                    if i < chars.len() && chars[i] == '\r' {
                        i += 1;
                    }
                    if i < chars.len() && chars[i] == '\n' {
                        i += 1;
                    }
                    let mut s = String::new();
                    while i < chars.len() {
                        if i + 2 < chars.len()
                            && chars[i] == '"'
                            && chars[i + 1] == '"'
                            && chars[i + 2] == '"'
                        {
                            i += 3;
                            break;
                        }
                        if chars[i] == '\\' {
                            i += 1;
                            if let Some(ch) = consume_basic_escape(&chars, &mut i, true) {
                                s.push(ch);
                            }
                        } else {
                            s.push(chars[i]);
                            i += 1;
                        }
                    }
                    tokens.push(Token::Str(s));
                } else {
                    i += 1;
                    let mut s = String::new();
                    while i < chars.len() && chars[i] != '"' && chars[i] != '\n' {
                        if chars[i] == '\\' {
                            i += 1;
                            if let Some(ch) = consume_basic_escape(&chars, &mut i, false) {
                                s.push(ch);
                            }
                        } else {
                            s.push(chars[i]);
                            i += 1;
                        }
                    }
                    if i < chars.len() && chars[i] == '"' {
                        i += 1;
                    }
                    tokens.push(Token::Str(s));
                }
            }
            '\'' => {
                if i + 2 < chars.len() && chars[i + 1] == '\'' && chars[i + 2] == '\'' {
                    i += 3;
                    if i < chars.len() && chars[i] == '\r' {
                        i += 1;
                    }
                    if i < chars.len() && chars[i] == '\n' {
                        i += 1;
                    }
                    let mut s = String::new();
                    while i < chars.len() {
                        if i + 2 < chars.len()
                            && chars[i] == '\''
                            && chars[i + 1] == '\''
                            && chars[i + 2] == '\''
                        {
                            i += 3;
                            break;
                        }
                        s.push(chars[i]);
                        i += 1;
                    }
                    tokens.push(Token::Str(s));
                } else {
                    i += 1;
                    let mut s = String::new();
                    while i < chars.len() && chars[i] != '\'' && chars[i] != '\n' {
                        s.push(chars[i]);
                        i += 1;
                    }
                    if i < chars.len() && chars[i] == '\'' {
                        i += 1;
                    }
                    tokens.push(Token::Str(s));
                }
            }
            _ => {
                let start = i;
                while i < chars.len()
                    && !matches!(
                        chars[i],
                        ' ' | '\t'
                            | '\r'
                            | '\n'
                            | '#'
                            | '['
                            | ']'
                            | '{'
                            | '}'
                            | '='
                            | ','
                            | '.'
                            | '"'
                            | '\''
                    )
                {
                    i += 1;
                }
                let bare: String = chars[start..i].iter().collect();
                tokens.push(Token::Bare(bare));
            }
        }
    }
    tokens
}

fn consume_basic_escape(chars: &[char], i: &mut usize, multiline: bool) -> Option<char> {
    if *i >= chars.len() {
        return None;
    }
    let ch = chars[*i];
    *i += 1;
    match ch {
        '"' => Some('"'),
        '\\' => Some('\\'),
        'b' => Some('\u{0008}'),
        'f' => Some('\u{000C}'),
        'n' => Some('\n'),
        'r' => Some('\r'),
        't' => Some('\t'),
        'u' => consume_hex_unicode(chars, i, 4),
        'U' => consume_hex_unicode(chars, i, 8),
        ' ' | '\t' | '\r' | '\n' if multiline => {
            while *i < chars.len() && matches!(chars[*i], ' ' | '\t' | '\r' | '\n') {
                *i += 1;
            }
            None
        }
        other => Some(other),
    }
}

fn consume_hex_unicode(chars: &[char], i: &mut usize, digits: usize) -> Option<char> {
    if *i + digits > chars.len() {
        return None;
    }
    let hex: String = chars[*i..*i + digits].iter().collect();
    *i += digits;
    u32::from_str_radix(&hex, 16).ok().and_then(char::from_u32)
}

fn parse_key_segments(tokens: &[Token], pos: &mut usize) -> Option<Vec<String>> {
    let mut segs = Vec::new();
    loop {
        match tokens.get(*pos) {
            Some(Token::Bare(s) | Token::Str(s)) => {
                segs.push(s.clone());
                *pos += 1;
            }
            _ => return None,
        }
        if tokens.get(*pos) == Some(&Token::Dot) {
            *pos += 1;
        } else {
            break;
        }
    }
    Some(segs)
}

fn skip_newlines(tokens: &[Token], pos: &mut usize) {
    while tokens.get(*pos) == Some(&Token::Newline) {
        *pos += 1;
    }
}

fn parse_value(tokens: &[Token], pos: &mut usize, depth: usize) -> TomlVal {
    if depth > 16 {
        return TomlVal::Other;
    }
    match tokens.get(*pos) {
        Some(Token::Str(s)) => {
            let v = s.clone();
            *pos += 1;
            TomlVal::Str(v)
        }
        Some(Token::Bare(b)) if b == "true" || b == "false" => {
            let v = b == "true";
            *pos += 1;
            TomlVal::Bool(v)
        }
        Some(Token::LBracket) => {
            *pos += 1;
            let mut items = Vec::new();
            loop {
                skip_newlines(tokens, pos);
                if *pos >= tokens.len() || tokens[*pos] == Token::RBracket {
                    if tokens.get(*pos) == Some(&Token::RBracket) {
                        *pos += 1;
                    }
                    break;
                }
                items.push(parse_value(tokens, pos, depth + 1));
                skip_newlines(tokens, pos);
                if tokens.get(*pos) == Some(&Token::Comma) {
                    *pos += 1;
                } else {
                    skip_newlines(tokens, pos);
                    if tokens.get(*pos) == Some(&Token::RBracket) {
                        *pos += 1;
                    }
                    break;
                }
            }
            TomlVal::Array(items)
        }
        Some(Token::LBrace) => {
            *pos += 1;
            let mut entries = Vec::new();
            loop {
                skip_newlines(tokens, pos);
                if *pos >= tokens.len() || tokens[*pos] == Token::RBrace {
                    if tokens.get(*pos) == Some(&Token::RBrace) {
                        *pos += 1;
                    }
                    break;
                }
                let Some(key) = parse_key_segments(tokens, pos) else {
                    while *pos < tokens.len() && tokens[*pos] != Token::RBrace {
                        *pos += 1;
                    }
                    if tokens.get(*pos) == Some(&Token::RBrace) {
                        *pos += 1;
                    }
                    break;
                };
                if tokens.get(*pos) == Some(&Token::Equals) {
                    *pos += 1;
                    let val = parse_value(tokens, pos, depth + 1);
                    entries.push((key, val));
                }
                skip_newlines(tokens, pos);
                if tokens.get(*pos) == Some(&Token::Comma) {
                    *pos += 1;
                } else {
                    skip_newlines(tokens, pos);
                    if tokens.get(*pos) == Some(&Token::RBrace) {
                        *pos += 1;
                    }
                    break;
                }
            }
            TomlVal::Table(entries)
        }
        Some(_) => {
            while *pos < tokens.len()
                && !matches!(
                    tokens[*pos],
                    Token::Newline | Token::Comma | Token::RBracket | Token::RBrace
                )
            {
                *pos += 1;
            }
            TomlVal::Other
        }
        None => TomlVal::Other,
    }
}

fn extract_inline_rules(val: TomlVal, home: Option<&Path>, rules: &mut Vec<SkillConfigRule>) {
    let TomlVal::Array(items) = val else {
        return;
    };
    for item in items {
        let TomlVal::Table(entries) = item else {
            continue;
        };
        let mut raw = RawRule::default();
        for (key, v) in entries {
            match (key.as_slice(), v) {
                ([k], TomlVal::Str(s)) if k == "path" => raw.path = Some(s),
                ([k], TomlVal::Str(s)) if k == "name" => raw.name = Some(s),
                ([k], TomlVal::Bool(b)) if k == "enabled" => raw.enabled = Some(b),
                _ => {}
            }
        }
        if let Some(rule) = raw.finish(home) {
            rules.push(rule);
        }
    }
}

pub(super) fn parse_skills_config_toml(input: &str, home: Option<&Path>) -> Vec<SkillConfigRule> {
    let tokens = tokenize_toml(input);
    let mut pos = 0;
    let mut current_table: Vec<String> = Vec::new();
    let mut active_rule: Option<RawRule> = None;
    let mut rules = Vec::new();

    while pos < tokens.len() {
        skip_newlines(&tokens, &mut pos);
        if pos >= tokens.len() {
            break;
        }
        if tokens[pos] == Token::LBracket {
            let is_array = tokens.get(pos + 1) == Some(&Token::LBracket);
            pos += if is_array { 2 } else { 1 };
            let header = parse_key_segments(&tokens, &mut pos);
            if is_array {
                if tokens.get(pos) == Some(&Token::RBracket) {
                    pos += 1;
                }
                if tokens.get(pos) == Some(&Token::RBracket) {
                    pos += 1;
                }
            } else if tokens.get(pos) == Some(&Token::RBracket) {
                pos += 1;
            }
            if let Some(segs) = header {
                let is_subtable_of_active = active_rule.is_some()
                    && segs.len() > 2
                    && segs[0] == "skills"
                    && segs[1] == "config";
                if !is_subtable_of_active
                    && let Some(prev) = active_rule.take()
                    && let Some(rule) = prev.finish(home)
                {
                    rules.push(rule);
                }
                if is_array && segs.as_slice() == ["skills", "config"] {
                    active_rule = Some(RawRule::default());
                }
                current_table = segs;
            }
            while pos < tokens.len() && tokens[pos] != Token::Newline {
                pos += 1;
            }
            continue;
        }

        let Some(key) = parse_key_segments(&tokens, &mut pos) else {
            while pos < tokens.len() && tokens[pos] != Token::Newline {
                pos += 1;
            }
            continue;
        };
        if tokens.get(pos) != Some(&Token::Equals) {
            while pos < tokens.len() && tokens[pos] != Token::Newline {
                pos += 1;
            }
            continue;
        }
        pos += 1;
        let val = parse_value(&tokens, &mut pos, 0);

        if current_table.as_slice() == ["skills", "config"] {
            if let Some(rule) = active_rule.as_mut() {
                match (key.as_slice(), val) {
                    ([k], TomlVal::Str(s)) if k == "path" => rule.path = Some(s),
                    ([k], TomlVal::Str(s)) if k == "name" => rule.name = Some(s),
                    ([k], TomlVal::Bool(b)) if k == "enabled" => rule.enabled = Some(b),
                    _ => {}
                }
            }
        } else if current_table.is_empty() {
            match (key.as_slice(), val) {
                ([a, b], array_val) if a == "skills" && b == "config" => {
                    extract_inline_rules(array_val, home, &mut rules);
                }
                ([a], TomlVal::Table(entries)) if a == "skills" => {
                    for (sub_k, sub_v) in entries {
                        if sub_k.as_slice() == ["config"] {
                            extract_inline_rules(sub_v, home, &mut rules);
                        }
                    }
                }
                _ => {}
            }
        } else if current_table.as_slice() == ["skills"] && key.as_slice() == ["config"] {
            extract_inline_rules(val, home, &mut rules);
        }

        while pos < tokens.len() && tokens[pos] != Token::Newline {
            pos += 1;
        }
    }

    if let Some(prev) = active_rule.take()
        && let Some(rule) = prev.finish(home)
    {
        rules.push(rule);
    }
    rules
}

#[cfg(test)]
mod tests {
    use super::*;
    use std::collections::BTreeMap;

    fn write_skill(dir: &Path, name: &str, desc: &str) -> PathBuf {
        std::fs::create_dir_all(dir).unwrap();
        let skill_md = dir.join("SKILL.md");
        std::fs::write(
            &skill_md,
            format!("---\nname: {name}\ndescription: {desc}\n---\nbody\n"),
        )
        .unwrap();
        skill_md
    }

    #[test]
    fn skips_disabled_project_copy_and_returns_enabled_user_copy_matching_codex_precedence() {
        let temp = tempfile::tempdir().unwrap();
        let home = temp.path().join("home");
        let codex_home = home.join(".codex");
        let repo = temp.path().join("repo");
        std::fs::create_dir_all(repo.join(".git")).unwrap();

        let proj_codex_md = write_skill(
            &repo.join(".codex/skills/dup-skill"),
            "dup-skill",
            "project codex copy",
        );
        write_skill(
            &codex_home.join("skills/dup-skill"),
            "dup-skill",
            "user codex copy",
        );

        let env = AgentEnvironment(BTreeMap::from([
            ("HOME".into(), home.to_string_lossy().into_owned()),
            (
                "CODEX_HOME".into(),
                codex_home.to_string_lossy().into_owned(),
            ),
        ]));

        // Before disabling, project copy takes precedence over user copy.
        let before = find(&repo, "dup-skill", &env).unwrap().unwrap();
        assert_eq!(before.description, "project codex copy");

        // Disabling the project copy via non-canonical or canonical path selects the user copy.
        std::fs::write(
            codex_home.join("config.toml"),
            format!(
                "# Disabled by Codex CLI\n[[skills.config]]\npath = \"{}\"\nenabled = false\n",
                proj_codex_md.display()
            ),
        )
        .unwrap();
        let after = find(&repo, "dup-skill", &env).unwrap().unwrap();
        assert_eq!(after.description, "user codex copy");
        assert_eq!(
            Path::new(&after.directory),
            codex_home.join("skills/dup-skill").canonicalize().unwrap()
        );

        // Project-local `.codex/config.toml` cannot disable user skills, matching Codex CLI.
        std::fs::write(
            repo.join(".codex/config.toml"),
            "[[skills.config]]\nname = \"dup-skill\"\nenabled = false\n",
        )
        .unwrap();
        let still_user = find(&repo, "dup-skill", &env).unwrap().unwrap();
        assert_eq!(still_user.description, "user codex copy");

        // Disabling all copies by name returns None; re-enabling user copy by path restores it.
        std::fs::write(
            codex_home.join("config.toml"),
            "[[skills.config]]\nname = \"dup-skill\"\nenabled = false\n",
        )
        .unwrap();
        assert!(find(&repo, "dup-skill", &env).unwrap().is_none());

        let user_md = codex_home
            .join("skills/dup-skill/SKILL.md")
            .canonicalize()
            .unwrap();
        std::fs::write(
            codex_home.join("config.toml"),
            format!(
                "[skills]\nconfig = [\n  {{ name = 'dup-skill', enabled = false }},\n  {{ path = '{}', enabled = true }},\n]\n",
                user_md.display()
            ),
        )
        .unwrap();
        let reenabled = find(&repo, "dup-skill", &env).unwrap().unwrap();
        assert_eq!(reenabled.description, "user codex copy");
    }

    #[test]
    fn sorts_same_scope_roots_by_canonical_path_like_codex_skills_list() {
        let temp = tempfile::tempdir().unwrap();
        let home = temp.path().join("home");
        let repo = temp.path().join("repo");
        let sub = repo.join("packages/sub");
        std::fs::create_dir_all(repo.join(".git")).unwrap();
        std::fs::create_dir_all(&sub).unwrap();

        write_skill(
            &sub.join(".codex/skills/order-skill"),
            "order-skill",
            "sub .codex",
        );
        write_skill(
            &repo.join(".codex/skills/order-skill"),
            "order-skill",
            "repo .codex",
        );
        let proj_agents_md = write_skill(
            &repo.join(".agents/skills/order-skill"),
            "order-skill",
            "repo .agents",
        );
        write_skill(
            &home.join(".codex/skills/order-skill"),
            "order-skill",
            "home .codex",
        );
        write_skill(
            &home.join(".agents/skills/order-skill"),
            "order-skill",
            "home .agents",
        );

        let env = AgentEnvironment(BTreeMap::from([(
            "HOME".into(),
            home.to_string_lossy().into_owned(),
        )]));

        // `repo/.agents` < `repo/.codex` < `repo/packages/sub/.codex`
        assert_eq!(
            find(&sub, "order-skill", &env)
                .unwrap()
                .unwrap()
                .description,
            "repo .agents"
        );

        // Disable `repo/.agents` -> `repo/.codex` wins over `sub/.codex`.
        std::fs::create_dir_all(home.join(".codex")).unwrap();
        std::fs::write(
            home.join(".codex/config.toml"),
            format!(
                "[[skills.config]]\npath = \"{}\"\nenabled = false\n",
                proj_agents_md.display()
            ),
        )
        .unwrap();
        assert_eq!(
            find(&sub, "order-skill", &env)
                .unwrap()
                .unwrap()
                .description,
            "repo .codex"
        );
    }

    #[test]
    fn discovers_multi_level_symlinked_and_nested_codex_skills_before_user_fallback() {
        let temp = tempfile::tempdir().unwrap();
        let home = temp.path().join("home");
        let codex_home = home.join(".codex");
        let repo = temp.path().join("repo");
        std::fs::create_dir_all(repo.join(".git")).unwrap();

        // Depth 4, 5, and 6 (up to Codex CLI's `MAX_SCAN_DEPTH = 6`) in project `.codex/skills`
        // must beat top-level user copies in `$CODEX_HOME/skills`.
        for (rel, name, desc) in [
            ("a/b/c/deep3", "deep3", "repo-depth3"),
            ("a/b/c/d/deep4", "deep4", "repo-depth4"),
            ("a/b/c/d/e/deep5", "deep5", "repo-depth5"),
            ("a/b/c/d/e/f/deep6", "deep6", "repo-depth6"),
        ] {
            write_skill(&repo.join(".codex/skills").join(rel), name, desc);
            write_skill(
                &codex_home.join("skills").join(name),
                name,
                &format!("user-{name}"),
            );
        }

        // Symlinked category directory + self-cycle protection inside `.codex/skills`.
        let shared_skill = repo.join("shared-catalog/cat/sym-skill");
        write_skill(&shared_skill, "sym-skill", "repo-sym");
        write_skill(
            &codex_home.join("skills/sym-skill"),
            "sym-skill",
            "user-sym",
        );
        #[cfg(unix)]
        {
            std::os::unix::fs::symlink(
                repo.join("shared-catalog/cat"),
                repo.join(".codex/skills/linked-cat"),
            )
            .unwrap();
            std::os::unix::fs::symlink(
                repo.join(".codex/skills"),
                repo.join("shared-catalog/cat/loop-back"),
            )
            .unwrap();
        }

        // Child skill nested beneath a directory that already has its own `SKILL.md`.
        write_skill(
            &repo.join(".codex/skills/parent-skill"),
            "parent-skill",
            "repo-parent",
        );
        write_skill(
            &repo.join(".codex/skills/parent-skill/sub/nested-child"),
            "nested-child",
            "repo-nested-child",
        );
        write_skill(
            &codex_home.join("skills/nested-child"),
            "nested-child",
            "user-nested-child",
        );

        let env = AgentEnvironment(BTreeMap::from([
            ("HOME".into(), home.to_string_lossy().into_owned()),
            (
                "CODEX_HOME".into(),
                codex_home.to_string_lossy().into_owned(),
            ),
        ]));

        assert_eq!(
            find(&repo, "deep3", &env).unwrap().unwrap().description,
            "repo-depth3"
        );
        assert_eq!(
            find(&repo, "deep4", &env).unwrap().unwrap().description,
            "repo-depth4"
        );
        assert_eq!(
            find(&repo, "deep5", &env).unwrap().unwrap().description,
            "repo-depth5"
        );
        // Beyond depth 6 (7 components), Codex CLI skips the repo entry and falls back to user.
        assert_eq!(
            find(&repo, "deep6", &env).unwrap().unwrap().description,
            "user-deep6"
        );
        #[cfg(unix)]
        assert_eq!(
            find(&repo, "sym-skill", &env).unwrap().unwrap().description,
            "repo-sym"
        );
        assert_eq!(
            find(&repo, "nested-child", &env)
                .unwrap()
                .unwrap()
                .description,
            "repo-nested-child"
        );
    }

    #[test]
    fn does_not_treat_directory_alias_as_command_name_when_frontmatter_differs() {
        let temp = tempfile::tempdir().unwrap();
        let home = temp.path().join("home");
        let codex_home = home.join(".codex");
        let repo = temp.path().join("repo");
        std::fs::create_dir_all(repo.join(".git")).unwrap();

        write_skill(
            &repo.join(".codex/skills/cat/target-skill"),
            "different-skill",
            "repo-different-skill",
        );
        write_skill(
            &repo.join(".codex/skills/top-alias"),
            "another-skill",
            "repo-another-skill",
        );
        let nameless_dir = repo.join(".codex/skills/cat/no-frontmatter-name");
        std::fs::create_dir_all(&nameless_dir).unwrap();
        std::fs::write(
            nameless_dir.join("SKILL.md"),
            "---\ndescription: repo-folder-fallback\n---\nbody\n",
        )
        .unwrap();

        write_skill(
            &codex_home.join("skills/target-skill"),
            "target-skill",
            "user-actual-target",
        );
        write_skill(
            &codex_home.join("skills/top-alias"),
            "top-alias",
            "user-actual-top",
        );

        #[cfg(unix)]
        {
            let ext_named = repo.join("external-skills/real-named");
            write_skill(&ext_named, "real-named", "repo-real-named");
            std::os::unix::fs::symlink(&ext_named, repo.join(".codex/skills/symlink-alias-named"))
                .unwrap();
            write_skill(
                &codex_home.join("skills/symlink-alias-named"),
                "symlink-alias-named",
                "user-symlink-alias-named",
            );

            let ext_nameless = repo.join("external-skills/real-nameless");
            std::fs::create_dir_all(&ext_nameless).unwrap();
            std::fs::write(
                ext_nameless.join("SKILL.md"),
                "---\ndescription: repo-real-nameless\n---\nbody\n",
            )
            .unwrap();
            std::os::unix::fs::symlink(
                &ext_nameless,
                repo.join(".codex/skills/symlink-alias-nameless"),
            )
            .unwrap();
            write_skill(
                &codex_home.join("skills/symlink-alias-nameless"),
                "symlink-alias-nameless",
                "user-symlink-alias-nameless",
            );
        }

        let env = AgentEnvironment(BTreeMap::from([
            ("HOME".into(), home.to_string_lossy().into_owned()),
            (
                "CODEX_HOME".into(),
                codex_home.to_string_lossy().into_owned(),
            ),
        ]));

        // Requesting `target-skill` or `top-alias` must NOT open the unrelated repo skills
        // whose directories happen to share those names.
        assert_eq!(
            find(&repo, "target-skill", &env)
                .unwrap()
                .unwrap()
                .description,
            "user-actual-target"
        );
        assert_eq!(
            find(&repo, "top-alias", &env).unwrap().unwrap().description,
            "user-actual-top"
        );
        // Requesting the actual frontmatter `name` resolves the repo skill, and skills
        // without frontmatter `name:` still fall back to their directory name.
        assert_eq!(
            find(&repo, "different-skill", &env)
                .unwrap()
                .unwrap()
                .description,
            "repo-different-skill"
        );
        assert_eq!(
            find(&repo, "no-frontmatter-name", &env)
                .unwrap()
                .unwrap()
                .description,
            "repo-folder-fallback"
        );
        #[cfg(unix)]
        {
            assert_eq!(
                find(&repo, "symlink-alias-named", &env)
                    .unwrap()
                    .unwrap()
                    .description,
                "user-symlink-alias-named"
            );
            assert_eq!(
                find(&repo, "symlink-alias-nameless", &env)
                    .unwrap()
                    .unwrap()
                    .description,
                "user-symlink-alias-nameless"
            );
            assert_eq!(
                find(&repo, "real-named", &env)
                    .unwrap()
                    .unwrap()
                    .description,
                "repo-real-named"
            );
            assert_eq!(
                find(&repo, "real-nameless", &env)
                    .unwrap()
                    .unwrap()
                    .description,
                "repo-real-nameless"
            );
        }

        // `[[skills.config]] name = "target-skill"` disables `target-skill`, not `different-skill`.
        std::fs::write(
            codex_home.join("config.toml"),
            "[[skills.config]]\nname = \"target-skill\"\nenabled = false\n",
        )
        .unwrap();
        assert!(find(&repo, "target-skill", &env).unwrap().is_none());
        assert_eq!(
            find(&repo, "different-skill", &env)
                .unwrap()
                .unwrap()
                .description,
            "repo-different-skill"
        );
    }

    #[test]
    fn strips_yaml_comments_after_skill_name_without_opening_wrong_copy() {
        let temp = tempfile::tempdir().unwrap();
        let home = temp.path().join("home");
        let codex_home = home.join(".codex");
        let repo = temp.path().join("repo");
        std::fs::create_dir_all(repo.join(".git")).unwrap();

        let write_raw = |dir: &Path, body: &str| {
            std::fs::create_dir_all(dir).unwrap();
            std::fs::write(dir.join("SKILL.md"), body).unwrap();
        };

        // 1. Repo directories whose `SKILL.md` declares a DIFFERENT skill name followed by a YAML
        //    comment (unquoted, double-quoted, single-quoted, block header, multiline plain, or
        //    malformed quote) must NOT impersonate their directory slug and shadow the user skill.
        write_raw(
            &repo.join(".codex/skills/unquoted-target"),
            "---\nname: repo-other-unquoted # inline comment\ndescription: wrong-repo-unquoted\n---\nbody\n",
        );
        write_raw(
            &repo.join(".codex/skills/double-target"),
            "---\nname: \"repo-other-double\" # inline comment\ndescription: wrong-repo-double\n---\nbody\n",
        );
        write_raw(
            &repo.join(".codex/skills/single-target"),
            "---\nname: 'repo-other-single' # inline comment\ndescription: wrong-repo-single\n---\nbody\n",
        );
        write_raw(
            &repo.join(".codex/skills/block-target"),
            "---\nname: >- # header comment\n  repo-other-block\ndescription: wrong-repo-block\n---\nbody\n",
        );
        write_raw(
            &repo.join(".codex/skills/multiline-target"),
            "---\nname: # first-line comment\n  # indented comment\n  repo-other-multiline # trailing comment\ndescription: wrong-repo-multiline\n---\nbody\n",
        );
        write_raw(
            &repo.join(".codex/skills/broken-quote-target"),
            "---\nname: \"unclosed-skill # inline comment\ndescription: wrong-repo-broken\n---\nbody\n",
        );

        for slug in [
            "unquoted-target",
            "double-target",
            "single-target",
            "block-target",
            "multiline-target",
            "broken-quote-target",
        ] {
            write_skill(
                &codex_home.join("skills").join(slug),
                slug,
                &format!("user-{slug}"),
            );
        }

        // 2. Conversely, a repo skill in a custom folder whose `name:` has a trailing YAML comment
        //    must still resolve under its parsed command name ahead of the user copy, with clean
        //    metadata free of `# ...`.
        write_raw(
            &repo.join(".codex/skills/custom-folder"),
            "---\nname: commented-repo-skill # repo override comment\ndescription: repo-commented-desc # desc comment\n---\nbody\n",
        );
        write_skill(
            &codex_home.join("skills/commented-repo-skill"),
            "commented-repo-skill",
            "user-commented-fallback",
        );

        // 3. `name: # comment` (null scalar) falls back to the canonical directory slug.
        write_raw(
            &repo.join(".codex/skills/empty-comment-slug"),
            "---\nname: # empty name with comment\ndescription: repo-empty-comment\n---\nbody\n",
        );

        let env = AgentEnvironment(BTreeMap::from([
            ("HOME".into(), home.to_string_lossy().into_owned()),
            (
                "CODEX_HOME".into(),
                codex_home.to_string_lossy().into_owned(),
            ),
        ]));

        for slug in [
            "unquoted-target",
            "double-target",
            "single-target",
            "block-target",
            "multiline-target",
            "broken-quote-target",
        ] {
            let resolved = find(&repo, slug, &env).unwrap().unwrap();
            assert_eq!(resolved.description, format!("user-{slug}"), "{slug}");
        }

        for (actual_name, expected_desc) in [
            ("repo-other-unquoted", "wrong-repo-unquoted"),
            ("repo-other-double", "wrong-repo-double"),
            ("repo-other-single", "wrong-repo-single"),
            ("repo-other-block", "wrong-repo-block"),
            ("repo-other-multiline", "wrong-repo-multiline"),
        ] {
            let resolved = find(&repo, actual_name, &env).unwrap().unwrap();
            assert_eq!(resolved.name, actual_name);
            assert_eq!(resolved.description, expected_desc);
        }

        let commented = find(&repo, "commented-repo-skill", &env).unwrap().unwrap();
        assert_eq!(commented.name, "commented-repo-skill");
        assert_eq!(commented.description, "repo-commented-desc");

        let empty_comment = find(&repo, "empty-comment-slug", &env).unwrap().unwrap();
        assert_eq!(empty_comment.name, "empty-comment-slug");
        assert_eq!(empty_comment.description, "repo-empty-comment");
    }

    #[test]
    fn matches_codex_directory_selection_for_yaml_anchors_and_spaced_display_names() {
        let temp = tempfile::tempdir().unwrap();
        let home = temp.path().join("home");
        let codex_home = home.join(".codex");
        let repo = temp.path().join("repo");
        std::fs::create_dir_all(repo.join(".git")).unwrap();

        let write_raw = |dir: &Path, body: &str| {
            std::fs::create_dir_all(dir).unwrap();
            std::fs::write(dir.join("SKILL.md"), body).unwrap();
        };

        // 1. Project skill declares `name: &id001 anchored` while user also installs `/anchored`:
        //    both `skills/list` and cold `find` must select the project directory.
        let repo_anchored = repo.join(".codex/skills/anchored");
        let user_anchored = codex_home.join("skills/anchored");
        write_raw(
            &repo_anchored,
            "---\nname: &id001 anchored\ndescription: repo anchored copy\n---\nbody\n",
        );
        write_raw(
            &user_anchored,
            "---\nname: anchored\ndescription: user anchored copy\n---\nbody\n",
        );

        // 2. Project directory `space-title` declares `name: Release Tools` (contains whitespace,
        //    so Codex does not expose it as `/space-title`), while user installs `/space-title`:
        //    cold `find` must NOT fall back to the directory slug and must select the user directory.
        let repo_space_title = repo.join(".codex/skills/space-title");
        let user_space_title = codex_home.join("skills/space-title");
        write_raw(
            &repo_space_title,
            "---\nname: Release Tools\ndescription: repo release tools copy\n---\nbody\n",
        );
        write_raw(
            &user_space_title,
            "---\nname: space-title\ndescription: user space-title copy\n---\nbody\n",
        );

        let env = AgentEnvironment(BTreeMap::from([
            ("HOME".into(), home.to_string_lossy().into_owned()),
            (
                "CODEX_HOME".into(),
                codex_home.to_string_lossy().into_owned(),
            ),
        ]));

        let resolved_anchored = find(&repo, "anchored", &env).unwrap().unwrap();
        assert_eq!(
            PathBuf::from(&resolved_anchored.directory),
            repo_anchored.canonicalize().unwrap()
        );
        assert_eq!(resolved_anchored.name, "anchored");
        assert_eq!(resolved_anchored.description, "repo anchored copy");

        let resolved_space_title = find(&repo, "space-title", &env).unwrap().unwrap();
        assert_eq!(
            PathBuf::from(&resolved_space_title.directory),
            user_space_title.canonicalize().unwrap()
        );
        assert_eq!(resolved_space_title.name, "space-title");
        assert_eq!(resolved_space_title.description, "user space-title copy");
    }

    #[test]
    fn revalidates_cached_skill_paths_after_branch_switch_or_rename_and_supports_quoted_keys() {
        let temp = tempfile::tempdir().unwrap();
        let home = temp.path().join("home");
        let codex_home = home.join(".codex");
        let repo = temp.path().join("repo");
        std::fs::create_dir_all(repo.join(".git/refs/heads")).unwrap();
        std::fs::write(repo.join(".git/HEAD"), "ref: refs/heads/branch-a\n").unwrap();
        std::fs::write(
            repo.join(".git/refs/heads/branch-a"),
            "1111111111111111111111111111111111111111\n",
        )
        .unwrap();
        std::fs::write(
            repo.join(".git/refs/heads/branch-b"),
            "2222222222222222222222222222222222222222\n",
        )
        .unwrap();

        let shared_repo_dir = repo.join(".codex/skills/shared-check");
        let user_team_dir = codex_home.join("skills/team-check");
        std::fs::create_dir_all(&shared_repo_dir).unwrap();
        std::fs::create_dir_all(&user_team_dir).unwrap();
        let shared_md = shared_repo_dir.join("SKILL.md");
        std::fs::write(
            &shared_md,
            "---\nname: team-check\ndescription: repo team check on branch A\n---\nbody\n",
        )
        .unwrap();
        std::fs::write(
            user_team_dir.join("SKILL.md"),
            "---\nname: team-check\ndescription: user team check\n---\nbody\n",
        )
        .unwrap();

        let env = AgentEnvironment(BTreeMap::from([
            ("HOME".into(), home.to_string_lossy().into_owned()),
            (
                "CODEX_HOME".into(),
                codex_home.to_string_lossy().into_owned(),
            ),
        ]));

        let cache = std::sync::Mutex::new(CommandSkillCache::default());
        CommandSkillCache::record_blocking(
            &cache,
            "codex",
            &repo,
            &env,
            std::collections::HashMap::from([(
                "team-check".into(),
                shared_md
                    .canonicalize()
                    .unwrap()
                    .to_string_lossy()
                    .into_owned(),
            )]),
        );

        // On branch A, the cached path is valid and points to the repo copy.
        let (cached_path, cached_stamp) =
            CommandSkillCache::lookup_blocking(&cache, "codex", &repo, &env, "team-check")
                .expect("cached on branch A");
        let verified_a =
            inspect_verified_native_path("codex", &env, &cached_path, "team-check", cached_stamp)
                .expect("valid on branch A");
        assert_eq!(
            PathBuf::from(&verified_a.directory),
            shared_repo_dir.canonicalize().unwrap()
        );

        // Case 1: Even BEFORE `.git/HEAD` changes (e.g. working-tree edit or open session path),
        // renaming the project skill to `lint-check` rejects the stale path for `team-check`.
        std::fs::write(
            &shared_md,
            "---\nname: lint-check\ndescription: repo lint check on branch B\n---\nbody\n",
        )
        .unwrap();
        assert!(
            inspect_verified_native_path("codex", &env, &cached_path, "team-check", cached_stamp)
                .is_none()
        );
        let fallback_user = find(&repo, "team-check", &env).unwrap().unwrap();
        assert_eq!(
            PathBuf::from(&fallback_user.directory),
            user_team_dir.canonicalize().unwrap()
        );

        // Case 2: Switching `.git/HEAD` to `branch-b` also invalidates `CommandSkillCache` directly.
        std::fs::write(repo.join(".git/HEAD"), "ref: refs/heads/branch-b\n").unwrap();
        assert!(
            CommandSkillCache::lookup_blocking(&cache, "codex", &repo, &env, "team-check")
                .is_none()
        );

        // Case 3: Quoted YAML key `"name": quoted-key` resolves project copy ahead of user copy.
        let repo_quoted = repo.join(".codex/skills/quoted-dir");
        let user_quoted = codex_home.join("skills/quoted-key");
        std::fs::create_dir_all(&repo_quoted).unwrap();
        std::fs::create_dir_all(&user_quoted).unwrap();
        std::fs::write(
            repo_quoted.join("SKILL.md"),
            "---\n\"name\": quoted-key\ndescription: repo quoted key\n---\nbody\n",
        )
        .unwrap();
        std::fs::write(
            user_quoted.join("SKILL.md"),
            "---\nname: quoted-key\ndescription: user quoted key\n---\nbody\n",
        )
        .unwrap();
        let resolved_quoted = find(&repo, "quoted-key", &env).unwrap().unwrap();
        assert_eq!(
            PathBuf::from(&resolved_quoted.directory),
            repo_quoted.canonicalize().unwrap()
        );
    }
}
