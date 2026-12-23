fn main() {
    // Ensure Cargo re-runs `tauri_build` (and recompiles the Windows PE `resource.lib`
    // icon resource) whenever any application icon asset is updated.
    for path in [
        "icons/icon.ico",
        "icons/icon.png",
        "icons/32x32.png",
        "icons/128x128.png",
        "icons/128x128@2x.png",
        "icons/icon.icns",
    ] {
        println!("cargo:rerun-if-changed={path}");
    }
    tauri_build::build()
}
