//! 与后端共用 UTF-8 格式的 Windows 普通凭据。
#[cfg(windows)]
use windows::{
    core::{HSTRING, PWSTR},
    Win32::{Foundation::ERROR_NOT_FOUND, Security::Credentials::*},
};
pub const MASK: &str = "••••••••";

pub fn name(kind: &str, id: &str) -> Result<String, String> {
    if id.len() != 32 || !id.bytes().all(|c| c.is_ascii_hexdigit()) {
        return Err("凭据引用无效".into());
    }
    Ok(format!("TabKeep/{kind}/{id}"))
}

#[cfg(windows)]
pub fn read(target: &str) -> Result<Option<String>, String> {
    let mut ptr = std::ptr::null_mut();
    // 在释放系统分配的缓冲区前复制内容。
    unsafe {
        if let Err(e) = CredReadW(&HSTRING::from(target), CRED_TYPE_GENERIC, None, &mut ptr) {
            if e.code() == ERROR_NOT_FOUND.to_hresult() {
                return Ok(None);
            }
            return Err("无法读取 Windows 凭据管理器".into());
        }
        let item = &*ptr;
        let value = if item.CredentialBlob.is_null() || item.CredentialBlobSize == 0 {
            Err("凭据为空".into())
        } else {
            std::str::from_utf8(std::slice::from_raw_parts(
                item.CredentialBlob,
                item.CredentialBlobSize as usize,
            ))
            .map(|s| Some(s.to_owned()))
            .map_err(|_| "凭据格式错误".to_string())
        };
        CredFree(ptr.cast());
        value
    }
}

#[cfg(windows)]
pub fn write(target: &str, value: &str) -> Result<(), String> {
    let key = HSTRING::from(target);
    let item = CREDENTIALW {
        Type: CRED_TYPE_GENERIC,
        Persist: CRED_PERSIST_LOCAL_MACHINE,
        TargetName: PWSTR(key.as_ptr() as *mut u16),
        CredentialBlobSize: value.len() as u32,
        CredentialBlob: value.as_ptr() as *mut u8,
        ..Default::default()
    };
    unsafe { CredWriteW(&item, 0) }.map_err(|_| "无法写入 Windows 凭据管理器".to_string())?;
    if read(target)?.as_deref() != Some(value) {
        return Err("凭据回读校验失败".into());
    }
    Ok(())
}

#[cfg(windows)]
pub fn delete(target: &str) -> Result<(), String> {
    match unsafe { CredDeleteW(&HSTRING::from(target), CRED_TYPE_GENERIC, None) } {
        Ok(()) => Ok(()),
        Err(e) if e.code() == ERROR_NOT_FOUND.to_hresult() => Ok(()),
        _ => Err("删除 Windows 凭据失败".into()),
    }
}

#[cfg(not(windows))]
pub fn read(_: &str) -> Result<Option<String>, String> {
    Err("需要 Windows 凭据管理器".into())
}
#[cfg(not(windows))]
pub fn write(_: &str, _: &str) -> Result<(), String> {
    Err("需要 Windows 凭据管理器".into())
}
#[cfg(not(windows))]
pub fn delete(_: &str) -> Result<(), String> {
    Err("需要 Windows 凭据管理器".into())
}
