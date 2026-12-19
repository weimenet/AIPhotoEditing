use base64::{engine::general_purpose::URL_SAFE_NO_PAD, Engine as _};
use jsonwebtoken::{decode, decode_header, jwk::JwkSet, Algorithm, DecodingKey, Validation};
use reqwest::{blocking::Client, redirect::Policy, Url};
use serde::{Deserialize, Serialize};
use serde_json::{json, Value};
use sha2::{Digest, Sha256};
use std::fs;
use std::io::Write;
use std::path::{Path, PathBuf};
use std::process::{Command, Stdio};
use std::sync::Mutex;
use std::time::{Duration, Instant, SystemTime, UNIX_EPOCH};
use tauri::{AppHandle, Manager};
use tauri_plugin_opener::OpenerExt;
use tiny_http::{Header, Response, Server, StatusCode};
use uuid::Uuid;

const ISSUER: &str = "https://auth.openai.com";
const AUTHORIZE: &str = "https://auth.openai.com/api/accounts/authorize";
const TOKEN: &str = "https://auth.openai.com/api/accounts/oauth/token";
const JWKS: &str = "https://auth.openai.com/.well-known/jwks.json";
const RESOURCE: &str = "https://api.openai.com/v1";
const APP_ID: &str = "aiphoto-workbench";
const PLAN_SCOPE: &str = "chatgpt.tokens.use.direct";
const NOT_AUTHORIZED: &str = "请先在工作台设置中使用浏览器授权 ChatGPT。";

#[derive(Default)]
pub struct Authorization {
    attempt: Mutex<Attempt>,
    credentials: Mutex<()>,
}

#[derive(Default)]
struct Attempt {
    pending: bool,
    error: Option<String>,
}

#[derive(Deserialize, Serialize)]
struct Session {
    client_id: String,
    subject: String,
    email: Option<String>,
    access_token: String,
    refresh_token: String,
    scope: String,
    expires_at: u64,
}

impl Session {
    fn authorized(&self) -> bool {
        !self.refresh_token.is_empty()
            && self
                .scope
                .split_whitespace()
                .any(|scope| scope == PLAN_SCOPE)
    }
}

#[derive(Deserialize)]
struct Tokens {
    access_token: String,
    refresh_token: Option<String>,
    id_token: Option<String>,
    scope: Option<String>,
    expires_in: u64,
}

#[derive(Deserialize)]
struct Identity {
    sub: String,
    email: Option<String>,
    nonce: String,
}

fn directory(app: &AppHandle) -> Result<PathBuf, String> {
    app.path()
        .app_config_dir()
        .map(|dir| dir.join("chatgpt"))
        .map_err(|_| "无法定位工作台的授权目录。".into())
}

fn save(path: &Path, data: &[u8]) -> Result<(), String> {
    let directory = path.parent().ok_or("授权路径无效。")?;
    let write = || -> std::io::Result<()> {
        fs::create_dir_all(directory)?;
        let mut file = tempfile::NamedTempFile::new_in(directory)?;
        file.write_all(data)?;
        file.as_file().sync_all()?;
        file.persist(path).map_err(|error| error.error)?;
        Ok(())
    };
    write().map_err(|_| "无法保存工作台授权凭据。".into())
}

fn read_session(dir: &Path) -> Result<Option<Session>, String> {
    match fs::read(dir.join("session.json")) {
        Ok(value) => serde_json::from_slice(&value)
            .map(Some)
            .map_err(|_| "工作台保存的授权记录无法读取。".into()),
        Err(error) if error.kind() == std::io::ErrorKind::NotFound => Ok(None),
        Err(_) => Err("无法读取工作台授权凭据。".into()),
    }
}

fn save_session(dir: &Path, session: &Session) -> Result<(), String> {
    let data = serde_json::to_vec(session).map_err(|_| "无法编码工作台授权凭据。")?;
    save(&dir.join("session.json"), &data)
}

fn host_id(dir: &Path) -> Result<String, String> {
    let path = dir.join("host-id");
    match fs::read_to_string(&path) {
        Ok(id) => Ok(id),
        Err(error) if error.kind() == std::io::ErrorKind::NotFound => {
            let id = format!("urn:uuid:{}", Uuid::new_v4());
            save(&path, id.as_bytes())?;
            Ok(id)
        }
        Err(_) => Err("无法读取工作台的授权设备标识。".into()),
    }
}

fn http() -> Result<Client, String> {
    Client::builder()
        .timeout(Duration::from_secs(25))
        .redirect(Policy::none())
        .build()
        .map_err(|_| "无法初始化 OpenAI 网络连接。".into())
}

fn validate_identity(
    http: &Client,
    token: &str,
    client_id: &str,
    nonce: &str,
) -> Result<Identity, String> {
    let invalid = "OpenAI 返回的账号身份无法验证，请重新授权。";
    let header = decode_header(token).map_err(|_| invalid)?;
    if header.alg != Algorithm::RS256 {
        return Err(invalid.into());
    }
    let keys: JwkSet = http
        .get(JWKS)
        .send()
        .and_then(|response| response.error_for_status())
        .and_then(|response| response.json())
        .map_err(|_| "无法获取 OpenAI 身份验证公钥。")?;
    let jwk = keys
        .find(header.kid.as_deref().ok_or(invalid)?)
        .ok_or(invalid)?;
    let key = DecodingKey::from_jwk(jwk).map_err(|_| invalid)?;
    let mut validation = Validation::new(Algorithm::RS256);
    validation.set_issuer(&[ISSUER]);
    validation.set_audience(&[client_id]);
    validation.set_required_spec_claims(&["iss", "aud", "exp", "sub"]);
    let identity = decode::<Identity>(token, &key, &validation)
        .map_err(|_| invalid)?
        .claims;
    if identity.nonce != nonce || identity.sub.is_empty() {
        return Err(invalid.into());
    }
    Ok(identity)
}

fn now() -> u64 {
    SystemTime::now()
        .duration_since(UNIX_EPOCH)
        .unwrap_or_default()
        .as_secs()
}

struct BrowserLogin {
    server: Server,
    callback: Url,
    state: String,
    nonce: String,
    verifier: String,
    saved: Option<Session>,
}

impl BrowserLogin {
    fn new(saved: Option<Session>) -> Result<Self, String> {
        let server = Server::http("127.0.0.1:0").map_err(|_| "无法开启本机授权回调端口。")?;
        let address = server.server_addr().to_ip().ok_or("授权回调地址无效。")?;
        let callback = Url::parse(&format!("http://{address}/auth/callback"))
            .map_err(|_| "授权回调地址无效。")?;
        Ok(Self {
            server,
            callback,
            saved,
            state: Uuid::new_v4().to_string(),
            nonce: Uuid::new_v4().to_string(),
            verifier: format!("{}{}", Uuid::new_v4().simple(), Uuid::new_v4().simple()),
        })
    }

    fn url(&self, host: &str) -> Result<Url, String> {
        let mut url = Url::parse(AUTHORIZE).map_err(|_| "授权地址无效。")?;
        let mut query = url.query_pairs_mut();
        query.extend_pairs([
            (
                "client_id",
                self.saved
                    .as_ref()
                    .map_or("dynamic_agent_client", |session| &session.client_id),
            ),
            ("ext_agent_host_id", host),
            ("response_type", "code"),
            ("redirect_uri", self.callback.as_str()),
            ("resource", RESOURCE),
            (
                "scope",
                "openid profile email offline_access resource.invoke chatgpt.tokens.use.direct",
            ),
            ("state", &self.state),
            ("nonce", &self.nonce),
            ("code_challenge_method", "S256"),
            (
                "code_challenge",
                &URL_SAFE_NO_PAD.encode(Sha256::digest(self.verifier.as_bytes())),
            ),
        ]);
        if let Some(saved) = &self.saved {
            if let Some(email) = &saved.email {
                query.append_pair("login_hint", email);
            }
        } else {
            query.append_pair("agent_name_hint", APP_ID);
        }
        drop(query);
        Ok(url)
    }

    fn finish(&self, app: &AppHandle, dir: &Path) -> Result<(), String> {
        let deadline = Instant::now() + Duration::from_secs(300);
        while let Some(request) = self
            .server
            .recv_timeout(deadline.saturating_duration_since(Instant::now()))
            .map_err(|_| "无法接收授权回调。")?
        {
            if Instant::now() >= deadline {
                break;
            }
            let callback = Url::parse(&format!(
                "{}{}",
                self.callback.origin().ascii_serialization(),
                request.url()
            ))
            .ok();
            let parameters = callback
                .as_ref()
                .filter(|url| {
                    url.path() == self.callback.path()
                        && url.origin() == self.callback.origin()
                        && request.method() == &tiny_http::Method::Get
                })
                .map(|url| {
                    url.query_pairs()
                        .collect::<std::collections::HashMap<_, _>>()
                });
            if let Some(parameters) = parameters.filter(|params| {
                params.get("state").map(|value| value.as_ref()) == Some(self.state.as_str())
            }) {
                let result = self.exchange(app, dir, &parameters);
                let (code, message) = if result.is_ok() {
                    (200, "Authorization complete. Return to AI Photo Editing.")
                } else {
                    (
                        400,
                        "Authorization did not complete. Return to AI Photo Editing for details.",
                    )
                };
                let response = Response::from_string(message)
                    .with_status_code(StatusCode(code))
                    .with_header(
                        Header::from_bytes("Cache-Control", "no-store").expect("static header"),
                    )
                    .with_header(
                        Header::from_bytes("Referrer-Policy", "no-referrer")
                            .expect("static header"),
                    );
                let _ = request.respond(response);
                return result;
            }
            let _ = request.respond(Response::empty(StatusCode(404)));
        }
        Err("浏览器授权已超时，可以重新发起。".into())
    }

    fn exchange(
        &self,
        app: &AppHandle,
        dir: &Path,
        parameters: &std::collections::HashMap<
            std::borrow::Cow<'_, str>,
            std::borrow::Cow<'_, str>,
        >,
    ) -> Result<(), String> {
        if parameters.contains_key("error") {
            return Err("ChatGPT 授权未获批准或已取消。".into());
        }
        let code = parameters.get("code").ok_or("OpenAI 未返回授权码。")?;
        let returned = parameters.get("client_id").map(|value| value.as_ref());
        let client_id = match &self.saved {
            Some(saved) if returned.is_none() || returned == Some(saved.client_id.as_str()) => {
                saved.client_id.as_str()
            }
            Some(_) => return Err("OpenAI 返回的授权客户端与当前账号不匹配。".into()),
            None => returned
                .filter(|id| !id.is_empty() && *id != "dynamic_agent_client")
                .ok_or("OpenAI 未返回工作台的注册标识。")?,
        };
        let http = http()?;
        let auth = app.state::<Authorization>();
        let _guard = auth.credentials.lock().map_err(|_| "授权存储暂不可用。")?;
        let _file = credential_lock(dir)?;
        let tokens: Tokens = http
            .post(TOKEN)
            .form(&[
                ("grant_type", "authorization_code"),
                ("client_id", client_id),
                ("code", code.as_ref()),
                ("code_verifier", &self.verifier),
                ("redirect_uri", self.callback.as_str()),
                ("resource", RESOURCE),
            ])
            .send()
            .and_then(|response| response.error_for_status())
            .and_then(|response| response.json())
            .map_err(|_| "OpenAI 未能完成授权，请重新尝试。")?;
        let identity = validate_identity(
            &http,
            tokens
                .id_token
                .as_deref()
                .ok_or("OpenAI 未返回账号身份。")?,
            client_id,
            &self.nonce,
        )?;
        if self
            .saved
            .as_ref()
            .is_some_and(|saved| saved.subject != identity.sub)
        {
            return Err("浏览器登录的账号与工作台当前账号不一致。".into());
        }
        if tokens.access_token.is_empty() {
            return Err("OpenAI 未返回可用的访问凭据。".into());
        }
        let session = Session {
            client_id: client_id.into(),
            subject: identity.sub,
            email: identity.email,
            access_token: tokens.access_token,
            refresh_token: tokens.refresh_token.unwrap_or_default(),
            scope: tokens.scope.unwrap_or_default(),
            expires_at: now().saturating_add(tokens.expires_in),
        };
        if !session.authorized() {
            return Err("此 ChatGPT 账号尚未授予工作台使用套餐额度的权限。".into());
        }
        save_session(dir, &session)
    }
}

#[tauri::command]
pub fn native_chatgpt_status(app: AppHandle) -> Result<Value, String> {
    let auth = app.state::<Authorization>();
    let attempt = auth.attempt.lock().map_err(|_| "无法读取授权状态。")?;
    let session = read_session(&directory(&app)?)?;
    Ok(json!({
        "loggedIn": session.as_ref().is_some_and(Session::authorized),
        "email": session.as_ref().and_then(|item| item.email.as_deref()),
        "pending": attempt.pending, "error": attempt.error
    }))
}

#[tauri::command]
pub fn native_chatgpt_authorize(app: AppHandle) -> Result<Value, String> {
    let auth = app.state::<Authorization>();
    let mut attempt = auth.attempt.lock().map_err(|_| "无法启动授权。")?;
    if attempt.pending {
        return Ok(json!({ "pending": true }));
    }
    let dir = directory(&app)?;
    let host = host_id(&dir)?;
    let saved = read_session(&dir)?;
    let login = BrowserLogin::new(saved)?;
    let url = login.url(&host)?;
    app.opener()
        .open_url(url.as_str(), None::<&str>)
        .map_err(|_| "无法打开默认浏览器。")?;
    attempt.pending = true;
    attempt.error = None;
    let runtime = app.clone();
    std::thread::spawn(move || {
        let result = login.finish(&runtime, &dir);
        let auth = runtime.state::<Authorization>();
        if let Ok(mut attempt) = auth.attempt.lock() {
            attempt.pending = false;
            attempt.error = result.err();
        };
    });
    Ok(json!({ "pending": true }))
}

fn credential_lock(dir: &Path) -> Result<fs::File, String> {
    let file = fs::OpenOptions::new()
        .create(true)
        .write(true)
        .truncate(false)
        .open(dir.join("session.lock"))
        .map_err(|_| "无法打开工作台授权锁。")?;
    file.lock().map_err(|_| "无法锁定工作台授权记录。")?;
    Ok(file)
}

fn access_token(app: &AppHandle) -> Result<String, String> {
    let auth = app.state::<Authorization>();
    let _guard = auth.credentials.lock().map_err(|_| "授权存储暂不可用。")?;
    let directory = directory(app)?;
    if !directory.exists() {
        return Err(NOT_AUTHORIZED.into());
    }
    let _file = credential_lock(&directory)?;
    let mut session = read_session(&directory)?
        .filter(Session::authorized)
        .ok_or(NOT_AUTHORIZED)?;
    if session.expires_at > now() + 90 {
        return Ok(session.access_token);
    }
    let response = http()?
        .post(TOKEN)
        .form(&[
            ("grant_type", "refresh_token"),
            ("client_id", &session.client_id),
            ("refresh_token", &session.refresh_token),
            ("resource", RESOURCE),
        ])
        .send()
        .map_err(|_| "无法连接 OpenAI 更新工作台授权。")?;
    if !response.status().is_success() {
        let status = response.status();
        let body: Value = response.json().unwrap_or_default();
        if status.as_u16() == 401 || body["error"].as_str() == Some("invalid_grant") {
            session.refresh_token.clear();
            session.access_token.clear();
            save_session(&directory, &session)?;
            return Err("工作台的 ChatGPT 授权已失效，请重新使用浏览器授权。".into());
        }
        return Err("OpenAI 暂时无法更新工作台授权。".into());
    }
    let tokens: Tokens = response.json().map_err(|_| "OpenAI 返回的续期结果无效。")?;
    session.access_token = tokens.access_token;
    session.expires_at = now().saturating_add(tokens.expires_in);
    if let Some(token) = tokens.refresh_token {
        session.refresh_token = token;
    }
    if let Some(scope) = tokens.scope {
        session.scope = scope;
    }
    save_session(&directory, &session)?;
    if !session.authorized() || session.access_token.is_empty() {
        return Err(NOT_AUTHORIZED.into());
    }
    Ok(session.access_token)
}

fn models(token: &str) -> Result<Vec<Value>, String> {
    let response: Value = http()?
        .get(format!("{RESOURCE}/models"))
        .bearer_auth(token)
        .send()
        .and_then(|response| response.error_for_status())
        .and_then(|response| response.json())
        .map_err(|_| "无法获取已授权 ChatGPT 账号的模型列表。")?;
    let models = response["models"]
        .as_array()
        .ok_or("OpenAI 未返回账号模型列表。")?;
    Ok(models
        .iter()
        .filter(|model| model["visibility"] == "list" && model["slug"].is_string())
        .cloned()
        .collect())
}

#[tauri::command]
pub async fn native_chatgpt_models(app: AppHandle) -> Result<Value, String> {
    tauri::async_runtime::spawn_blocking(move || {
        let models = models(&access_token(&app)?)?;
        Ok(json!({ "models": models }))
    })
    .await
    .map_err(|_| "读取模型列表的任务未完成。")?
}

#[tauri::command]
pub async fn native_chatgpt_analyze(
    app: AppHandle,
    kind: String,
    mut payload: Value,
) -> Result<Value, String> {
    tauri::async_runtime::spawn_blocking(move || {
        if !matches!(kind.as_str(), "single" | "batch") || !payload.is_object() {
            return Err("分析参数无效。".into());
        }
        if !read_session(&directory(&app)?)?
            .as_ref()
            .is_some_and(Session::authorized)
        {
            return Err(NOT_AUTHORIZED.into());
        }
        let codex = super::resolve_codex(&app).ok_or("AIPHOTO_CODEX_MISSING")?;
        let python = super::resolve_python(&app).ok_or("AIPHOTO_PYTHON_MISSING")?;
        let script = super::resolve_backend_script(&app).ok_or("找不到工作台的分析服务脚本。")?;
        let cache = app
            .path()
            .app_cache_dir()
            .map_err(|_| "无法定位工作台分析缓存。")?
            .join("codex-analysis");
        fs::create_dir_all(&cache).map_err(|_| "无法创建工作台分析缓存。")?;
        let token = access_token(&app)?;
        if payload["model"]
            .as_str()
            .unwrap_or_default()
            .trim()
            .is_empty()
        {
            let list = models(&token)?;
            payload["model"] = list
                .first()
                .and_then(|model| model["slug"].as_str())
                .ok_or("授权账号没有可用模型。")?
                .into();
        }
        let request =
            serde_json::to_vec(&json!({ "kind": kind, "payload": payload, "token": token }))
                .map_err(|_| "无法编码 Codex 分析任务。")?;
        if request.len() > 24 * 1024 * 1024 {
            return Err("分析请求超过 24 MB，请压缩图片后重试。".into());
        }
        let mut command = Command::new(&python);
        if python.file_stem().is_some_and(|name| name == "py") {
            command.arg("-3");
        }
        command
            .arg("-u")
            .arg(script)
            .arg("--desktop-analysis")
            .env("CODEX_PATH", codex)
            .env("AIPHOTO_ANALYSIS_CACHE", cache)
            .env("PYTHONUTF8", "1")
            .env(
                "AIPHOTO_APP_VERSION",
                app.package_info().version.to_string(),
            )
            .stdin(Stdio::piped())
            .stdout(Stdio::piped())
            .stderr(Stdio::null());
        #[cfg(windows)]
        {
            use std::os::windows::process::CommandExt;
            command.creation_flags(0x08000000);
        }
        let mut child = command.spawn().map_err(|_| "无法启动工作台分析服务。")?;
        let mut stdin = child.stdin.take().expect("piped stdin");
        let sent = stdin.write_all(&request);
        drop(stdin);
        let output = child
            .wait_with_output()
            .map_err(|_| "无法读取工作台分析进程的结果。")?;
        sent.map_err(|_| "无法提交工作台分析任务。")?;
        let result: Value =
            serde_json::from_slice(&output.stdout).map_err(|_| "Codex 分析未返回有效结果。")?;
        if let Some(error) = result["error"].as_str() {
            return Err(error.into());
        }
        Ok(result)
    })
    .await
    .map_err(|_| "Codex 分析任务未完成。")?
}
