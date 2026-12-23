//! AI 图层工作台 · 桌面壳入口
//!
//! 设计要点：
//! - 页面由 Tauri 直接加载（`app/index.html`），不依赖 Python 才能打开；
//! - Python 只作为「本机授权与识别代理」后台进程，在应用启动/需要时拉起；
//! - 项目目录默认是「图片/AIPhotoEditing」，可改；全部文件读写由这里的命令完成；
//! - 配置（含 AI 接口设置）存放在当前用户的应用配置目录 `desktop-config.json`。
#![cfg_attr(not(debug_assertions), windows_subsystem = "windows")]

mod chatgpt;
#[cfg(windows)]
mod proxy;

use base64::Engine as _;
use serde_json::{json, Value};
use std::fs::{self, OpenOptions};
use std::io::Write;
use std::net::{SocketAddr, TcpStream};
use std::path::{Path, PathBuf};
use std::process::{Child, Command, Stdio};
use std::sync::atomic::{AtomicBool, Ordering};
use std::sync::Mutex;
use std::time::{Duration, Instant};
use tauri::{AppHandle, Emitter, Manager, State};

/// `--setup` 启动参数：忽略「已完成向导」标记，强制进入安装向导。
static FORCE_SETUP: AtomicBool = AtomicBool::new(false);
/// 关闭窗口前先让页面保存：等待前端回应期间拦截重复的关闭请求。
static CLOSE_PENDING: AtomicBool = AtomicBool::new(false);
/// 前端已保存完成（或等待超时），允许窗口真正关闭。
static CLOSE_ALLOWED: AtomicBool = AtomicBool::new(false);
const BACKEND_PORT: u16 = 8766;
/// 等待前端保存的最长时间；超时后放行关闭，避免页面无响应时窗口关不掉。
const CLOSE_SAVE_TIMEOUT: Duration = Duration::from_secs(15);

struct RuntimeState {
    backend: Mutex<Option<Child>>,
    config: Mutex<Value>,
}

// ───────────────────────────── 配置与路径 ─────────────────────────────

fn config_file(app: &AppHandle) -> PathBuf {
    let base = app
        .path()
        .app_config_dir()
        .unwrap_or_else(|_| std::env::temp_dir().join("aiphoto-workbench"));
    base.join("desktop-config.json")
}

fn read_config(app: &AppHandle) -> Value {
    fs::read_to_string(config_file(app))
        .ok()
        .and_then(|text| serde_json::from_str::<Value>(&text).ok())
        .filter(|value| value.is_object())
        .unwrap_or_else(|| json!({}))
}

fn persist_config(app: &AppHandle, cfg: &Value) -> Result<(), String> {
    let path = config_file(app);
    if let Some(parent) = path.parent() {
        fs::create_dir_all(parent).map_err(|e| format!("无法创建配置目录：{e}"))?;
    }
    let data = serde_json::to_vec_pretty(cfg).map_err(|e| e.to_string())?;
    fs::write(&path, data).map_err(|e| format!("无法写入配置：{e}"))?;
    #[cfg(unix)]
    {
        use std::os::unix::fs::PermissionsExt;
        let _ = fs::set_permissions(&path, fs::Permissions::from_mode(0o600));
    }
    Ok(())
}

fn pictures_dir(app: &AppHandle) -> Option<PathBuf> {
    app.path()
        .picture_dir()
        .ok()
        .or_else(|| app.path().home_dir().ok().map(|home| home.join("Pictures")))
}

fn default_projects_root(app: &AppHandle) -> PathBuf {
    pictures_dir(app)
        .unwrap_or_else(std::env::temp_dir)
        .join("AIPhotoEditing")
}

fn effective_projects_root(app: &AppHandle, cfg: &Value) -> PathBuf {
    cfg.get("projectsRoot")
        .and_then(|value| value.as_str())
        .map(str::trim)
        .filter(|value| !value.is_empty())
        .map(PathBuf::from)
        .unwrap_or_else(|| default_projects_root(app))
}

fn log_file(app: &AppHandle, name: &str) -> PathBuf {
    let dir = app
        .path()
        .app_log_dir()
        .unwrap_or_else(|_| std::env::temp_dir().join("aiphoto-workbench-logs"));
    let _ = fs::create_dir_all(&dir);
    dir.join(name)
}

// ───────────────────────────── 资源定位 ─────────────────────────────

/// 资源目录候选：安装目录（tauri.conf 里 `"resources/": ""` 把内容复制到 resource_dir 根）、
/// `<resource_dir>/resources`、源码目录（开发模式）以及用户数据目录（应用内重试下载的运行时）。
fn resource_roots(app: &AppHandle) -> Vec<PathBuf> {
    let mut roots: Vec<PathBuf> = Vec::new();
    if let Ok(dir) = app.path().resource_dir() {
        roots.push(dir.clone());
        roots.push(dir.join("resources"));
    }
    let manifest_dir = PathBuf::from(env!("CARGO_MANIFEST_DIR"));
    roots.push(manifest_dir.join("resources"));
    if let Ok(dir) = app.path().app_data_dir() {
        roots.push(dir);
    }
    roots
}

fn find_resource(app: &AppHandle, relative: &str) -> Option<PathBuf> {
    resource_roots(app)
        .into_iter()
        .map(|root| root.join(relative))
        .find(|candidate| candidate.exists())
}

fn resolve_backend_script(app: &AppHandle) -> Option<PathBuf> {
    find_resource(app, "backend/auth_service.py")
}

fn platform_python_rel() -> &'static str {
    if cfg!(target_os = "windows") {
        "runtime/python/python.exe"
    } else {
        "runtime/python/bin/python3"
    }
}

fn resolve_python(app: &AppHandle) -> Option<PathBuf> {
    // 1) 安装目录/资源目录里随包或安装时下载的运行时
    if let Some(found) = find_resource(app, platform_python_rel()) {
        if found.is_file() {
            return Some(found);
        }
    }
    // 2) 环境变量覆盖
    if let Ok(explicit) = std::env::var("AIPHOTO_PYTHON") {
        let candidate = PathBuf::from(explicit.trim());
        if candidate.is_file() {
            return Some(candidate);
        }
    }
    // 3) 本机已有的兼容 Python（PATH）
    let names: &[&str] = if cfg!(target_os = "windows") {
        &["python", "python3", "py"]
    } else {
        &["python3", "python"]
    };
    for name in names {
        let args: &[&str] = if *name == "py" { &["-3", "--version"] } else { &["--version"] };
        if let Ok(output) = Command::new(name).args(args).output() {
            if output.status.success() {
                return Some(PathBuf::from(name));
            }
        }
    }
    None
}

fn codex_exe_name() -> &'static str {
    if cfg!(target_os = "windows") {
        "codex.exe"
    } else {
        "codex"
    }
}

fn resolve_codex(app: &AppHandle) -> Option<PathBuf> {
    // app_data_dir/runtime/codex/codex.exe 也在 resource_roots 的候选里（应用内重试下载位置）。
    if let Some(found) = find_resource(app, &format!("runtime/codex/{}", codex_exe_name())) {
        if found.is_file() {
            return Some(found);
        }
    }
    if let Ok(explicit) = std::env::var("CODEX_PATH") {
        let candidate = PathBuf::from(explicit.trim());
        if candidate.is_file() {
            return Some(candidate);
        }
    }
    // 已安装的 Codex 桌面版 / CLI（与 auth_service.find_codex 的 Windows 搜索路径一致）
    if cfg!(target_os = "windows") {
        if let Ok(local) = std::env::var("LOCALAPPDATA") {
            let bin = Path::new(&local).join("OpenAI").join("Codex").join("bin");
            if let Ok(entries) = fs::read_dir(&bin) {
                let mut matches: Vec<PathBuf> = entries
                    .flatten()
                    .map(|entry| entry.path().join("codex.exe"))
                    .filter(|path| path.is_file())
                    .collect();
                matches.sort();
                if let Some(found) = matches.pop() {
                    return Some(found);
                }
            }
        }
    }
    for name in ["codex"] {
        if let Ok(output) = Command::new(name).arg("--version").output() {
            if output.status.success() {
                return Some(PathBuf::from(name));
            }
        }
    }
    None
}

// ───────────────────────────── 原生文件命令 ─────────────────────────────

fn io_error(error: std::io::Error) -> String {
    use std::io::ErrorKind::*;
    match error.kind() {
        NotFound => "AIPHOTO_NOT_FOUND".to_string(),
        PermissionDenied => format!("AIPHOTO_PERMISSION_DENIED: {error}"),
        AlreadyExists => "AIPHOTO_ALREADY_EXISTS".to_string(),
        _ => format!("AIPHOTO_IO: {error}"),
    }
}

#[tauri::command]
fn native_stat(path: String) -> Value {
    match fs::metadata(&path) {
        Ok(meta) => json!({
            "exists": true,
            "isDir": meta.is_dir(),
            "isFile": meta.is_file(),
            "size": meta.len(),
        }),
        Err(_) => json!({ "exists": false, "isDir": false, "isFile": false, "size": 0 }),
    }
}

#[tauri::command]
fn native_read_dir(path: String) -> Result<Value, String> {
    let mut entries: Vec<Value> = Vec::new();
    let listing = fs::read_dir(&path).map_err(io_error)?;
    for entry in listing.flatten() {
        let entry_path = entry.path();
        let name = entry.file_name().to_string_lossy().to_string();
        let (is_dir, is_file) = match fs::metadata(&entry_path) {
            Ok(meta) => (meta.is_dir(), meta.is_file()),
            Err(_) => (false, false),
        };
        entries.push(json!({ "name": name, "isDir": is_dir, "isFile": is_file }));
    }
    entries.sort_by(|a, b| {
        a["name"]
            .as_str()
            .unwrap_or_default()
            .to_lowercase()
            .cmp(&b["name"].as_str().unwrap_or_default().to_lowercase())
    });
    Ok(Value::Array(entries))
}

#[tauri::command]
fn native_mkdir(path: String) -> Result<(), String> {
    fs::create_dir_all(&path).map_err(io_error)
}

#[tauri::command]
fn native_read_file(path: String) -> Result<String, String> {
    let bytes = fs::read(&path).map_err(io_error)?;
    Ok(base64::engine::general_purpose::STANDARD.encode(bytes))
}

#[tauri::command]
fn native_write_file(path: String, data: String) -> Result<(), String> {
    let bytes = base64::engine::general_purpose::STANDARD
        .decode(data.as_bytes())
        .map_err(|e| format!("AIPHOTO_BAD_DATA: {e}"))?;
    let target = PathBuf::from(&path);
    if let Some(parent) = target.parent() {
        fs::create_dir_all(parent).map_err(io_error)?;
    }
    // 先写同目录临时文件，再替换目标，避免写一半导致项目清单损坏。
    let stamp = std::time::SystemTime::now()
        .duration_since(std::time::UNIX_EPOCH)
        .map(|d| d.as_millis())
        .unwrap_or(0);
    let file_name = target
        .file_name()
        .map(|n| n.to_string_lossy().to_string())
        .unwrap_or_else(|| "file".to_string());
    let temp = target.with_file_name(format!(".{file_name}.{}.{}.tmp", std::process::id(), stamp));
    {
        let mut file = fs::File::create(&temp).map_err(io_error)?;
        file.write_all(&bytes).map_err(io_error)?;
        file.sync_all().ok();
    }
    if let Err(first) = fs::rename(&temp, &target) {
        // Windows 上目标被占用/只读等情况下再尝试一次直接覆盖写入。
        let _ = fs::remove_file(&temp);
        match fs::write(&target, &bytes) {
            Ok(_) => {}
            Err(_) => return Err(io_error(first)),
        }
    }
    Ok(())
}

// ───────────────────────────── 应用配置命令 ─────────────────────────────

#[tauri::command]
fn native_boot(app: AppHandle, state: State<'_, RuntimeState>) -> Value {
    let cfg = state.config.lock().map(|g| g.clone()).unwrap_or_else(|_| json!({}));
    let root = effective_projects_root(&app, &cfg);
    let root_error = fs::create_dir_all(&root)
        .err()
        .map(|error| format!("无法创建默认项目目录：{error}"));
    let setup_completed = cfg
        .get("setupCompleted")
        .and_then(|value| value.as_bool())
        .unwrap_or(false);
    let force_setup = FORCE_SETUP.load(Ordering::Relaxed);
    let platform = if cfg!(target_os = "windows") {
        "windows"
    } else if cfg!(target_os = "macos") {
        "macos"
    } else if cfg!(target_os = "linux") {
        "linux"
    } else {
        "unknown"
    };
    let mut api = cfg.get("api").cloned().unwrap_or_else(|| json!({}));
    if !api.is_object() {
        api = json!({});
    }
    json!({
        "appVersion": env!("CARGO_PKG_VERSION"),
        "platform": platform,
        "arch": std::env::consts::ARCH,
        "pathSeparator": std::path::MAIN_SEPARATOR.to_string(),
        "config": api,
        "setupCompleted": setup_completed,
        "forceSetup": force_setup,
        "firstRun": !setup_completed || force_setup,
        "projectsRoot": root.to_string_lossy(),
        "defaultProjectsRoot": default_projects_root(&app).to_string_lossy(),
        "usingDefaultRoot": cfg.get("projectsRoot").and_then(|v| v.as_str()).map(|v| v.trim().is_empty()).unwrap_or(true),
        "projectsRootError": root_error,
        "configFile": config_file(&app).to_string_lossy(),
    })
}

#[tauri::command]
fn native_save_config(app: AppHandle, state: State<'_, RuntimeState>, config: String) -> Result<Value, String> {
    let parsed: Value = serde_json::from_str(&config).map_err(|e| format!("配置格式无效：{e}"))?;
    if !parsed.is_object() {
        return Err("配置格式无效".to_string());
    }
    let mut guard = state.config.lock().map_err(|_| "配置状态不可用".to_string())?;
    if !guard.is_object() {
        *guard = json!({});
    }
    if let Some(object) = guard.as_object_mut() {
        object.insert("api".to_string(), parsed);
    }
    persist_config(&app, &guard)?;
    Ok(json!({ "ok": true }))
}

#[tauri::command]
fn native_set_projects_root(app: AppHandle, state: State<'_, RuntimeState>, path: String) -> Result<Value, String> {
    let trimmed = path.trim().to_string();
    if trimmed.is_empty() {
        return Err("项目保存位置不能为空".to_string());
    }
    let root = PathBuf::from(&trimmed);
    fs::create_dir_all(&root).map_err(|e| format!("无法创建该文件夹：{e}"))?;
    // 写权限探测：创建并立即删除一个临时文件。
    let probe = root.join(format!(".aiphoto-write-test-{}", std::process::id()));
    fs::write(&probe, b"ok").map_err(|e| format!("该文件夹不可写：{e}"))?;
    let _ = fs::remove_file(&probe);
    let mut guard = state.config.lock().map_err(|_| "配置状态不可用".to_string())?;
    if !guard.is_object() {
        *guard = json!({});
    }
    if let Some(object) = guard.as_object_mut() {
        object.insert("projectsRoot".to_string(), json!(trimmed));
    }
    persist_config(&app, &guard)?;
    Ok(json!({ "ok": true, "projectsRoot": trimmed }))
}

#[tauri::command]
fn native_reset_projects_root(app: AppHandle, state: State<'_, RuntimeState>) -> Result<Value, String> {
    let root = default_projects_root(&app);
    fs::create_dir_all(&root).map_err(|e| format!("无法创建默认项目目录：{e}"))?;
    let mut guard = state.config.lock().map_err(|_| "配置状态不可用".to_string())?;
    if let Some(object) = guard.as_object_mut() {
        object.remove("projectsRoot");
    }
    persist_config(&app, &guard)?;
    Ok(json!({ "ok": true, "projectsRoot": root.to_string_lossy() }))
}

#[tauri::command]
fn native_finish_setup(
    app: AppHandle,
    state: State<'_, RuntimeState>,
    config: Option<String>,
    projects_root: Option<String>,
) -> Result<Value, String> {
    let mut guard = state.config.lock().map_err(|_| "配置状态不可用".to_string())?;
    if !guard.is_object() {
        *guard = json!({});
    }
    if let Some(raw) = config {
        if !raw.trim().is_empty() {
            let parsed: Value = serde_json::from_str(&raw).map_err(|e| format!("配置格式无效：{e}"))?;
            if let Some(object) = guard.as_object_mut() {
                object.insert("api".to_string(), parsed);
            }
        }
    }
    if let Some(root) = projects_root {
        let trimmed = root.trim();
        if !trimmed.is_empty() {
            if let Some(object) = guard.as_object_mut() {
                object.insert("projectsRoot".to_string(), json!(trimmed));
            }
        }
    }
    if let Some(object) = guard.as_object_mut() {
        object.insert("setupCompleted".to_string(), json!(true));
    }
    persist_config(&app, &guard)?;
    FORCE_SETUP.store(false, Ordering::Relaxed);
    Ok(json!({ "ok": true }))
}

// ───────────────────────────── 依赖检测与后台服务 ─────────────────────────────

fn command_version(program: &Path, args: &[&str]) -> Option<String> {
    let mut cmd = Command::new(program);
    cmd.args(args).stdin(Stdio::null()).stderr(Stdio::null());
    #[cfg(windows)]
    {
        use std::os::windows::process::CommandExt;
        cmd.creation_flags(0x08000000); // CREATE_NO_WINDOW
    }
    let output = cmd.output().ok()?;
    if !output.status.success() {
        return None;
    }
    let text = String::from_utf8_lossy(&output.stdout).trim().to_string();
    if text.is_empty() {
        None
    } else {
        Some(text.lines().next().unwrap_or_default().to_string())
    }
}

#[tauri::command]
async fn native_check_dependencies(app: AppHandle) -> Result<Value, String> {
    tauri::async_runtime::spawn_blocking(move || check_dependencies(&app))
        .await
        .map_err(|_| "运行环境检测未完成。".into())
}

fn check_dependencies(app: &AppHandle) -> Value {
    let python = resolve_python(app);
    let python_version = python.as_ref().and_then(|p| {
        command_version(p, &["--version"]).or_else(|| {
            if p.file_name().map(|n| n == "py").unwrap_or(false) {
                command_version(p, &["-3", "--version"])
            } else {
                None
            }
        })
    });
    let codex = resolve_codex(app);
    let codex_version = codex.as_ref().and_then(|p| command_version(p, &["--version"]));
    let backend = resolve_backend_script(app);
    let python_ok = python.is_some() && python_version.is_some();
    let codex_ok = codex_version.is_some();
    let python_path = python.as_ref().map(|p| p.to_string_lossy().to_string());
    let codex_path = codex.as_ref().map(|p| p.to_string_lossy().to_string());
    let items = json!([
        {
            "id": "python",
            "label": "Python 运行时",
            "detail": "用于 GPT 图像分析和生图模型列表代理。",
            "ok": python_ok,
            "version": python_version,
            "path": python_path,
            "required": false,
            "manualUrl": "https://www.python.org/downloads/",
            "manualHint": "手动安装 Python 3.10 及以上版本后，点击「重新检测」。"
        },
        {
            "id": "codex",
            "label": "Codex CLI",
            "detail": if codex.is_some() && !codex_ok {
                "已找到 Codex，但系统无法启动它。请检查运行环境。"
            } else {
                "用于浏览器授权、GPT 识图和分析。精简版可按需下载。"
            },
            "ok": codex_ok,
            "version": codex_version,
            "path": codex_path,
            "required": false,
            "manualUrl": "https://github.com/openai/codex/releases",
            "manualHint": "手动安装 Codex CLI，或在向导里选择 API Key 方式继续。"
        },
        {
            "id": "backend",
            "label": "本机分析服务脚本",
            "detail": "随应用一起安装的 auth_service.py。",
            "ok": backend.is_some(),
            "required": true,
            "manualUrl": "",
            "manualHint": "请重新安装应用。"
        }
    ]);
    #[cfg(windows)]
    let codex_proxy = proxy::probe();
    #[cfg(not(windows))]
    let codex_proxy = Value::Null;
    json!({
        "platform": std::env::consts::OS,
        "codexProxy": codex_proxy,
        "items": items,
        "pythonReady": python_ok,
        "codexDetected": codex_ok,
    })
}

fn backend_reachable() -> bool {
    let addr = SocketAddr::from(([127, 0, 0, 1], BACKEND_PORT));
    TcpStream::connect_timeout(&addr, Duration::from_millis(250)).is_ok()
}

fn wait_for_backend(timeout: Duration) -> bool {
    let started = Instant::now();
    while started.elapsed() < timeout {
        if backend_reachable() {
            return true;
        }
        std::thread::sleep(Duration::from_millis(120));
    }
    backend_reachable()
}

#[tauri::command]
fn native_ensure_backend(app: AppHandle, state: State<'_, RuntimeState>) -> Value {
    if backend_reachable() {
        return json!({ "ok": true, "alreadyRunning": true });
    }
    let python = match resolve_python(&app) {
        Some(path) => path,
        None => {
            return json!({
                "ok": false,
                "reason": "no_python",
                "error": "未找到 Python 运行时：账号授权与 GPT 识别暂不可用。"
            })
        }
    };
    let script = match resolve_backend_script(&app) {
        Some(path) => path,
        None => {
            return json!({
                "ok": false,
                "reason": "no_backend_script",
                "error": "未找到本机授权服务脚本（auth_service.py）。"
            })
        }
    };
    let mut guard = match state.backend.lock() {
        Ok(guard) => guard,
        Err(_) => return json!({ "ok": false, "error": "后台服务状态不可用。" }),
    };
    if let Some(child) = guard.as_mut() {
        match child.try_wait() {
            Ok(Some(_)) => *guard = None,
            Ok(None) => {
                let ready = wait_for_backend(Duration::from_secs(2));
                return json!({ "ok": ready, "starting": true });
            }
            Err(_) => *guard = None,
        }
    }

    let log_path = log_file(&app, "auth_service.log");
    let stdout = OpenOptions::new().create(true).append(true).open(&log_path).ok();
    let stderr = stdout.as_ref().and_then(|file| file.try_clone().ok());
    let mut command = Command::new(&python);
    let mut args: Vec<&str> = Vec::new();
    if python.file_name().map(|n| n == "py").unwrap_or(false) {
        args.push("-3");
    }
    args.push("-u");
    let script_string = script.to_string_lossy().to_string();
    args.push(&script_string);
    args.push("--no-browser");
    command.args(&args);
    if let Some(parent) = script.parent() {
        command.current_dir(parent);
    }
    command
        .stdin(Stdio::null())
        .stdout(stdout.map(Stdio::from).unwrap_or_else(Stdio::null))
        .stderr(stderr.map(Stdio::from).unwrap_or_else(Stdio::null))
        .env("PYTHONUTF8", "1")
        .env("PYTHONIOENCODING", "utf-8");
    if let Some(codex) = resolve_codex(&app) {
        command.env("CODEX_PATH", codex);
    }
    #[cfg(windows)]
    {
        use std::os::windows::process::CommandExt;
        command.creation_flags(0x08000000); // CREATE_NO_WINDOW
    }
    match command.spawn() {
        Ok(child) => {
            *guard = Some(child);
            let ready = wait_for_backend(Duration::from_secs(6));
            json!({
                "ok": ready,
                "starting": ready,
                "python": python.to_string_lossy(),
                "log": log_path.to_string_lossy(),
                "error": if ready { Value::Null } else { json!("本机授权服务启动超时，请查看日志。") },
            })
        }
        Err(error) => json!({
            "ok": false,
            "error": format!("无法启动本机授权服务：{error}"),
            "log": log_path.to_string_lossy(),
        }),
    }
}

/// 在应用内重试「安装时联网下载失败」的运行时（Python / Codex CLI）。
/// 下载到当前用户的应用数据目录 `runtime/…`，不需要管理员权限，也不改动安装目录。
#[tauri::command]
async fn native_install_dependencies(app: AppHandle) -> Result<Value, String> {
    tauri::async_runtime::spawn_blocking(move || install_dependencies(&app))
        .await
        .map_err(|_| "依赖下载任务未完成。".into())
}

fn install_dependencies(app: &AppHandle) -> Value {
    let install_dir = app
        .path()
        .app_data_dir()
        .unwrap_or_else(|_| std::env::temp_dir().join("aiphoto-workbench"));
    if let Err(error) = fs::create_dir_all(&install_dir) {
        return json!({ "ok": false, "error": format!("无法创建运行时目录：{error}") });
    }
    let script_rel = if cfg!(windows) {
        "installer/install-dependencies.ps1"
    } else {
        "installer/install-dependencies.sh"
    };
    let script = match find_resource(app, script_rel) {
        Some(path) => path,
        None => return json!({ "ok": false, "error": "未找到依赖安装脚本。" }),
    };
    let mut command;
    #[cfg(windows)]
    {
        command = Command::new("powershell.exe");
        command
            .arg("-NoProfile")
            .arg("-ExecutionPolicy")
            .arg("Bypass")
            .arg("-File")
            .arg(&script)
            .arg("-InstallDir")
            .arg(&install_dir);
    }
    #[cfg(not(windows))]
    {
        command = Command::new("/bin/sh");
        command.arg(&script).arg(&install_dir);
    }
    #[cfg(windows)]
    {
        use std::os::windows::process::CommandExt;
        command.creation_flags(0x08000000);
    }
    match command.output() {
        Ok(output) => json!({
            "ok": output.status.success(),
            "code": output.status.code(),
            "stdout": String::from_utf8_lossy(&output.stdout),
            "stderr": String::from_utf8_lossy(&output.stderr),
            "installDir": install_dir.to_string_lossy(),
        }),
        Err(error) => json!({ "ok": false, "error": format!("无法运行依赖安装脚本：{error}") }),
    }
}

/// 前端完成保存（或确认没有未保存改动）后调用：放行并关闭主窗口。
#[tauri::command]
fn native_close_ready(app: AppHandle) {
    CLOSE_PENDING.store(false, Ordering::SeqCst);
    CLOSE_ALLOWED.store(true, Ordering::SeqCst);
    if let Some(window) = app.get_webview_window("main") {
        let _ = window.close();
    }
}

// ───────────────────────────── 入口 ─────────────────────────────

fn main() {
    #[cfg(windows)]
    {
        #[link(name = "kernel32")]
        unsafe extern "system" {
            fn GetErrorMode() -> u32;
            fn SetErrorMode(mode: u32) -> u32;
        }
        // Child processes inherit the mode. Report loader failures in the workbench.
        unsafe { SetErrorMode(GetErrorMode() | 0x0001 | 0x0002) };
    }
    FORCE_SETUP.store(
        std::env::args().any(|arg| arg == "--setup" || arg == "--first-run"),
        Ordering::Relaxed,
    );
    tauri::Builder::default()
        .plugin(tauri_plugin_dialog::init())
        .plugin(tauri_plugin_opener::init())
        .invoke_handler(tauri::generate_handler![
            native_stat,
            native_read_dir,
            native_mkdir,
            native_read_file,
            native_write_file,
            native_boot,
            native_save_config,
            native_set_projects_root,
            native_reset_projects_root,
            native_finish_setup,
            native_check_dependencies,
            native_ensure_backend,
            native_install_dependencies,
            chatgpt::native_chatgpt_authorize,
            chatgpt::native_chatgpt_status,
            chatgpt::native_chatgpt_models,
            chatgpt::native_chatgpt_analyze,
            native_close_ready,
        ])
        .setup(|app| {
            app.manage(chatgpt::Authorization::default());
            let config = read_config(&app.handle().clone());
            app.manage(RuntimeState {
                backend: Mutex::new(None),
                config: Mutex::new(config),
            });
            Ok(())
        })
        .build(tauri::generate_context!())
        .expect("error while building AI Photo Editing desktop shell")
        .run(|app_handle, event| {
            // 关闭窗口时先拦下关闭，通知页面保存项目；页面保存完成后调 native_close_ready 再真正关闭。
            if let tauri::RunEvent::WindowEvent {
                label,
                event: tauri::WindowEvent::CloseRequested { api, .. },
                ..
            } = &event
            {
                if !CLOSE_ALLOWED.load(Ordering::SeqCst) {
                    api.prevent_close();
                    if !CLOSE_PENDING.swap(true, Ordering::SeqCst) {
                        if let Some(window) = app_handle.get_webview_window(label) {
                            let _ = window.emit("aiphoto-save-before-close", ());
                            let handle = app_handle.clone();
                            let window_label = label.clone();
                            std::thread::spawn(move || {
                                std::thread::sleep(CLOSE_SAVE_TIMEOUT);
                                if CLOSE_PENDING.swap(false, Ordering::SeqCst) {
                                    CLOSE_ALLOWED.store(true, Ordering::SeqCst);
                                    if let Some(window) = handle.get_webview_window(&window_label) {
                                        let _ = window.close();
                                    }
                                }
                            });
                        } else {
                            CLOSE_PENDING.store(false, Ordering::SeqCst);
                        }
                    }
                }
            }
            if let tauri::RunEvent::Exit = event {
                let state = app_handle.state::<RuntimeState>();
                // 末尾分号让 MutexGuard 临时量在 state 之前析构（否则 E0597）。
                if let Ok(mut guard) = state.backend.lock() {
                    if let Some(child) = guard.as_mut() {
                        let _ = child.kill();
                        let _ = child.wait();
                    }
                };
            }
        });
}
