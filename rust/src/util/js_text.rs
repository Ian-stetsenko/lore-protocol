//! JavaScript text semantics that Rust's differ from, for code that mirrors
//! a TS `.trim()` or regex:
//! - whitespace (`String.prototype.trim`, regex `\s`): Rust's `White_Space`
//!   set (`char::is_whitespace`, `str::trim`, regex `\s`) includes U+0085,
//!   which JS does not, and lacks U+FEFF (the byte-order mark), which JS
//!   includes;
//! - regex `.`: JS stops at every line terminator (`\n`, `\r`, U+2028,
//!   U+2029), the regex crate only at `\n`.
//!
//! Pure module: no I/O.

/// Whether `c` is whitespace to JavaScript (`WhiteSpace` or
/// `LineTerminator`).
pub(crate) fn is_js_whitespace(c: char) -> bool {
    c == '\u{FEFF}' || (c.is_whitespace() && c != '\u{85}')
}

/// `value.trim()` as JavaScript computes it.
pub(crate) fn js_trim(value: &str) -> &str {
    value.trim_matches(is_js_whitespace)
}

/// `value.trimEnd()` as JavaScript computes it.
pub(crate) fn js_trim_end(value: &str) -> &str {
    value.trim_end_matches(is_js_whitespace)
}

/// `value.trimStart()` as JavaScript computes it.
pub(crate) fn js_trim_start(value: &str) -> &str {
    value.trim_start_matches(is_js_whitespace)
}

/// JS `text.replace(/\r+(?=\n|$)/g, '')`: drop every run of carriage returns
/// that ends a line or the text.
pub(crate) fn strip_line_end_carriage_returns(text: &str) -> String {
    let mut out = String::with_capacity(text.len());
    let mut pending_cr = 0usize;
    for ch in text.chars() {
        match ch {
            '\r' => pending_cr += 1,
            '\n' => {
                pending_cr = 0;
                out.push('\n');
            }
            other => {
                out.extend(std::iter::repeat_n('\r', pending_cr));
                pending_cr = 0;
                out.push(other);
            }
        }
    }
    out
}

/// JS regex `\s` as a regex-crate character class.
pub(crate) const JS_WHITESPACE_CLASS: &str = r"[[\s\x{FEFF}]--\x{85}]";

/// JS regex `.` (without the `s` flag) as a regex-crate character class.
pub(crate) const JS_DOT_CLASS: &str = r"[^\n\r\x{2028}\x{2029}]";

#[cfg(test)]
mod tests {
    use regex::Regex;

    use super::*;

    #[test]
    fn matches_js_whitespace_and_line_terminators() {
        for c in [
            ' ', '\t', '\n', '\r', '\u{B}', '\u{C}', '\u{A0}', '\u{1680}', '\u{2000}', '\u{200A}',
            '\u{2028}', '\u{2029}', '\u{202F}', '\u{205F}', '\u{3000}', '\u{FEFF}',
        ] {
            assert!(is_js_whitespace(c), "{c:?}");
        }
    }

    #[test]
    fn excludes_next_line_and_non_whitespace() {
        for c in ['\u{85}', '\u{200B}', 'x', '0'] {
            assert!(!is_js_whitespace(c), "{c:?}");
        }
    }

    #[test]
    fn trims_a_byte_order_mark_but_keeps_next_line() {
        assert_eq!(js_trim("\u{FEFF} feat: x \r"), "feat: x");
        assert_eq!(js_trim("\u{85}feat: x\u{85}"), "\u{85}feat: x\u{85}");
        assert_eq!(js_trim_end("feat: x\u{FEFF}\n\n"), "feat: x");
        assert_eq!(js_trim_end(" feat\u{85}"), " feat\u{85}");
    }

    #[test]
    fn dot_class_stops_at_every_js_line_terminator() {
        let dot = Regex::new(&format!("^{JS_DOT_CLASS}$")).expect("valid regex");
        for c in ['\n', '\r', '\u{2028}', '\u{2029}'] {
            assert!(!dot.is_match(&c.to_string()), "{c:?}");
        }
        for c in ['x', ' ', '\t', '\u{85}', '\u{FEFF}'] {
            assert!(dot.is_match(&c.to_string()), "{c:?}");
        }
    }

    #[test]
    fn regex_class_agrees_with_the_predicate() {
        let class = Regex::new(&format!("^{JS_WHITESPACE_CLASS}$")).expect("valid regex");
        for c in [
            '\u{FEFF}', ' ', '\t', '\u{A0}', '\u{3000}', '\u{85}', 'x', '\u{200B}',
        ] {
            assert_eq!(class.is_match(&c.to_string()), is_js_whitespace(c), "{c:?}");
        }
    }
}
