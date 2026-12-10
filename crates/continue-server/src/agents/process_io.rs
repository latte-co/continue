//! Diagnostics draining for child-process pipes.

use tokio::io::{AsyncRead, AsyncReadExt};

/// Drain a pipe to EOF while retaining only a bounded prefix for diagnostics.
///
/// Continuing to read after the retention limit prevents a verbose child from
/// blocking on a full stderr pipe during an RPC probe.
pub(crate) async fn drain_bounded<R>(mut reader: R, limit: usize) -> Vec<u8>
where
    R: AsyncRead + Unpin,
{
    let mut retained = Vec::new();
    let mut chunk = [0_u8; 8192];
    loop {
        let read = match reader.read(&mut chunk).await {
            Ok(0) => break,
            Ok(read) => read,
            Err(_) => break,
        };
        let remaining = limit.saturating_sub(retained.len());
        if remaining > 0 {
            retained.extend_from_slice(&chunk[..read.min(remaining)]);
        }
    }
    retained
}

#[cfg(test)]
mod tests {
    use super::*;
    use tokio::io::AsyncWriteExt;

    #[tokio::test]
    async fn continues_draining_after_retained_prefix_is_full() {
        let (mut writer, reader) = tokio::io::duplex(32);
        let task = tokio::spawn(drain_bounded(reader, 8));
        tokio::time::timeout(std::time::Duration::from_secs(1), async {
            writer.write_all(b"retained-and-discarded").await.unwrap();
            drop(writer);
        })
        .await
        .expect("writer should not block after retention is full");
        let retained = tokio::time::timeout(std::time::Duration::from_secs(1), task)
            .await
            .unwrap()
            .unwrap();
        assert_eq!(retained, b"retained");
    }
}
