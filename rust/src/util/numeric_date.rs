//! Recognises year-first numeric dates that git's date parser (approxidate)
//! reads as exactly the day and time they spell, so `--since` / `--until`
//! can skip the ref lookup for them even when a ref has the same name.
//!
//! Accepted: the whole value is year-month-day with one `-`, `/` or `.`
//! separator used twice (2026-01-31, 2026/1/31, 2026.01.31), the day exists
//! in that month (leap years count), the year is 1970-2099, and an optional
//! `T` time has hours 0-23, minutes and seconds 0-59, an optional fraction,
//! and `Z` or an offset up to 14 hours. Measured with `git rev-parse
//! --since` (table in `numeric_date/tests.rs`), git reads anything else in
//! this shape as another day or ignores the time.
//!
//! Year-last dates (31/12/2026, 01.02.2026) are not accepted: git's
//! day/month order for them depends on the separator and on the current
//! date. Returning false only means "not certainly a date": the caller
//! checks for a ref, and a value that is not a ref still reaches git as a
//! date.
//!
//! Pure module: no I/O.

use std::sync::LazyLock;

use chrono::NaiveDate;
use regex::Regex;

/// ASCII digits only, like the JS `\d` it mirrors (Rust `\d` is Unicode).
/// The regex crate has no backreferences, so both separators are captured
/// and compared in [`is_numeric_calendar_date`] (TS: `\2`).
static YEAR_FIRST_DATE: LazyLock<Regex> = LazyLock::new(|| {
    Regex::new(
        r"^([0-9]{4})([-/.])([0-9]{1,2})([-/.])([0-9]{1,2})(?:T([0-9]{1,2}):([0-9]{2})(?::([0-9]{2})(?:\.[0-9]+)?)?(Z|[+-][0-9]{2}:?[0-9]{2})?)?$",
    )
    .expect("valid regex")
});
static TIME_ZONE_OFFSET: LazyLock<Regex> =
    LazyLock::new(|| Regex::new(r"^[+-]([0-9]{2}):?([0-9]{2})$").expect("valid regex"));

const MIN_YEAR: u32 = 1970;
const MAX_YEAR: u32 = 2099;
const MAX_HOUR: u32 = 23;
const MAX_MINUTE: u32 = 59;
const MAX_OFFSET_HOURS: u32 = 14;

/// Whether `value` is a whole year-first date git reads as exactly that day
/// (and time); see the module docs.
pub fn is_numeric_calendar_date(value: &str) -> bool {
    let Some(caps) = YEAR_FIRST_DATE.captures(value) else {
        return false;
    };
    let number = |group: usize| caps.get(group).map(|m| digits(m.as_str()));
    let same_separator = caps[2] == caps[4];
    same_separator
        && is_valid_day(digits(&caps[1]), digits(&caps[3]), digits(&caps[5]))
        && is_valid_time(
            number(6),
            number(7),
            number(8),
            caps.get(9).map(|m| m.as_str()),
        )
}

/// A run of at most four ASCII digits as a number.
fn digits(value: &str) -> u32 {
    value.parse().expect("the pattern matched ASCII digits")
}

fn is_valid_day(year: u32, month: u32, day: u32) -> bool {
    (MIN_YEAR..=MAX_YEAR).contains(&year)
        && i32::try_from(year)
            .ok()
            .and_then(|year| NaiveDate::from_ymd_opt(year, month, day))
            .is_some()
}

fn is_valid_time(
    hour: Option<u32>,
    minute: Option<u32>,
    second: Option<u32>,
    zone: Option<&str>,
) -> bool {
    let Some(hour) = hour else {
        return true;
    };
    if hour > MAX_HOUR || minute.is_some_and(|minute| minute > MAX_MINUTE) {
        return false;
    }
    if second.is_some_and(|second| second > MAX_MINUTE) {
        return false;
    }
    zone.is_none_or(|zone| zone == "Z" || is_valid_offset(zone))
}

fn is_valid_offset(zone: &str) -> bool {
    TIME_ZONE_OFFSET
        .captures(zone)
        .is_some_and(|caps| digits(&caps[1]) <= MAX_OFFSET_HOURS && digits(&caps[2]) <= MAX_MINUTE)
}

#[cfg(test)]
mod tests;
