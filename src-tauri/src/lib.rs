mod keychain;

use tauri::{
    menu::{MenuBuilder, MenuItemBuilder},
    tray::TrayIconBuilder,
    AppHandle, Emitter, Manager,
};
use tauri_plugin_global_shortcut::{GlobalShortcutExt, ShortcutState};

/// Frontend event emitted when the user asks for Quick Capture via the global
/// hotkey or the tray menu.
const QUICK_CAPTURE_EVENT: &str = "quick-capture";

const QUICK_CAPTURE_SHORTCUT: &str = "CommandOrControl+Shift+N";

fn focus_main_window(app: &AppHandle) -> Option<tauri::WebviewWindow> {
    let window = app.get_webview_window("main")?;
    let _ = window.unminimize();
    let _ = window.show();
    let _ = window.set_focus();
    Some(window)
}

fn trigger_quick_capture(app: &AppHandle) {
    if let Some(window) = focus_main_window(app) {
        let _ = window.emit(QUICK_CAPTURE_EVENT, ());
    }
}

fn toggle_main_window(app: &AppHandle) {
    if let Some(window) = app.get_webview_window("main") {
        if matches!(window.is_visible(), Ok(true)) {
            let _ = window.hide();
        } else {
            focus_main_window(app);
        }
    }
}

fn build_tray(app: &AppHandle) -> tauri::Result<()> {
    let quick_capture = MenuItemBuilder::with_id("quick-capture", "Quick Capture").build(app)?;
    let toggle = MenuItemBuilder::with_id("toggle-window", "Show / Hide").build(app)?;
    let quit = MenuItemBuilder::with_id("quit", "Quit Lattis").build(app)?;
    let menu = MenuBuilder::new(app)
        .items(&[&quick_capture, &toggle, &quit])
        .build()?;

    let mut tray = TrayIconBuilder::with_id("tray")
        .menu(&menu)
        .tooltip("Cosmaxis Lattis")
        .on_menu_event(|app, event| match event.id().as_ref() {
            "quick-capture" => trigger_quick_capture(app),
            "toggle-window" => toggle_main_window(app),
            "quit" => app.exit(0),
            _ => {}
        });
    if let Some(icon) = app.default_window_icon() {
        // A template icon lets the macOS menu bar adapt to light/dark mode;
        // other platforms ignore the template flag.
        tray = tray.icon_templated(icon.clone());
    }
    tray.build(app)?;
    Ok(())
}

#[cfg_attr(mobile, tauri::mobile_entry_point)]
pub fn run() {
    tauri::Builder::default()
        // The single-instance guard must be the first plugin: a duplicate
        // process forwards its arguments and exits before anything else starts.
        .plugin(tauri_plugin_single_instance::init(|app, _args, _cwd| {
            focus_main_window(app);
        }))
        // Persists window position/size/fullscreen state across launches in the
        // app config directory.
        .plugin(tauri_plugin_window_state::Builder::new().build())
        // No shortcuts are registered at plugin build time: registration is
        // fallible (another application may already hold the hotkey) and must
        // not abort app startup. See the setup hook below.
        .plugin(tauri_plugin_global_shortcut::Builder::new().build())
        .invoke_handler(tauri::generate_handler![
            keychain::pq_workspace_key_write,
            keychain::pq_workspace_key_read,
            keychain::pq_workspace_key_delete,
        ])
        // Tray-resident behavior: closing the window hides it instead of
        // destroying it, so the tray menu and the global hotkey keep working.
        // Quitting goes through the tray menu (app.exit bypasses this hook).
        .on_window_event(|window, event| {
            if let tauri::WindowEvent::CloseRequested { api, .. } = event {
                api.prevent_close();
                let _ = window.hide();
            }
        })
        .setup(|app| {
            build_tray(app.handle())?;
            // A hotkey conflict with another application only costs Quick
            // Capture its shortcut; the tray menu entry keeps working.
            if let Err(error) =
                app.global_shortcut()
                    .on_shortcut(QUICK_CAPTURE_SHORTCUT, |app, _shortcut, event| {
                        if event.state == ShortcutState::Pressed {
                            trigger_quick_capture(app);
                        }
                    })
            {
                eprintln!(
                    "quick capture hotkey {QUICK_CAPTURE_SHORTCUT} is unavailable: {error}"
                );
            }
            Ok(())
        })
        .run(tauri::generate_context!())
        .expect("error while running the Cosmaxis Lattis desktop shell");
}
