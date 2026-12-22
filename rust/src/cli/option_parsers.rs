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
use std::path::PathBuf;

use crate::types::domain::TrailerKey;
use crate::util::duration::parse_duration_ms;
use crate::util::js_parse_int::{js_parse_int, ParseIntRadix};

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

/// Require a non-empty file path; returns the value unchanged. An empty value
/// (typically an unset shell variable such as `"$1"`) is an error rather than
/// "option not given", which would silently change what the command does.
pub fn parse_file_path(value: &str) -> Result<PathBuf, InvalidOptionValue> {
    if value.is_empty() {
        return Err(InvalidOptionValue(
            "Expected a file path, got an empty value".to_owned(),
        ));
    }
    Ok(PathBuf::from(value))
}

/// A count parsed the way TS's bare `parseInt` coercer (`validate --last`)
/// reads its first occurrence, reduced to what the caller uses: the positive
/// count, or 0 when JS would yield `NaN`, zero or a negative number. Never
/// fails, like the TS coercer; a huge value saturates. A repeated `--last`
/// is not mirrored: TS parses it in the previous value's radix.
pub fn parse_js_int_count(value: &str) -> Result<usize, Infallible> {
    Ok(js_parse_int(value, ParseIntRadix::Inferred)
        .filter(|count| *count > 0)
        .map_or(0, |count| usize::try_from(count).unwrap_or(usize::MAX)))
}

/// Trailers a query can select (`context --only`); Lore-id is on every atom.
pub const SELECTABLE_TRAILER_KEYS: [TrailerKey; 11] = [
    TrailerKey::Constraint,
    TrailerKey::Rejected,
    TrailerKey::Confidence,
    TrailerKey::ScopeRisk,
    TrailerKey::Reversibility,
    TrailerKey::Directive,
    TrailerKey::Tested,
    TrailerKey::NotTested,
    TrailerKey::Supersedes,
    TrailerKey::DependsOn,
    TrailerKey::Related,
];

/// A parsed comma-separated trailer key list, deduplicated in first-seen
/// order. A newtype so clap treats it as one value, not a multi-value option.
#[derive(Debug, Clone, PartialEq, Eq)]
pub struct TrailerKeyList(pub Vec<TrailerKey>);

/// Fold a trailer key to one spelling: `Not-tested`, `not-tested` and
/// `not_tested` match.
fn normalize_trailer_key(key: &str) -> String {
    key.trim().to_lowercase().replace('_', "-")
}

/// Parse a comma-separated list of trailer keys from `allowed`, such as
/// `constraint,rejected,directive`. Keys match case-insensitively, with `-`
/// or `_`; duplicates collapse. An empty list, an empty entry or a key
/// outside `allowed` fails, naming the allowed keys.
fn parse_trailer_key_list(
    value: &str,
    allowed: &[TrailerKey],
) -> Result<TrailerKeyList, InvalidOptionValue> {
    let mut selected: Vec<TrailerKey> = Vec::new();
    for entry in value.split(',') {
        let spelling = normalize_trailer_key(entry);
        let Some(key) = allowed
            .iter()
            .copied()
            .find(|key| normalize_trailer_key(key.as_str()) == spelling)
        else {
            let allowed_list = allowed
                .iter()
                .map(|key| normalize_trailer_key(key.as_str()))
                .collect::<Vec<_>>()
                .join(", ");
            return Err(InvalidOptionValue(format!(
                "Expected trailer keys from {allowed_list}, got \"{}\"",
                entry.trim()
            )));
        };
        if !selected.contains(&key) {
            selected.push(key);
        }
    }
    Ok(TrailerKeyList(selected))
}

/// `context --only`: any trailer except Lore-id.
pub fn parse_selectable_trailer_keys(value: &str) -> Result<TrailerKeyList, InvalidOptionValue> {
    parse_trailer_key_list(value, &SELECTABLE_TRAILER_KEYS)
}

/// `trace --only`: the reference relationships.
pub fn parse_reference_trailer_keys(value: &str) -> Result<TrailerKeyList, InvalidOptionValue> {
    parse_trailer_key_list(value, &TrailerKey::REFERENCE)
}

#[cfg(test)]
mod tests {
    use super::*;

    fn keys(list: &[TrailerKey]) -> Result<TrailerKeyList, InvalidOptionValue> {
        Ok(TrailerKeyList(list.to_vec()))
    }

    #[test]
    fn selectable_trailer_keys_are_every_lore_key_but_lore_id() {
        assert_eq!(SELECTABLE_TRAILER_KEYS[..], TrailerKey::ALL[1..]);
    }

    #[test]
    fn trailer_key_list_parses_any_spelling() {
        use TrailerKey::*;
        for (value, expected) in [
            (
                "constraint,rejected,directive",
                vec![Constraint, Rejected, Directive],
            ),
            ("Constraint", vec![Constraint]),
            ("CONSTRAINT", vec![Constraint]),
            ("not-tested", vec![NotTested]),
            ("not_tested", vec![NotTested]),
            ("Not-Tested", vec![NotTested]),
            ("scope_risk", vec![ScopeRisk]),
            (" constraint , rejected ", vec![Constraint, Rejected]),
        ] {
            assert_eq!(
                parse_selectable_trailer_keys(value),
                keys(&expected),
                "{value:?}"
            );
        }
    }

    #[test]
    fn trailer_key_list_collapses_duplicates_in_any_spelling() {
        assert_eq!(
            parse_selectable_trailer_keys("constraint,Constraint,CONSTRAINT,rejected"),
            keys(&[TrailerKey::Constraint, TrailerKey::Rejected])
        );
    }

    #[test]
    fn trailer_key_list_rejects_naming_the_entry_and_the_allowed_keys() {
        for (value, entry) in [
            ("", ""),
            ("constraint,", ""),
            ("foo", "foo"),
            ("constraint,bogus", "bogus"),
            ("lore-id", "lore-id"),
            ("Lore-id", "Lore-id"),
        ] {
            assert_eq!(
                parse_selectable_trailer_keys(value).unwrap_err().to_string(),
                format!(
                    "Expected trailer keys from constraint, rejected, confidence, scope-risk, reversibility, directive, tested, not-tested, supersedes, depends-on, related, got \"{entry}\""
                ),
                "{value:?}"
            );
        }
    }

    #[test]
    fn reference_trailer_key_list_accepts_the_three_relationships_in_any_spelling() {
        assert_eq!(
            parse_reference_trailer_keys("supersedes,Depends_On,RELATED"),
            keys(&[
                TrailerKey::Supersedes,
                TrailerKey::DependsOn,
                TrailerKey::Related
            ])
        );
    }

    #[test]
    fn reference_trailer_key_list_rejects_non_reference_keys() {
        for value in ["constraint", "directive"] {
            assert_eq!(
                parse_reference_trailer_keys(value).unwrap_err().to_string(),
                format!(
                    "Expected trailer keys from supersedes, depends-on, related, got \"{value}\""
                ),
            );
        }
    }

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
    fn file_path_returns_the_value_unchanged() {
        for good in [
            ".git/COMMIT_EDITMSG",
            "MSG",
            " ",
            "C:\\repo\\.git\\COMMIT_EDITMSG",
        ] {
            assert_eq!(parse_file_path(good), Ok(PathBuf::from(good)), "{good:?}");
        }
    }

    #[test]
    fn file_path_rejects_an_empty_value() {
        assert_eq!(
            parse_file_path("").unwrap_err().to_string(),
            "Expected a file path, got an empty value"
        );
    }

    #[test]
    fn js_int_count_keeps_positive_parse_int_results_and_zeroes_the_rest() {
        for (value, expected) in [("4", 4), ("3x", 3), ("0x10", 16), (" +2", 2)] {
            assert_eq!(parse_js_int_count(value), Ok(expected), "{value:?}");
        }
        for value in ["", "abc", "-1", "-0x2", "0", "--strict"] {
            assert_eq!(parse_js_int_count(value), Ok(0), "{value:?}");
        }
    }

    #[test]
    fn values_beyond_usize_saturate_like_js_numbers() {
        let huge = "99999999999999999999999";
        assert_eq!(parse_non_negative_int(huge), Ok(usize::MAX));
        assert_eq!(parse_positive_int(huge), Ok(usize::MAX));
    }
}
