fn main() {
    println!("cargo:rerun-if-env-changed=TABKEEP_EDGE_EXTENSION_ID");
    println!("cargo:rerun-if-env-changed=TABKEEP_EDGE_STORE_LIVE");
    let id = std::env::var("TABKEEP_EDGE_EXTENSION_ID").unwrap_or_default();
    let live = std::env::var("TABKEEP_EDGE_STORE_LIVE").unwrap_or_default();
    assert!(id.is_empty() || (id.len() == 32 && id.bytes().all(|b| (b'a'..=b'p').contains(&b))),
        "Invalid TABKEEP_EDGE_EXTENSION_ID");
    assert!(live != "1" || !id.is_empty(), "Missing Edge extension ID");
    // 配对程序只能访问本机，端口由开发启动器指定。
    println!("cargo:rerun-if-env-changed=TABKEEP_BACKEND_PORT");
    let port = std::env::var("TABKEEP_BACKEND_PORT").unwrap_or_else(|_| "38471".into());
    let port: u16 = port.parse().expect("Invalid TABKEEP_BACKEND_PORT");
    println!("cargo:rustc-env=TABKEEP_DEV_API=http://127.0.0.1:{port}");
    tauri_build::build()
}
