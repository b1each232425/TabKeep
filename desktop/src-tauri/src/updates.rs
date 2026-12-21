use base64::{engine::general_purpose::STANDARD, Engine};
use ring::signature::{UnparsedPublicKey, ED25519};
use serde::{Deserialize, Serialize};
use sha2::{Digest, Sha256};
use std::{io::Write, time::Duration};
use tauri::Manager;

const ROOT: &str = "https://github.com/b1each232425/TabKeep/releases";
const INVALID: &str = "更新文件校验失败，请重新检查。";
const NETWORK: &str = "无法获取更新，请检查网络或稍后重试。";
static LOCK: tokio::sync::Mutex<()> = tokio::sync::Mutex::const_new(());

#[derive(Deserialize)]
struct Envelope {
    payload: String,
    signature: String,
}

#[derive(Deserialize, Serialize)]
pub struct Release {
    version: String,
    notes: String,
    size: u64,
    sha256: String,
}

fn parts(v: &str) -> Result<[u16; 3], &'static str> {
    let mut result = [0; 3];
    let mut iter = v.split('.');
    for part in &mut result {
        let s = iter.next().ok_or(INVALID)?;
        *part = s.parse::<u16>().map_err(|_| INVALID)?;
        if part.to_string() != s {
            return Err(INVALID);
        }
    }
    if iter.next().is_some() {
        return Err(INVALID);
    }
    Ok(result)
}

fn verify(bytes: &[u8], key: &[u8]) -> Result<Option<Release>, &'static str> {
    let data: Envelope = serde_json::from_slice(bytes).map_err(|_| INVALID)?;
    let sig = STANDARD.decode(data.signature).map_err(|_| INVALID)?;
    UnparsedPublicKey::new(&ED25519, key)
        .verify(data.payload.as_bytes(), &sig)
        .map_err(|_| INVALID)?;
    let release: Release = serde_json::from_str(&data.payload).map_err(|_| INVALID)?;
    if release.size == 0 || release.size > u32::MAX as u64 {
        return Err(INVALID);
    }
    Ok((parts(&release.version)? > parts(env!("CARGO_PKG_VERSION"))?).then_some(release))
}

async fn latest(window: &tauri::WebviewWindow) -> Result<Option<Release>, &'static str> {
    if window.label() != "main" || !cfg!(all(windows, target_arch = "x86_64")) {
        return Err("仅支持 Windows x64 桌面端。");
    }
    let mut response = reqwest::Client::new()
        .get(format!("{ROOT}/latest/download/tabkeep.json"))
        .timeout(Duration::from_secs(15))
        .send()
        .await
        .map_err(|_| NETWORK)?;
    if response.status().as_u16() == 404 {
        return Err("暂未找到可用的更新清单。");
    }
    response.error_for_status_ref().map_err(|_| NETWORK)?;
    let mut bytes = Vec::new();
    while let Some(chunk) = response.chunk().await.map_err(|_| NETWORK)? {
        if bytes.len() + chunk.len() > 65536 {
            return Err(INVALID);
        }
        bytes.extend_from_slice(&chunk);
    }
    verify(&bytes, include_bytes!("../update.pub"))
}

#[tauri::command]
pub async fn check_update(window: tauri::WebviewWindow) -> Result<Option<Release>, &'static str> {
    latest(&window).await
}

#[tauri::command]
pub async fn install_update(
    window: tauri::WebviewWindow,
    version: String,
    digest: String,
) -> Result<(), &'static str> {
    let _lock = LOCK.try_lock().map_err(|_| "正在更新，请稍候。")?;
    if cfg!(debug_assertions) {
        return Err("开发模式下请使用正式安装包更新。");
    }
    let release = latest(&window)
        .await?
        .filter(|r| r.version == version && r.sha256 == digest)
        .ok_or("版本已变化，请重新检查。")?;
    let url = format!("{ROOT}/download/v{version}/TabKeep_{version}_x64-setup.exe");
    let mut response = reqwest::Client::new()
        .get(url)
        .timeout(Duration::from_secs(900))
        .send()
        .await
        .and_then(|r| r.error_for_status())
        .map_err(|_| NETWORK)?;
    let disk = "无法写入安装包，请检查磁盘空间。";
    let dir = window
        .path()
        .app_cache_dir()
        .map_err(|_| disk)?
        .join("updates");
    std::fs::create_dir_all(&dir).map_err(|_| disk)?;
    // Keep at most one completed download between upgrades.
    for entry in std::fs::read_dir(&dir).map_err(|_| disk)?.flatten() {
        let name = entry.file_name();
        if let Some(id) = name
            .to_str()
            .and_then(|s| s.strip_prefix("TabKeep-"))
            .and_then(|s| s.strip_suffix(".exe"))
        {
            if uuid::Uuid::parse_str(id).is_ok() {
                let _ = std::fs::remove_file(entry.path());
            }
        }
    }
    let path = dir.join(format!("TabKeep-{}.exe", uuid::Uuid::new_v4()));
    let mut file = std::fs::File::create_new(&path).map_err(|_| disk)?;
    let result = async {
        let mut total = 0;
        while let Some(chunk) = response.chunk().await.map_err(|_| NETWORK)? {
            total += chunk.len() as u64;
            if total > release.size {
                return Err(INVALID);
            }
            file.write_all(&chunk).map_err(|_| disk)?;
        }
        file.sync_all().map_err(|_| disk)?;
        drop(file);
        let mut options = std::fs::OpenOptions::new();
        #[cfg(windows)]
        {
            use std::os::windows::fs::OpenOptionsExt;
            options.share_mode(1); // FILE_SHARE_READ through process creation
        }
        let mut reader = options.read(true).open(&path).map_err(|_| disk)?;
        verify_installer(&mut reader, release.size, &digest)?;
        std::process::Command::new(&path)
            .args(["/P", "/R"])
            .spawn()
            .map_err(|_| "无法启动安装程序。")?;
        Ok(())
    }
    .await;
    if result.is_err() {
        let _ = std::fs::remove_file(path);
    } else {
        window.app_handle().exit(0);
    }
    result
}

fn verify_installer(
    reader: &mut impl std::io::Read,
    expected: u64,
    digest: &str,
) -> Result<(), &'static str> {
    let mut hash = Sha256::new();
    let size = std::io::copy(reader, &mut hash).map_err(|_| INVALID)?;
    if size != expected || format!("{:x}", hash.finalize()) != digest {
        return Err(INVALID);
    }
    Ok(())
}

#[cfg(test)]
mod tests {
    use super::*;
    use ring::signature::{Ed25519KeyPair, KeyPair};
    #[test]
    fn reject_truncated_and_substituted_downloads() {
        let digest = format!("{:x}", Sha256::digest(b"good"));
        assert!(verify_installer(&mut &b"good"[..], 4, &digest).is_ok());
        assert!(verify_installer(&mut &b"goo"[..], 4, &digest).is_err());
        assert!(verify_installer(&mut &b"evil"[..], 4, &digest).is_err());
    }
    #[test]
    fn signed_only_and_newer_only() {
        let pair = Ed25519KeyPair::from_seed_unchecked(&[5; 32]).unwrap();
        for v in [env!("CARGO_PKG_VERSION"), "65535.1.0", "2.0.0/../../"] {
            let payload =
                serde_json::json!({"version":v,"size":100,"sha256":"test","notes":""}).to_string();
            let signature = STANDARD.encode(pair.sign(payload.as_bytes()).as_ref());
            let data = serde_json::json!({"payload":payload,"signature":signature}).to_string();
            let key = pair.public_key().as_ref();
            assert!(verify(data.replace("100", "101").as_bytes(), key).is_err());
            let result = verify(data.as_bytes(), key);
            if v.contains('/') {
                assert!(result.is_err())
            } else {
                assert_eq!(result.unwrap().is_some(), v == "65535.1.0")
            }
        }
        assert!(parts("1.10.0").unwrap() > parts("1.9.1").unwrap());
    }
}
