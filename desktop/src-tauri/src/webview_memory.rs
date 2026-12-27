use tauri::WebviewWindow;

// 只降低隐藏窗口的内存目标，不挂起页面脚本或丢弃阅读状态。
#[cfg(windows)]
pub fn set(window: &WebviewWindow, low: bool) {
    use webview2_com::Microsoft::Web::WebView2::Win32::{
        ICoreWebView2_19, COREWEBVIEW2_MEMORY_USAGE_TARGET_LEVEL_LOW,
        COREWEBVIEW2_MEMORY_USAGE_TARGET_LEVEL_NORMAL,
    };
    use windows::core::Interface;

    // 在 WebView 所属线程访问 COM，旧运行时不支持时保留默认行为。
    let _ = window.with_webview(move |webview| unsafe {
        if let Ok(view) = webview
            .controller()
            .CoreWebView2()
            .and_then(|core| core.cast::<ICoreWebView2_19>())
        {
            let target = if low {
                COREWEBVIEW2_MEMORY_USAGE_TARGET_LEVEL_LOW
            } else {
                COREWEBVIEW2_MEMORY_USAGE_TARGET_LEVEL_NORMAL
            };
            let mut current = target;
            if view.MemoryUsageTargetLevel(&mut current).is_err() || current != target {
                let _ = view.SetMemoryUsageTargetLevel(target);
            }
        }
    });
}

#[cfg(not(windows))]
pub fn set(_: &WebviewWindow, _: bool) {}

pub fn watch(window: &WebviewWindow) {
    #[cfg(windows)]
    {
        use tauri::{Manager, WindowEvent};
        let app = window.app_handle().clone();
        let label = window.label().to_owned();
        window.on_window_event(move |event| {
            if matches!(event, WindowEvent::Resized(_) | WindowEvent::Focused(_)) {
                if let Some(win) = app.get_webview_window(&label) {
                    set(
                        &win,
                        win.is_minimized().unwrap_or(false) || !win.is_visible().unwrap_or(true),
                    );
                }
            }
        });
    }
    #[cfg(not(windows))]
    let _ = window;
}
