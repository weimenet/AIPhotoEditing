//! Resolve the current user's Windows proxy for each new Codex session.
//! The private result is only applied to the child. Only the probe may reach the webview.
use serde_json::{json, Value};
use std::os::windows::process::CommandExt;
use std::process::{Command, Stdio};

const SCRIPT: &str = include_str!("../../installer/windows/codex-proxy.ps1");

fn run(action: &str) -> Option<Value> {
    // Static PowerShell source. Proxy addresses and secrets never appear on the command line.
    let program = std::path::PathBuf::from(std::env::var_os("SystemRoot")?)
        .join(r"System32\WindowsPowerShell\v1.0\powershell.exe");
    let output = Command::new(program)
        .args(["-NoLogo", "-NoProfile", "-NonInteractive", "-Command"])
        .arg(format!(
            "[Console]::OutputEncoding=[Text.UTF8Encoding]::new($false)\n{SCRIPT}\n{action} | ConvertTo-Json -Compress"
        ))
        .creation_flags(0x08000000)
        .stdin(Stdio::null())
        .stderr(Stdio::null())
        .output()
        .ok()?;
    if !output.status.success() {
        return None;
    }
    serde_json::from_slice(&output.stdout).ok()
}

pub(super) fn probe() -> Value {
    let report = run("Test-AIPhotoProxy (Get-AIPhotoProxyConfig)").unwrap_or(Value::Null);
    json!({
        "status": report["status"].as_str().unwrap_or("unknown"),
        "source": report["source"].as_str().unwrap_or("none"),
        "endpoint": report["endpoint"].as_str(),
    })
}

pub(super) fn configure(command: &mut Command) {
    if let Some(route) = run("Get-AIPhotoProxyConfig") {
        for (key, name) in [("https", "HTTPS_PROXY"), ("http", "HTTP_PROXY")] {
            if let Some(url) = route[key].as_str() {
                command.env(name, url);
            }
        }
    }
}
