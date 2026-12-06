use super::*;
use std::{collections::HashMap, sync::LazyLock};
use tokio::sync::{Mutex as AsyncMutex, OwnedMutexGuard};

#[derive(Default)]
pub struct State {
    removed: bool,
    route: Option<Route>,
    local_check: Option<(Instant, String)>,
}

type ConnectionLock = Arc<AsyncMutex<State>>;
static LOCKS: LazyLock<Mutex<HashMap<[u8; 16], ConnectionLock>>> = LazyLock::new(Default::default);

async fn lock(store: [u8; 16]) -> OwnedMutexGuard<State> {
    let lock = LOCKS.lock().unwrap().entry(store).or_default().clone();
    lock.lock_owned().await
}

#[derive(Clone, Copy, Deserialize)]
#[serde(rename_all = "lowercase")]
enum Mode {
    Auto,
    Tpt,
    Trt,
}

#[derive(Clone, Serialize)]
pub struct Route {
    url: String,
    kind: &'static str,
    fallback: Option<String>,
}

#[derive(Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct Profile {
    address: String,
    id: String,
    account: Option<String>,
    mode: Option<Mode>,
    endpoint: Option<String>,
    online_id: Option<String>,
    device_key: Option<String>,
    #[serde(default)]
    local_only: bool,
}

impl Profile {
    fn paired_key(&self) -> Option<&str> {
        if self.mode.is_some() || self.local_only || !remote::valid_id(self.online_id.as_deref()?) {
            return None;
        }
        self.device_key.as_deref().filter(|k| k.len() == 64)
    }

    fn remote_id(&self) -> Result<&str, String> {
        if self.mode.is_some() {
            return Ok(&self.address);
        }
        self.online_id
            .as_deref()
            .filter(|_| self.paired_key().is_some())
            .ok_or_else(|| "此设备尚未启用 TNAS.online 自动切换".into())
    }

    fn store(&self) -> Result<[u8; 16], String> {
        if self.id == "legacy" && self.mode.is_none() {
            return Ok(key(&["tos", desktop_url(&self.address)?.as_str()]));
        }
        if self.id.len() != 32 || !self.id.bytes().all(|b| b.is_ascii_hexdigit()) {
            return Err("设备账户配置无效".into());
        }
        if self.mode.is_some() {
            if !remote::valid_id(&self.address) {
                return Err("TNAS ID 无效".into());
            }
            // A tunnel address can be reused by another NAS. Store identity
            // also has to survive relay changes and offline profile removal.
            Ok(key(&["tnas-account", &self.address, &self.id]))
        } else {
            Ok(key(&[
                "tos-account",
                desktop_url(&self.address)?.as_str(),
                &self.id,
            ]))
        }
    }
}

fn fingerprint(public_key: &str) -> String {
    format!("{:x}", Sha256::digest(public_key.as_bytes()))
}

// Probe without cookies before reusing a known account on another network.
// A private IP can belong to a different TOS device on the new LAN.
async fn verify_device(base: &Url, expected: &str, timeout: Duration) -> Result<(), String> {
    let client = reqwest::Client::builder()
        .redirect(reqwest::redirect::Policy::none())
        .timeout(timeout)
        .build()
        .map_err(|e| e.to_string())?;
    let response = client
        .get(base.join(session::ENDPOINT).map_err(|e| e.to_string())?)
        .send()
        .await
        .map_err(|_| format!("无法连接 {}", base.authority()))?;
    let public_key = response
        .headers()
        .get("x-rsa-token")
        .and_then(|v| v.to_str().ok())
        .filter(|v| !v.is_empty() && response.status().is_success())
        .ok_or_else(|| format!("无法核对 {} 的设备公钥", base.authority()))?;
    if fingerprint(public_key) != expected {
        return Err(format!(
            "{} 的设备公钥与局域网登录记录不符",
            base.authority()
        ));
    }
    Ok(())
}

const LAN_TIMEOUT: Duration = Duration::from_secs(2);

#[tauri::command]
pub async fn probe_local(window: WebviewWindow, profile: Profile) -> Result<(), String> {
    check_launcher(&window)?;
    let expected = profile.paired_key().ok_or("未绑定局域网设备")?;
    verify_device(&desktop_url(&profile.address)?, expected, LAN_TIMEOUT).await
}

#[tauri::command]
pub async fn resolve_connection(
    window: WebviewWindow,
    profile: Profile,
    failed_tpt: Option<String>,
) -> Result<Route, String> {
    check_launcher(&window)?;
    let mode = profile.mode.unwrap_or(Mode::Auto);
    let store = profile.store()?;
    let mut state = lock(store).await;
    if state.removed {
        return Err("此设备账户已从启动器移除".into());
    }
    let id = profile.remote_id()?;
    let verified = async |url: Url| -> Result<Url, String> {
        if let Some(expected) = profile.paired_key() {
            verify_device(&url, expected, Duration::from_secs(6)).await?;
        }
        Ok(url)
    };
    let (url, kind, fallback) = match mode {
        Mode::Trt => (remote::resolve(id).await?, "TRT", None),
        Mode::Tpt => (tpt::resolve(id).await?, "TPT", None),
        Mode::Auto => {
            let tunnel = match failed_tpt {
                Some(error) => Err(error),
                None => match tpt::resolve(id).await {
                    Ok(url) => verified(url).await,
                    Err(e) => Err(e),
                },
            };
            match tunnel {
                Ok(url) => (url, "TPT", None),
                Err(reason) => {
                    let url = remote::resolve(id)
                        .await
                        .map_err(|e| format!("{reason}。{e}"))?;
                    (verified(url).await?, "TRT", Some(reason))
                }
            }
        }
    };
    let route = Route {
        url: desktop_url(url.as_str())?.into(),
        kind,
        fallback,
    };
    if profile.mode.is_none() {
        state.local_check = None;
        if let Some(view) = window
            .app_handle()
            .get_webview_window(&format!("api-{}", hex(&store)))
        {
            view.destroy().map_err(|e| e.to_string())?;
        }
    }
    if let Some(old) = &state.route {
        if old.url != route.url {
            // Stop the old subscriptions. Visible application windows are
            // keyed by endpoint and may contain unsaved work.
            let label = remote_label("api", &store, &old.url);
            if let Some(view) = window.app_handle().get_webview_window(&label) {
                view.destroy().map_err(|e| e.to_string())?;
            }
        }
    }
    state.route = Some(route.clone());
    Ok(route)
}

fn remote_label(kind: &str, store: &[u8; 16], url: &str) -> String {
    format!("{kind}-{}-{}", hex(store), hex(&key(&[url])))
}

#[derive(Clone)]
pub struct Connection {
    pub base: Url,
    pub store: [u8; 16],
    pub account: Option<String>,
    pub tnas_id: Option<String>,
    pub device_key: Option<String>,
}

impl TryFrom<Profile> for Connection {
    type Error = String;

    fn try_from(profile: Profile) -> Result<Self, String> {
        let store = profile.store()?;
        let device_key = profile.paired_key().map(str::to_owned);
        let (base, tnas_id) = if profile.mode.is_some() || profile.endpoint.is_some() {
            let endpoint = profile.endpoint.as_deref().ok_or("请先解析 TNAS ID")?;
            (
                desktop_url(endpoint)?,
                Some(profile.remote_id()?.to_owned()),
            )
        } else {
            (desktop_url(&profile.address)?, None)
        };
        Ok(Self {
            base,
            store,
            tnas_id,
            device_key,
            account: profile.account.filter(|account| !account.is_empty()),
        })
    }
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn switching_a_saved_lan_account_preserves_its_store_and_checks_the_device_key() {
        let mut profile = serde_json::json!({
            "id": "legacy", "address": "http://nas.local:8181",
            "onlineId": "home-nas", "deviceKey": fingerprint("home public key"),
        });
        let connect = |value: serde_json::Value| {
            Connection::try_from(serde_json::from_value::<Profile>(value).unwrap())
        };
        let local = connect(profile.clone()).unwrap();
        profile["endpoint"] = "https://home-nas.t3.tnas.link/tos/".into();
        let remote = connect(profile.clone()).unwrap();
        assert_eq!(local.store, remote.store);
        assert_ne!(local.label("api"), remote.label("api"));
        assert!(local.check_key("different NAS").is_err());
        assert!(remote.check_key("different NAS").is_err());
        profile["localOnly"] = true.into();
        assert!(connect(profile).is_err());
    }

    #[test]
    fn newly_added_accounts_use_separate_stores_without_a_required_username() {
        let profile = |id, account| {
            let profile: Profile = serde_json::from_value(serde_json::json!({
                "address": "http://nas.test:8181",
                "id": id,
                "account": account
            }))
            .unwrap();
            Connection::try_from(profile).unwrap()
        };
        let first = profile("legacy", "alice");
        let draft = profile("0123456789abcdef0123456789abcdef", "");
        let signed_in = profile("0123456789abcdef0123456789abcdef", "bob");

        assert_eq!(
            first.store,
            key(&["tos", "http://nas.test:8181/tos/#/desktop"])
        );
        assert_ne!(draft.store, first.store);
        assert_eq!(draft.account, None);
        assert_eq!(draft.store, signed_in.store);
        assert_eq!(signed_in.account.as_deref(), Some("bob"));
    }
}

impl Connection {
    pub fn check_key(&self, raw: &str) -> Result<String, String> {
        let actual = fingerprint(raw);
        if self.device_key.as_ref().is_some_and(|key| *key != actual) {
            return Err("设备公钥与局域网登录记录不符".into());
        }
        Ok(actual)
    }

    pub fn unavailable(&self, entry: &Entry) -> Option<String> {
        if self.tnas_id.is_none() || !matches!(entry.kind, Kind::Docker | Kind::External) {
            return None;
        }
        let target = web_url(&entry.url).ok()?;
        let host = target.host_str()?.trim_end_matches('.');
        // A separate port on a relay or localhost belongs to that host.
        // TNAS.online only gave us the TOS web endpoint.
        let local = host == "localhost"
            || host.ends_with(".localhost")
            || host == "[::1]"
            || host
                .parse::<std::net::Ipv4Addr>()
                .is_ok_and(|ip| ip.is_loopback());
        if target.origin() != self.base.origin() && (local || Some(host) == self.base.host_str()) {
            return Some("此线路未映射应用端口，请用设备地址直连".into());
        }
        None
    }

    pub fn label(&self, kind: &str) -> String {
        if self.tnas_id.is_some() {
            return remote_label(kind, &self.store, self.base.as_str());
        }
        format!("{kind}-{}", hex(&self.store))
    }

    pub fn window_title(&self, title: &str) -> String {
        let host = self
            .tnas_id
            .as_deref()
            .unwrap_or_else(|| self.base.authority());
        match &self.account {
            Some(account) => format!("{title} · {account} @ {host}"),
            None => format!("{title} · {host}"),
        }
    }

    pub async fn enter(&self, window: &WebviewWindow) -> Result<OwnedMutexGuard<State>, String> {
        let mut state = lock(self.store).await;
        if state.removed {
            return Err("此设备账户已从启动器移除".into());
        }
        if let Some(id) = &self.tnas_id {
            let route = state
                .route
                .as_ref()
                .filter(|r| r.url == self.base.as_str())
                .ok_or("远程地址已改变，请从启动器重新连接")?;
            if route.kind == "TPT" {
                let current = tpt::resolve(id).await;
                if !current
                    .as_ref()
                    .is_ok_and(|url| url.origin() == self.base.origin())
                {
                    // Stop automatic WebSocket reconnection when the same
                    // loopback address could now be serving another device.
                    if let Some(view) = window.app_handle().get_webview_window(&self.label("api")) {
                        view.destroy().map_err(|e| e.to_string())?;
                    }
                    return Err(current
                        .err()
                        .unwrap_or_else(|| "TPT 隧道地址已改变，请重新连接".into()));
                }
            }
        } else if let Some(expected) = &self.device_key {
            let fresh = state.local_check.as_ref().is_some_and(|(time, key)| {
                key == expected && time.elapsed() < Duration::from_secs(15)
            });
            if !fresh {
                let result = verify_device(&self.base, expected, LAN_TIMEOUT).await;
                if let Err(error) = result {
                    if let Some(view) = window.app_handle().get_webview_window(&self.label("api")) {
                        view.destroy().map_err(|e| e.to_string())?;
                    }
                    return Err(error);
                }
                state.local_check = Some((Instant::now(), expected.clone()));
            }
        }
        Ok(state)
    }
}

#[tauri::command]
pub async fn forget_connection(window: WebviewWindow, profile: Profile) -> Result<(), String> {
    check_launcher(&window)?;
    let store = profile.store()?;
    let mut state = lock(store).await;
    state.removed = true;
    let app = window.app_handle();
    let owner = hex(&store);
    for (label, remote) in app.webview_windows() {
        let mut parts = label.split('-');
        if matches!(parts.next(), Some("api" | "nas" | "app" | "doc"))
            && parts.next() == Some(owner.as_str())
        {
            remote.destroy().map_err(|e| e.to_string())?;
        }
    }

    #[cfg(any(target_os = "macos", target_os = "windows"))]
    {
        if !app
            .fetch_profile_identifiers()
            .await
            .map_err(|e| e.to_string())?
            .contains(&store)
        {
            return Ok(());
        }
        // Window destruction is queued on the UI thread. WebKit/WebView2 can
        // still be releasing the store after the window has been destroyed.
        for _ in 0..5 {
            if app.remove_profile(store).await.is_ok() {
                return Ok(());
            }
            tokio::time::sleep(Duration::from_millis(200)).await;
        }
        app.remove_profile(store).await.map_err(|e| e.to_string())
    }
    #[cfg(not(any(target_os = "macos", target_os = "windows")))]
    {
        match std::fs::remove_dir_all(profile_directory(&window, &store)?) {
            Ok(()) => Ok(()),
            Err(e) if e.kind() == std::io::ErrorKind::NotFound => Ok(()),
            Err(e) => Err(e.to_string()),
        }
    }
}
