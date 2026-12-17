//! Pure-Rust 5-field cron parser, IANA timezone evaluator, and schedule preview generator.
//!
//! Handles standard 5-field cron expressions (`min hour dom mon dow`), interval schedules,
//! and one-shot timestamps with deterministic DST behavior:
//! - Non-existent local times during spring-forward DST gaps advance to the first valid local
//!   minute after the transition.
//! - Ambiguous local times during fall-back DST overlaps fire once on the earliest occurrence.
use anyhow::{Result, bail};
use chrono::{DateTime, Datelike, LocalResult, NaiveDate, TimeZone, Timelike, Utc};
use chrono_tz::Tz;
use continue_protocol::{SchedulePreview, ScheduleSpec};
use std::collections::BTreeSet;

/// Minimum allowed interval between recurring executions (60 seconds).
pub const MIN_INTERVAL_SECS: u64 = 60;
/// Maximum allowed interval (366 days).
pub const MAX_INTERVAL_SECS: u64 = 366 * 24 * 3600;
/// Maximum preview fire times returned per request.
pub const MAX_PREVIEW_COUNT: usize = 10;

/// Parsed standard 5-field cron expression.
#[derive(Debug, Clone, PartialEq, Eq)]
pub struct CronExpression {
    pub raw: String,
    minutes: BTreeSet<u32>,
    hours: BTreeSet<u32>,
    days_of_month: BTreeSet<u32>,
    months: BTreeSet<u32>,
    days_of_week: BTreeSet<u32>,
    dom_wildcard: bool,
    dow_wildcard: bool,
}

impl CronExpression {
    pub fn parse(input: &str) -> Result<Self> {
        let trimmed = input.trim();
        let fields: Vec<&str> = trimmed.split_whitespace().collect();
        if fields.len() != 5 {
            bail!("Cron 表达式需要 5 段（分 时 日 月 周），例如 `0 9 * * 1-5`");
        }
        let minutes = parse_field(fields[0], 0, 59, false, "分钟")?;
        let hours = parse_field(fields[1], 0, 23, false, "小时")?;
        let days_of_month = parse_field(fields[2], 1, 31, false, "日期")?;
        let months = parse_field(fields[3], 1, 12, false, "月份")?;
        let days_of_week = parse_field(fields[4], 0, 7, true, "星期")?;
        Ok(Self {
            raw: fields.join(" "),
            minutes,
            hours,
            days_of_month,
            months,
            days_of_week,
            dom_wildcard: fields[2] == "*",
            dow_wildcard: fields[4] == "*",
        })
    }

    fn day_matches(&self, day: u32, dow_sun0: u32) -> bool {
        if !self.dom_wildcard && !self.dow_wildcard {
            // Standard Vixie cron union semantics when both DOM and DOW are restricted.
            self.days_of_month.contains(&day) || self.days_of_week.contains(&dow_sun0)
        } else {
            self.days_of_month.contains(&day) && self.days_of_week.contains(&dow_sun0)
        }
    }

    /// Compute the next UTC fire time strictly after `after_utc` in `tz`.
    pub fn next_after(&self, after_utc: DateTime<Utc>, tz: Tz) -> Option<DateTime<Utc>> {
        let start_local = after_utc.with_timezone(&tz);
        let mut year = start_local.year();
        let max_year = year + 8;
        let mut month = start_local.month();
        let mut day = start_local.day();
        let mut hour = start_local.hour();
        let mut minute = start_local.minute() + 1;
        if minute >= 60 {
            minute = 0;
            hour += 1;
        }
        if hour >= 24 {
            hour = 0;
            let next_date = NaiveDate::from_ymd_opt(year, month, day)?.succ_opt()?;
            year = next_date.year();
            month = next_date.month();
            day = next_date.day();
        }

        while year <= max_year {
            if !self.months.contains(&month) {
                if month < 12
                    && let Some(&next_month) = self.months.range((month + 1)..=12).next()
                {
                    month = next_month;
                    day = 1;
                    hour = 0;
                    minute = 0;
                } else {
                    year += 1;
                    month = *self.months.iter().next()?;
                    day = 1;
                    hour = 0;
                    minute = 0;
                }
                continue;
            }

            let Some(date) = NaiveDate::from_ymd_opt(year, month, day) else {
                // Day overflow (e.g. Feb 30 or Apr 31): advance to next month.
                if month == 12 {
                    year += 1;
                    month = 1;
                } else {
                    month += 1;
                }
                day = 1;
                hour = 0;
                minute = 0;
                continue;
            };

            let dow_sun0 = date.weekday().num_days_from_sunday();
            if !self.day_matches(day, dow_sun0) {
                let next_date = date.succ_opt()?;
                year = next_date.year();
                month = next_date.month();
                day = next_date.day();
                hour = 0;
                minute = 0;
                continue;
            }

            let Some(&next_hour) = self.hours.range(hour..=23).next() else {
                let next_date = date.succ_opt()?;
                year = next_date.year();
                month = next_date.month();
                day = next_date.day();
                hour = 0;
                minute = 0;
                continue;
            };
            if next_hour != hour {
                hour = next_hour;
                minute = 0;
            }

            let Some(&next_minute) = self.minutes.range(minute..=59).next() else {
                hour += 1;
                minute = 0;
                if hour >= 24 {
                    let next_date = date.succ_opt()?;
                    year = next_date.year();
                    month = next_date.month();
                    day = next_date.day();
                    hour = 0;
                }
                continue;
            };
            minute = next_minute;

            let naive = date.and_hms_opt(hour, minute, 0)?;
            let candidate_utc = match tz.from_local_datetime(&naive) {
                LocalResult::Single(dt) => dt.with_timezone(&Utc),
                // Ambiguous fall-back DST wall time: fire once on the earliest occurrence.
                LocalResult::Ambiguous(earliest, _) => earliest.with_timezone(&Utc),
                // Non-existent spring-forward DST gap: advance to the first valid minute after gap.
                LocalResult::None => {
                    let mut probe = naive;
                    let mut resolved = None;
                    for _ in 0..180 {
                        probe += chrono::Duration::minutes(1);
                        match tz.from_local_datetime(&probe) {
                            LocalResult::Single(dt) => {
                                resolved = Some(dt.with_timezone(&Utc));
                                break;
                            }
                            LocalResult::Ambiguous(earliest, _) => {
                                resolved = Some(earliest.with_timezone(&Utc));
                                break;
                            }
                            LocalResult::None => continue,
                        }
                    }
                    resolved?
                }
            };

            if candidate_utc > after_utc {
                return Some(candidate_utc);
            }

            // Candidate resolved to <= after_utc (e.g. during a fall-back overlap after the
            // earliest occurrence already passed); step forward by 1 wall-clock minute.
            minute += 1;
            if minute >= 60 {
                minute = 0;
                hour += 1;
                if hour >= 24 {
                    let next_date = date.succ_opt()?;
                    year = next_date.year();
                    month = next_date.month();
                    day = next_date.day();
                    hour = 0;
                }
            }
        }
        None
    }

    pub fn human_summary(&self) -> String {
        if self.minutes.len() == 1 && self.hours.len() == 1 {
            let min = *self.minutes.iter().next().unwrap_or(&0);
            let hr = *self.hours.iter().next().unwrap_or(&0);
            let hhmm = format!("{hr:02}:{min:02}");
            if self.months.len() == 12 {
                if self.dom_wildcard && self.dow_wildcard {
                    return format!("每天 {hhmm}");
                }
                if self.dom_wildcard && !self.dow_wildcard {
                    let dows: Vec<u32> = self.days_of_week.iter().copied().collect();
                    if dows == [1, 2, 3, 4, 5] {
                        return format!("每个工作日 {hhmm}");
                    }
                    if dows == [0, 6] {
                        return format!("每个周末 {hhmm}");
                    }
                    if dows.len() == 7 {
                        return format!("每天 {hhmm}");
                    }
                    let names: Vec<&str> = dows
                        .iter()
                        .map(|d| match d {
                            0 => "日",
                            1 => "一",
                            2 => "二",
                            3 => "三",
                            4 => "四",
                            5 => "五",
                            6 => "六",
                            _ => "?",
                        })
                        .collect();
                    return format!("每周{} {hhmm}", names.join("、"));
                }
                if !self.dom_wildcard && self.dow_wildcard {
                    let days: Vec<String> =
                        self.days_of_month.iter().map(ToString::to_string).collect();
                    return format!("每月 {} 日 {hhmm}", days.join("、"));
                }
            }
        }
        if self.raw.starts_with("*/")
            && self.hours.len() == 24
            && self.dom_wildcard
            && self.months.len() == 12
            && self.dow_wildcard
            && let Some(step) = self
                .raw
                .split_whitespace()
                .next()
                .and_then(|s| s.strip_prefix("*/"))
            && let Ok(n) = step.parse::<u32>()
        {
            return format!("每 {n} 分钟");
        }
        format!("Cron ({})", self.raw)
    }
}

fn parse_field(
    field: &str,
    min: u32,
    max: u32,
    is_dow: bool,
    label: &str,
) -> Result<BTreeSet<u32>> {
    let mut values = BTreeSet::new();
    for segment in field.split(',') {
        let segment = segment.trim();
        if segment.is_empty() {
            bail!("{label}字段包含空项");
        }
        let (range_part, step) = match segment.split_once('/') {
            Some((left, right)) => {
                let step: u32 = right
                    .parse()
                    .map_err(|_| anyhow::anyhow!("{label}步长无效：`{right}`"))?;
                if step == 0 {
                    bail!("{label}步长不能为 0");
                }
                (left, step)
            }
            None => (segment, 1),
        };
        let (start, end) = if range_part == "*" {
            (min, if is_dow { 6 } else { max })
        } else if let Some((a, b)) = range_part.split_once('-') {
            let start = parse_atom(a, is_dow, label)?;
            let end = parse_atom(b, is_dow, label)?;
            if start < min || end > max || start > end {
                bail!("{label}范围无效：`{range_part}`");
            }
            (start, end)
        } else {
            let single = parse_atom(range_part, is_dow, label)?;
            if single < min || single > max {
                bail!("{label}取值超出范围：`{range_part}`");
            }
            if segment.contains('/') {
                (single, if is_dow { 6 } else { max })
            } else {
                (single, single)
            }
        };
        let mut cursor = start;
        while cursor <= end {
            values.insert(if is_dow && cursor == 7 { 0 } else { cursor });
            match cursor.checked_add(step) {
                Some(next) => cursor = next,
                None => break,
            }
        }
    }
    if values.is_empty() {
        bail!("{label}字段未匹配任何取值");
    }
    Ok(values)
}

fn parse_atom(raw: &str, is_dow: bool, label: &str) -> Result<u32> {
    if let Ok(v) = raw.parse::<u32>() {
        return Ok(v);
    }
    if is_dow {
        match raw.to_ascii_uppercase().as_str() {
            "SUN" => return Ok(0),
            "MON" => return Ok(1),
            "TUE" => return Ok(2),
            "WED" => return Ok(3),
            "THU" => return Ok(4),
            "FRI" => return Ok(5),
            "SAT" => return Ok(6),
            _ => {}
        }
    }
    bail!("{label}取值无效：`{raw}`")
}

/// Parse and validate an IANA timezone name (such as `Asia/Shanghai` or `UTC`).
pub fn parse_timezone(raw: &str) -> Result<Tz> {
    let trimmed = raw.trim();
    if trimmed.is_empty() {
        bail!("时区不能为空");
    }
    trimmed
        .parse::<Tz>()
        .map_err(|_| anyhow::anyhow!("不支持的 IANA 时区：`{trimmed}`"))
}

/// Best-effort system fallback timezone when no client timezone has been reported yet.
pub fn default_host_timezone() -> String {
    if let Ok(tz) = std::env::var("TZ") {
        let cleaned = tz.trim().trim_start_matches(':');
        if parse_timezone(cleaned).is_ok() {
            return cleaned.to_owned();
        }
    }
    if let Ok(link) = std::fs::read_link("/etc/localtime")
        && let Some(text) = link.to_str()
        && let Some((_, iana)) = text.split_once("zoneinfo/")
        && parse_timezone(iana).is_ok()
    {
        return iana.to_owned();
    }
    if let Ok(raw) = std::fs::read_to_string("/etc/timezone") {
        let cleaned = raw.trim();
        if parse_timezone(cleaned).is_ok() {
            return cleaned.to_owned();
        }
    }
    "UTC".to_owned()
}

/// Current wall-clock timestamp in Unix epoch seconds.
pub fn now_secs() -> f64 {
    std::time::SystemTime::now()
        .duration_since(std::time::UNIX_EPOCH)
        .unwrap_or_default()
        .as_secs_f64()
}

/// Validate a `ScheduleSpec` and return its normalized form and human-readable summary.
pub fn validate_and_summarize(spec: &ScheduleSpec, tz_raw: &str) -> Result<(ScheduleSpec, String)> {
    let tz = parse_timezone(tz_raw)?;
    match spec {
        ScheduleSpec::Once { run_at } => {
            if !run_at.is_finite() || *run_at <= 0.0 {
                bail!("一次性触发时间无效");
            }
            let dt = epoch_to_utc(*run_at)?;
            let local = dt.with_timezone(&tz);
            let summary = format!("一次性 · {}", local.format("%Y-%m-%d %H:%M"));
            Ok((ScheduleSpec::Once { run_at: *run_at }, summary))
        }
        ScheduleSpec::Interval { every_secs } => {
            if *every_secs < MIN_INTERVAL_SECS {
                bail!("间隔周期不能小于 {MIN_INTERVAL_SECS} 秒（1 分钟）");
            }
            if *every_secs > MAX_INTERVAL_SECS {
                bail!("间隔周期不能超过 366 天");
            }
            let summary = if *every_secs % 86_400 == 0 {
                format!("每 {} 天", every_secs / 86_400)
            } else if *every_secs % 3_600 == 0 {
                format!("每 {} 小时", every_secs / 3_600)
            } else if *every_secs % 60 == 0 {
                format!("每 {} 分钟", every_secs / 60)
            } else {
                format!("每 {every_secs} 秒")
            };
            Ok((
                ScheduleSpec::Interval {
                    every_secs: *every_secs,
                },
                summary,
            ))
        }
        ScheduleSpec::Cron { expression } => {
            let parsed = CronExpression::parse(expression)?;
            let summary = parsed.human_summary();
            Ok((
                ScheduleSpec::Cron {
                    expression: parsed.raw,
                },
                summary,
            ))
        }
    }
}

/// Compute the next fire time (epoch seconds) strictly after `after_epoch`.
pub fn next_fire_after(spec: &ScheduleSpec, tz_raw: &str, after_epoch: f64) -> Result<Option<f64>> {
    let tz = parse_timezone(tz_raw)?;
    match spec {
        ScheduleSpec::Once { run_at } => {
            if !run_at.is_finite() || *run_at <= 0.0 {
                bail!("一次性触发时间无效");
            }
            Ok((*run_at > after_epoch).then_some(*run_at))
        }
        ScheduleSpec::Interval { every_secs } => {
            if *every_secs < MIN_INTERVAL_SECS || *every_secs > MAX_INTERVAL_SECS {
                bail!("间隔周期超出允许范围");
            }
            Ok(Some(after_epoch + (*every_secs as f64)))
        }
        ScheduleSpec::Cron { expression } => {
            let parsed = CronExpression::parse(expression)?;
            let after_utc = epoch_to_utc(after_epoch)?;
            Ok(parsed
                .next_after(after_utc, tz)
                .map(|dt| dt.timestamp() as f64))
        }
    }
}

/// Produce a preview with validation result, human summary, and upcoming trigger timestamps.
pub fn preview_schedule(
    spec: &ScheduleSpec,
    tz_raw: &str,
    now_epoch: f64,
    count: usize,
) -> SchedulePreview {
    let count = count.clamp(1, MAX_PREVIEW_COUNT);
    let tz_clean = tz_raw.trim().to_owned();
    let (normalized, summary) = match validate_and_summarize(spec, tz_raw) {
        Ok(ok) => ok,
        Err(err) => {
            return SchedulePreview {
                valid: false,
                summary: String::new(),
                normalized_expr: None,
                timezone: tz_clean,
                next_runs: Vec::new(),
                error: Some(err.to_string()),
            };
        }
    };
    let normalized_expr = match &normalized {
        ScheduleSpec::Cron { expression } => Some(expression.clone()),
        ScheduleSpec::Interval { every_secs } => Some(format!("every {every_secs}s")),
        ScheduleSpec::Once { .. } => None,
    };

    let mut next_runs = Vec::new();
    let mut cursor = now_epoch;
    let target_count = match normalized {
        ScheduleSpec::Once { .. } => 1,
        _ => count,
    };
    for _ in 0..target_count {
        match next_fire_after(&normalized, tz_raw, cursor) {
            Ok(Some(ts)) => {
                next_runs.push(ts);
                cursor = ts;
            }
            Ok(None) => break,
            Err(err) => {
                return SchedulePreview {
                    valid: false,
                    summary,
                    normalized_expr,
                    timezone: tz_clean,
                    next_runs: Vec::new(),
                    error: Some(err.to_string()),
                };
            }
        }
    }

    if next_runs.is_empty() {
        let error = match normalized {
            ScheduleSpec::Once { .. } => "所选时间已过期，请选择未来的时间点".to_owned(),
            _ => "未找到未来的有效触发时间".to_owned(),
        };
        return SchedulePreview {
            valid: false,
            summary,
            normalized_expr,
            timezone: tz_clean,
            next_runs,
            error: Some(error),
        };
    }

    SchedulePreview {
        valid: true,
        summary,
        normalized_expr,
        timezone: tz_clean,
        next_runs,
        error: None,
    }
}

/// Parse a human duration like `15m`, `2h`, `1d`, or `90s` into seconds.
pub fn parse_duration_secs(raw: &str) -> Result<u64> {
    let trimmed = raw.trim().to_ascii_lowercase();
    if trimmed.is_empty() {
        bail!("时间间隔不能为空");
    }
    let (num_str, mult) = if let Some(v) = trimmed.strip_suffix('s') {
        (v, 1u64)
    } else if let Some(v) = trimmed.strip_suffix('m') {
        (v, 60u64)
    } else if let Some(v) = trimmed.strip_suffix('h') {
        (v, 3600u64)
    } else if let Some(v) = trimmed.strip_suffix('d') {
        (v, 86_400u64)
    } else {
        bail!("间隔格式无效：`{raw}`，请使用如 `15m`、`2h`、`1d`");
    };
    let n: u64 = num_str
        .trim()
        .parse()
        .map_err(|_| anyhow::anyhow!("间隔数值无效：`{raw}`"))?;
    let secs = n
        .checked_mul(mult)
        .ok_or_else(|| anyhow::anyhow!("间隔数值过大"))?;
    if secs < MIN_INTERVAL_SECS {
        bail!("间隔周期不能小于 1 分钟（60s）");
    }
    if secs > MAX_INTERVAL_SECS {
        bail!("间隔周期不能超过 366 天");
    }
    Ok(secs)
}

/// Parse an RFC 3339 timestamp (or local `YYYY-MM-DD HH:MM` in `tz_raw`) into Unix epoch seconds.
pub fn parse_once_timestamp(raw: &str, tz_raw: &str) -> Result<f64> {
    let trimmed = raw.trim();
    if let Ok(dt) = DateTime::parse_from_rfc3339(trimmed) {
        return Ok(dt.timestamp() as f64);
    }
    let tz = parse_timezone(tz_raw)?;
    for fmt in [
        "%Y-%m-%d %H:%M:%S",
        "%Y-%m-%d %H:%M",
        "%Y-%m-%dT%H:%M:%S",
        "%Y-%m-%dT%H:%M",
    ] {
        if let Ok(naive) = chrono::NaiveDateTime::parse_from_str(trimmed, fmt) {
            let dt = match tz.from_local_datetime(&naive) {
                LocalResult::Single(d) => d.with_timezone(&Utc),
                LocalResult::Ambiguous(earliest, _) => earliest.with_timezone(&Utc),
                LocalResult::None => bail!("该时间落入夏令时跳变缺失区间，请调整时间"),
            };
            return Ok(dt.timestamp() as f64);
        }
    }
    bail!(
        "时间格式无效：`{raw}`，请使用 RFC 3339（如 `2026-12-14T09:00:00+08:00`）或 `YYYY-MM-DD HH:MM`"
    )
}

fn epoch_to_utc(epoch_secs: f64) -> Result<DateTime<Utc>> {
    if !epoch_secs.is_finite() {
        bail!("时间戳无效");
    }
    let secs = epoch_secs.floor() as i64;
    DateTime::<Utc>::from_timestamp(secs, 0).ok_or_else(|| anyhow::anyhow!("时间戳超出范围"))
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn weekday_cron_evaluates_in_shanghai_timezone_and_skips_weekend() {
        let expr = CronExpression::parse("0 9 * * 1-5").unwrap();
        assert_eq!(expr.human_summary(), "每个工作日 09:00");
        let tz: Tz = "Asia/Shanghai".parse().unwrap();
        // Friday 2026-12-11 09:00+08:00 -> 01:00Z
        let fri = Utc.with_ymd_and_hms(2026, 12, 11, 1, 0, 0).unwrap();
        let next = expr.next_after(fri, tz).unwrap();
        // Next weekday is Monday 2026-12-14 09:00+08:00 -> 01:00Z
        assert_eq!(next, Utc.with_ymd_and_hms(2026, 12, 14, 1, 0, 0).unwrap());
    }

    #[test]
    fn monthly_day_31_skips_short_months_and_handles_leap_year() {
        let expr = CronExpression::parse("0 12 31 * *").unwrap();
        assert_eq!(expr.human_summary(), "每月 31 日 12:00");
        let tz: Tz = "UTC".parse().unwrap();
        let jan31 = Utc.with_ymd_and_hms(2026, 1, 31, 12, 0, 0).unwrap();
        let next = expr.next_after(jan31, tz).unwrap();
        // Skips Feb -> March 31
        assert_eq!(next, Utc.with_ymd_and_hms(2026, 3, 31, 12, 0, 0).unwrap());
        let after_mar = expr.next_after(next, tz).unwrap();
        // Skips Apr -> May 31
        assert_eq!(
            after_mar,
            Utc.with_ymd_and_hms(2026, 5, 31, 12, 0, 0).unwrap()
        );
    }

    #[test]
    fn dst_spring_forward_advances_and_fall_back_fires_once() {
        let tz: Tz = "America/Los_Angeles".parse().unwrap();
        // 2026-03-08 02:30 does not exist in America/Los_Angeles (jumps 02:00 -> 03:00 PDT)
        let spring = CronExpression::parse("30 2 8 3 *").unwrap();
        let before = Utc.with_ymd_and_hms(2026, 3, 8, 9, 0, 0).unwrap();
        let next = spring.next_after(before, tz).unwrap();
        // First valid minute after gap is 03:00 PDT = 10:00Z
        assert_eq!(next, Utc.with_ymd_and_hms(2026, 3, 8, 10, 0, 0).unwrap());

        // 2026-11-01 01:30 occurs twice (PDT 08:30Z, then PST 09:30Z)
        let fall = CronExpression::parse("30 1 1 11 *").unwrap();
        let before_fall = Utc.with_ymd_and_hms(2026, 11, 1, 8, 0, 0).unwrap();
        let first = fall.next_after(before_fall, tz).unwrap();
        assert_eq!(first, Utc.with_ymd_and_hms(2026, 11, 1, 8, 30, 0).unwrap());
        // Calling next_after(first) must NOT fire again on the same day's PST occurrence!
        let second = fall.next_after(first, tz).unwrap();
        assert_eq!(second.year(), 2027);
    }

    #[test]
    fn preview_rejects_expired_once_and_too_short_interval() {
        let now = 1_800_000_000.0;
        let past = preview_schedule(
            &ScheduleSpec::Once { run_at: now - 10.0 },
            "Asia/Shanghai",
            now,
            3,
        );
        assert!(!past.valid);
        assert!(past.error.is_some());

        let short = preview_schedule(&ScheduleSpec::Interval { every_secs: 30 }, "UTC", now, 3);
        assert!(!short.valid);

        let ok = preview_schedule(
            &ScheduleSpec::Interval { every_secs: 300 },
            "Asia/Shanghai",
            now,
            3,
        );
        assert!(ok.valid);
        assert_eq!(ok.summary, "每 5 分钟");
        assert_eq!(ok.next_runs.len(), 3);
    }

    #[test]
    fn sunday_0_and_7_and_named_weekdays_work() {
        let a = CronExpression::parse("0 8 * * 0,6").unwrap();
        let b = CronExpression::parse("0 8 * * 6,7").unwrap();
        let c = CronExpression::parse("0 8 * * SAT,SUN").unwrap();
        assert_eq!(a.days_of_week, b.days_of_week);
        assert_eq!(a.days_of_week, c.days_of_week);
        assert_eq!(a.human_summary(), "每个周末 08:00");
    }
}
