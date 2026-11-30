//! Parses raw trailer text into [`LoreTrailers`] and serializes back.
//!
//! Only parsing and serialization live here: no git interaction. The parser
//! knows trailer-format and vocabulary rules but builds no validation
//! issues: `parse` silently drops invalid enum values, and
//! [`TrailerParser::find_invalid_enum_values`] lists them for the
//! `Validator`.
//!
//! Every method that reads message text accepts LF or CRLF line endings, so
//! callers (hook-mode message files, `git log` output) need not normalise.

use std::borrow::Cow;
use std::sync::LazyLock;

use indexmap::IndexMap;
use regex::Regex;

use crate::types::custom_trailer_collection::CustomTrailerCollection;
use crate::types::domain::{
    ConfidenceLevel, InvalidEnumValue, LoreTrailers, ReversibilityLevel, ScopeRiskLevel, TrailerKey,
};
use crate::util::constants::enum_values_for;
use crate::util::js_whitespace::{js_trim, js_trim_end, JS_WHITESPACE_CLASS};

/// `\s` after the colon is JavaScript's whitespace class, as in TS.
static TRAILER_LINE_PATTERN: LazyLock<Regex> = LazyLock::new(|| {
    Regex::new(&format!(
        r"^([A-Za-z][A-Za-z0-9-]*):{JS_WHITESPACE_CLASS}*(.*)$"
    ))
    .expect("valid regex")
});
static CONTINUATION_LINE_PATTERN: LazyLock<Regex> =
    LazyLock::new(|| Regex::new(r"^[ \t]+(.*)$").expect("valid regex"));
static PARAGRAPH_BREAK: LazyLock<Regex> =
    LazyLock::new(|| Regex::new(r"\n\n+").expect("valid regex"));
/// Carriage returns that end a line: before a line feed or at the end of the
/// text. The line ending is captured because the regex crate has no
/// lookahead (TS: `/\r+(?=\n|$)/g`).
static LINE_ENDING_CARRIAGE_RETURNS: LazyLock<Regex> =
    LazyLock::new(|| Regex::new(r"\r+(\n|$)").expect("valid regex"));

/// Convert CRLF line endings (also CRCRLF and a lone trailing CR) to LF.
/// Messages written on Windows reach the parser with CRLF; without this the
/// paragraph split misses the trailer block and every value keeps a `\r`.
/// Only line-ending CRs go.
fn normalize_line_endings(text: &str) -> Cow<'_, str> {
    LINE_ENDING_CARRIAGE_RETURNS.replace_all(text, "${1}")
}

/// A `Key: value` pair extracted from a trailer block, with continuation
/// lines already folded in.
#[derive(Debug, Clone, PartialEq, Eq)]
pub struct TrailerEntry {
    pub key: String,
    pub value: String,
}

#[derive(Debug, Clone, Copy, Default)]
pub struct TrailerParser;

impl TrailerParser {
    pub fn new() -> Self {
        TrailerParser
    }

    /// Parse a raw trailer block (multi-line) into [`LoreTrailers`].
    ///
    /// Lines in `Key: Value` format are trailers; lines starting with
    /// whitespace continue the previous value. Array trailers may repeat;
    /// enum trailers keep the last *valid* value seen; `Lore-id` keeps the
    /// last value. Unknown keys go to `custom` when `custom_keys` is empty
    /// (accept all) or lists the key.
    pub fn parse(&self, raw_trailers: &str, custom_keys: &[String]) -> LoreTrailers {
        let mut trailers = LoreTrailers::default();
        let mut custom: IndexMap<String, Vec<String>> = IndexMap::new();

        for TrailerEntry { key, value } in
            self.parse_lines_to_entries(split_lines(raw_trailers).iter().map(String::as_str))
        {
            let value = js_trim(&value);
            match TrailerKey::parse(&key) {
                Some(TrailerKey::LoreId) => trailers.lore_id = value.to_owned(),
                Some(k) if k.is_array() => {
                    if let Some(values) = trailers.array_values_mut(k) {
                        values.push(value.to_owned());
                    }
                }
                Some(TrailerKey::Confidence) => {
                    if let Some(level) = ConfidenceLevel::parse(value) {
                        trailers.confidence = Some(level);
                    }
                }
                Some(TrailerKey::ScopeRisk) => {
                    if let Some(level) = ScopeRiskLevel::parse(value) {
                        trailers.scope_risk = Some(level);
                    }
                }
                Some(TrailerKey::Reversibility) => {
                    if let Some(level) = ReversibilityLevel::parse(value) {
                        trailers.reversibility = Some(level);
                    }
                }
                Some(_) => {}
                None => {
                    if custom_keys.is_empty() || custom_keys.contains(&key) {
                        custom.entry(key).or_default().push(value.to_owned());
                    }
                }
            }
        }

        trailers.custom = CustomTrailerCollection::new(custom);
        trailers
    }

    /// Every enum trailer line (`Confidence`, `Scope-risk`, `Reversibility`)
    /// in a raw trailer block whose trimmed value is not an allowed value, in
    /// document order. Matching is case-sensitive; an empty value is reported
    /// as `""`.
    ///
    /// `parse` drops such values, so validation must inspect the raw block.
    pub fn find_invalid_enum_values(&self, raw_trailers: &str) -> Vec<InvalidEnumValue> {
        self.parse_lines_to_entries(split_lines(raw_trailers).iter().map(String::as_str))
            .into_iter()
            .filter_map(|TrailerEntry { key, value }| {
                let key = TrailerKey::parse(&key)?;
                let allowed = enum_values_for(key)?;
                let value = js_trim(&value);
                (!allowed.contains(&value)).then(|| InvalidEnumValue {
                    key,
                    value: value.to_owned(),
                })
            })
            .collect()
    }

    /// Serialize trailers to git trailer format, one `Key: Value` per line.
    /// Order: `Lore-id`, array trailers, enum trailers, custom trailers.
    pub fn serialize(&self, trailers: &LoreTrailers) -> String {
        let mut lines: Vec<String> = Vec::new();

        if !trailers.lore_id.is_empty() {
            lines.push(format!("Lore-id: {}", trailers.lore_id));
        }

        for key in TrailerKey::ARRAY {
            if let Some(values) = trailers.array_values(key) {
                for value in values {
                    lines.push(format!("{key}: {value}"));
                }
            }
        }

        for key in TrailerKey::ENUM {
            if let Some(value) = trailers.enum_value(key) {
                lines.push(format!("{key}: {value}"));
            }
        }

        for (key, values) in &trailers.custom {
            for value in values {
                lines.push(format!("{key}: {value}"));
            }
        }

        lines.join("\n")
    }

    /// Whether any line of `text` is a trailer with a known Lore key.
    pub fn contains_lore_trailers(&self, text: &str) -> bool {
        split_lines(text).iter().any(|line| {
            TRAILER_LINE_PATTERN
                .captures(line)
                .map(|c| TrailerKey::parse(&c[1]).is_some())
                .unwrap_or(false)
        })
    }

    /// Extract the trailer block (last paragraph) from a full commit message.
    ///
    /// Returns an empty string when the last paragraph has no `Key: Value`
    /// line or contains a line that is neither a trailer nor a continuation.
    pub fn extract_trailer_block(&self, full_message: &str) -> String {
        let normalized = normalize_line_endings(full_message);
        let trimmed = js_trim_end(&normalized);
        if trimmed.is_empty() {
            return String::new();
        }

        let last_paragraph = PARAGRAPH_BREAK.split(trimmed).last().unwrap_or("");
        let lines: Vec<&str> = last_paragraph.split('\n').collect();

        let has_trailer_line = lines.iter().any(|l| TRAILER_LINE_PATTERN.is_match(l));
        if !has_trailer_line {
            return String::new();
        }

        let all_trailer_shaped = lines.iter().all(|l| {
            TRAILER_LINE_PATTERN.is_match(l)
                || CONTINUATION_LINE_PATTERN.is_match(l)
                || js_trim(l).is_empty()
        });
        if !all_trailer_shaped {
            return String::new();
        }

        last_paragraph.to_owned()
    }

    /// Fold lines into `Key: Value` entries. A continuation line (leading
    /// whitespace) appends to the previous entry with a single space.
    pub fn parse_lines_to_entries<'a>(
        &self,
        lines: impl IntoIterator<Item = &'a str>,
    ) -> Vec<TrailerEntry> {
        let mut entries: Vec<TrailerEntry> = Vec::new();

        for line in lines {
            if js_trim(line).is_empty() {
                continue;
            }

            if let Some(cont) = CONTINUATION_LINE_PATTERN.captures(line) {
                if let Some(last) = entries.last_mut() {
                    last.value = format!("{} {}", last.value, &cont[1]);
                    continue;
                }
            }

            if let Some(caps) = TRAILER_LINE_PATTERN.captures(line) {
                entries.push(TrailerEntry {
                    key: caps[1].to_owned(),
                    value: caps[2].to_owned(),
                });
            }
        }

        entries
    }
}

/// Split message text into lines, accepting LF or CRLF line endings.
fn split_lines(text: &str) -> Vec<String> {
    normalize_line_endings(text)
        .split('\n')
        .map(str::to_owned)
        .collect()
}

#[cfg(test)]
mod tests;
