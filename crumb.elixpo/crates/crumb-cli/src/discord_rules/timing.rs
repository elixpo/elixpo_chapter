//! Digest schedules, fixed UTC offsets and short durations.
//!
//! Crumb ships no time zone database, so a schedule's `tz` is `UTC` or a
//! fixed offset such as `+05:30`. Fixed offsets have no daylight saving time;
//! users in zones that change their clocks pick the offset they want.

use chrono::{DateTime, Datelike, FixedOffset, NaiveTime, Offset, TimeDelta, Utc, Weekday};
use serde_json::Value;

/// When a digest runs: daily, or weekly on one day, at a local time.
#[derive(Clone, Debug, PartialEq, Eq)]
pub(crate) struct Schedule {
    pub(crate) at: NaiveTime,
    pub(crate) weekday: Option<Weekday>,
    pub(crate) offset: FixedOffset,
}

impl Schedule {
    /// Parses `{"daily": "09:00", "tz": "+05:30"}` or
    /// `{"weekly": "mon 09:00", "tz": "UTC"}`. `tz` defaults to UTC.
    pub(crate) fn parse(value: &Value) -> Result<Self, String> {
        let object = value
            .as_object()
            .ok_or("schedule must be an object such as {\"daily\": \"09:00\"}")?;
        if object.contains_key("cron") {
            return Err(
                "cron expressions are not supported; use {\"daily\": \"HH:MM\"} or {\"weekly\": \"mon HH:MM\"}"
                    .to_owned(),
            );
        }
        for key in object.keys() {
            if !matches!(key.as_str(), "daily" | "weekly" | "tz") {
                return Err(format!(
                    "unknown schedule key \"{key}\"; expected daily, weekly or tz"
                ));
            }
        }
        let offset = match object.get("tz") {
            None => utc(),
            Some(tz) => parse_offset(tz.as_str().ok_or("schedule tz must be a string")?)?,
        };
        let (at, weekday) = match (object.get("daily"), object.get("weekly")) {
            (Some(daily), None) => (
                parse_clock(
                    daily
                        .as_str()
                        .ok_or("daily must be a string like \"09:00\"")?,
                )?,
                None,
            ),
            (None, Some(weekly)) => {
                let text = weekly
                    .as_str()
                    .ok_or("weekly must be a string like \"mon 09:00\"")?;
                let (day, clock) = text
                    .trim()
                    .split_once(' ')
                    .ok_or_else(|| format!("weekly \"{text}\" must look like \"mon 09:00\""))?;
                let day = day
                    .parse::<Weekday>()
                    .map_err(|_| format!("unknown weekday \"{day}\""))?;
                (parse_clock(clock.trim())?, Some(day))
            }
            _ => return Err("a schedule needs exactly one of daily or weekly".to_owned()),
        };
        Ok(Self {
            at,
            weekday,
            offset,
        })
    }

    /// The most recent scheduled instant at or before `now`.
    pub(crate) fn last_due(&self, now: DateTime<Utc>) -> DateTime<Utc> {
        let shift = TimeDelta::seconds(i64::from(self.offset.local_minus_utc()));
        let local = now.naive_utc() + shift;
        let mut candidate = local.date().and_time(self.at);
        match self.weekday {
            None => {
                if candidate > local {
                    candidate -= TimeDelta::days(1);
                }
            }
            Some(day) => {
                let back =
                    (7 + local.weekday().num_days_from_monday() - day.num_days_from_monday()) % 7;
                candidate -= TimeDelta::days(i64::from(back));
                if candidate > local {
                    candidate -= TimeDelta::days(7);
                }
            }
        }
        (candidate - shift).and_utc()
    }

    /// The first scheduled instant after `now`.
    pub(crate) fn next_due(&self, now: DateTime<Utc>) -> DateTime<Utc> {
        let period = if self.weekday.is_some() {
            TimeDelta::days(7)
        } else {
            TimeDelta::days(1)
        };
        self.last_due(now) + period
    }

    /// A short description for status output, e.g. `daily 09:00 +05:30`.
    pub(crate) fn describe(&self) -> String {
        let clock = self.at.format("%H:%M");
        let tz = if self.offset.local_minus_utc() == 0 {
            "UTC".to_owned()
        } else {
            self.offset.to_string()
        };
        match self.weekday {
            None => format!("daily {clock} {tz}"),
            Some(day) => format!("weekly {day} {clock} {tz}"),
        }
    }
}

fn utc() -> FixedOffset {
    Utc.fix()
}

/// Parses `UTC`, `Z`, or a fixed offset `+HH:MM` / `-HH:MM`.
pub(crate) fn parse_offset(text: &str) -> Result<FixedOffset, String> {
    let text = text.trim();
    if text.eq_ignore_ascii_case("utc") || text == "Z" {
        return Ok(utc());
    }
    if text.contains('/') {
        return Err(format!(
            "named time zone \"{text}\" is not supported (Crumb ships no tz database); use a UTC offset such as \"+05:30\""
        ));
    }
    let (sign, rest) = match text.as_bytes().first() {
        Some(b'+') => (1, &text[1..]),
        Some(b'-') => (-1, &text[1..]),
        _ => {
            return Err(format!(
                "tz \"{text}\" must be UTC or an offset like \"+05:30\""
            ));
        }
    };
    let invalid = || format!("tz \"{text}\" must be UTC or an offset like \"+05:30\"");
    let (hours, minutes) = rest.split_once(':').ok_or_else(invalid)?;
    let hours = two_digits(hours).filter(|h| *h <= 14).ok_or_else(invalid)?;
    let minutes = two_digits(minutes)
        .filter(|m| *m < 60)
        .ok_or_else(invalid)?;
    FixedOffset::east_opt(sign * (hours * 3600 + minutes * 60)).ok_or_else(invalid)
}

fn two_digits(text: &str) -> Option<i32> {
    if text.len() == 2 && text.bytes().all(|b| b.is_ascii_digit()) {
        text.parse().ok()
    } else {
        None
    }
}

/// Parses a 24-hour `HH:MM` clock time.
fn parse_clock(text: &str) -> Result<NaiveTime, String> {
    let invalid = || format!("time \"{text}\" must be 24-hour HH:MM, like \"09:00\"");
    let (hours, minutes) = text.split_once(':').ok_or_else(invalid)?;
    let hours = u32::try_from(two_digits(hours).ok_or_else(invalid)?).map_err(|_| invalid())?;
    let minutes = u32::try_from(two_digits(minutes).ok_or_else(invalid)?).map_err(|_| invalid())?;
    NaiveTime::from_hms_opt(hours, minutes, 0).ok_or_else(invalid)
}

/// Parses a short duration: a whole number followed by `s`, `m`, `h` or `d`,
/// such as `90s`, `5m`, `24h` or `7d`. At most 30 days.
pub(crate) fn parse_duration(text: &str) -> Result<TimeDelta, String> {
    let invalid = || format!("duration \"{text}\" must look like 30s, 5m, 24h or 7d");
    let text = text.trim();
    let unit = text.chars().last().ok_or_else(invalid)?;
    let number = &text[..text.len() - unit.len_utf8()];
    if number.is_empty() || !number.bytes().all(|b| b.is_ascii_digit()) || number.len() > 7 {
        return Err(invalid());
    }
    let number: i64 = number.parse().map_err(|_| invalid())?;
    let seconds = match unit {
        's' => number,
        'm' => number * 60,
        'h' => number * 3600,
        'd' => number * 86_400,
        _ => return Err(invalid()),
    };
    if seconds == 0 || seconds > 30 * 86_400 {
        return Err(format!("duration \"{text}\" must be between 1s and 30d"));
    }
    Ok(TimeDelta::seconds(seconds))
}

#[cfg(test)]
mod tests {
    use super::*;
    use serde_json::json;

    fn at(text: &str) -> DateTime<Utc> {
        DateTime::parse_from_rfc3339(text)
            .expect("valid timestamp")
            .with_timezone(&Utc)
    }

    #[test]
    fn daily_schedule_in_a_fixed_offset() {
        let schedule = Schedule::parse(&json!({"daily": "09:00", "tz": "+05:30"})).unwrap();
        // 09:00 in +05:30 is 03:30 UTC.
        assert_eq!(
            schedule.last_due(at("2026-12-22T04:00:00Z")),
            at("2026-12-22T03:30:00Z")
        );
        assert_eq!(
            schedule.last_due(at("2026-12-22T03:00:00Z")),
            at("2026-12-21T03:30:00Z")
        );
        assert_eq!(
            schedule.next_due(at("2026-12-22T03:00:00Z")),
            at("2026-12-22T03:30:00Z")
        );
        assert_eq!(schedule.describe(), "daily 09:00 +05:30");
    }

    #[test]
    fn offset_can_move_the_local_date() {
        // 01:00 at -05:00 is 06:00 UTC on the same local day.
        let schedule = Schedule::parse(&json!({"daily": "01:00", "tz": "-05:00"})).unwrap();
        assert_eq!(
            schedule.last_due(at("2026-12-22T05:30:00Z")),
            at("2026-12-21T06:00:00Z")
        );
        assert_eq!(
            schedule.last_due(at("2026-12-22T06:00:00Z")),
            at("2026-12-22T06:00:00Z")
        );
    }

    #[test]
    fn weekly_schedule_finds_the_previous_weekday() {
        // 2026-12-22 is a Tuesday.
        let schedule = Schedule::parse(&json!({"weekly": "mon 09:00"})).unwrap();
        assert_eq!(
            schedule.last_due(at("2026-12-22T12:00:00Z")),
            at("2026-12-21T09:00:00Z")
        );
        assert_eq!(
            schedule.last_due(at("2026-12-21T08:59:00Z")),
            at("2026-12-14T09:00:00Z")
        );
        assert_eq!(
            schedule.next_due(at("2026-12-22T12:00:00Z")),
            at("2026-12-28T09:00:00Z")
        );
    }

    #[test]
    fn rejects_cron_named_zones_and_bad_times() {
        let cron = Schedule::parse(&json!({"cron": "0 9 * * *"})).unwrap_err();
        assert!(cron.contains("cron expressions are not supported"));
        let named = Schedule::parse(&json!({"daily": "09:00", "tz": "Asia/Kolkata"})).unwrap_err();
        assert!(named.contains("no tz database"));
        assert!(Schedule::parse(&json!({"daily": "9:00"})).is_err());
        assert!(Schedule::parse(&json!({"daily": "24:00"})).is_err());
        assert!(Schedule::parse(&json!({"daily": "09:00", "weekly": "mon 09:00"})).is_err());
        assert!(Schedule::parse(&json!({"daily": "09:00", "at": "x"})).is_err());
        assert!(Schedule::parse(&json!({"weekly": "funday 09:00"})).is_err());
        assert!(parse_offset("+15:00").is_err());
        assert!(parse_offset("+0530").is_err());
    }

    #[test]
    fn durations() {
        assert_eq!(parse_duration("5m"), Ok(TimeDelta::minutes(5)));
        assert_eq!(parse_duration("24h"), Ok(TimeDelta::hours(24)));
        assert_eq!(parse_duration("90s"), Ok(TimeDelta::seconds(90)));
        assert!(parse_duration("0m").is_err());
        assert!(parse_duration("31d").is_err());
        assert!(parse_duration("5 m").is_err());
        assert!(parse_duration("m").is_err());
        assert!(parse_duration("5w").is_err());
    }
}
