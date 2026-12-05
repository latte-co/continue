//! Modular server E2E suite: `e2e_opencode`.
mod common;
pub use common::*;
#[path = "support/opencode.rs"]
mod opencode_e2e;
