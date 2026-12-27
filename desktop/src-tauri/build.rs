fn main() {
    // 配对程序只能访问本机，端口由开发启动器指定。
    println!("cargo:rerun-if-env-changed=TABKEEP_BACKEND_PORT");
    let port = std::env::var("TABKEEP_BACKEND_PORT").unwrap_or_else(|_| "38471".into());
    let port: u16 = port.parse().expect("Invalid TABKEEP_BACKEND_PORT");
    println!("cargo:rustc-env=TABKEEP_DEV_API=http://127.0.0.1:{port}");
    tauri_build::build()
}
