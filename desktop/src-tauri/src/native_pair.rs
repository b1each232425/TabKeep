//! 浏览器启动同一程序的短时通信模式，在桌面单实例逻辑之前处理。
use super::{read_backend_token, BACKEND_URL, DESKTOP_PORT};
use serde::Deserialize;
use serde_json::json;
use std::{
    env, fs,
    io::{Read, Write},
    path::PathBuf,
    process::{Command, Stdio},
    time::Duration,
};

#[cfg(debug_assertions)]
fn origin() -> String {
    // 开发版保留 Chromium 从 UTF-16 路径生成的原有 ID。
    use sha2::{Digest, Sha256};
    use std::os::windows::ffi::OsStrExt;
    let path = PathBuf::from(env!("CARGO_MANIFEST_DIR"))
        .ancestors()
        .nth(2)
        .unwrap()
        .join(r"extension\build\chrome-mv3-dev");
    let bytes: Vec<_> = path
        .as_os_str()
        .encode_wide()
        .flat_map(u16::to_le_bytes)
        .collect();
    let id: String = Sha256::digest(bytes)[..16]
        .iter()
        .flat_map(|b| [b >> 4, b & 15])
        .map(|n| (b'a' + n) as char)
        .collect();
    format!("chrome-extension://{id}/")
}

#[cfg(not(debug_assertions))]
fn origin() -> String {
    "chrome-extension://gldmoicgbddcogkdkmmopfijlckmgifm/".into()
}

fn allowed_origins(store: Option<&str>) -> Vec<String> {
    let mut origins = vec![origin()];
    if let Some(id) = store.filter(|id| id.len() == 32 && id.bytes().all(|b| (b'a'..=b'p').contains(&b))) {
        origins.push(format!("chrome-extension://{id}/"));
    }
    origins
}

pub fn register(dir: PathBuf) -> anyhow::Result<()> {
    let name = if cfg!(debug_assertions) {
        "com.tabkeep.desktop.dev"
    } else {
        "com.tabkeep.desktop"
    };
    fs::create_dir_all(&dir)?;
    let path = dir.join(format!("{name}.json"));
    let manifest = json!({
        "name": name, "description": "TabKeep", "type": "stdio",
        "path": env::current_exe()?, "allowed_origins": allowed_origins(super::extension_setup::edge_id())
    });
    fs::write(&path, serde_json::to_vec(&manifest)?)?;
    for browser in [r"Google\Chrome", r"Microsoft\Edge"] {
        windows_registry::CURRENT_USER
            .create(format!(r"Software\{browser}\NativeMessagingHosts\{name}"))?
            .set_hstring("", &path.as_path().into())?;
    }
    Ok(())
}

#[derive(Deserialize)]
#[serde(deny_unknown_fields)]
struct Pair {
    browser: String,
    digest: String,
}

fn read_pair(mut input: impl Read, caller: &str) -> Option<Pair> {
    if !allowed_origins(super::extension_setup::edge_id()).iter().any(|value| value == caller) {
        return None;
    }
    let mut header = [0; 4];
    input.read_exact(&mut header).ok()?;
    let size = u32::from_ne_bytes(header) as usize;
    if !(1..=512).contains(&size) {
        return None;
    }
    let mut bytes = vec![0; size];
    input.read_exact(&mut bytes).ok()?;
    let pair: Pair = serde_json::from_slice(&bytes).ok()?;
    (matches!(pair.browser.as_str(), "edge" | "chrome")
        && pair.digest.len() == 64
        && pair
            .digest
            .bytes()
            .all(|c| c.is_ascii_digit() || (b'a'..=b'f').contains(&c)))
    .then_some(pair)
}

async fn connect(pair: Pair) -> anyhow::Result<()> {
    let client = reqwest::Client::builder()
        .no_proxy()
        .redirect(reqwest::redirect::Policy::none())
        .timeout(Duration::from_secs(2))
        .build()?;
    let health = format!("http://127.0.0.1:{DESKTOP_PORT}/health");
    let online = || async {
        client
            .get(&health)
            .send()
            .await
            .is_ok_and(|r| r.status().is_success())
    };
    if !online().await {
        use std::os::windows::process::CommandExt;
        Command::new(env::current_exe()?)
            .stdin(Stdio::null())
            .stdout(Stdio::null())
            .stderr(Stdio::null())
            .creation_flags(0x08000000)
            .spawn()?;
    }
    let data = if cfg!(debug_assertions) {
        env::var_os("TABKEEP_DATA_DIR")
            .map(PathBuf::from)
            .unwrap_or_else(|| PathBuf::from(env!("CARGO_MANIFEST_DIR")).join("../../backend/data"))
    } else {
        PathBuf::from(env::var_os("LOCALAPPDATA").ok_or_else(|| anyhow::anyhow!("无应用目录"))?)
            .join(r"com.tabkeep.desktop\backend\data")
    };
    // 只登记扩展凭据摘要，不向扩展返回桌面凭据。
    let body = json!({"browser":pair.browser, "digest":pair.digest});
    for _ in 0..50 {
        if online().await
            && client
                .get(format!("{BACKEND_URL}/"))
                .send()
                .await
                .is_ok_and(|r| r.status().is_success())
        {
            if let Some(token) = read_backend_token(data.clone()) {
                let result = client
                    .post(format!("{BACKEND_URL}/connections/upgrade"))
                    .header("X-TabKeep-Token", token)
                    .json(&body)
                    .send()
                    .await?;
                anyhow::ensure!(
                    result.status().is_success()
                        && result.json::<serde_json::Value>().await?["ok"] == true
                );
                return Ok(());
            }
        }
        tokio::time::sleep(Duration::from_millis(300)).await;
    }
    anyhow::bail!("启动超时")
}

pub fn handle_invocation() -> bool {
    let Some(caller) = env::args()
        .nth(1)
        .filter(|s| s.starts_with("chrome-extension://"))
    else {
        return false;
    };
    let ok = read_pair(std::io::stdin().lock(), &caller).is_some_and(|pair| {
        tokio::runtime::Builder::new_current_thread()
            .enable_all()
            .build()
            .is_ok_and(|rt| {
                rt.block_on(async {
                    matches!(
                        tokio::time::timeout(Duration::from_secs(20), connect(pair)).await,
                        Ok(Ok(()))
                    )
                })
            })
    });
    let bytes = json!({"ok":ok}).to_string();
    let mut output = std::io::stdout().lock();
    let _ = output
        .write_all(&(bytes.len() as u32).to_ne_bytes())
        .and_then(|_| output.write_all(bytes.as_bytes()))
        .and_then(|_| output.flush());
    true
}

#[cfg(test)]
mod tests {
    use super::*;
    #[test]
    fn store_origin_is_explicit_and_exact() {
        assert_eq!(allowed_origins(Some("*")), vec![origin()]);
        assert_eq!(allowed_origins(Some("aaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaa/")), vec![origin()]);
        let origins = allowed_origins(Some("abcdefghijklmnopabcdefghijklmnop"));
        assert_eq!(origins[1], "chrome-extension://abcdefghijklmnopabcdefghijklmnop/");
        #[cfg(debug_assertions)]
        assert_eq!(super::super::extension_setup::edge_id(), None);
    }
    #[test]
    fn only_accept_expected_origin_and_bounded_digest() {
        let input = format!(r#"{{"browser":"edge","digest":"{}"}}"#, "a".repeat(64));
        let frame = [
            (input.len() as u32).to_ne_bytes().as_slice(),
            input.as_bytes(),
        ]
        .concat();
        assert!(read_pair(frame.as_slice(), &origin()).is_some());
        let edge = "chrome-extension://fenaegemljekolljlbldjflpnmafmijh/";
        assert_eq!(read_pair(frame.as_slice(), edge).is_some(), !cfg!(debug_assertions));
        assert!(read_pair(frame.as_slice(), &format!("{edge}extra")).is_none());
        assert!(read_pair(frame.as_slice(), "chrome-extension://other/").is_none());
        assert!(read_pair(&frame[0..9], &origin()).is_none());
        assert!(read_pair(&[255u8; 4][..], &origin()).is_none());
    }
}
