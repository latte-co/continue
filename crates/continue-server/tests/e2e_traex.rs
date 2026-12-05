//! Modular server E2E suite: `e2e_traex`.
mod common;
pub use common::*;
#[path = "support/traex.rs"]
mod traex_e2e;
