#[cfg(windows)]
fn apply(path: &str, name: &str, command: &str, enabled: Option<bool>) -> Result<bool, String> {
    use windows_registry::CURRENT_USER;
    let current = || match CURRENT_USER.open(path).and_then(|key| key.get_string(name)) {
        Ok(value) => Ok(Some(value)),
        Err(e) if e.code().0 as u32 == 0x80070002 => Ok(None),
        Err(_) => Err("无法读取 Windows 启动项，请检查系统权限".to_string()),
    };
    let existing = current()?;
    let matches = existing.as_deref() == Some(command);
    match enabled {
        Some(true) if !matches => CURRENT_USER.create(path)
            .and_then(|key| key.set_string(name, command))
            .map_err(|_| "无法添加启动项，请检查系统权限")?,
        Some(false) if matches => CURRENT_USER.create(path)
            .and_then(|key| key.remove_value(name))
            .map_err(|_| "无法移除启动项，请检查系统权限")?,
        _ => return Ok(matches),
    }
    Ok(current()?.as_deref() == Some(command))
}

#[tauri::command]
pub fn startup_setting(window: tauri::WebviewWindow, enabled: Option<bool>) -> Result<bool, String> {
    if window.label() != "main" {
        return Err("请在主窗口设置开机启动".into());
    }
    #[cfg(windows)]
    {
        let exe = std::env::current_exe().map_err(|_| "无法获取 TabKeep 路径")?;
        let command = format!("\"{}\" --autostart", exe.to_str().ok_or("程序路径无效")?);
        apply(r"Software\Microsoft\Windows\CurrentVersion\Run", "TabKeep", &command, enabled)
    }
    #[cfg(not(windows))]
    {
        let _ = enabled;
        Err("目前仅支持 Windows 开机启动".into())
    }
}

#[cfg(all(test, windows))]
#[test]
fn startup_round_trip() {
    let path = format!(r"Software\TabKeepStartupTest{}", std::process::id());
    let setting = |enabled| apply(&path, "TabKeep", r#""C:\测试 目录\TabKeep.exe" --autostart"#, enabled);
    assert!(!setting(None).unwrap());
    assert!(setting(Some(true)).unwrap());
    assert!(setting(None).unwrap());
    assert!(!setting(Some(false)).unwrap());
    assert!(!setting(None).unwrap());
    windows_registry::CURRENT_USER.remove_tree(path).unwrap();
}
