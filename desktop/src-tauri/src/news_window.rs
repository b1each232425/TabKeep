use serde::{Deserialize, Serialize};
use tauri::{
    AppHandle, Manager, PhysicalPosition, PhysicalSize, Url, WebviewUrl, WebviewWindow,
    WebviewWindowBuilder,
};

const LABEL: &str = "news-reader";

#[derive(Serialize, Deserialize, Default)]
struct Bounds {
    x: i32,
    y: i32,
    width: u32,
    height: u32,
    maximized: bool,
}

fn remember_bounds(app: &AppHandle, window: &WebviewWindow) {
    let Ok(dir) = app.path().app_config_dir() else {
        return;
    };
    let path = dir.join("news-window.json");
    let bounds = std::fs::read(&path)
        .ok()
        .and_then(|bytes| serde_json::from_slice::<Bounds>(&bytes).ok())
        .unwrap_or_default();
    if bounds.width > 0 && bounds.height > 0 {
        if let Ok(monitors) = app.available_monitors() {
            for monitor in monitors {
                let area = monitor.work_area();
                let x = bounds.x.max(area.position.x);
                let y = bounds.y.max(area.position.y);
                let right = area.position.x.saturating_add_unsigned(area.size.width);
                let bottom = area.position.y.saturating_add_unsigned(area.size.height);
                if bounds.x < area.position.x - 16
                    || bounds.y < area.position.y - 16
                    || x > right - 240
                    || y > bottom - 120
                {
                    continue;
                }
                let w = bounds.width.min(area.size.width);
                let h = bounds.height.min(area.size.height);
                let _ = window.set_size(PhysicalSize::new(w, h));
                let _ = window.set_position(PhysicalPosition::new(
                    x.min(right - w as i32),
                    y.min(bottom - h as i32),
                ));
                break;
            }
        }
    }
    if bounds.maximized {
        let _ = window.maximize();
    }
    let win = window.clone();
    let state = std::sync::Mutex::new(bounds);
    window.on_window_event(move |event| {
        if !matches!(
            event,
            tauri::WindowEvent::Moved(_)
                | tauri::WindowEvent::Resized(_)
                | tauri::WindowEvent::CloseRequested { .. }
        ) {
            return;
        }
        let Ok(mut bounds) = state.lock() else { return };
        if !win.is_minimized().unwrap_or(true) {
            bounds.maximized = win.is_maximized().unwrap_or(false);
            if !bounds.maximized {
                if let (Ok(pos), Ok(size)) = (win.outer_position(), win.inner_size()) {
                    *bounds = Bounds {
                        x: pos.x,
                        y: pos.y,
                        width: size.width,
                        height: size.height,
                        maximized: false,
                    };
                }
            }
        }
        if matches!(event, tauri::WindowEvent::CloseRequested { .. }) {
            if let Ok(data) = serde_json::to_vec(&*bounds) {
                let _ = std::fs::create_dir_all(&dir);
                let _ = std::fs::write(&path, data);
            }
        }
    });
}

fn reader_url(dev: Option<&Url>, ticket: &str, daily: bool) -> Result<Url, String> {
    if ticket.len() != 43
        || !ticket
            .bytes()
            .all(|b| b.is_ascii_alphanumeric() || matches!(b, b'-' | b'_'))
    {
        return Err("资讯凭证无效".into());
    }
    let mut url = match dev {
        Some(base) => base.join("/news-reader/"),
        None => Url::parse(&format!("{}/reader/", super::BACKEND_URL)),
    }
    .map_err(|e| e.to_string())?;
    if daily {
        url.set_query(Some("view=daily"));
    }
    url.set_fragment(Some(&format!("ticket={ticket}")));
    Ok(url)
}

fn same_reader(base: &Url, target: &Url) -> bool {
    base.origin() == target.origin() && base.path() == target.path()
}

#[tauri::command]
pub async fn open_news_window(
    app: AppHandle,
    window: WebviewWindow,
    ticket: String,
    daily: bool,
) -> Result<(), String> {
    if window.label() != "main" {
        return Err("请从主窗口打开资讯".into());
    }
    let dev = if tauri::is_dev() {
        app.config().build.dev_url.as_ref()
    } else {
        None
    };
    let url = reader_url(dev, &ticket, daily)?;
    let win = if let Some(win) = app.get_webview_window(LABEL) {
        if !win.url().is_ok_and(|current| {
            same_reader(&url, &current) && (!daily || current.query() == url.query())
        }) {
            win.navigate(url).map_err(|e| e.to_string())?;
        } else {
            // Keep the active feed and scroll position unless the reader needs a new session.
            let target = serde_json::to_string(url.as_str()).map_err(|e| e.to_string())?;
            win.eval(format!(
                "if(document.querySelector('[data-session-expired]')) {{ history.replaceState(null, '', {target}); location.reload() }}"
            ))
            .map_err(|e| e.to_string())?;
        }
        win
    } else {
        let mut base = url.clone();
        base.set_fragment(None);
        let win = WebviewWindowBuilder::new(&app, LABEL, WebviewUrl::External(url))
            .title("TabKeep 资讯")
            .inner_size(1280., 840.)
            .min_inner_size(740., 540.)
            .center()
            .visible(false)
            .on_navigation(move |target| same_reader(&base, target))
            .on_new_window(|url, _| {
                if matches!(url.scheme(), "https" | "http") {
                    let _ = super::open_external_target(url.to_string());
                }
                tauri::webview::NewWindowResponse::Deny
            })
            .build()
            .map_err(|e| e.to_string())?;
        super::webview_memory::watch(&win);
        remember_bounds(&app, &win);
        win
    };
    super::webview_memory::set(&win, false);
    win.show().map_err(|e| e.to_string())?;
    if win.is_minimized().unwrap_or(false) {
        win.unminimize().map_err(|e| e.to_string())?;
    }
    win.set_focus().map_err(|e| e.to_string())
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn reader_routes_and_navigation() {
        let ticket = "a".repeat(43);
        let url = reader_url(None, &ticket, true).unwrap();
        assert_eq!(
            url.as_str(),
            format!("http://127.0.0.1:38471/reader/?view=daily#ticket={ticket}")
        );
        let dev = reader_url(
            Some(&Url::parse("http://localhost:38474").unwrap()),
            &ticket,
            false,
        )
        .unwrap();
        assert_eq!(dev.path(), "/news-reader/");
        assert!(same_reader(&url, &url.join("?view=search").unwrap()));
        assert!(!same_reader(&url, &dev));
        assert!(!same_reader(&url, &url.join("/news/").unwrap()));
        assert!(!same_reader(
            &url,
            &Url::parse("https://example.org/reader/").unwrap()
        ));
        assert!(reader_url(None, "#bad", false).is_err());
    }
}
