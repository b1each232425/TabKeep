// 在独立用户目录中运行隐藏窗口，使用 --low 对照默认内存目标。
#[path = "../src/webview_memory.rs"]
mod webview_memory;
#[allow(dead_code)]
#[path = "../src/tray_sleep.rs"]
mod tray_sleep;
const SHOW_STICKY_REMINDERS_EVENT: &str = "show-sticky-reminders";

fn main() {
    let mut context = tauri::generate_context!();
    let windows = &mut context.config_mut().app.windows;
    windows.retain(|w| w.label == "main");
    windows[0].create = false;
    windows[0].visible = false;
    windows[0].url = tauri::WebviewUrl::External("about:blank".parse().unwrap());
    tauri::Builder::default()
        .setup(|app| {
            let dir = std::env::temp_dir().join(format!("tabkeep-probe-{}", std::process::id()));
            let win = tauri::WebviewWindowBuilder::new(
                app, "main", tauri::WebviewUrl::External("about:blank".parse()?),
            )
            .visible(false)
            .focused(false)
            .data_directory(dir)
            .on_document_title_changed(|_, title| println!("{title}"))
            .build()?;
            webview_memory::watch(&win);
            let handle = app.handle().clone();
            std::thread::spawn(move || {
                use std::{thread::sleep, time::Duration};
                sleep(Duration::from_secs(2));
                win.eval(r#"
                    for (let i=0;i<12;i++) {
                        const rows = Array.from({length:1200},(_,n)=>({n,title:'资讯 '+n,body:'文章预览 '.repeat(40)}));
                        document.body.innerHTML = rows.map(r=>'<article><b>'+r.title+'</b><p>'+r.body+'</p></article>').join('');
                        void document.body.offsetHeight;
                    }
                    window.saved = Math.random();
                    document.title = 'ready '+window.saved;
                "#).unwrap();
                sleep(Duration::from_secs(3));
                let deep = std::env::args().any(|s| s == "--deep");
                webview_memory::set(&win, deep || std::env::args().any(|s| s=="--low"));
                if deep {
                    tray_sleep::release(&win).unwrap();
                    drop(win);
                    sleep(Duration::from_secs(14));
                    use tauri::Manager;
                    assert!(handle.get_webview_window("main").is_none());
                    let restored = tray_sleep::restore(&handle, false).unwrap();
                    assert!(handle.get_webview_window("main").is_some());
                    println!("recreated {}", restored.label());
                } else {
                    sleep(Duration::from_secs(14));
                    webview_memory::set(&win, false);
                    win.eval("document.title='restored '+window.saved+' '+document.querySelectorAll('article').length").unwrap();
                }
                sleep(Duration::from_secs(2));
                handle.exit(0);
            });
            Ok(())
        })
        .build(context).unwrap().run(|_, event| {
            if let tauri::RunEvent::ExitRequested { code: None, api, .. } = event {
                api.prevent_exit();
            }
        });
}
