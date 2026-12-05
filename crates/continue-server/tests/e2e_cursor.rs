//! Modular server E2E suite: `e2e_cursor`.
mod common;
pub use common::*;
#[path = "support/cursor.rs"]
mod cursor_e2e;
