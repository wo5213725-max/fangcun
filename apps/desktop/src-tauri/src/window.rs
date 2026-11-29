use tauri::{AppHandle, Manager, Runtime, WebviewUrl, WebviewWindowBuilder};
use url::Url;

pub const GATEWAY_ORIGIN: &str = "http://127.0.0.1:43127";
const RECOVERY_URL: &str = "recovery://localhost/index.html";

/// Builds the only page URL the shell may load. P1 will obtain a one-time code
/// from the Host-only Gateway endpoint, then pass it as
/// `#desktop-bootstrap=<one-time-code>`; it must never pass the control token.
pub fn gateway_url(desktop_bootstrap: Option<&str>) -> Url {
    let mut url = Url::parse(GATEWAY_ORIGIN).expect("fixed loopback URL must be valid");
    if let Some(code) = desktop_bootstrap {
        let encoded: String = url::form_urlencoded::byte_serialize(code.as_bytes()).collect();
        url.set_fragment(Some(&format!("desktop-bootstrap={encoded}")));
    }
    url
}

pub fn is_gateway_url(url: &Url) -> bool {
    url.scheme() == "http"
        && url.host_str() == Some("127.0.0.1")
        && url.port_or_known_default() == Some(43_127)
}

pub fn create_main_window(app: &AppHandle, desktop_bootstrap: &str) -> tauri::Result<()> {
    if app.get_webview_window("main").is_some() {
        return Ok(());
    }
    if let Some(recovery) = app.get_webview_window("recovery") {
        let _ = recovery.close();
    }

    // The Host obtains this short-lived code through its protected admin API;
    // control-token.txt is never passed to the renderer or placed in this URL.
    WebviewWindowBuilder::new(
        app,
        "main",
        WebviewUrl::External(gateway_url(Some(desktop_bootstrap))),
    )
    .title("Fangcun")
    .inner_size(1_280.0, 860.0)
    .min_inner_size(960.0, 640.0)
    .on_navigation(|url| is_gateway_url(url))
    .build()?;
    Ok(())
}

pub fn show_main_window<R: Runtime>(app: &AppHandle<R>) {
    if let Some(window) = app
        .get_webview_window("main")
        .or_else(|| app.get_webview_window("recovery"))
    {
        let _ = window.unminimize();
        let _ = window.show();
        let _ = window.set_focus();
    }
}

pub fn hide_main_window<R: Runtime>(app: &AppHandle<R>) {
    if let Some(window) = app
        .get_webview_window("main")
        .or_else(|| app.get_webview_window("recovery"))
    {
        let _ = window.hide();
    }
}

/// This is a Host-owned, local-only page used when Gateway startup cannot
/// authenticate. It deliberately receives no bridge privileges or token.
pub fn create_recovery_window(app: &AppHandle) -> tauri::Result<()> {
    if app.get_webview_window("main").is_some() || app.get_webview_window("recovery").is_some() {
        return Ok(());
    }
    let url = Url::parse(RECOVERY_URL).expect("fixed recovery URL must be valid");
    WebviewWindowBuilder::new(app, "recovery", WebviewUrl::CustomProtocol(url))
        .title("Fangcun — Connection needs attention")
        .inner_size(760.0, 480.0)
        .min_inner_size(600.0, 360.0)
        .on_navigation(|url| is_recovery_url(url))
        .build()?;
    Ok(())
}

fn is_recovery_url(url: &Url) -> bool {
    url.scheme() == "recovery"
        || (url.scheme() == "http" && url.host_str() == Some("recovery.localhost"))
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn accepts_only_the_fixed_loopback_origin() {
        assert!(is_gateway_url(
            &Url::parse("http://127.0.0.1:43127/tasks").unwrap()
        ));
        assert!(!is_gateway_url(
            &Url::parse("http://127.0.0.1:43128/tasks").unwrap()
        ));
        assert!(!is_gateway_url(
            &Url::parse("https://127.0.0.1:43127/tasks").unwrap()
        ));
        assert!(!is_gateway_url(
            &Url::parse("http://localhost:43127/tasks").unwrap()
        ));
    }

    #[test]
    fn bootstrap_code_uses_the_web_contract_fragment() {
        assert_eq!(
            gateway_url(Some("one time/code")).as_str(),
            "http://127.0.0.1:43127/#desktop-bootstrap=one+time%2Fcode"
        );
    }

    #[test]
    fn recovery_window_accepts_only_its_local_protocol() {
        assert!(is_recovery_url(
            &Url::parse("recovery://localhost/index.html").unwrap()
        ));
        assert!(is_recovery_url(
            &Url::parse("http://recovery.localhost/index.html").unwrap()
        ));
        assert!(!is_recovery_url(
            &Url::parse("https://example.test").unwrap()
        ));
    }
}
