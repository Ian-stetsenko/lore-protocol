//! Leaf utilities: constants, durations, error types, a JS `parseInt`
//! mirror, JS text semantics, numeric calendar dates, update-check gate.

pub mod constants;
pub mod duration;
pub mod errors;
pub mod js_parse_int;
pub mod js_text;
pub mod numeric_date;
pub mod update_check;

pub use errors::{LoreError, Result};
