//! A mirror of JavaScript's global `parseInt`, which the TypeScript CLI uses
//! for numbered prompt choices (radix 10) and for `validate --last`. Commander
//! calls the `--last` coercer as `parseInt(value, previous)`, so only the
//! first occurrence parses with no radix; a repeat parses in the previous
//! value's radix, which this port does not mirror (README delta).

/// The radix argument the TypeScript call site passes.
#[derive(Debug, Clone, Copy, PartialEq, Eq)]
pub enum ParseIntRadix {
    /// `parseInt(value, 10)`.
    Decimal,
    /// `parseInt(value)`: decimal, or hexadecimal after a `0x`/`0X` prefix.
    Inferred,
}

/// Whitespace as JavaScript's `TrimStart` sees it: Rust's `White_Space` set
/// minus U+0085 (not JS whitespace) plus U+FEFF (JS whitespace).
fn is_js_whitespace(c: char) -> bool {
    c == '\u{FEFF}' || (c.is_whitespace() && c != '\u{85}')
}

/// `parseInt(value[, 10])`: leading JS whitespace is skipped, an optional sign
/// is read, and the longest run of ASCII digits in the radix is taken,
/// ignoring whatever follows (`3x` is 3). `None` where JS yields `NaN`.
/// JS numbers never overflow, so a value beyond `i64` saturates.
pub fn js_parse_int(value: &str, radix: ParseIntRadix) -> Option<i64> {
    let unsigned = value.trim_start_matches(is_js_whitespace);
    let (is_negative, unsigned) = match unsigned.as_bytes().first() {
        Some(b'-') => (true, &unsigned[1..]),
        Some(b'+') => (false, &unsigned[1..]),
        _ => (false, unsigned),
    };
    let (base, digits) = match (radix, unsigned.get(..2)) {
        (ParseIntRadix::Inferred, Some("0x" | "0X")) => (16, &unsigned[2..]),
        _ => (10, unsigned),
    };
    let digit_count = digits
        .find(|c: char| !c.is_digit(base))
        .unwrap_or(digits.len());
    let digits = &digits[..digit_count];
    if digits.is_empty() {
        return None;
    }
    let magnitude = i64::from_str_radix(digits, base).unwrap_or(i64::MAX);
    Some(if is_negative { -magnitude } else { magnitude })
}

#[cfg(test)]
mod tests {
    use super::*;

    use ParseIntRadix::{Decimal, Inferred};

    #[test]
    fn takes_the_leading_number_after_whitespace_and_sign() {
        for (value, expected) in [
            ("12", 12),
            ("007", 7),
            ("12abc", 12),
            ("+3", 3),
            ("-3", -3),
            (" \t\n2", 2),
            ("\u{FEFF}\u{A0}5", 5),
            ("1e3", 1),
            ("1.9", 1),
        ] {
            assert_eq!(js_parse_int(value, Decimal), Some(expected), "{value:?}");
            assert_eq!(js_parse_int(value, Inferred), Some(expected), "{value:?}");
        }
    }

    #[test]
    fn is_nan_without_a_leading_digit() {
        for value in ["", "abc", "-", "+", "--1", "\u{85}3", "\u{663}"] {
            assert_eq!(js_parse_int(value, Decimal), None, "{value:?}");
            assert_eq!(js_parse_int(value, Inferred), None, "{value:?}");
        }
    }

    #[test]
    fn reads_hex_only_when_the_radix_is_inferred() {
        assert_eq!(js_parse_int("0x10", Inferred), Some(16));
        assert_eq!(js_parse_int("0XfF", Inferred), Some(255));
        assert_eq!(js_parse_int("-0x2", Inferred), Some(-2));
        assert_eq!(js_parse_int("0x", Inferred), None);
        assert_eq!(js_parse_int("0x10", Decimal), Some(0));
    }

    #[test]
    fn saturates_beyond_i64() {
        let huge = "99999999999999999999999";
        assert_eq!(js_parse_int(huge, Decimal), Some(i64::MAX));
        assert_eq!(js_parse_int(&format!("-{huge}"), Decimal), Some(-i64::MAX));
    }
}
