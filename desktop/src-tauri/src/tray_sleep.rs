use std::sync::atomic::{AtomicU32, Ordering};
use std::sync::Mutex;
use tauri::{AppHandle, Emitter, Manager, WebviewWindow, WebviewWindowBuilder};

static GENERATION: AtomicU32 = AtomicU32::new(0);
static BOUNDS: Mutex<Option<(tauri::PhysicalPosition<i32>, tauri::PhysicalSize<u32>, bool)>> =
    Mutex::new(None);

fn schedule(win: &WebviewWindow) {
    let generation = GENERATION.fetch_add(1, Ordering::Relaxed) + 1;
    let app = win.app_handle().clone();
    tauri::async_runtime::spawn(async move {
        tokio::time::sleep(std::time::Duration::from_secs(300)).await;
        if generation == GENERATION.load(Ordering::Relaxed) {
            if let Some(win) = app.get_webview_window("main") {
                let _ = win.emit("tray-sleep-request", generation);
            }
        }
    });
}

pub fn watch(win: &WebviewWindow) {
    super::webview_memory::watch(win);
    let app = win.app_handle().clone();
    win.on_window_event(move |event| {
        if let tauri::WindowEvent::CloseRequested { api, .. } = event {
            api.prevent_close();
            if let Some(win) = app.get_webview_window("main") {
                if win.hide().is_ok() {
                    super::webview_memory::set(&win, true);
                    schedule(&win);
                }
            }
        }
    });
}

pub fn setup(app: &tauri::App) {
    if let Some(win) = app.get_webview_window("main") {
        watch(&win);
        if !win.is_visible().unwrap_or(true) {
            super::webview_memory::set(&win, true);
            schedule(&win);
        }
    }
}

// 仅允许当前隐藏周期内的主窗口释放自己。与托盘恢复操作在同一线程串行执行。
#[tauri::command]
pub async fn sleep_main(window: WebviewWindow, generation: u32) {
    if window.label() != "main" {
        return;
    }
    let app = window.app_handle().clone();
    let _ = window.run_on_main_thread(move || {
        if generation != GENERATION.load(Ordering::Relaxed) {
            return;
        }
        if let Some(win) = app.get_webview_window("main") {
            if let Err(e) = release(&win) {
                log::warn!("无法释放托盘窗口: {e}");
            }
        }
    });
}

pub fn release(win: &WebviewWindow) -> tauri::Result<()> {
    if win.is_visible()? || win.is_minimized()? {
        return Ok(());
    }
    let bounds = (
        win.outer_position()?,
        win.inner_size()?,
        win.is_maximized()?,
    );
    win.destroy()?;
    *BOUNDS.lock().unwrap() = Some(bounds);
    Ok(())
}

pub fn restore(app: &AppHandle, reminders: bool) -> tauri::Result<WebviewWindow> {
    GENERATION.fetch_add(1, Ordering::Relaxed);
    if let Some(win) = app.get_webview_window("main") {
        super::webview_memory::set(&win, false);
        if reminders {
            win.emit(super::SHOW_STICKY_REMINDERS_EVENT, ())?;
        }
        return Ok(win);
    }
    let mut config = app
        .config()
        .app
        .windows
        .iter()
        .find(|w| w.label == "main")
        .unwrap()
        .clone();
    config.visible = false;
    if reminders {
        config.url = tauri::WebviewUrl::App("index.html?reminders=1".into());
    }
    let win = WebviewWindowBuilder::from_config(app, &config)?.build()?;
    watch(&win);
    if let Some((position, size, maximized)) = BOUNDS.lock().unwrap().take() {
        if maximized {
            let _ = win.maximize();
        } else {
            let _ = win.set_size(size);
            if win
                .monitor_from_point(position.x as f64, position.y as f64)
                .ok()
                .flatten()
                .is_some()
            {
                let _ = win.set_position(position);
            } else {
                let _ = win.center();
            }
        }
    }
    Ok(win)
}

pub fn show(app: &AppHandle, reminders: bool) {
    let result = restore(app, reminders).and_then(|win| {
        win.unminimize()?;
        win.show()?;
        win.set_focus()
    });
    if let Err(e) = result {
        log::warn!("恢复主窗口失败: {e}");
    }
}
