//! Port for rendering results (Strategy: text vs JSON).

use crate::types::output::{
    FormattableDoctorResult, FormattableQueryResult, FormattableStalenessResult,
    FormattableTraceResult, FormattableValidationResult, Severity, ValidationIssue,
};

#[derive(Debug, Clone, PartialEq, Eq)]
pub struct ErrorMessage {
    pub severity: Severity,
    /// Validation rule id (e.g. `intent-length`) when the message comes
    /// from a validation issue.
    pub rule: Option<String>,
    pub field: Option<String>,
    pub message: String,
}

impl ErrorMessage {
    pub fn error(message: impl Into<String>) -> Self {
        ErrorMessage {
            severity: Severity::Error,
            rule: None,
            field: None,
            message: message.into(),
        }
    }

    pub fn warning(message: impl Into<String>) -> Self {
        ErrorMessage {
            severity: Severity::Warning,
            rule: None,
            field: None,
            message: message.into(),
        }
    }
}

/// A validation issue is an error message carrying its rule id, so JSON
/// errors report `rule` exactly as success warnings and `lore validate` do.
impl From<&ValidationIssue> for ErrorMessage {
    fn from(issue: &ValidationIssue) -> Self {
        ErrorMessage {
            severity: issue.severity,
            rule: Some(issue.rule.clone()),
            field: None,
            message: issue.message.clone(),
        }
    }
}

pub trait OutputFormatter {
    fn format_query_result(&self, data: &FormattableQueryResult) -> String;
    fn format_validation_result(&self, data: &FormattableValidationResult) -> String;
    fn format_staleness_result(&self, data: &FormattableStalenessResult) -> String;
    fn format_trace_result(&self, data: &FormattableTraceResult) -> String;
    fn format_doctor_result(&self, data: &FormattableDoctorResult) -> String;
    /// `data` is merged into the JSON object; the text formatter ignores it.
    fn format_success(
        &self,
        message: &str,
        data: Option<&serde_json::Map<String, serde_json::Value>>,
    ) -> String;
    fn format_error(&self, code: i32, messages: &[ErrorMessage]) -> String;
    /// Advisory warnings for a command that still succeeds. Empty when there
    /// is nothing to print on stderr; callers print only a non-empty result.
    fn format_warnings(&self, messages: &[ErrorMessage]) -> String;
}
