//! JavaScript's whitespace class (`String.prototype.trim`, regex `\s`), for
//! code that mirrors a TS `.trim()` or `\s`. Rust's `White_Space` set
//! (`char::is_whitespace`, `str::trim`, regex `\s`) differs in two code
//! points: it includes U+0085, which JS does not, and lacks U+FEFF (the
//! byte-order mark), which JS includes.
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

/// JS regex `\s` as a regex-crate character class.
pub(crate) const JS_WHITESPACE_CLASS: &str = r"[[\s\x{FEFF}]--\x{85}]";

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
    fn regex_class_agrees_with_the_predicate() {
        let class = Regex::new(&format!("^{JS_WHITESPACE_CLASS}$")).expect("valid regex");
        for c in [
            '\u{FEFF}', ' ', '\t', '\u{A0}', '\u{3000}', '\u{85}', 'x', '\u{200B}',
        ] {
            assert_eq!(class.is_match(&c.to_string()), is_js_whitespace(c), "{c:?}");
        }
    }
}
