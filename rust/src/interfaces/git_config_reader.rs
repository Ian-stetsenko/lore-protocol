//! Port for reading single git configuration values.
//!
//! SOLID: ISP -- callers that only need configuration (hook-mode validate)
//! do not depend on the whole `GitClient` surface.

use crate::util::Result;

pub trait GitConfigReader {
    /// The effective value of `key` (`git config --get <key>`), or `None`
    /// when it is not set.
    fn config(&self, key: &str) -> Result<Option<String>>;
}
