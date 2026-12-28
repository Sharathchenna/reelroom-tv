//! Keeps a Windows host from sleeping while someone is using the Brain.
//!
//! A desktop that sleeps on its own counts only keyboard and mouse as activity, and one woken
//! over the network goes back to sleep within minutes. Requests and remote messages therefore
//! hold the system (never the display) awake, and a few quiet minutes let it sleep again.

use std::sync::OnceLock;
use std::sync::atomic::{AtomicU64, Ordering};
use std::time::Instant;

use axum::extract::Request;
use axum::middleware::Next;
use axum::response::Response;

/// Longer than any gap between a playing or open TV app's messages.
const QUIET_SECS: u64 = 180;

/// Seconds since process start of the last use, plus one so zero means never.
static LAST_USE: AtomicU64 = AtomicU64::new(0);

fn now_secs() -> u64 {
    static START: OnceLock<Instant> = OnceLock::new();
    START.get_or_init(Instant::now).elapsed().as_secs()
}

pub(crate) fn touch() {
    LAST_USE.store(now_secs() + 1, Ordering::Relaxed);
    #[cfg(windows)]
    windows::start();
}

pub(crate) async fn on_request(request: Request, next: Next) -> Response {
    touch();
    next.run(request).await
}

#[cfg_attr(not(windows), allow(dead_code))]
fn in_use(last_use: u64, now: u64) -> bool {
    last_use != 0 && now.saturating_sub(last_use - 1) < QUIET_SECS
}

#[cfg(windows)]
mod windows {
    use std::sync::Once;
    use std::sync::atomic::Ordering;
    use std::time::Duration;

    use windows_sys::Win32::System::Power::{
        ES_CONTINUOUS, ES_SYSTEM_REQUIRED, SetThreadExecutionState,
    };

    const CHECK: Duration = Duration::from_secs(15);

    /// The execution state belongs to the calling thread, so one thread owns it for good.
    pub(super) fn start() {
        static ONCE: Once = Once::new();
        ONCE.call_once(|| {
            let spawned = std::thread::Builder::new()
                .name("keep-awake".into())
                .spawn(|| {
                    let mut held = false;
                    loop {
                        let wanted = super::in_use(
                            super::LAST_USE.load(Ordering::Relaxed),
                            super::now_secs(),
                        );
                        if wanted != held {
                            let flags = if wanted {
                                ES_CONTINUOUS | ES_SYSTEM_REQUIRED
                            } else {
                                ES_CONTINUOUS
                            };
                            // SAFETY: takes flags by value and returns the previous state, 0 on failure.
                            if unsafe { SetThreadExecutionState(flags) } != 0 {
                                held = wanted;
                            }
                        }
                        std::thread::sleep(CHECK);
                    }
                });
            if let Err(err) = spawned {
                tracing::warn!(%err, "could not start the keep-awake thread");
            }
        });
    }
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn holds_while_in_use_and_releases_after_quiet() {
        assert!(!in_use(0, 0), "never used");
        assert!(in_use(1, 0), "used in the first second");
        assert!(in_use(101, 100 + QUIET_SECS - 1));
        assert!(!in_use(101, 100 + QUIET_SECS));
        touch();
        assert!(in_use(LAST_USE.load(Ordering::Relaxed), now_secs()));
    }
}
