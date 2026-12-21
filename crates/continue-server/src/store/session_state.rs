//! Per-session revisions. Readers copy a snapshot before doing I/O or awaiting.
use super::{StateHub, Store};
use anyhow::Result;
use continue_protocol::{EventKind, Status};
use std::{
    collections::HashMap,
    sync::{
        Arc, Mutex,
        atomic::{AtomicBool, Ordering},
    },
};
use tokio::sync::watch;

#[derive(Clone, Debug)]
pub(crate) struct Execution {
    pub status: Status,
    pub user_seq: i64,
    pub queue_idle: bool,
    pub needs_input: bool,
}

pub(super) fn affects_execution(event: &EventKind) -> bool {
    matches!(
        event,
        EventKind::State { .. }
            | EventKind::User { .. }
            | EventKind::QueuedMessageSent { .. }
            | EventKind::Approval { .. }
            | EventKind::ApprovalResolved { .. }
            | EventKind::Question { .. }
            | EventKind::QuestionResolved { .. }
    )
}

// Only the actor owns the control channel. These shared bits cannot keep it alive.
struct Live {
    safe: Arc<AtomicBool>,
    open: Arc<AtomicBool>,
    last_poll: Arc<Mutex<Option<tokio::time::Instant>>>,
}

#[derive(Default)]
pub(super) struct Sessions {
    live: Mutex<HashMap<String, Live>>,
    content: Mutex<HashMap<String, watch::Sender<()>>>,
    execution: Mutex<HashMap<String, watch::Sender<Option<Execution>>>>,
}

fn subscribe<T: Default>(
    slots: &Mutex<HashMap<String, watch::Sender<T>>>,
    id: &str,
) -> watch::Receiver<T> {
    let mut map = slots.lock().unwrap_or_else(|e| e.into_inner());
    if map.get(id).is_none_or(|tx| tx.receiver_count() == 0) {
        map.retain(|_, tx| tx.receiver_count() > 0);
    }
    map.entry(id.into())
        .or_insert_with(|| watch::channel(T::default()).0)
        .subscribe()
}

impl Sessions {
    pub(super) fn content_changed(&self, id: &str) {
        if let Some(tx) = self
            .content
            .lock()
            .unwrap_or_else(|e| e.into_inner())
            .get(id)
        {
            tx.send_replace(());
        }
    }
}

impl StateHub {
    pub fn subscribe_content(&self, id: &str) -> watch::Receiver<()> {
        subscribe(&self.sessions.content, id)
    }

    pub fn runtime_status(&self, id: &str, status: &Status) -> (bool, bool) {
        let live = self.sessions.live.lock().unwrap_or_else(|e| e.into_inner());
        let run = live.get(id);
        (
            run.is_some_and(|r| r.open.load(Ordering::SeqCst)),
            status.active() || run.is_some_and(|r| !r.safe.load(Ordering::SeqCst)),
        )
    }

    pub fn touch(&self, id: &str) {
        let live = self.sessions.live.lock().unwrap_or_else(|e| e.into_inner());
        if let Some(r) = live.get(id)
            && let Ok(mut at) = r.last_poll.lock()
        {
            *at = Some(tokio::time::Instant::now());
        }
    }

    pub fn attach(&self, id: &str, run: &crate::runtime::Run) {
        self.sessions
            .live
            .lock()
            .unwrap_or_else(|e| e.into_inner())
            .insert(
                id.into(),
                Live {
                    safe: run.safe_to_close.clone(),
                    open: run.session_open.clone(),
                    last_poll: run.last_client_poll.clone(),
                },
            );
        self.actor_changed(id);
    }

    pub fn detach(&self, id: &str, safe: &Arc<AtomicBool>) {
        let mut live = self.sessions.live.lock().unwrap_or_else(|e| e.into_inner());
        // An old actor may still be closing after its replacement started.
        if live.get(id).is_some_and(|r| Arc::ptr_eq(safe, &r.safe)) {
            live.remove(id);
            drop(live);
            self.actor_changed(id);
        }
    }

    pub fn actor_changed(&self, id: &str) {
        if let Some(tx) = self
            .sessions
            .execution
            .lock()
            .unwrap_or_else(|e| e.into_inner())
            .get(id)
        {
            tx.send_modify(|_| {});
        }
        self.bump_runtime(id);
    }

    pub(super) fn invalidate_execution(&self) {
        for tx in self
            .sessions
            .execution
            .lock()
            .unwrap_or_else(|e| e.into_inner())
            .values()
        {
            tx.send_replace(None);
        }
    }
}

impl Store {
    // Install and seed under the writer guard so a concurrent commit cannot slip between them.
    pub fn subscribe_execution(&self, id: &str) -> watch::Receiver<Option<Execution>> {
        let mut rx = subscribe(&self.state_hub.sessions.execution, id);
        if rx.borrow().is_none() {
            self.publish_execution(id);
            rx.borrow_and_update();
        }
        rx
    }

    fn execution(&self, id: &str) -> Result<Execution> {
        // Re-subscribing after project removal must preserve the invalidation.
        let status = self.visible_session(id)?.status;
        let user_seq = crate::peer_sessions::latest_user_event_seq(self, id)?.unwrap_or(0);
        let (approval, question) = crate::peer_sessions::pending_input(self, id, user_seq)?;
        Ok(Execution {
            status,
            user_seq,
            queue_idle: self.queue_state(id)?.0 || !self.has_pending_queue(id)?,
            needs_input: approval || question,
        })
    }

    pub(crate) fn publish_execution(&self, id: &str) {
        if !self.db.is_autocommit() {
            return;
        }
        let tx = self
            .state_hub
            .sessions
            .execution
            .lock()
            .unwrap_or_else(|e| e.into_inner())
            .get(id)
            .filter(|tx| tx.receiver_count() > 0)
            .cloned();
        if let Some(tx) = tx {
            // A failed projection forces a targeted reconciliation, never a false completion.
            tx.send_replace(self.execution(id).ok());
        }
    }

    // Keep a separate writer cursor. A WAL reader can advance the host watermark first.
    pub(super) fn publish_content_changes(&self, seq: i64) {
        let after = self.published_content.replace(seq);
        if after == seq {
            return;
        }
        let slots = &self.state_hub.sessions.content;
        {
            let mut slots = slots.lock().unwrap_or_else(|e| e.into_inner());
            slots.retain(|_, tx| tx.receiver_count() != 0);
            if slots.is_empty() {
                return;
            }
        }
        let changed = || -> Result<()> {
            let mut stmt = self
                .db
                .prepare_cached("SELECT session_id FROM session_activity WHERE state_seq > ?1")?;
            let mut rows = stmt.query([after])?;
            while let Some(row) = rows.next()? {
                self.state_hub
                    .sessions
                    .content_changed(&row.get::<_, String>(0)?);
            }
            Ok(())
        };
        if changed().is_err() {
            for tx in slots.lock().unwrap_or_else(|e| e.into_inner()).values() {
                tx.send_replace(());
            }
        }
        // The host push task may have already consumed a WAL reader's notification.
        if self.state_hub.current_watermarks().0 >= seq as u64 {
            self.state_hub.notify.notify_waiters();
        }
    }
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn changes_survive_before_await_and_do_not_cross_sessions_or_streams() {
        let dir = tempfile::tempdir().unwrap();
        let mut store = Store::open(&dir.path().join("state.sqlite")).unwrap();
        let project = store.add_project(dir.path()).unwrap();
        let session = store
            .create_session(project.id.clone(), "codex".into())
            .unwrap();
        let other = store.create_session(project.id, "codex".into()).unwrap();
        store.publish_state_seq();
        let hub = store.state_hub();
        let mut content = hub.subscribe_content(&session.id);
        let execution = store.subscribe_execution(&session.id);
        store.state(&other.id, Status::Running, None).unwrap();
        store.publish_state_seq();
        assert!(!content.has_changed().unwrap());
        store
            .event(
                &session.id,
                EventKind::Text {
                    text: "delta".into(),
                },
            )
            .unwrap();
        store.publish_state_seq();
        assert!(content.has_changed().unwrap());
        content.borrow_and_update();
        assert!(!execution.has_changed().unwrap());
        hub.bump_runtime(&session.id);
        assert!(content.has_changed().unwrap());
        assert!(!execution.has_changed().unwrap());
        store
            .begin(&session.id, "first", "one", None, None, None, None)
            .unwrap();
        assert!(execution.has_changed().unwrap());
        let state = execution.borrow().clone().unwrap();
        assert!(state.user_seq > 0 && state.status.active());
        drop(execution);
        store.state(&session.id, Status::Completed, None).unwrap();
        let fresh = store.subscribe_execution(&session.id);
        assert_eq!(fresh.borrow().as_ref().unwrap().status, Status::Completed);
    }
}
