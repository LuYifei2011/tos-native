use super::*;
use aes_gcm::{
    aead::{Aead, AeadCore, OsRng},
    Aes256Gcm, KeyInit,
};
use base64::{engine::general_purpose::STANDARD, Engine};
use rsa::{
    pkcs1::DecodeRsaPublicKey, pkcs8::DecodePublicKey, traits::PublicKeyParts, Pkcs1v15Encrypt,
    RsaPublicKey,
};
use serde_json::{json, Value};
use std::{collections::HashMap, sync::LazyLock};
use tokio::sync::{Mutex as AsyncMutex, OwnedMutexGuard};

const ENDPOINT: &str = "/v2/Initialise/IsInitialise";
const MESSAGES: &str = include_str!("../bridge/messages.js");
static LOCKS: LazyLock<Mutex<HashMap<String, Arc<AsyncMutex<()>>>>> =
    LazyLock::new(Default::default);

// Serialize auth, snapshots and launch checks for a device. The invisible JSON
// document gives fetch and WebSocket the exact cookie store used by the apps.
pub struct Client {
    view: WebviewWindow,
    _guard: OwnedMutexGuard<()>,
}

impl Client {
    pub async fn open(parent: &WebviewWindow, base: &Url) -> Result<Self, String> {
        let profile = key(&["tos", base.as_str()]);
        let label = format!("api-{}", hex(&profile));
        let lock = LOCKS
            .lock()
            .unwrap()
            .entry(label.clone())
            .or_default()
            .clone();
        let guard = lock.lock_owned().await;
        let endpoint = base.join(ENDPOINT).map_err(|e| e.to_string())?;
        let view = if let Some(view) = parent.app_handle().get_webview_window(&label) {
            view
        } else {
            let script = format!(
                "(() => {{ if (window !== top || location.href !== {}) return;
                {CATALOG}\n{MESSAGES}\n{DEVICE}
                window.tosClient = deviceClient({});
                }})()",
                json!(endpoint.as_str()),
                json!(base.as_str())
            );
            create_remote(
                parent,
                &label,
                "TOS 设备会话",
                &endpoint,
                profile,
                Some(script),
                None,
                None,
            )?;
            parent
                .app_handle()
                .get_webview_window(&label)
                .ok_or("无法创建设备会话")?
        };
        Ok(Self {
            view,
            _guard: guard,
        })
    }

    async fn eval(&self, script: String) -> Result<Value, String> {
        let (tx, rx) = tokio::sync::oneshot::channel();
        let sender = Mutex::new(Some(tx));
        self.view
            .eval_with_callback(script, move |json| {
                if let Some(tx) = sender.lock().unwrap().take() {
                    let _ = tx.send(json);
                }
            })
            .map_err(|e| e.to_string())?;
        // TOS-PATCH(catalog-timeout) WebKit 首次导航可能丢失回调，限制单次等待。
        let json = tokio::time::timeout(Duration::from_secs(5), rx)
            .await
            .map_err(|_| "设备会话响应超时")?
            .map_err(|_| "设备会话已中断")?;
        if json.len() > 16 * 1024 * 1024 {
            return Err("设备响应过大".into());
        }
        serde_json::from_str(&json).map_err(|_| "设备响应无效".into())
    }

    pub async fn call(&self, method: &str, args: Value) -> Result<Value, String> {
        // eval_with_callback cannot serialize JS promises. Start exactly once,
        // then collect the result. Never retry a login/logout after a timeout.
        let start = format!(
            "(() => {{
            if (!window.tosClient) return false;
            const job = window.tosJob = {{}};
            tosClient.{method}(...{args}).then(value => job.reply = {{value}},
                e => job.reply = {{error:String(e.message || e)}});
            return true;
        }})()"
        );
        let run = async {
            let began = Instant::now();
            while self.eval("Boolean(window.tosClient)".into()).await.ok()
                != Some(Value::Bool(true))
            {
                if began.elapsed() > Duration::from_secs(9) {
                    return Err("无法连接设备，请检查 NAS 地址和证书".to_string());
                }
                tokio::time::sleep(Duration::from_millis(150)).await;
            }
            if self.eval(start).await? != true {
                return Err("设备连接已中断".into());
            }
            loop {
                let reply = self.eval("(() => { const r = window.tosJob?.reply; if (r) delete window.tosJob; return r || null })()".into()).await?;
                if !reply.is_null() {
                    return Ok(reply);
                }
                if began.elapsed() > Duration::from_secs(36) {
                    return Err("设备请求超时".into());
                }
                tokio::time::sleep(Duration::from_millis(80)).await;
            }
        };
        let mut reply = run.await.inspect_err(|_| {
            let _ = self.view.destroy();
        })?;
        if let Some(error) = reply["error"].as_str() {
            return Err(error.to_owned());
        }
        Ok(reply["value"].take())
    }

    pub async fn catalog(
        &self,
        icons: bool,
        scope: Option<&str>,
    ) -> Result<(String, Vec<Entry>), String> {
        let entries = self.call("catalog", json!([icons, scope])).await?;
        serde_json::from_value(entries).map_err(|_| "设备应用列表格式无效".into())
    }
}

// TOS 7 uses RSA PKCS#1 v1.5 for the password, then AES-GCM for
// the whole request. The MD5 hex string is the firmware's 32-byte AES key.
fn encrypt(
    context: &Value,
    username: &str,
    secret: &str,
    remember: bool,
    otp: bool,
) -> Result<Value, String> {
    let invalid = "设备未提供有效的登录公钥或时间";
    let raw = STANDARD
        .decode(context["publicKey"].as_str().ok_or(invalid)?)
        .map_err(|_| invalid)?;
    let pem = String::from_utf8(raw).map_err(|_| invalid)?;
    if !pem.is_ascii() || !(60..=8192).contains(&pem.len()) {
        return Err(invalid.into());
    }
    let date = context["date"].as_str().ok_or(invalid)?;
    let hour = date
        .get(17..19)
        .and_then(|s| s.parse::<usize>().ok())
        .filter(|n| *n < 24)
        .ok_or(invalid)?;
    let minute = date
        .get(20..22)
        .and_then(|s| s.parse::<usize>().ok())
        .filter(|n| *n < 60)
        .ok_or(invalid)?
        / 10
        * 10;
    let data = if otp {
        json!({"username":context["username"], "mobile":"", "code":secret, "remember":"0",
            "system":context["system"], "browser":context["browser"]})
    } else {
        // Some devices label an SPKI key as RSA PUBLIC KEY.
        let public =
            RsaPublicKey::from_public_key_pem(&pem.replace("RSA PUBLIC KEY", "PUBLIC KEY"))
                .or_else(|_| RsaPublicKey::from_pkcs1_pem(&pem))
                .map_err(|_| invalid)?;
        if !(256..=512).contains(&public.size()) {
            return Err(invalid.into());
        }
        let mut rest = secret;
        let mut encrypted = Vec::new();
        while !rest.is_empty() {
            let mut end = rest.len().min(public.size() - 11);
            while !rest.is_char_boundary(end) {
                end -= 1;
            }
            encrypted.extend(
                public
                    .encrypt(&mut OsRng, Pkcs1v15Encrypt, rest[..end].as_bytes())
                    .map_err(|_| invalid)?,
            );
            rest = &rest[end..];
        }
        json!({"username":username,"password":STANDARD.encode(encrypted),"remember":remember,"slidecode":1,"code":""})
    };
    let mut salt = pem;
    salt.insert_str(hour, &hour.to_string());
    salt.insert_str(minute, &minute.to_string());
    let key = hex(&md5::Md5::digest(salt.as_bytes()));
    let cipher = Aes256Gcm::new_from_slice(key.as_bytes()).map_err(|_| invalid)?;
    let nonce = Aes256Gcm::generate_nonce(&mut OsRng);
    let mut packet = nonce.to_vec();
    packet.extend(
        cipher
            .encrypt(&nonce, data.to_string().as_bytes())
            .map_err(|_| invalid)?,
    );
    Ok(json!({"enc":hex(&packet),"date":date}))
}

#[tauri::command]
pub async fn sign_in(
    window: WebviewWindow,
    address: String,
    username: String,
    secret: String,
    remember: bool,
    otp: bool,
) -> Result<(), String> {
    check_launcher(&window)?;
    if secret.is_empty() || secret.len() > 4096 || (!otp && username.trim().is_empty()) {
        return Err("请输入有效的登录信息".into());
    }
    let client = Client::open(&window, &desktop_url(&address)?).await?;
    let context = client.call("authContext", json!([otp])).await?;
    let user = if otp {
        context["username"].as_str().ok_or("请重新登录")?
    } else {
        username.trim()
    };
    let body = encrypt(&context, user, &secret, remember, otp)?;
    client.call("submit", json!([body, user, otp])).await?;
    Ok(())
}

#[tauri::command]
pub async fn sign_out(window: WebviewWindow, address: String, scope: String) -> Result<(), String> {
    check_launcher(&window)?;
    Client::open(&window, &desktop_url(&address)?)
        .await?
        .call("logout", json!([scope]))
        .await?;
    Ok(())
}

#[tauri::command]
pub async fn clear_notifications(
    window: WebviewWindow,
    address: String,
    scope: String,
) -> Result<(), String> {
    check_launcher(&window)?;
    Client::open(&window, &desktop_url(&address)?)
        .await?
        .call("clearNotifications", json!([scope]))
        .await?;
    Ok(())
}
