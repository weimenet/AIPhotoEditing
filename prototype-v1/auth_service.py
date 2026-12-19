"""AI Photo Editing local authorization and recognition service.

Stdlib only. Bind to loopback; never expose this service to the network.
Browser authorization uses the official `codex login` browser flow.
Codex authorization reuses the existing Codex CLI login session.
"""
from __future__ import annotations

import base64
import json
import os
import re
import shutil
import subprocess
import sys
import tempfile
import threading
import time
import urllib.request
import urllib.error
import urllib.parse
import webbrowser
from concurrent.futures import ThreadPoolExecutor, as_completed
from functools import lru_cache
from html.parser import HTMLParser
from http.server import BaseHTTPRequestHandler, ThreadingHTTPServer
from pathlib import Path
from urllib.parse import urlparse

# 默认只监听本机回环地址（桌面版/本地网页版）。Docker 镜像通过环境变量改为 0.0.0.0。
HOST = os.environ.get("AIPHOTO_HOST", "127.0.0.1").strip() or "127.0.0.1"
try:
    PORT = int(os.environ.get("AIPHOTO_PORT", "8766"))
except ValueError:
    PORT = 8766
ALLOWED_ORIGINS = {
    "http://127.0.0.1:8765",
    "http://localhost:8765",
    "http://127.0.0.1:8766",
    "http://localhost:8766",
    "https://www.workbuddy.cn",
    # Tauri 2 桌面壳的页面来源（Windows WebView2 用 http(s)://tauri.localhost，macOS WKWebView 用 tauri://localhost）
    "http://tauri.localhost",
    "https://tauri.localhost",
    "tauri://localhost",
}
MAX_BODY = 24 * 1024 * 1024
BATCH_SAMPLE_TIMEOUT = 360
BATCH_LOCATE_TIMEOUT = 200
SINGLE_ANALYSIS_TIMEOUT = 240
LOGIN_LOCK = threading.Lock()
LOGIN_PROCESS: subprocess.Popen | None = None
MODEL_CACHE: dict = {"at": 0.0, "result": None}
MODEL_CACHE_LOCK = threading.Lock()
REMOTE_MODEL_CACHE: dict[str, dict] = {}
REMOTE_MODEL_CACHE_LOCK = threading.Lock()
PUBLIC_SCRIPT = re.compile(r"(?:vendor/)?[A-Za-z0-9][A-Za-z0-9._-]*\.js\Z")
LOCAL_VENDORS = {
    "https://cdn.jsdelivr.net/npm/jszip@3.10.1/dist/jszip.min.js": "vendor/jszip.min.js",
    "https://cdn.jsdelivr.net/npm/ag-psd@34.2.6/dist/bundle.js": "vendor/ag-psd.js",
}


class WorkbenchScripts(HTMLParser):
    def __init__(self):
        super().__init__()
        self.names = set()

    def handle_starttag(self, tag, attrs):
        source = dict(attrs).get("src")
        if tag == "script" and source and PUBLIC_SCRIPT.fullmatch(source):
            self.names.add(source)


def public_script_path(directory: Path, name: str) -> Path:
    local = (directory / name).resolve()
    if not local.is_relative_to(directory):
        raise FileNotFoundError(name)
    if local.is_file():
        return local
    if name in LOCAL_VENDORS.values() and directory.name == "prototype-v1":
        vendor = (directory.parent / "desktop" / "vendor").resolve()
        bundled = (vendor / Path(name).name).resolve()
        if bundled.is_relative_to(vendor) and bundled.is_file():
            return bundled
    raise FileNotFoundError(name)


@lru_cache(maxsize=4)
def workbench_page(page: Path, _mtime: int, _size: int) -> tuple[bytes, frozenset[str]]:
    html = page.read_text(encoding="utf-8")
    for cdn, name in LOCAL_VENDORS.items():
        try:
            public_script_path(page.parent, name)
        except FileNotFoundError:
            continue
        html = html.replace(f'src="{cdn}"', f'src="{name}"')
    scripts = WorkbenchScripts()
    scripts.feed(html)
    return html.encode("utf-8"), frozenset(scripts.names)


def load_workbench_page() -> tuple[bytes, frozenset[str]]:
    page = Path(__file__).resolve().with_name("index.html")
    stat = page.stat()
    return workbench_page(page, stat.st_mtime_ns, stat.st_size)

SCHEMA = {
    "type": "object",
    "additionalProperties": False,
    "required": ["elements"],
    "properties": {
        "elements": {
            "type": "array",
            "items": {
                "type": "object",
                "additionalProperties": False,
                "required": ["id", "label", "description", "type", "confidence", "bbox", "occluded_by", "occludes"],
                "properties": {
                    "id": {"type": "string"},
                    "label": {"type": "string"},
                    "description": {"type": "string"},
                    "type": {"type": "string", "enum": ["subject", "occluder", "background", "other"]},
                    "confidence": {"type": "number"},
                    "bbox": {
                        "type": "object",
                        "additionalProperties": False,
                        "required": ["x", "y", "width", "height"],
                        "properties": {
                            "x": {"type": "number"}, "y": {"type": "number"},
                            "width": {"type": "number"}, "height": {"type": "number"},
                        },
                    },
                    "occluded_by": {"type": "array", "items": {"type": "string"}},
                    "occludes": {"type": "array", "items": {"type": "string"}},
                },
            },
        }
    },
}

PROMPT = """Analyze the attached image at the granularity of useful photo-editing layers.
Return only structured data matching the supplied schema.
Use unique stable string ids. Labels should be concise Chinese names.
For each element, description must be a concrete Chinese visual description of what is
inside the bbox: object/person, appearance, clothing, color, material, pose, orientation,
and important visible details. It must describe image content, not coordinates or UI actions.
Include the element's spatial location in the image (for example left/center/right, foreground/
background) and distinctive features that separate it from other similar people or objects.
For example, distinguish a woman in a white blouse in the center from other people by pose,
clothing, hair, held objects, and surroundings. Never refer to bbox coordinates in description.
Every bbox uses normalized image coordinates: x/y are the top-left, width/height
are fractions of the full image, and all values must be within 0..1.
The bbox must cover the largest plausible complete area occupied by the element,
including portions hidden behind other elements. Clip boxes to image boundaries.
For each element, occluded_by lists actual independent objects in front that physically cover part of it. occludes lists the elements behind that it covers. Keep these relations reciprocal. Nested editing targets, such as a person and their face, are not occluders solely because their boxes overlap.
Prioritize each main person as a whole, their entire head (including hair), entire face (excluding hair), hairstyle, clothing, meaningful accessories, and foreground objects that actually block the subject. These overlapping editing targets are intentional. Keep a garment or accessory as one unit; for example, a handbag includes its attached strap and chain. Do not enumerate individual facial features, garment trim, fragments or small decorative objects.
Combine the environment, furnishings, and other background details into one background element (type "background"), covering the full image. Do not split the background into separate objects unless the custom request explicitly names one as a target.
Do not generate or edit the image. Do not return masks, polygons, or pixel coordinates."""


def analysis_prompt(instructions: str) -> str:
    if not instructions:
        return PROMPT
    return PROMPT + "\n\nCustom layer request, which overrides the default target list and grouping:\n" + instructions


def command_env() -> dict[str, str]:
    env = os.environ.copy()
    proxy = windows_system_proxy()
    if proxy:
        env["HTTP_PROXY"] = proxy
        env["HTTPS_PROXY"] = proxy
        env["http_proxy"] = proxy
        env["https_proxy"] = proxy
    return env


def run_command(args: list[str], timeout: float = 30, input_text: str | None = None,
                cwd: Path | None = None) -> subprocess.CompletedProcess:
    creationflags = subprocess.CREATE_NO_WINDOW if os.name == "nt" else 0
    return subprocess.run(args, capture_output=True, text=True, encoding="utf-8",
                          errors="replace", timeout=timeout, creationflags=creationflags, env=command_env(),
                          input=input_text, cwd=cwd)


def shared_credentials() -> dict:
    home = Path(os.environ.get("CODEX_HOME", str(Path.home() / ".codex")))
    path = home / "auth.json"
    if not path.exists():
        return {}
    try:
        data = json.loads(path.read_text(encoding="utf-8"))
        token = data.get("tokens", {}).get("access_token") or data.get("access_token")
        return {"token": token, "path": str(path)} if token else {}
    except (OSError, json.JSONDecodeError):
        return {}


def find_codex() -> str | None:
    configured = os.environ.get("CODEX_PATH", "").strip()
    if configured and Path(configured).exists():
        return configured
    found = shutil.which("codex")
    if found:
        return found
    local = os.environ.get("LOCALAPPDATA")
    if local:
        desktop = Path(local) / "OpenAI" / "Codex" / "bin"
        if desktop.exists():
            matches = sorted(desktop.glob("*/codex.exe"), key=lambda p: p.stat().st_mtime, reverse=True)
            if matches:
                return str(matches[0])
        base = Path(local) / "Programs"
        for pattern in (
            "*/resources/app/node_modules/@openai/codex-win32-x64/vendor/*/bin/codex.exe",
            "*/resources/app/node_modules/@openai/codex/vendor/*/bin/codex.exe",
        ):
            matches = list(base.glob(pattern))
            if matches:
                return str(matches[0])
    return None


def codex_info() -> dict:
    shared = shared_credentials()
    codex = find_codex()
    try:
        version = run_command([codex, "--version"], 10) if codex else None
        if version is None:
            raise FileNotFoundError
        if version.returncode != 0:
            return {"installed": False, "error": (version.stderr or version.stdout).strip()[:500]}
        status = run_command([codex, "login", "status"], 15)
        text = ((status.stdout or "") + "\n" + (status.stderr or "")).strip()
        logged_in = status.returncode == 0 and bool(re.search(r"logged in|已登录", text, re.I))
        return {"installed": True, "loggedIn": logged_in, "status": text[:1000],
                "version": version.stdout.strip()}
    except FileNotFoundError:
        if shared:
            return {"installed": False, "sharedLogin": True, "loggedIn": True,
                    "status": "检测到 ChatGPT / Codex 共享登录缓存。", "version": "共享凭据"}
        return {"installed": False, "error": "未找到 Codex CLI，也未检测到 ChatGPT / Codex 共享登录缓存。可安装 Codex CLI、使用 API Key，或配置正式 OAuth 应用。"}
    except subprocess.TimeoutExpired:
        return {"installed": True, "error": "检查 Codex 登录状态超时。"}
    except Exception as exc:
        return {"installed": False, "error": str(exc)}


def read_codex_quota(codex: str) -> dict:
    creationflags = subprocess.CREATE_NO_WINDOW if os.name == "nt" else 0
    process = subprocess.Popen(
        [codex, "app-server"], stdin=subprocess.PIPE, stdout=subprocess.PIPE,
        stderr=subprocess.DEVNULL, encoding="utf-8", creationflags=creationflags, env=command_env(),
    )
    expired = threading.Event()

    def stop_process():
        try:
            process.kill()
        except ProcessLookupError:
            pass

    def expire():
        expired.set()
        stop_process()

    def exchange(method: str, request_id: int | None = None, params: dict | None = None) -> dict:
        message = {"method": method}
        if request_id is not None:
            message["id"] = request_id
        if params is not None:
            message["params"] = params
        process.stdin.write(json.dumps(message) + "\n")
        process.stdin.flush()
        if request_id is None:
            return {}
        for line in process.stdout:
            response = json.loads(line)
            if response.get("id") == request_id and "method" not in response:
                result = response.get("result")
                if not isinstance(result, dict):
                    raise RuntimeError("Codex 未能读取账号限额，请检查登录状态和网络。")
                return result
        raise RuntimeError("Codex 授权服务未返回账号限额。")

    timer = threading.Timer(12, expire)
    with process:
        timer.start()
        try:
            exchange("initialize", 1, {"clientInfo": {"name": "aiphoto", "version": "1.0.0"}})
            exchange("initialized", params={})
            result = exchange("account/read", 2, {"refreshToken": False})
            account = result.get("account")
            if not account or account.get("type") != "chatgpt":
                return {"loggedIn": False, "windows": []}
            data = exchange("account/rateLimits/read", 3)
            limits = (data.get("rateLimitsByLimitId") or {}).get("codex") or data.get("rateLimits") or {}
            windows = []
            for key in ("primary", "secondary"):
                window = limits.get(key) or {}
                used = window.get("usedPercent")
                if type(used) not in (int, float) or not 0 <= used <= 100:
                    continue
                windows.append({
                    "remainingPercent": round(100 - used, 1),
                    "windowMinutes": window.get("windowDurationMins"),
                    "resetsAt": window.get("resetsAt"),
                })
            return {"loggedIn": True, "windows": windows}
        except (RuntimeError, OSError) as exc:
            if expired.is_set():
                raise TimeoutError from exc
            raise
        finally:
            timer.cancel()
            stop_process()


def probe_codex_model(codex: str, model: str) -> bool:
    args = [codex, "exec", "--model", model, "--ephemeral", "--skip-git-repo-check",
            "--ignore-user-config", "--sandbox", "read-only",
            "-c", 'model_reasoning_effort="low"', "-"]
    try:
        proc = run_command(args, 45, input_text="Reply with exactly OK.")
        return proc.returncode == 0
    except subprocess.TimeoutExpired:
        return False


def invalidate_codex_models():
    with MODEL_CACHE_LOCK:
        MODEL_CACHE.update(at=0.0, result=None)


def codex_models(force: bool = False) -> dict:
    with MODEL_CACHE_LOCK:
        if not force and MODEL_CACHE["result"]:
            return MODEL_CACHE["result"]
    codex = find_codex()
    if not codex:
        raise RuntimeError("未找到 Codex CLI，无法获取模型列表。")
    try:
        proc = run_command([codex, "debug", "models"], 45)
    except subprocess.TimeoutExpired:
        raise RuntimeError("获取 Codex 模型列表超时，请稍后重试。")
    if proc.returncode != 0:
        message = ((proc.stdout or "") + "\n" + (proc.stderr or "")).strip()
        raise RuntimeError(codex_error_message(message))
    try:
        data = json.loads(proc.stdout)
    except json.JSONDecodeError:
        raise RuntimeError("Codex 返回的模型列表格式不正确。")
    candidates = []
    for item in data.get("models", []):
        slug = str(item.get("slug") or "").strip()
        if not slug or not item.get("supported_in_api", True) or item.get("visibility") == "hide":
            continue
        candidates.append({"id": slug, "name": str(item.get("display_name") or slug),
                           "description": str(item.get("description") or "")})
    if not candidates:
        raise RuntimeError("Codex 没有返回候选模型。")
    supported = []
    with ThreadPoolExecutor(max_workers=3) as pool:
        futures = {pool.submit(probe_codex_model, codex, item["id"]): item for item in candidates}
        for future in as_completed(futures):
            if future.result():
                supported.append(futures[future])
    order = {item["id"]: index for index, item in enumerate(candidates)}
    supported.sort(key=lambda item: order[item["id"]])
    if not supported:
        raise RuntimeError("当前账号没有检测到可调用的模型，请检查登录状态或改用 API Key。")
    result = {"models": supported,
              "defaultModel": "gpt-6.1-sol" if any(m["id"] == "gpt-6.1-sol" for m in supported) else supported[0]["id"],
              "verified": True}
    with MODEL_CACHE_LOCK:
        MODEL_CACHE.update(at=time.time(), result=result)
    return result


def remote_models_target(url: str) -> str:
    parsed = urllib.parse.urlsplit(url)
    if parsed.scheme not in {"http", "https"} or not parsed.hostname:
        raise RuntimeError("接口地址无效。")
    path = re.sub(r"/(responses|chat/completions|images/generations|images/edits|generateContent|predict)/?$", "", parsed.path)
    path = path.rstrip("/") + "/models"
    return urllib.parse.urlunsplit((parsed.scheme, parsed.netloc, path, "", ""))


def remote_models(url: str, api_key: str, force: bool = False) -> dict:
    target = remote_models_target(url)
    with REMOTE_MODEL_CACHE_LOCK:
        if not force and target in REMOTE_MODEL_CACHE:
            return REMOTE_MODEL_CACHE[target]
    headers = {"User-Agent": "AIPhotoEditing-Prototype/1.0"}
    if api_key:
        headers["Authorization"] = "Bearer " + api_key
    request = urllib.request.Request(target, headers=headers, method="GET")
    try:
        proxy = windows_system_proxy()
        opener = urllib.request.build_opener(urllib.request.ProxyHandler(
            {"http": proxy, "https": proxy})) if proxy else urllib.request.build_opener()
        with opener.open(request, timeout=45) as response:
            data = json.loads(response.read().decode("utf-8"))
    except urllib.error.HTTPError as exc:
        with REMOTE_MODEL_CACHE_LOCK:
            REMOTE_MODEL_CACHE.pop(target, None)
        detail = exc.read().decode("utf-8", errors="replace")[:800]
        raise RuntimeError(f"模型接口返回 {exc.code}：{detail}")
    except urllib.error.URLError as exc:
        with REMOTE_MODEL_CACHE_LOCK:
            REMOTE_MODEL_CACHE.pop(target, None)
        raise RuntimeError(f"无法连接模型接口：{exc.reason}")
    raw_models = data.get("data") or data.get("models") or []
    models = []
    for item in raw_models:
        model_id = item.get("id") or item.get("name") or item.get("slug") or item.get("model")
        if model_id:
            models.append({"id": str(model_id),
                           "name": str(item.get("display_name") or item.get("displayName") or item.get("name") or model_id)})
    if not models:
        raise RuntimeError("接口没有返回可用模型。")
    image_models = [m for m in models if re.search(r"image|banana|gemini", m["id"], re.I)]
    if image_models:
        models = image_models
    preferred = next((m["id"] for m in models if m["id"] == "nano-banana-3"), None)
    preferred = preferred or next((m["id"] for m in models if m["id"] == "gpt-image-2.6"), None)
    result = {"models": models, "defaultModel": preferred or models[0]["id"]}
    with REMOTE_MODEL_CACHE_LOCK:
        REMOTE_MODEL_CACHE[target] = result
    return result


def parse_json_text(text: str) -> dict:
    text = text.strip()
    if text.startswith("```"):
        text = re.sub(r"^```(?:json)?\s*|\s*```$", "", text, flags=re.I | re.S)
    try:
        return json.loads(text)
    except json.JSONDecodeError:
        start, end = text.find("{"), text.rfind("}")
        if start >= 0 and end > start:
            return json.loads(text[start:end + 1])
        raise


def normalize_elements(data: dict) -> list[dict]:
    result = []
    for i, raw in enumerate(data.get("elements", [])):
        try:
            b = raw["bbox"]
            x1, y1 = float(b["x"]), float(b["y"])
            x2, y2 = x1 + float(b["width"]), y1 + float(b["height"])
            x1, x2 = sorted((max(0.0, min(1.0, x1)), max(0.0, min(1.0, x2))))
            y1, y2 = sorted((max(0.0, min(1.0, y1)), max(0.0, min(1.0, y2))))
            if x2 - x1 < 0.005 or y2 - y1 < 0.005:
                continue
            kind = raw.get("type", "other")
            result.append({
                "id": str(raw.get("id") or f"element_{i + 1}"),
                "label": str(raw.get("label") or f"元素 {i + 1}"),
                "description": str(raw.get("description") or raw.get("label") or f"元素 {i + 1}"),
                "type": kind if kind in {"subject", "occluder", "background", "other"} else "other",
                "confidence": max(0.0, min(1.0, float(raw.get("confidence", 0.5)))),
                "bbox": {"x": x1, "y": y1, "width": x2 - x1, "height": y2 - y1},
                "occluded_by": [str(v) for v in raw.get("occluded_by", [])],
                "occludes": [str(v) for v in raw.get("occludes", [])],
            })
        except (KeyError, TypeError, ValueError):
            continue
    return result


def windows_system_proxy() -> str | None:
    if os.name != "nt":
        return None
    try:
        import winreg
        with winreg.OpenKey(winreg.HKEY_CURRENT_USER,
                            r"Software\Microsoft\Windows\CurrentVersion\Internet Settings") as key:
            enabled, _ = winreg.QueryValueEx(key, "ProxyEnable")
            value, _ = winreg.QueryValueEx(key, "ProxyServer")
        if not enabled or not value:
            return None
        for part in str(value).split(";"):
            if part.lower().startswith("https=") or part.lower().startswith("http="):
                value = part.split("=", 1)[1]
                break
        return value if "://" in value else "http://" + value
    except Exception:
        return None


def analyze_responses(images: list[str], model: str, prompt: str, schema: dict, name: str, *, timeout: float = 180) -> dict:
    token = shared_credentials().get("token")
    if not token:
        raise RuntimeError("共享登录凭据不可用。")
    payload = {
        "model": model or "gpt-6.2-sol",
        "store": False,
        "input": [{"role": "user", "content": [
            {"type": "input_text", "text": prompt},
            *({"type": "input_image", "image_url": image, "detail": "high"} for image in images),
        ]}],
        "text": {"format": {"type": "json_schema", "name": name,
                            "strict": True, "schema": schema}},
    }
    request = urllib.request.Request(
        "https://api.openai.com/v1/responses",
        data=json.dumps(payload).encode("utf-8"),
        headers={"Authorization": "Bearer " + token, "Content-Type": "application/json",
                 "User-Agent": "AIPhotoEditing-Prototype/1.0"},
        method="POST",
    )
    try:
        proxy = windows_system_proxy()
        opener = urllib.request.build_opener(urllib.request.ProxyHandler(
            {"http": proxy, "https": proxy})) if proxy else urllib.request.build_opener()
        with opener.open(request, timeout=timeout) as response:
            data = json.loads(response.read().decode("utf-8"))
    except urllib.error.HTTPError as exc:
        detail = exc.read().decode("utf-8", errors="replace")[:1200]
        if exc.code == 401 and "api.responses.write" in detail:
            raise RuntimeError("OpenAI 鉴权失败：当前登录令牌缺少 api.responses.write 权限。请重新授权，或改用具备该权限的 API Key。")
        if exc.code == 401:
            raise RuntimeError("OpenAI 鉴权失败：登录凭据无效或已过期，请重新授权。")
        raise RuntimeError(f"OpenAI 识别接口返回 {exc.code}：{detail}")
    except urllib.error.URLError as exc:
        raise RuntimeError(f"无法连接 OpenAI 识别接口：{exc.reason}")
    texts = []
    for item in data.get("output", []):
        for content in item.get("content", []):
            if content.get("type") in {"output_text", "text"}:
                texts.append(content.get("text", ""))
    if not texts:
        raise RuntimeError("OpenAI 未返回识别文本。")
    return parse_json_text("\n".join(texts))


def analyze_via_shared_token(image_data_url: str, model: str, instructions: str = "") -> list[dict]:
    result = analyze_responses([image_data_url], model, analysis_prompt(instructions), SCHEMA, "image_elements")
    elements = normalize_elements(result)
    if not elements:
        raise RuntimeError("识别结果没有有效元素。")
    return elements


def analyze_batch(payload: dict, *, managed_codex: bool = False) -> dict:
    images = payload.get("images")
    prompt = payload.get("prompt")
    schema = payload.get("schema")
    model = payload.get("model", "")
    if not isinstance(images, list) or not 1 <= len(images) <= 4:
        raise ValueError("批量视觉分析需要一至四张图片。")
    if not isinstance(prompt, str) or not 1 <= len(prompt) <= 60000 or not isinstance(model, str):
        raise ValueError("批量分析提示词或模型格式不正确。")
    if not isinstance(schema, dict) or schema.get("type") != "object" or len(json.dumps(schema)) > 24000:
        raise ValueError("批量分析结果格式不正确。")
    decoded = []
    for image in images:
        match = re.fullmatch(r"data:image/(png|jpeg|jpg|webp);base64,([A-Za-z0-9+/=]+)", image) if isinstance(image, str) else None
        if not match:
            raise ValueError("批量分析图片格式不正确。")
        raw = base64.b64decode(match.group(2), validate=True)
        if len(raw) > 4 * 1024 * 1024:
            raise ValueError("批量分析的单张预览图超过 4 MB。")
        decoded.append((match.group(1), raw))
    locating = payload.get("stage") == "locate"
    timeout = BATCH_LOCATE_TIMEOUT if locating else BATCH_SAMPLE_TIMEOUT
    label = "逐张分析待修图" if locating else "样图分析"
    if managed_codex:
        result, selected = analyze_with_codex(model.strip(), prompt, schema, decoded, timeout=timeout, label=label)
        return {"result": result, "model": selected}
    info = codex_info()
    requested = model.strip() or "gpt-6.1-sol"
    if not info.get("installed"):
        if info.get("sharedLogin"):
            selected = model.strip() or "gpt-6.2-sol"
            return {"result": analyze_responses(images, selected, prompt, schema, "batch_image_review", timeout=timeout), "model": selected}
        raise RuntimeError(info.get("error", "Codex CLI 不可用。"))
    if not info.get("loggedIn"):
        raise RuntimeError("Codex 尚未登录，请先完成账号授权。")
    with tempfile.TemporaryDirectory(prefix="aiphoto_batch_") as tmp:
        directory = Path(tmp)
        schema_path = directory / "schema.json"
        result_path = directory / "result.json"
        schema_path.write_text(json.dumps(schema, ensure_ascii=False), encoding="utf-8")
        attachments = []
        for index, (extension, raw) in enumerate(decoded, start=1):
            image_path = directory / f"image-{index}.{extension}"
            image_path.write_bytes(raw)
            attachments.extend(["--image", str(image_path)])
        candidates = tuple(dict.fromkeys([requested, "gpt-6.1-sol"]))
        deadline = time.monotonic() + timeout
        for index, candidate in enumerate(candidates):
            args = [find_codex() or "codex", "exec", "--model", candidate,
                    "--ephemeral", "--skip-git-repo-check", "--sandbox", "read-only",
                    "-c", 'approval_policy="never"', "-c", 'model_reasoning_effort="medium"',
                    "-c", "features.shell_tool=false", "-c", "features.view_image=false",
                    "-c", 'web_search="disabled"', "-c", "mcp_servers={}",
                    "--output-schema", str(schema_path),
                    *attachments, "--output-last-message", str(result_path), "-"]
            try:
                proc = run_command(args, timeout=max(0, deadline - time.monotonic()),
                                   input_text=prompt, cwd=directory)
            except subprocess.TimeoutExpired as exc:
                raise TimeoutError(f"{label}超时，请稍后重试。") from exc
            if proc.returncode == 0 and result_path.exists():
                result = parse_json_text(result_path.read_text(encoding="utf-8"))
                return {"result": result, "model": candidate}
            message = ((proc.stdout or "") + "\n" + (proc.stderr or "")).strip()
            unsupported = ("model_not_in_accessible_catalog" in message or
                           "not supported when using Codex with a ChatGPT account" in message)
            if not unsupported or index == len(candidates) - 1:
                raise RuntimeError(codex_error_message(message))
            result_path.unlink(missing_ok=True)
    raise RuntimeError("批量视觉分析未返回结果。")


def codex_error_message(message: str) -> str:
    if "model_not_in_accessible_catalog" in message or "not supported when using Codex with a ChatGPT account" in message:
        return "当前 ChatGPT 账号无法使用所选的 GPT 模型。请将 GPT 模型改为 gpt-6.1-sol，或改用具备对应模型权限的 API Key。"
    if "api.responses.write" in message:
        return "当前登录令牌缺少 api.responses.write 权限，请重新授权或改用 API Key。"
    if "401" in message or "unauthorized" in message.lower():
        return "Codex 登录已失效，请重新授权。"
    if "502" in message or "connection failed" in message.lower():
        return "Codex 网络连接失败，请检查系统代理后重试。"
    return message[:1200]


def analyze(image_data_url: str, model: str = "", instructions: str = "", *, managed_codex: bool = False) -> dict:
    if not managed_codex:
        info = codex_info()
        if not info.get("installed"):
            if info.get("sharedLogin"):
                return {"elements": analyze_via_shared_token(image_data_url, model, instructions), "model": model or "gpt-6.2-sol"}
            raise RuntimeError(info.get("error", "Codex CLI 不可用。"))
        if not info.get("loggedIn"):
            raise RuntimeError("Codex 尚未登录，请先使用浏览器授权或完成 codex login。")
    match = re.match(r"^data:image/(png|jpeg|jpg|webp|gif);base64,(.+)$", image_data_url, re.S)
    if not match:
        raise ValueError("仅支持 PNG、JPEG、WebP 或 GIF 的 base64 图片。")
    image_bytes = base64.b64decode(match.group(2))
    if len(image_bytes) > 16 * 1024 * 1024:
        raise ValueError("图片超过 16 MB，请先压缩。")
    if managed_codex:
        result, selected = analyze_with_codex(model.strip(), analysis_prompt(instructions), SCHEMA,
                                              [(match.group(1), image_bytes)],
                                              timeout=SINGLE_ANALYSIS_TIMEOUT, label="AI 分析")
        elements = normalize_elements(result)
        if not elements:
            raise RuntimeError("识别结果没有有效元素，请重新分析。")
        return {"elements": elements, "model": selected}
    requested_model = model.strip() or "gpt-6.1-sol"
    candidates = [requested_model]
    if requested_model != "gpt-6.1-sol":
        candidates.append("gpt-6.1-sol")
    with tempfile.TemporaryDirectory(prefix="aiphoto_") as tmp:
        tmp_path = Path(tmp)
        image_path = tmp_path / "input.png"
        schema_path = tmp_path / "schema.json"
        image_path.write_bytes(image_bytes)
        schema_path.write_text(json.dumps(SCHEMA, ensure_ascii=False), encoding="utf-8")
        for index, candidate in enumerate(candidates):
            output_path = tmp_path / f"result-{index}.json"
            args = [find_codex() or "codex", "exec", "--model", candidate,
                    "--ephemeral", "--skip-git-repo-check", "--sandbox", "read-only",
                    "-c", 'approval_policy="never"',
                    "--output-schema", str(schema_path), "--image", str(image_path),
                    "--output-last-message", str(output_path), "-"]
            try:
                proc = run_command(args, timeout=180, input_text=analysis_prompt(instructions))
            except subprocess.TimeoutExpired:
                raise RuntimeError("AI 分析超时，请稍后重试。")
            message = ((proc.stdout or "") + "\n" + (proc.stderr or "")).strip()
            if proc.returncode != 0:
                unsupported = ("model_not_in_accessible_catalog" in message or
                               "not supported when using Codex with a ChatGPT account" in message)
                if unsupported:
                    invalidate_codex_models()
                if unsupported and index + 1 < len(candidates):
                    continue
                raise RuntimeError(codex_error_message(message))
            if not output_path.exists():
                raise RuntimeError("Codex 未返回结构化识别结果。")
            data = parse_json_text(output_path.read_text(encoding="utf-8"))
            elements = normalize_elements(data)
            if not elements:
                raise RuntimeError("识别结果没有有效元素，请重新分析。")
            return {"elements": elements, "model": candidate,
                    "fallbackFrom": requested_model if candidate != requested_model else None}
    raise RuntimeError("AI 分析失败。")


def analyze_with_codex(model: str, prompt: str, schema: dict,
                       images: list[tuple[str, bytes]], *, timeout: float = SINGLE_ANALYSIS_TIMEOUT,
                       label: str = "AI 分析") -> tuple[dict, str]:
    """Use Codex's managed session from the profile provided by the desktop shell."""
    from collections import deque
    from queue import Empty, Queue

    codex = find_codex()
    if not codex:
        raise RuntimeError("AIPHOTO_CODEX_MISSING")
    codex_home = os.environ.get("CODEX_HOME")
    if not codex_home:
        raise RuntimeError("找不到工作台的 Codex 配置。")
    with tempfile.TemporaryDirectory(prefix="aiphoto_codex_", dir=os.environ.get("AIPHOTO_ANALYSIS_CACHE")) as tmp:
        directory = Path(tmp)
        scratch = directory / "tmp"
        scratch.mkdir()
        inputs = [{"type": "text", "text": prompt}]
        for index, (extension, content) in enumerate(images, start=1):
            image = directory / f"image-{index}.{extension}"
            image.write_bytes(content)
            inputs.append({"type": "localImage", "path": str(image)})
        env = command_env()
        env.update(TEMP=str(scratch), TMP=str(scratch), TMPDIR=str(scratch))
        args = [codex, "app-server", "--listen", "stdio://"]
        for setting in (
            'model_provider="openai"', 'cli_auth_credentials_store="file"',
            'model_reasoning_effort="medium"',
            'features.shell_tool=false', 'features.view_image=false', 'web_search="disabled"',
        ):
            args.extend(("-c", setting))
        process = subprocess.Popen(
            args, stdin=subprocess.PIPE, stdout=subprocess.PIPE, stderr=subprocess.DEVNULL,
            text=True, encoding="utf-8", env=env, cwd=directory,
            creationflags=subprocess.CREATE_NO_WINDOW if os.name == "nt" else 0,
        )
        events = Queue()
        turn_events = deque()
        deadline = time.monotonic() + timeout

        def read_events():
            try:
                for line in process.stdout:
                    try:
                        event = json.loads(line)
                    except ValueError:
                        continue
                    if isinstance(event, dict):
                        events.put(event)
            finally:
                events.put(None)

        def send(method, params=None, request_id=None):
            message = {"method": method}
            if params is not None:
                message["params"] = params
            if request_id is not None:
                message["id"] = request_id
            process.stdin.write(json.dumps(message, ensure_ascii=False) + "\n")
            process.stdin.flush()

        def process_error():
            try:
                code = process.wait(timeout=1)
            except subprocess.TimeoutExpired:
                code = None
            if os.name == "nt" and code is not None:
                status = code & 0xFFFFFFFF
                if status in {0xC0000135, 0xC0000142}:
                    return RuntimeError(f"Windows 无法启动 Codex（0x{status:08X}）。请在运行环境向导中检查 Codex 组件。")
            return RuntimeError("Codex 后台未能启动或已退出，请检查工作台的 Codex 组件。")

        def receive():
            try:
                event = events.get(timeout=max(0, deadline - time.monotonic()))
            except Empty:
                raise RuntimeError(f"{label}超时，请稍后重试。") from None
            if event is None:
                raise process_error()
            return event

        def protocol_error(error):
            message = json.dumps(error, ensure_ascii=False).lower()
            if "rate_limit" in message or "usage_limit" in message:
                return RuntimeError("Codex 使用额度已用完，请在 ChatGPT 的用量设置中查看。")
            if "401" in message or "unauthorized" in message or "access_denied" in message:
                return RuntimeError("Codex 会话无法执行分析，请检查账号与工作区权限。")
            if "model_not_in_accessible_catalog" in message or "model_not_found" in message:
                return RuntimeError("当前账号无法使用所选模型，请在设置中重新获取模型列表。")
            return RuntimeError("Codex 未能完成视觉分析，请确认所选模型支持图片与结构化输出后重试。")

        def exchange(method, params, request_id):
            send(method, params, request_id)
            while True:
                event = receive()
                if event.get("id") == request_id and "method" not in event:
                    if "error" in event:
                        raise protocol_error(event["error"])
                    return event.get("result", {})
                if method == "turn/start" and event.get("method") in {"item/completed", "turn/completed"}:
                    turn_events.append(event)

        reader = threading.Thread(target=read_events, daemon=True)
        reader.start()
        try:
            exchange("initialize", {"clientInfo": {
                "name": "aiphoto-workbench", "title": "AI Photo Editing",
                "version": os.environ.get("AIPHOTO_APP_VERSION", "0.2.0"),
            }}, 1)
            send("initialized")
            account = exchange("account/read", {"refreshToken": False}, 2).get("account") or {}
            if account.get("type") != "chatgpt":
                raise RuntimeError("请先在工作台设置中通过浏览器登录 Codex。")
            thread_params = {
                "cwd": str(directory), "ephemeral": True,
                "sandbox": "read-only", "approvalPolicy": "never",
            }
            if model:
                thread_params["model"] = model
            started = exchange("thread/start", thread_params, 3)
            thread = started["thread"]
            turn = exchange("turn/start", {
                "threadId": thread["id"], "input": inputs, "outputSchema": schema,
            }, 4)["turn"]
            answer = ""
            while True:
                event = turn_events.popleft() if turn_events else receive()
                params = event.get("params") or {}
                if params.get("threadId") != thread["id"]:
                    continue
                if event.get("method") == "item/completed" and params.get("turnId") == turn["id"]:
                    item = params.get("item") or {}
                    if item.get("type") == "agentMessage" and item.get("phase") != "commentary":
                        answer = item.get("text") or answer
                if event.get("method") == "turn/completed":
                    completed = params.get("turn") or {}
                    if completed.get("id") != turn["id"]:
                        continue
                    if completed.get("status") != "completed":
                        raise protocol_error(completed.get("error"))
                    result = parse_json_text(answer)
                    if not isinstance(result, dict):
                        raise ValueError("Codex 未返回结构化识别结果。")
                    return result, started.get("model") or model
        except BrokenPipeError:
            raise process_error() from None
        except (KeyError, TypeError):
            raise RuntimeError("Codex 后台接口不兼容，请检查或重新下载工作台的 Codex 组件。") from None
        finally:
            process.kill()
            process.wait()
            process.stdin.close()
            reader.join()
            process.stdout.close()


def desktop_analysis():
    try:
        request = json.loads(sys.stdin.buffer.read(MAX_BODY + 1))
        payload = request["payload"]
        if request["kind"] == "batch":
            result = analyze_batch(payload, managed_codex=True)
        elif request["kind"] == "single":
            image, model, instructions = payload["image"], payload.get("model", ""), payload.get("instructions", "")
            if not all(isinstance(value, str) for value in (image, model, instructions)):
                raise ValueError("单图识别的图片、模型或提示词格式无效。")
            result = analyze(image, model, instructions, managed_codex=True)
        else:
            raise ValueError("分析类型无效。")
        print(json.dumps(result, ensure_ascii=False))
    except TimeoutError as exc:
        print(json.dumps({"error": str(exc)}, ensure_ascii=False))
    except (ValueError, RuntimeError) as exc:
        print(json.dumps({"error": str(exc)}, ensure_ascii=False))
    except (OSError, KeyError, TypeError):
        print(json.dumps({"error": "工作台无法启动或完成 Codex 分析。"}, ensure_ascii=False))


class Handler(BaseHTTPRequestHandler):
    server_version = "AIPhotoLocal/1.0"

    def log_message(self, fmt, *args):
        print(f"[{time.strftime('%H:%M:%S')}] {self.address_string()} {fmt % args}", flush=True)

    def cors_headers(self):
        origin = self.headers.get("Origin", "")
        if origin in ALLOWED_ORIGINS:
            self.send_header("Access-Control-Allow-Origin", origin)
            self.send_header("Vary", "Origin")
        self.send_header("Access-Control-Allow-Methods", "GET, POST, OPTIONS")
        self.send_header("Access-Control-Allow-Headers", "Content-Type, X-AIPhoto-Client")
        self.send_header("Cache-Control", "no-store")

    def send_json(self, status: int, data: dict):
        body = json.dumps(data, ensure_ascii=False).encode("utf-8")
        self.send_response(status)
        self.cors_headers()
        self.send_header("Content-Type", "application/json; charset=utf-8")
        self.send_header("Content-Length", str(len(body)))
        self.end_headers()
        self.wfile.write(body)

    def do_OPTIONS(self):
        self.send_response(204)
        self.cors_headers()
        self.end_headers()

    def allowed_request(self) -> bool:
        if self.headers.get("X-AIPhoto-Client") != "aiphoto-prototype-v1":
            return False
        origin = self.headers.get("Origin")
        if origin and origin not in ALLOWED_ORIGINS:
            return False
        host = (self.headers.get("Host") or "").split(":")[0]
        return host in {"127.0.0.1", "localhost"}

    def do_GET(self):
        path = urlparse(self.path).path
        if path in {"/", "/index.html"}:
            try:
                body, _ = load_workbench_page()
            except OSError:
                self.send_json(404, {"error": "找不到工作台页面。"})
                return
            self.send_response(200)
            self.send_header("Content-Type", "text/html; charset=utf-8")
            self.send_header("Content-Length", str(len(body)))
            self.send_header("Cache-Control", "no-store")
            self.end_headers()
            self.wfile.write(body)
            return
        if path == "/favicon.ico":
            self.send_response(204)
            self.end_headers()
            return
        # Only the local script files declared by the served page are public.
        name = path.removeprefix("/")
        if PUBLIC_SCRIPT.fullmatch(name):
            origin = self.headers.get("Origin")
            host = (self.headers.get("Host") or "").split(":")[0]
            if (origin and origin not in ALLOWED_ORIGINS) or host not in {"127.0.0.1", "localhost"}:
                self.send_json(403, {"error": "请求来源不受信任。"})
                return
            try:
                _, declared = load_workbench_page()
                if name not in declared:
                    raise FileNotFoundError(name)
                body = public_script_path(Path(__file__).resolve().parent, name).read_bytes()
            except OSError:
                self.send_json(404, {"error": "找不到静态资源。"})
                return
            self.send_response(200)
            self.send_header("Content-Type", "application/javascript; charset=utf-8")
            self.send_header("Content-Length", str(len(body)))
            self.send_header("Cache-Control", "no-store")
            self.end_headers()
            self.wfile.write(body)
            return
        if not self.allowed_request():
            self.send_json(403, {"error": "请求来源不受信任。"})
            return
        if path == "/api/status":
            self.send_json(200, codex_info())
            return
        if path == "/api/account/quota":
            codex = find_codex()
            if not codex:
                self.send_json(503, {"error": "未找到 Codex CLI，无法查询账号限额。"})
                return
            try:
                self.send_json(200, read_codex_quota(codex))
            except TimeoutError:
                self.send_json(504, {"error": "查询账号限额超时。"})
            except RuntimeError as exc:
                self.send_json(502, {"error": str(exc)})
            except (OSError, ValueError):
                self.send_json(502, {"error": "无法读取 Codex 账号限额。"})
            return
        if path == "/api/models":
            try:
                query = urllib.parse.parse_qs(urlparse(self.path).query)
                if query.get("reset", ["0"])[0] == "1":
                    invalidate_codex_models()
                    self.send_json(200, {"ok": True})
                else:
                    self.send_json(200, codex_models(force=query.get("force", ["0"])[0] == "1"))
            except Exception as exc:
                self.send_json(500, {"error": str(exc)})
            return
        self.send_json(404, {"error": "接口不存在。"})

    def do_POST(self):
        if not self.allowed_request():
            self.send_json(403, {"error": "请求来源不受信任。"})
            return
        path = urlparse(self.path).path
        if path not in {"/api/auth/browser", "/api/auth/relogin", "/api/auth/codex", "/api/analyze", "/api/batch-analyze", "/api/image-models"}:
            self.send_json(404, {"error": "接口不存在。"})
            return
        try:
            length = int(self.headers.get("Content-Length", "0"))
            if length <= 0 or length > MAX_BODY:
                raise ValueError("请求内容为空或超过 24 MB。")
            payload = json.loads(self.rfile.read(length).decode("utf-8"))
            if path == "/api/auth/browser":
                result = self.browser_login()
                self.send_json(200, {"ok": True, **result})
            elif path == "/api/auth/relogin":
                if payload.get("confirm") is not True:
                    raise ValueError("重新授权需要明确确认。")
                result = self.browser_login(force=True)
                self.send_json(200, {"ok": True, **result})
            elif path == "/api/auth/codex":
                info = codex_info()
                self.send_json(200, {"ok": bool(info.get("loggedIn")), **info})
            elif path == "/api/image-models":
                image_url = str(payload.get("url", ""))
                if payload.get("reset") is True:
                    with REMOTE_MODEL_CACHE_LOCK:
                        REMOTE_MODEL_CACHE.pop(remote_models_target(image_url), None)
                    self.send_json(200, {"ok": True})
                else:
                    self.send_json(200, remote_models(image_url, str(payload.get("key", "")), force=payload.get("force") is True))
            elif path == "/api/batch-analyze":
                try:
                    result = analyze_batch(payload)
                except TimeoutError as exc:
                    self.send_json(504, {"error": str(exc)})
                else:
                    self.send_json(200, {"ok": True, **result})
            else:
                instructions = payload.get("instructions", "")
                if not isinstance(instructions, str):
                    raise ValueError("分析提示词格式不正确")
                self.send_json(200, {"ok": True, **analyze(
                    str(payload.get("image", "")), str(payload.get("model", "")), instructions)})
        except ValueError as exc:
            self.send_json(400, {"error": str(exc)})
        except Exception as exc:
            self.send_json(500, {"error": str(exc)})

    def browser_login(self, force: bool = False):
        global LOGIN_PROCESS
        with LOGIN_LOCK:
            info = codex_info()
            codex = find_codex()
            if not codex:
                raise RuntimeError(info.get("error", "未找到 Codex CLI。"))
            if LOGIN_PROCESS and LOGIN_PROCESS.poll() is None:
                return {"loggedIn": False, "alreadyStarted": True,
                        "message": "Codex 登录流程已启动，请在浏览器完成授权。"}
            backup_path = None
            if force:
                home = Path(os.environ.get("CODEX_HOME", str(Path.home() / ".codex")))
                auth_path = home / "auth.json"
                if auth_path.exists():
                    backup_path = auth_path.with_name(
                        "auth.json.backup-" + time.strftime("%Y%m%d-%H%M%S"))
                    shutil.copy2(auth_path, backup_path)
                logout = run_command([codex, "logout"], 20)
                if logout.returncode != 0:
                    message = (logout.stderr or logout.stdout).strip()
                    raise RuntimeError("退出当前登录失败：" + (message[:500] or "未知错误"))
            elif info.get("loggedIn"):
                return {"loggedIn": True, "alreadyLoggedIn": True,
                        "message": "检测到已有 ChatGPT / Codex 登录，无需再次授权。"}
            creationflags = subprocess.CREATE_NEW_PROCESS_GROUP if os.name == "nt" else 0
            LOGIN_PROCESS = subprocess.Popen([codex, "login"], creationflags=creationflags)
            message = "已启动 Codex 浏览器登录，请在浏览器完成授权。"
            if backup_path:
                message += " 原凭据已备份到 " + str(backup_path) + "。"
            return {"loggedIn": False, "alreadyStarted": False,
                    "backupPath": str(backup_path) if backup_path else None,
                    "message": message}


def main(open_browser: bool = True):
    print("AI Photo Editing 本机授权服务", flush=True)
    print(f"监听地址: http://{HOST}:{PORT}", flush=True)
    print("仅允许本机页面和 www.workbuddy.cn 调用。按 Ctrl+C 停止。", flush=True)
    try:
        server = ThreadingHTTPServer((HOST, PORT), Handler)
    except OSError as exc:
        print(f"启动失败: {exc}", flush=True)
        sys.exit(1)
    print(f"工作台地址: http://{HOST}:{PORT}/", flush=True)
    if open_browser:
        threading.Timer(0.6, lambda: webbrowser.open(f"http://{HOST}:{PORT}/")).start()
    try:
        server.serve_forever()
    except KeyboardInterrupt:
        print("\n服务已停止。", flush=True)
        server.server_close()


if __name__ == "__main__":
    if sys.argv[1:] == ["--desktop-analysis"]:
        desktop_analysis()
    else:
        main(open_browser="--no-browser" not in sys.argv[1:])
