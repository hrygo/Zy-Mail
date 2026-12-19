fn main() {
    tauri_build::try_build(
        tauri_build::Attributes::new().app_manifest(
            tauri_build::AppManifest::new().commands(&[
                "get_desktop_runtime_status",
                "enter_desktop_webui",
                "confirm_legacy_cli_takeover",
                "open_coremail_login_webview",
                "complete_native_login",
                "harvest_native_login_from_auth_window",
                "get_desktop_preferences",
                "set_tray_enabled",
                "set_autostart_enabled",
                "set_notifications_enabled",
                "export_sanitized_diagnostics",
            ]),
        ),
    )
    .expect("failed to run tauri build");
}
