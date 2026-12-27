const EDGE_ID: &str = "fenaegemljekolljlbldjflpnmafmijh";

pub fn edge_id() -> Option<&'static str> {
    (!cfg!(debug_assertions)).then_some(EDGE_ID)
}

#[tauri::command]
pub fn open_edge_store() -> Result<(), String> {
    let url = format!("https://microsoftedge.microsoft.com/addons/detail/{EDGE_ID}");
    #[cfg(windows)]
    if super::open_target_with_system(&format!("microsoft-edge:{url}")).is_ok() {
        return Ok(());
    }
    super::open_target_with_system(&url)
}
