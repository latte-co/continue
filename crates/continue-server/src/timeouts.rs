//! Server-side timeout policy resolution with per-connection task-local scoping.
//!
//! Each daemon initializes its baseline from `TimeoutPolicy::from_env()`. When a
//! client advertises a host `TimeoutProfile` in `Request::Hello`, that connection's
//! dispatched RPCs run inside `timeouts::scope(...)` with the negotiated policy, and
//! the daemon-wide background policy (used by async turn snapshots) conservatively
//! adopts `max_with` so slow-disk Devbox hosts get matching snapshot budgets without
//! requiring manual remote environment configuration.
use continue_protocol::{TimeoutPolicy, TimeoutProfile};
use std::{
    future::Future,
    sync::{OnceLock, RwLock},
};

static DAEMON_POLICY: OnceLock<RwLock<TimeoutPolicy>> = OnceLock::new();

tokio::task_local! {
    static REQUEST_POLICY: TimeoutPolicy;
}

fn daemon_lock() -> &'static RwLock<TimeoutPolicy> {
    DAEMON_POLICY.get_or_init(|| RwLock::new(TimeoutPolicy::from_env()))
}

/// Active daemon-wide baseline policy (used by background tasks outside an RPC scope).
pub fn daemon_policy() -> TimeoutPolicy {
    *daemon_lock().read().unwrap_or_else(|e| e.into_inner())
}

/// Negotiate a per-connection policy from a client's advertised `TimeoutProfile`
/// while honoring local `CONTINUE_TIMEOUT_*` / `CONTINUE_SNAPSHOT_*` env overrides,
/// and conservatively update the daemon background snapshot baseline.
pub fn adopt_client_profile(profile: TimeoutProfile) -> TimeoutPolicy {
    let conn_policy = TimeoutPolicy::from_env_with_profile(Some(profile));
    let mut guard = daemon_lock().write().unwrap_or_else(|e| e.into_inner());
    *guard = guard.max_with(conn_policy);
    conn_policy
}

/// Effective policy for the current async task (request-scoped when inside an RPC,
/// falling back to the daemon baseline for background actors and tests).
pub fn current() -> TimeoutPolicy {
    REQUEST_POLICY
        .try_with(|p| *p)
        .unwrap_or_else(|_| daemon_policy())
}

/// Execute `fut` with a request-scoped `TimeoutPolicy`.
pub async fn scope<F: Future>(policy: TimeoutPolicy, fut: F) -> F::Output {
    REQUEST_POLICY.scope(policy, fut).await
}

#[cfg(test)]
mod tests {
    use super::*;

    #[tokio::test]
    async fn scope_overrides_current_without_mutating_sibling_tasks() {
        let slow = TimeoutPolicy::for_profile(TimeoutProfile::SlowDisk);
        let high = TimeoutPolicy::for_profile(TimeoutProfile::HighLatency);
        let (a, b) = tokio::join!(
            scope(slow, async {
                tokio::task::yield_now().await;
                current()
            }),
            scope(high, async {
                tokio::task::yield_now().await;
                current()
            }),
        );
        assert_eq!(a, slow);
        assert_eq!(b, high);
    }
}
