#![cfg_attr(not(debug_assertions), windows_subsystem = "windows")]

use std::sync::Arc;

use fangcun_desktop::{
    gateway::{
        explicit_shutdown_requested, initialize_host, shutdown_host, synchronize_configured_autostart,
        SharedHostState, SharedHostStateInner,
    },
    migration::retire_legacy_autostarts_after_managed_start,
    tray::create_tray,
    window::{create_recovery_window, hide_main_window, show_main_window},
};
use tauri::{Manager, WindowEvent};

fn focus_main_window(app: &tauri::AppHandle) {
    show_main_window(app);
}

fn main() {
    let host_state: SharedHostState = Arc::new(SharedHostStateInner::default());
    let setup_state = host_state.clone();
    let exit_state = host_state.clone();
    let app = tauri::Builder::default()
        // This is intentionally the first registered plugin: a second launch must
        // activate this process rather than initialize another desktop host.
        .plugin(tauri_plugin_single_instance::init(|app, _argv, _cwd| {
            focus_main_window(app);
        }))
        .plugin(tauri_plugin_notification::init())
        .register_uri_scheme_protocol("recovery", |_ctx, _request| {
            tauri::http::Response::builder()
                .header("Content-Type", "text/html; charset=utf-8")
                .header("Content-Security-Policy", "default-src 'none'; style-src 'unsafe-inline'; script-src 'unsafe-inline'; base-uri 'none'; form-action 'none'")
                .body(b"<!doctype html><meta charset=utf-8><title>Fangcun</title><style>body{font-family:Segoe UI,sans-serif;background:#111827;color:#f9fafb;display:grid;place-items:center;height:100vh;margin:0}.card{max-width:560px;padding:32px;border:1px solid #374151;border-radius:12px;background:#1f2937}h1{margin-top:0}p{line-height:1.6;color:#d1d5db}.summary{background:#111827;border-radius:8px;padding:12px;white-space:pre-wrap}.actions{display:flex;gap:10px;flex-wrap:wrap;margin-top:20px}button{border:0;border-radius:7px;background:#2563eb;color:white;padding:10px 14px;font:inherit;cursor:pointer}button.alt{background:#374151}#result{min-height:1.4em}</style><main class=card><h1>Gateway needs attention</h1><p>Fangcun could not safely start or authenticate its local Gateway. No existing process was stopped.</p><p class=summary id=summary>Reading the safe error summary&#8230;</p><div class=actions><button id=retry>Retry startup</button><button class=alt id=logs>Open logs folder</button><button class=alt id=export>Export diagnostics</button></div><p id=result role=status></p></main><script>(function(){const invoke=(command,args)=>window.__TAURI_INTERNALS__.invoke(command,args);const out=document.getElementById('result');const say=t=>out.textContent=t;invoke('get_recovery_status').then(v=>document.getElementById('summary').textContent=v.summary).catch(()=>document.getElementById('summary').textContent='The safe startup summary is unavailable.');document.getElementById('retry').onclick=()=>{say('Retrying startup&#8230;');invoke('start_gateway').then(()=>say('Startup retry requested.')).catch(()=>say('Startup retry failed; review the local logs.'));};document.getElementById('logs').onclick=()=>invoke('open_logs').then(()=>say('Opened the fixed local logs folder.')).catch(()=>say('Could not open the logs folder.'));document.getElementById('export').onclick=()=>{say('Creating diagnostics archive&#8230;');invoke('export_diagnostics').then(v=>say('Diagnostics archive created: '+v.path)).catch(()=>say('Could not create diagnostics archive.'));};})();</script>".to_vec())
                .expect("fixed recovery response must be valid")
        })
        .manage(host_state)
        .setup(move |app| {
            // Do not create or navigate a renderer until the Host has completed
            // the protected Gateway handshake and received a one-time code.
            let managed_ready = initialize_host(app.handle(), &setup_state);
            // The P2 default is persisted in desktop.json. Keep the actual
            // Windows login registration aligned with it on every launch.
            if managed_ready && synchronize_configured_autostart(&setup_state).is_ok() {
                // Do not retire the legacy entries until the new Run value has
                // been written (or cleared for an explicitly disabled setting).
                let _ = retire_legacy_autostarts_after_managed_start(&setup_state);
            }
            if app.get_webview_window("main").is_none() {
                create_recovery_window(app.handle())?;
            }
            create_tray(app.handle(), setup_state.clone())?;
            Ok(())
        })
        .invoke_handler(tauri::generate_handler![
            fangcun_desktop::gateway::get_host_status,
            fangcun_desktop::gateway::start_gateway,
            fangcun_desktop::gateway::restart_gateway,
            fangcun_desktop::gateway::create_pairing_code,
            fangcun_desktop::gateway::list_devices,
            fangcun_desktop::gateway::revoke_device,
            fangcun_desktop::gateway::get_desktop_settings,
            fangcun_desktop::gateway::update_desktop_settings_command,
            fangcun_desktop::gateway::set_startup_enabled,
            fangcun_desktop::gateway::open_logs,
            fangcun_desktop::gateway::open_external_url,
            fangcun_desktop::gateway::export_diagnostics,
            fangcun_desktop::gateway::get_recovery_status,
            fangcun_desktop::gateway::notify_task_event
        ])
        .build(tauri::generate_context!())
        .expect("failed to build Fangcun desktop host");
    app.run(move |app, event| match event {
        tauri::RunEvent::WindowEvent {
            label,
            event: WindowEvent::CloseRequested { api, .. },
            ..
        } if label == "main" || label == "recovery" => {
            api.prevent_close();
            hide_main_window(app);
        }
        tauri::RunEvent::ExitRequested { api, code, .. }
            if code.is_none() && !explicit_shutdown_requested(&exit_state) =>
        {
            // Closing the last window or a generic runtime exit must not sever
            // the mobile connection. The tray's explicit exit action sets the
            // marker before it calls AppHandle::exit.
            api.prevent_exit();
        }
        tauri::RunEvent::Exit => {
            shutdown_host(&exit_state);
        }
        _ => {}
    });
}
