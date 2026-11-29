use tauri::{
    image::Image,
    menu::{Menu, MenuItem},
    tray::{TrayIcon, TrayIconBuilder},
    AppHandle, Manager,
};

use crate::{
    gateway::{request_explicit_shutdown, GatewayState, SharedHostState},
    window::{hide_main_window, show_main_window},
};

const SHOW_WINDOW_ID: &str = "show-window";
const HIDE_WINDOW_ID: &str = "hide-window";
const EXIT_AND_STOP_ID: &str = "exit-and-stop";

pub struct TrayStatus {
    status_item: MenuItem<tauri::Wry>,
    tray_icon: TrayIcon<tauri::Wry>,
}

pub fn create_tray(app: &AppHandle, state: SharedHostState) -> tauri::Result<()> {
    let status = MenuItem::with_id(
        app,
        "gateway-status",
        status_label(&state),
        false,
        None::<&str>,
    )?;
    let show = MenuItem::with_id(app, SHOW_WINDOW_ID, "显示 Fangcun", true, None::<&str>)?;
    let hide = MenuItem::with_id(app, HIDE_WINDOW_ID, "隐藏窗口", true, None::<&str>)?;
    let exit = MenuItem::with_id(app, EXIT_AND_STOP_ID, "退出并停止连接", true, None::<&str>)?;
    let menu = Menu::with_items(app, &[&status, &show, &hide, &exit])?;
    let icon = app
        .default_window_icon()
        .map(|icon| icon.clone().to_owned())
        .unwrap_or_else(fallback_icon);
    let exit_state = state.clone();

    let tray_icon = TrayIconBuilder::with_id("fangcun-tray")
        .icon(icon)
        .tooltip(tray_tooltip(&state))
        .menu(&menu)
        .on_menu_event(move |app, event| match event.id().as_ref() {
            SHOW_WINDOW_ID => show_main_window(app),
            HIDE_WINDOW_ID => hide_main_window(app),
            EXIT_AND_STOP_ID => {
                request_explicit_shutdown(&exit_state);
                app.exit(0);
            }
            _ => {}
        })
        .build(app)?;
    app.manage(TrayStatus {
        status_item: status,
        tray_icon,
    });
    Ok(())
}

pub fn refresh_status(app: &AppHandle, state: &SharedHostState) {
    if let Some(tray) = app.try_state::<TrayStatus>() {
        let _ = tray.status_item.set_text(status_label(state));
        let _ = tray.tray_icon.set_tooltip(Some(tray_tooltip(state)));
    }
}

fn status_label(state: &SharedHostState) -> String {
    let status = state
        .inner
        .lock()
        .expect("host state mutex poisoned")
        .status();
    let label = match status.gateway_state {
        GatewayState::Ready => "电脑在线",
        GatewayState::Starting => "正在连接",
        GatewayState::Degraded => "连接受限",
        GatewayState::Error => "连接错误",
        GatewayState::Stopped => "连接已停止",
    };
    format!("状态：{label}")
}

fn tray_tooltip(state: &SharedHostState) -> String {
    status_label(state).replacen("状态：", "Fangcun：", 1)
}

fn fallback_icon() -> Image<'static> {
    // This is only used in development when the generated application icon is
    // unavailable. The menu remains the source of truth for connection state.
    Image::new_owned(vec![0, 0, 0, 0], 1, 1)
}

#[cfg(test)]
mod tests {
    use super::*;
    use std::sync::Arc;

    #[test]
    fn menu_status_uses_the_actual_gateway_state() {
        let state = Arc::new(crate::gateway::SharedHostStateInner::default());
        assert_eq!(status_label(&state), "状态：连接已停止");
    }
}
