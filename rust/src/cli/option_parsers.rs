//! Option value parsers shared by subcommands (TS
//! `commands/helpers/option-parsers.ts`).
//!
//! Each parser fails with [`InvalidOptionValue`]. TS's coercers threw a plain
//! `Error` that its top-level handler rendered through the output formatter
//! (a JSON envelope under `--json`) with exit code 1, not as usage text; the
//! typed error lets the entry point tell these apart from clap's own usage
//! errors and do the same.

use std::convert::Infallible;
use std::fmt;

use crate::util::duration::parse_duration_ms;

/// An option value rejected by one of the parsers in this module. Holds the
/// complete, user-facing message.
#[derive(Debug, Clone, PartialEq, Eq)]
pub struct InvalidOptionValue(String);

impl fmt::Display for InvalidOptionValue {
    fn fmt(&self, f: &mut fmt::Formatter<'_>) -> fmt::Result {
        f.write_str(&self.0)
    }
}

impl std::error::Error for InvalidOptionValue {}

/// Digits only: no sign, decimal point, whitespace or trailing characters.
fn is_digits_only(value: &str) -> bool {
    !value.is_empty() && value.bytes().all(|b| b.is_ascii_digit())
}

/// A digits-only value as a number. JS `Number()` never overflows, so a value
/// beyond `usize` saturates instead of failing.
fn digits_to_usize(value: &str) -> usize {
    value.parse().unwrap_or(usize::MAX)
}

/// Parse a CLI value as a strict positive integer; rejects signs, trailing
/// characters and zero.
pub fn parse_positive_int(value: &str) -> Result<usize, InvalidOptionValue> {
    match is_digits_only(value).then(|| digits_to_usize(value)) {
        Some(n) if n >= 1 => Ok(n),
        _ => Err(InvalidOptionValue(format!(
            "Expected a positive integer, got \"{value}\""
        ))),
    }
}

/// Parse a CLI value as a strict non-negative integer (0 allowed); rejects
/// signs and trailing characters.
pub fn parse_non_negative_int(value: &str) -> Result<usize, InvalidOptionValue> {
    if !is_digits_only(value) {
        return Err(InvalidOptionValue(format!(
            "Expected a non-negative integer, got \"{value}\""
        )));
    }
    Ok(digits_to_usize(value))
}

/// Validate a CLI duration such as `30d`, `2w`, `6m` or `1y`; returns the
/// value unchanged.
pub fn parse_duration_option(value: &str) -> Result<String, InvalidOptionValue> {
    match parse_duration_ms(value) {
        Some(_) => Ok(value.to_owned()),
        None => Err(InvalidOptionValue(format!(
            "Expected a duration like 30d, 2w, 6m or 1y, got \"{value}\""
        ))),
    }
}

/// Whitespace as JavaScript's `TrimStart` sees it: Rust's `White_Space` set
/// minus U+0085 (not JS whitespace) plus U+FEFF (JS whitespace).
fn is_js_whitespace(c: char) -> bool {
    c == '\u{FEFF}' || (c.is_whitespace() && c != '\u{85}')
}

/// A count parsed the way TS's bare `parseInt` coercer (`validate --last`)
/// reads it, reduced to what the caller uses: the positive count, or 0 when
/// JS would yield `NaN`, zero or a negative number.
///
/// Mirrors `parseInt(value)` with no radix: leading JS whitespace is skipped,
/// an optional sign is read, `0x`/`0X` switches to hexadecimal, and the
/// longest run of digits is taken, ignoring whatever follows (`3x` is 3).
/// Never fails, like the TS coercer; a value beyond `usize` saturates.
pub fn parse_js_int_count(value: &str) -> Result<usize, Infallible> {
    let unsigned = value.trim_start_matches(is_js_whitespace);
    let (is_negative, unsigned) = match unsigned.as_bytes().first() {
        Some(b'-') => (true, &unsigned[1..]),
        Some(b'+') => (false, &unsigned[1..]),
        _ => (false, unsigned),
    };
    let (radix, digits) = match unsigned.get(..2) {
        Some("0x" | "0X") => (16, &unsigned[2..]),
        _ => (10, unsigned),
    };
    let digit_count = digits
        .find(|c: char| !c.is_digit(radix))
        .unwrap_or(digits.len());
    let digits = &digits[..digit_count];
    if is_negative || digits.is_empty() {
        return Ok(0);
    }
    Ok(usize::from_str_radix(digits, radix).unwrap_or(usize::MAX))
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn duration_option_accepts_durations_unchanged() {
        for good in ["30d", "2w", "6m", "1y", "0d"] {
            assert_eq!(parse_duration_option(good), Ok(good.to_owned()));
        }
    }

    #[test]
    fn duration_option_rejects_anything_else() {
        for bad in ["30", "x", "6M", "-1d", "", "\u{663}d"] {
            assert_eq!(
                parse_duration_option(bad).unwrap_err().to_string(),
                format!("Expected a duration like 30d, 2w, 6m or 1y, got \"{bad}\""),
            );
        }
    }

    #[test]
    fn positive_int_rejects_bad_values() {
        assert_eq!(parse_positive_int("5"), Ok(5));
        assert_eq!(parse_positive_int("007"), Ok(7));
        for bad in ["0", "5abc", "-1", "", " 3", "+3", "1.5"] {
            assert!(parse_positive_int(bad).is_err(), "{bad:?}");
        }
        assert_eq!(
            parse_positive_int("abc").unwrap_err().to_string(),
            "Expected a positive integer, got \"abc\""
        );
    }

    #[test]
    fn non_negative_int_accepts_zero_and_plain_digits() {
        assert_eq!(parse_non_negative_int("0"), Ok(0));
        assert_eq!(parse_non_negative_int("1"), Ok(1));
        assert_eq!(parse_non_negative_int("10"), Ok(10));
        assert_eq!(parse_non_negative_int("007"), Ok(7));
    }

    #[test]
    fn non_negative_int_rejects_signs_decimals_whitespace_and_trailing_characters() {
        for bad in ["x", "-1", "1.5", "3abc", " 3", "+3", ""] {
            assert_eq!(
                parse_non_negative_int(bad).unwrap_err().to_string(),
                format!("Expected a non-negative integer, got \"{bad}\""),
            );
        }
    }

    #[test]
    fn js_int_count_reads_a_leading_number_like_parse_int() {
        for (value, expected) in [
            ("4", 4),
            ("007", 7),
            ("3x", 3),
            ("+2", 2),
            (" \t\n2", 2),
            ("\u{FEFF}\u{A0}5", 5),
            ("1e3", 1),
            ("1.9", 1),
            ("0x10", 16),
            ("0XfF", 255),
        ] {
            assert_eq!(parse_js_int_count(value), Ok(expected), "{value:?}");
        }
    }

    #[test]
    fn js_int_count_is_zero_where_parse_int_is_nan_or_not_positive() {
        for value in [
            "", "abc", "-1", "-0x2", "0", "-", "0x", "--strict", "\u{85}3", "\u{663}",
        ] {
            assert_eq!(parse_js_int_count(value), Ok(0), "{value:?}");
        }
    }

    #[test]
    fn values_beyond_usize_saturate_like_js_numbers() {
        let huge = "99999999999999999999999";
        assert_eq!(parse_non_negative_int(huge), Ok(usize::MAX));
        assert_eq!(parse_positive_int(huge), Ok(usize::MAX));
        assert_eq!(parse_js_int_count(huge), Ok(usize::MAX));
    }
}
