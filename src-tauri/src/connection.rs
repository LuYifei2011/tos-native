use super::*;
use std::{collections::HashMap, sync::LazyLock};
use tokio::sync::{Mutex as AsyncMutex, OwnedMutexGuard};

type ConnectionLock = Arc<AsyncMutex<bool>>;
static LOCKS: LazyLock<Mutex<HashMap<[u8; 16], ConnectionLock>>> = LazyLock::new(Default::default);

#[derive(Deserialize)]
pub struct Profile {
    address: String,
    id: String,
    account: Option<String>,
}

#[derive(Clone)]
pub struct Connection {
    pub base: Url,
    pub store: [u8; 16],
    pub account: Option<String>,
}

impl TryFrom<Profile> for Connection {
    type Error = String;

    fn try_from(profile: Profile) -> Result<Self, String> {
        let base = desktop_url(&profile.address)?;
        let store = if profile.id == "legacy" {
            key(&["tos", base.as_str()])
        } else if profile.id.len() == 32 && profile.id.bytes().all(|b| b.is_ascii_hexdigit()) {
            key(&["tos-account", base.as_str(), &profile.id])
        } else {
            return Err("设备账户配置无效".into());
        };
        Ok(Self {
            base,
            store,
            account: profile.account.filter(|account| !account.is_empty()),
        })
    }
}

#[cfg(test)]
mod tests {
    use super::*;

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
    pub fn label(&self, kind: &str) -> String {
        format!("{kind}-{}", hex(&self.store))
    }

    pub fn window_title(&self, title: &str) -> String {
        let host = self.base.authority();
        match &self.account {
            Some(account) => format!("{title} · {account} @ {host}"),
            None => format!("{title} · {host}"),
        }
    }

    async fn lock(&self) -> OwnedMutexGuard<bool> {
        let lock = LOCKS.lock().unwrap().entry(self.store).or_default().clone();
        lock.lock_owned().await
    }

    pub async fn enter(&self) -> Result<OwnedMutexGuard<bool>, String> {
        let lock = self.lock().await;
        if *lock {
            return Err("此设备账户已从启动器移除".into());
        }
        Ok(lock)
    }

    fn owns_window(&self, label: &str) -> bool {
        label == self.label("api")
            || label == self.label("nas")
            || label.starts_with(&format!("{}-", self.label("app")))
            || label.starts_with(&format!("{}-", self.label("doc")))
    }
}

#[tauri::command]
pub async fn forget_connection(window: WebviewWindow, profile: Profile) -> Result<(), String> {
    check_launcher(&window)?;
    let connection = Connection::try_from(profile)?;
    let mut lock = connection.lock().await;
    *lock = true;
    let app = window.app_handle();
    for (label, remote) in app.webview_windows() {
        if connection.owns_window(&label) {
            remote.destroy().map_err(|e| e.to_string())?;
        }
    }

    #[cfg(any(target_os = "macos", target_os = "windows"))]
    {
        if !app
            .fetch_profile_identifiers()
            .await
            .map_err(|e| e.to_string())?
            .contains(&connection.store)
        {
            return Ok(());
        }
        // Window destruction is queued on the UI thread. WebKit/WebView2 can
        // still be releasing the store after the window has been destroyed.
        for _ in 0..5 {
            if app.remove_profile(connection.store).await.is_ok() {
                return Ok(());
            }
            tokio::time::sleep(Duration::from_millis(200)).await;
        }
        app.remove_profile(connection.store)
            .await
            .map_err(|e| e.to_string())
    }
    #[cfg(not(any(target_os = "macos", target_os = "windows")))]
    {
        match std::fs::remove_dir_all(profile_directory(&window, &connection.store)?) {
            Ok(()) => Ok(()),
            Err(e) if e.kind() == std::io::ErrorKind::NotFound => Ok(()),
            Err(e) => Err(e.to_string()),
        }
    }
}
