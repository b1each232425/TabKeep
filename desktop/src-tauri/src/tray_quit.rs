//! 只处理托盘主动退出。主窗口和每个便签窗口各自保存草稿，不在窗口间传递正文。
use std::{collections::HashSet, sync::Mutex, time::Duration};
use tauri::{AppHandle, Emitter, Manager, State, WebviewWindow};
use tauri_plugin_dialog::{
    DialogExt, MessageDialogButtons, MessageDialogKind, MessageDialogResult,
};
use tokio::sync::oneshot;

const DISCARD: &str = "放弃并退出";
const RETURN: &str = "返回窗口";

#[derive(Debug, PartialEq)]
enum Review {
    Ready,
    Check(String),
}

#[derive(Default)]
pub struct QuitState(Mutex<Option<Attempt>>);

struct Attempt {
    id: String,
    waiting: HashSet<String>,
    failed: Option<String>,
    done: Option<oneshot::Sender<()>>,
}

impl QuitState {
    fn start(&self, waiting: HashSet<String>) -> Option<(String, oneshot::Receiver<()>)> {
        let mut active = self.0.lock().ok()?;
        if active.is_some() {
            return None;
        }
        let id = uuid::Uuid::new_v4().to_string();
        let (done, rx) = oneshot::channel();
        *active = Some(Attempt {
            id: id.clone(),
            waiting,
            failed: None,
            done: Some(done),
        });
        Some((id, rx))
    }

    fn reply(&self, id: &str, label: &str, ready: bool) -> bool {
        let Ok(mut active) = self.0.lock() else {
            return false;
        };
        let Some(current) = active.as_mut() else {
            return false;
        };
        if current.id != id || current.done.is_none() || !current.waiting.remove(label) {
            return false;
        }
        if !ready && current.failed.is_none() {
            current.failed = Some(label.to_owned());
        }
        if current.waiting.is_empty() {
            if let Some(done) = current.done.take() {
                let _ = done.send(());
            }
        }
        true
    }

    fn review(&self, id: &str, completed: bool, added: Option<String>) -> Option<Review> {
        let mut active = self.0.lock().ok()?;
        let current = active.as_mut().filter(|item| item.id == id)?;
        current.done.take();
        let issue = current
            .failed
            .clone()
            .or_else(|| current.waiting.iter().next().cloned())
            .or(added)
            .or_else(|| (!completed).then(|| "main".into()));
        Some(issue.map_or(Review::Ready, Review::Check))
    }

    fn clear(&self, id: &str) -> bool {
        let Ok(mut active) = self.0.lock() else {
            return false;
        };
        if active.as_ref().map(|a| a.id.as_str()) != Some(id) {
            return false;
        }
        *active = None;
        true
    }
}

#[tauri::command]
pub fn finish_sticky_quit(
    window: WebviewWindow,
    state: State<'_, QuitState>,
    attempt: String,
    ready: bool,
) -> bool {
    // 只认可实际发出回执的窗口，过期回执不能替其他窗口授权退出。
    state.reply(&attempt, window.label(), ready)
}

fn editors(app: &AppHandle) -> HashSet<String> {
    app.webview_windows()
        .into_keys()
        .filter(|label| {
            label == "main" || label.starts_with(super::STICKY_NOTE_WINDOW_LABEL_PREFIX)
        })
        .collect()
}

fn cancel(app: &AppHandle, id: &str) {
    if app.state::<QuitState>().clear(id) {
        let _ = app.emit("tray-quit-cancelled", id);
    }
}

pub fn request(app: &AppHandle) {
    let labels = editors(app);
    let Some((id, rx)) = app.state::<QuitState>().start(labels.clone()) else {
        return;
    };
    if labels.is_empty() {
        app.exit(0);
        return;
    }
    let started = std::time::Instant::now();
    let sent = app.emit("tray-quit-request", &id).is_ok();
    let app = app.clone();
    tauri::async_runtime::spawn(async move {
        let completed = sent
            && matches!(
                tokio::time::timeout(Duration::from_secs(8), rx).await,
                Ok(Ok(()))
            );
        let handle = app.clone();
        let attempt = id.clone();
        // 与新建便签等菜单操作串行，再确认没有漏掉刚出现的窗口。
        if app
            .run_on_main_thread(move || {
                let added = editors(&handle).difference(&labels).next().cloned();
                // 若主线程长时间挂起，编辑器可能已自行解除锁定，不能使用过期的确认。
                let timely = completed && started.elapsed() < Duration::from_secs(10);
                match handle.state::<QuitState>().review(&attempt, timely, added) {
                    Some(Review::Ready) => handle.exit(0),
                    Some(Review::Check(label)) => check_discard(&handle, attempt, label),
                    None => cancel(&handle, &attempt),
                }
            })
            .is_err()
        {
            cancel(&app, &id);
        }
    });
}

fn check_discard(app: &AppHandle, id: String, label: String) {
    let handle = app.clone();
    app.dialog()
        .message("未能确认所有便签都已保存。现在退出可能丢失刚才的修改。")
        .title("退出 TabKeep")
        .kind(MessageDialogKind::Warning)
        .buttons(MessageDialogButtons::YesNoCancelCustom(
            RETURN.into(),
            DISCARD.into(),
            "取消".into(),
        ))
        .show_with_result(move |result| {
            if result == MessageDialogResult::Custom(DISCARD.into())
                && handle.state::<QuitState>().clear(&id)
            {
                handle.exit(0);
                return;
            }
            cancel(&handle, &id);
            if result == MessageDialogResult::Custom(RETURN.into()) {
                if let Some(win) = handle
                    .get_webview_window(&label)
                    .filter(|_| label != "main")
                {
                    let _ = win.unminimize();
                    let _ = win.show();
                    let _ = win.set_focus();
                } else {
                    super::tray_sleep::show(&handle, false);
                }
            }
        });
}

#[cfg(test)]
mod tests {
    use super::*;

    fn windows() -> HashSet<String> {
        HashSet::from(["main".into(), "sticky-note-test".into()])
    }

    #[test]
    fn all_editors_must_confirm_once() {
        let state = QuitState::default();
        let (id, mut rx) = state.start(windows()).unwrap();
        assert!(state.start(windows()).is_none());
        assert!(!state.reply(&id, "ocr-result", true));
        assert!(state.reply(&id, "sticky-note-test", true));
        assert!(!state.reply(&id, "sticky-note-test", true));
        assert!(matches!(
            rx.try_recv(),
            Err(oneshot::error::TryRecvError::Empty)
        ));
        assert!(state.reply(&id, "main", true));
        assert!(rx.try_recv().is_ok());
        assert_eq!(state.review(&id, true, None), Some(Review::Ready));
    }

    #[test]
    fn conflict_blocks_auto_exit_and_replies_cannot_cross_attempts() {
        let state = QuitState::default();
        let (id, _rx) = state.start(windows()).unwrap();
        assert!(state.reply(&id, "main", false));
        assert!(state.reply(&id, "sticky-note-test", true));
        assert_eq!(
            state.review(&id, true, None),
            Some(Review::Check("main".into()))
        );
        assert!(state.clear(&id));
        let (new_id, _rx) = state.start(windows()).unwrap();
        assert!(!state.clear(&id));
        assert!(!state.reply(&id, "main", true));
        assert_eq!(state.review(&id, true, None), None);
        assert!(state.reply(&new_id, "main", true));
        assert_eq!(
            state.review(&new_id, false, None),
            Some(Review::Check("sticky-note-test".into()))
        );
        assert!(!state.reply(&new_id, "sticky-note-test", true));
    }

    #[test]
    fn stale_confirmation_or_new_editor_prompts_before_exit() {
        for (completed, added, expected) in [
            (false, None, "main"),
            (true, Some("sticky-note-next".into()), "sticky-note-next"),
        ] {
            let state = QuitState::default();
            let (id, _rx) = state.start(windows()).unwrap();
            for label in windows() {
                assert!(state.reply(&id, &label, true));
            }
            assert_eq!(
                state.review(&id, completed, added),
                Some(Review::Check(expected.into()))
            );
        }
    }
}
