fn main() {
    println!("cargo:rerun-if-changed=Info.plist");
    let manifest = tauri_build::AppManifest::new().commands(&[
        "connect",
        "catalog",
        "device_snapshot",
        "clear_notifications",
        "sign_in",
        "sign_out",
        "probe_local",
        "resolve_connection",
        "forget_connection",
        "launch",
    ]);
    tauri_build::try_build(tauri_build::Attributes::new().app_manifest(manifest))
        .expect("Tauri build configuration");
}
