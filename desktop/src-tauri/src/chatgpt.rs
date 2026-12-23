use serde_json::{json, Value};
use std::fs;
use std::io::{BufRead, BufReader, Write};
use std::path::{Path, PathBuf};
use std::process::{Child, ChildStdin, Command, Stdio};
use std::sync::{mpsc, Mutex};
use std::time::{Duration, Instant};
use tauri::{AppHandle, Manager};
use tauri_plugin_opener::OpenerExt;
use tempfile::TempDir;
use url::Url;

const NEED_LOGIN: &str = "请先在工作台设置中通过浏览器登录 Codex。";
const RPC_TIMEOUT: Duration = Duration::from_secs(20);

#[derive(Default)]
pub struct Authorization(Mutex<Attempt>);

#[derive(Default)]
struct Attempt {
    pending: bool,
    error: Option<String>,
}

fn home(app: &AppHandle) -> Result<PathBuf, String> {
    app.path()
        .app_config_dir()
        .map(|directory| directory.join("codex"))
        .map_err(|_| "无法定位工作台的 Codex 配置目录。".into())
}

fn cache(app: &AppHandle) -> Result<PathBuf, String> {
    let directory = app
        .path()
        .app_cache_dir()
        .map_err(|_| "无法定位工作台的 Codex 缓存。")?
        .join("codex-analysis");
    fs::create_dir_all(&directory).map_err(|_| "无法创建工作台的 Codex 缓存。")?;
    Ok(directory)
}

fn prepare_home(app: &AppHandle) -> Result<PathBuf, String> {
    let directory = home(app)?;
    let mut builder = fs::DirBuilder::new();
    builder.recursive(true);
    #[cfg(unix)]
    {
        use std::os::unix::fs::DirBuilderExt;
        builder.mode(0o700);
    }
    builder
        .create(&directory)
        .map_err(|_| "无法创建工作台的 Codex 配置目录。")?;
    Ok(directory)
}

fn configure_process(command: &mut Command, codex_home: &Path) {
    command.env("CODEX_HOME", codex_home);
    #[cfg(windows)]
    super::proxy::configure(command);
    for name in [
        "CODEX_ACCESS_TOKEN",
        "CODEX_API_KEY",
        "OPENAI_API_KEY",
        "OPENAI_BASE_URL",
        "CODEX_PROFILE",
        "CODEX_SQLITE_HOME",
        "CODEX_LOG",
        "AIPHOTO_CHATGPT_TOKEN",
        "RUST_LOG",
        "RUST_BACKTRACE",
    ] {
        command.env_remove(name);
    }
    #[cfg(windows)]
    {
        use std::os::windows::process::CommandExt;
        command.creation_flags(0x08000000);
    }
}

struct AppServer {
    child: Child,
    stdin: ChildStdin,
    events: mpsc::Receiver<Value>,
    next_id: u64,
    _scratch: TempDir,
}

impl AppServer {
    fn start(app: &AppHandle, binary: &Path, codex_home: &Path) -> Result<Self, String> {
        let scratch =
            tempfile::tempdir_in(cache(app)?).map_err(|_| "无法创建 Codex 的临时目录。")?;
        let mut command = Command::new(binary);
        configure_process(&mut command, codex_home);
        command
            .args([
                "app-server",
                "--listen",
                "stdio://",
                "-c",
                "model_provider=\"openai\"",
                "-c",
                "cli_auth_credentials_store=\"file\"",
            ])
            .current_dir(scratch.path())
            .env("TEMP", scratch.path())
            .env("TMP", scratch.path())
            .env("TMPDIR", scratch.path())
            .stdin(Stdio::piped())
            .stdout(Stdio::piped())
            .stderr(Stdio::null());
        let mut child = command.spawn().map_err(|_| "无法启动 Codex 后台。")?;
        let stdin = child.stdin.take().expect("piped stdin");
        let stdout = child.stdout.take().expect("piped stdout");
        let (sender, events) = mpsc::channel();
        std::thread::spawn(move || {
            for line in BufReader::new(stdout).lines().map_while(Result::ok) {
                if let Ok(event) = serde_json::from_str::<Value>(&line) {
                    if sender.send(event).is_err() {
                        break;
                    }
                }
            }
        });
        let mut server = Self {
            child,
            stdin,
            events,
            next_id: 1,
            _scratch: scratch,
        };
        server.request(
            "initialize",
            json!({ "clientInfo": {
                "name": "aiphoto-workbench", "title": "AI Photo Editing",
                "version": app.package_info().version.to_string()
            }}),
        )?;
        server.send(&json!({ "method": "initialized" }))?;
        Ok(server)
    }

    fn send(&mut self, value: &Value) -> Result<(), String> {
        serde_json::to_writer(&mut self.stdin, value).map_err(|_| "无法联系 Codex 后台。")?;
        self.stdin
            .write_all(b"\n")
            .and_then(|_| self.stdin.flush())
            .map_err(|_| "无法联系 Codex 后台。".into())
    }

    fn receive(&self, deadline: Instant) -> Result<Value, String> {
        self.events
            .recv_timeout(deadline.saturating_duration_since(Instant::now()))
            .map_err(|error| match error {
                mpsc::RecvTimeoutError::Timeout => "Codex 后台响应超时。".into(),
                mpsc::RecvTimeoutError::Disconnected => "Codex 后台已退出，请检查运行环境。".into(),
            })
    }

    fn request(&mut self, method: &str, params: Value) -> Result<Value, String> {
        let id = self.next_id;
        self.next_id += 1;
        self.send(&json!({ "id": id, "method": method, "params": params }))?;
        let deadline = Instant::now() + RPC_TIMEOUT;
        while Instant::now() < deadline {
            let event = self.receive(deadline)?;
            if event["id"].as_u64() == Some(id) && event.get("method").is_none() {
                return event
                    .get("result")
                    .cloned()
                    .ok_or_else(|| codex_error(&event["error"]));
            }
        }
        Err("Codex 后台响应超时。".into())
    }
}

impl Drop for AppServer {
    fn drop(&mut self) {
        let _ = self.child.kill();
        let _ = self.child.wait();
    }
}

fn codex_error(error: &Value) -> String {
    let detail = error.to_string().to_ascii_lowercase();
    if detail.contains("policy")
        || detail.contains("not allowed")
        || detail.contains("access_denied")
    {
        return "Codex 拒绝了授权或访问。请在浏览器中查看账号和工作区权限。".into();
    }
    "Codex 后台操作未完成。请查看浏览器登录结果或重试。".into()
}

fn read_account(server: &mut AppServer) -> Result<Value, String> {
    let state = server.request("account/read", json!({ "refreshToken": false }))?;
    Ok(state["account"].clone())
}

fn authorize(app: &AppHandle, binary: &Path) -> Result<(AppServer, String), String> {
    let mut server = AppServer::start(app, binary, &prepare_home(app)?)?;
    let result = server.request(
        "account/login/start",
        json!({ "type": "chatgpt", "useHostedLoginSuccessPage": true }),
    )?;
    let login_id = result["loginId"].as_str().ok_or("Codex 未返回授权会话。")?;
    let url = result["authUrl"]
        .as_str()
        .and_then(|url| Url::parse(url).ok())
        .filter(|url| {
            url.scheme() == "https"
                && url.username().is_empty()
                && url.password().is_none()
                && url.port().is_none()
                && matches!(url.host_str(), Some("auth.openai.com" | "chatgpt.com"))
        })
        .ok_or("Codex 未返回有效的 OpenAI 授权地址。")?;
    app.opener()
        .open_url(url.as_str(), None::<&str>)
        .map_err(|_| "无法打开默认浏览器。")?;
    Ok((server, login_id.to_owned()))
}

fn wait_for_login(server: &AppServer, login_id: &str) -> Result<(), String> {
    let deadline = Instant::now() + Duration::from_secs(300);
    while Instant::now() < deadline {
        let event = server.receive(deadline)?;
        let params = &event["params"];
        if event["method"] == "account/login/completed" && params["loginId"] == login_id {
            return if params["success"] == true {
                Ok(())
            } else {
                Err(codex_error(&params["error"]))
            };
        }
    }
    Err("Codex 浏览器授权已超时，请重新发起。".into())
}

#[tauri::command]
pub async fn native_chatgpt_authorize(app: AppHandle) -> Result<Value, String> {
    tauri::async_runtime::spawn_blocking(move || {
        let binary = super::resolve_codex(&app).ok_or("AIPHOTO_CODEX_MISSING")?;
        let auth = app.state::<Authorization>();
        {
            let mut attempt = auth.0.lock().map_err(|_| "无法启动授权。")?;
            if attempt.pending {
                return Ok(json!({ "pending": true }));
            }
            attempt.pending = true;
            attempt.error = None;
        }
        match authorize(&app, &binary) {
            Ok((server, login_id)) => {
                let runtime = app.clone();
                std::thread::spawn(move || {
                    let result = wait_for_login(&server, &login_id);
                    drop(server);
                    let auth = runtime.state::<Authorization>();
                    if let Ok(mut attempt) = auth.0.lock() {
                        attempt.pending = false;
                        attempt.error = result.err();
                    };
                });
                Ok(json!({ "pending": true }))
            }
            Err(error) => {
                if let Ok(mut attempt) = auth.0.lock() {
                    attempt.pending = false;
                    attempt.error = Some(error.clone());
                }
                Err(error)
            }
        }
    })
    .await
    .map_err(|_| "Codex 授权任务未完成。")?
}

#[tauri::command]
pub async fn native_chatgpt_status(app: AppHandle) -> Result<Value, String> {
    tauri::async_runtime::spawn_blocking(move || {
        let auth = app.state::<Authorization>();
        let (pending, error) = {
            let attempt = auth.0.lock().map_err(|_| "无法读取授权状态。")?;
            (attempt.pending, attempt.error.clone())
        };
        let directory = home(&app)?;
        if pending || !directory.is_dir() {
            return Ok(json!({ "loggedIn": false, "pending": pending, "error": error }));
        }
        let Some(binary) = super::resolve_codex(&app) else {
            return Ok(json!({
                "loggedIn": false,
                "error": "未检测到 Codex，点击浏览器授权可下载组件。"
            }));
        };
        let account = read_account(&mut AppServer::start(&app, &binary, &directory)?)?;
        let logged_in = account["type"] == "chatgpt";
        Ok(json!({ "loggedIn": logged_in, "email": account["email"], "error": error }))
    })
    .await
    .map_err(|_| "读取 Codex 授权状态的任务未完成。")?
}

#[tauri::command]
pub async fn native_chatgpt_models(app: AppHandle) -> Result<Value, String> {
    tauri::async_runtime::spawn_blocking(move || {
        let binary = super::resolve_codex(&app).ok_or("AIPHOTO_CODEX_MISSING")?;
        let directory = home(&app)?;
        if !directory.is_dir() {
            return Err(NEED_LOGIN.into());
        }
        let mut server = AppServer::start(&app, &binary, &directory)?;
        if read_account(&mut server)?["type"] != "chatgpt" {
            return Err(NEED_LOGIN.into());
        }
        let result = server.request("model/list", json!({ "includeHidden": false }))?;
        let records = result["data"].as_array().ok_or("Codex 未返回模型列表。")?;
        let models: Vec<Value> = records
            .iter()
            .filter_map(|model| {
                let slug = model["model"].as_str()?;
                Some(json!({
                    "slug": slug, "display_name": model["displayName"],
                    "isDefault": model["isDefault"]
                }))
            })
            .collect();
        let default_model = models
            .iter()
            .find(|model| model["isDefault"] == true)
            .and_then(|model| model["slug"].as_str());
        Ok(json!({ "models": models, "defaultModel": default_model }))
    })
    .await
    .map_err(|_| "读取 Codex 模型列表的任务未完成。")?
}

#[tauri::command]
pub async fn native_chatgpt_analyze(
    app: AppHandle,
    kind: String,
    payload: Value,
) -> Result<Value, String> {
    tauri::async_runtime::spawn_blocking(move || {
        if !matches!(kind.as_str(), "single" | "batch") || !payload.is_object() {
            return Err("分析参数无效。".into());
        }
        let codex = super::resolve_codex(&app).ok_or("AIPHOTO_CODEX_MISSING")?;
        let directory = home(&app)?;
        if !directory.is_dir() {
            return Err(NEED_LOGIN.into());
        }
        let python = super::resolve_python(&app).ok_or("AIPHOTO_PYTHON_MISSING")?;
        let script = super::resolve_backend_script(&app).ok_or("找不到工作台的分析服务脚本。")?;
        let request = serde_json::to_vec(&json!({ "kind": kind, "payload": payload }))
            .map_err(|_| "无法编码 Codex 分析任务。")?;
        if request.len() > 24 * 1024 * 1024 {
            return Err("分析请求超过 24 MB，请压缩图片后重试。".into());
        }
        let mut command = Command::new(&python);
        configure_process(&mut command, &directory);
        if python.file_stem().is_some_and(|name| name == "py") {
            command.arg("-3");
        }
        command
            .arg("-u")
            .arg(script)
            .arg("--desktop-analysis")
            .env("CODEX_PATH", codex)
            .env("AIPHOTO_ANALYSIS_CACHE", cache(&app)?)
            .env("PYTHONUTF8", "1")
            .env(
                "AIPHOTO_APP_VERSION",
                app.package_info().version.to_string(),
            )
            .stdin(Stdio::piped())
            .stdout(Stdio::piped())
            .stderr(Stdio::null());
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
