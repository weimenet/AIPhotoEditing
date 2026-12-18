# AI 图层工作台 · 桌面版封装（Tauri 2）

> 沿用 `prototype-v1` 的全部界面与逻辑，用 Tauri 2 桌面窗口加载；Windows 与 macOS 各自出包。
> 2026-12-18 对话中确认的需求：独立桌面窗口；GPT 授权打开系统浏览器；保存直接写本地项目目录；
> 联网精简版**安装时**下载运行环境、失败跳过并提示手动安装；另出**完整版**（随包携带运行时）；
> 首次配置向导完成 GPT 授权、生图 API、项目保存位置（默认 `图片/AIPhotoEditing`）。

## 1. 目录结构

```
desktop/
├─ src-tauri/                  Rust 壳（Tauri 2）
│  ├─ src/main.rs              原生命令：文件读写、配置、默认目录、依赖检测、Python 后台、重试下载
│  ├─ tauri.conf.json          默认配置（联网精简版；WebView2 交给安装脚本处理）
│  ├─ tauri.full.conf.json     完整版覆盖：Windows WebView2 走 offlineInstaller
│  ├─ capabilities/default.json  仅开放 dialog.open/save、opener.openUrl
│  ├─ icons/                   PNG / ICO / ICNS（scripts/make-icons.py 生成）
│  └─ resources/               构建前由 prepare.js 生成：backend/auth_service.py、installer/*
├─ bridge/desktop-bridge.js    注入原型的桌面桥（原生目录适配器 / 配置 / 导出 / 首次运行跳转）
├─ setup/                      首次运行安装向导页面（setup.html/css/js）
├─ prepare.js                  生成 app/（前端）与 resources/（脚本、清单）——每次构建前必跑
├─ config/dependencies.json    锁定的 Python / Codex CLI / JSZip / ag-psd 版本、URL、sha256
├─ installer/
│  ├─ windows/hooks.nsh        NSIS POSTINSTALL 钩子：调依赖脚本 → 失败弹提示 → 继续安装
│  ├─ windows/install-dependencies.ps1  下载→校验→解压→写报告（也可由向导重试）
│  └─ macos/                   install-dependencies.sh.in（模板）、pkg-postinstall
├─ scripts/
│  ├─ fetch-deps.py            下载/校验（--vendor 或 --target <platform> 预置完整版 runtime）
│  ├─ build-windows.ps1        构建 slim / full / both → dist\*.exe
│  ├─ build-macos.sh           构建 slim / full / both → dist\*.dmg（+ .pkg）
│  ├─ package-macos-pkg.sh     .app → 带 postinstall 的 .pkg
│  └─ make-icons.py            生成图标（需 Pillow）
├─ tests/bridge.test.mjs       桌面桥 Node 单测（mock 的 native_* 命令）
├─ tests/chrome-integration.mjs 无头 Chrome 集成测试（注入 __TAURI__ mock，走真实原型脚本）
├─ vendor/                     从 CDN 固定版本下载并校验的 jszip.min.js、ag-psd.js（随包，离线导出可用）
└─ .github/workflows/desktop-build.yml（位于仓库根）Windows + macOS CI 构建
```

## 2. 运行时行为

### 2.1 启动与首次配置向导

1. 窗口加载 `index.html`，最前面的 `desktop-bridge.js` 调 `native_boot`（Rust）。
2. `setupCompleted=false`（或带 `--setup` 启动）→ 自动 `location.replace('setup.html')`。
3. 向导 5 步：**运行环境**（检测 Python / Codex / 服务脚本，缺项可「重新下载缺失组件」）→
   **GPT 授权**（ChatGPT 账号授权，走系统浏览器；或 OpenAI API Key）→ **生图 API**（常用服务商预填，可「测试连接」）→
   **项目保存位置**（默认 `图片/AIPhotoEditing`，可选其他文件夹 / 恢复默认）→ **完成**（4 行状态摘要）。
4. 点「完成并打开工作台」→ `native_finish_setup` 写入 `desktop-config.json` → 回到 `index.html`。
5. 以后要重新打开向导：可执行 `aiphoto-workbench --setup`（或 `aiphoto-workbench.exe --setup`）。

配置位置：`app_config_dir()/desktop-config.json`（Windows 通常 `%APPDATA%\com.aiphoto.workbench\`，
macOS `~/Library/Application Support/com.aiphoto.workbench/`）。结构：`{ "setupCompleted": true,
"projectsRoot": "…", "api": { analysisMode, analysisUrl, analysisKey, analysisModel, imageUrl, imageKey, imageModel, … } }`。
> ⚠️ 目前 API Key 存在这个每用户配置文件中（Unix 上权限 0600），还没有接入 Windows Credential Manager / Keychain，
> 见 §6。

### 2.2 项目目录（原生文件系统）

- 默认目录：`picture_dir()/AIPhotoEditing`（macOS `~/Pictures/AIPhotoEditing`；Windows 读取被重定向后的「图片」目录）。启动时自动创建。
- 桌面模式下，原型里的 File System Access API 调用由 `desktop-bridge.js` 用以下 Rust 命令实现：
  `native_stat / native_read_dir / native_mkdir / native_read_file / native_write_file`（base64 传输、同目录临时文件 + rename 原子替换）。
  - `showDirectoryPicker()` 改用系统目录对话框（`dialog.open`）。
  - IndexedDB 里**只存路径字符串**（不再存不可克隆的目录句柄）；最近项目、草稿、自动保存、项目 ZIP 导入导出都照旧工作。
  - `download()`（合并 PNG / 图层序列 ZIP / PSD / 项目 ZIP）在桌面下改走系统保存对话框（`dialog.save`）→ `native_write_file`，不再触发浏览器下载。
- `项目.aiphoto.json` 格式不变（`format:'aiphoto-project', version:2, storage:'files'`），仍可在浏览器版打开。

### 2.3 本机授权与识别服务

- 工作台页面由 Tauri 直接加载；Python 只作为后台进程按需/启动时拉起（`native_ensure_backend`）：
  找 Python（顺序：安装目录 `runtime/python`、应用数据目录 `runtime/python`、`AIPHOTO_PYTHON`、PATH 中的 python）→
  用 `runtime` 目录里的 `python` 启动 `resources/backend/auth_service.py --no-browser`，日志写 `app_log_dir()/auth_service.log`。
- 有随包/下载的 Codex CLI 时会设置 `CODEX_PATH` 给该进程；否则 auth_service 自己按原逻辑查找（PATH、`%LOCALAPPDATA%\OpenAI\Codex\bin\*` 等）。
- 没有 Python 时：主界面照常打开、本地编辑保存导出可用；账号授权 / GPT 识别代理不可用，向导会显示缺失项。
- `auth_service.py` 的 `ALLOWED_ORIGINS` 已加入 `http://tauri.localhost`、`https://tauri.localhost`、`tauri://localhost`。
- 应用退出时（`RunEvent::Exit`）杀掉自己启动的后台进程。

## 3. 版本锁定（`config/dependencies.json`）

| 组件 | 版本 | 归档 | 大小 | 安装目标 |
|---|---|---|---|---|
| Python（win x64） | 3.12.16+20261215 stripped | .tar.gz | 22,404,750 B | `runtime/python/python.exe` |
| Python（win arm64） | 同上 | .tar.gz | 21,431,264 B | 同上 |
| Python（mac arm64） | 同上 | .tar.gz | 22,754,654 B | `runtime/python/bin/python3` |
| Python（mac x64） | 同上 | .tar.gz | 22,298,272 B | 同上 |
| Codex CLI（win x64） | rust-v0.179.0 | `.exe.tar.gz` | 137,803,281 B | `runtime/codex/codex.exe` |
| Codex CLI（win arm64） | rust-v0.179.0 | `.exe.tar.gz` | 126,571,701 B | 同上 |
| Codex CLI（mac arm64） | rust-v0.179.0 | .tar.gz | 119,935,290 B | `runtime/codex/codex` |
| Codex CLI（mac x64） | rust-v0.179.0 | .tar.gz | 130,017,036 B | 同上 |
| JSZip | 3.10.1 | — | 97,630 B | 打进 app（`vendor/jszip.min.js`） |
| ag-psd | 34.2.6 | — | 1,010,862 B | 打进 app（`vendor/ag-psd.js`） |

- sha256 全部来自官方 GitHub Release 的 digest（vendor 两份为本机下载实测）；见清单原文。
- 下载地址：python-build-standalone `20261215` 发布、openai/codex `rust-v0.179.0` 发布、jsDelivr 固定版本 URL。
- 2026-12-18 实际量到的 Codex CLI 资产较大（未压缩 exe 约 406MB），因此 Windows 使用官方压缩的 `.exe.tar.gz`（约 138MB）；
  联网精简版 Windows 首次安装的额外下载量 ≈ Python 22.4MB + Codex 137.8MB ≈ **160MB**（若缺 WebView2 再加引导器）。

## 4. 两种（每平台）安装包

| | 联网精简版 (`slim`) | 完整版 (`full`) |
|---|---|---|
| 应用本体 | Tauri exe/app | 同左 |
| Python / Codex CLI | **安装时联网下载** + sha256 校验；失败记录并继续，向导里显示缺失与手动安装入口，可重试 | 构建时由 `fetch-deps.py` 下载并校验，随包进 `resources/runtime/` |
| JSZip / ag-psd | 打在 app 内（离线可用） | 同左 |
| WebView2 | 安装脚本检测，缺则下载 Evergreen Bootstrapper 静默安装；失败弹提示 | `tauri.full.conf.json` → Tauri `offlineInstaller`（构建时下载 ~127MB 离线安装器随包） |
| 首次配置向导 | 有 | 有 |

- **Windows**：Tauri NSIS（per-user，`$LOCALAPPDATA` 下），`installer/windows/hooks.nsh` 的 `NSIS_HOOK_POSTINSTALL`
  以 `powershell.exe -NoProfile -ExecutionPolicy Bypass -File "$INSTDIR\installer\install-dependencies.ps1" -InstallDir "$INSTDIR"` 调用；
  退出码 0 继续显示完成页（并默认勾选运行应用），非 0 先弹 MessageBox 说明再继续。
  脚本会把每项结果写到 `<InstallDir>\install-report.json`；安装期间不阻塞安装失败回滚。
- **macOS**：Tauri 生成 `.app` / `.dmg`；`scripts/package-macos-pkg.sh` 额外打 `.pkg`，其 postinstall 以控制台用户为准把运行时
  下载到 `~/Library/Application Support/com.aiphoto.workbench/runtime`（不修改已签名的 .app 包）。
  `.dmg` 无法在安装时执行脚本 —— 精简版 `.dmg` 首次启动向导点「重新下载缺失组件」即可（同一份脚本，逻辑一致）；需要安装时联网请用 `.pkg`。
- **未做**：代码签名 / 公证 / macOS 实机验证（见 §6）。

### 4.1 Windows 分发形式与「NSIS Error: Error writing temporary file」

每个版本（slim / full）现在产出 3 种 Windows 分发形式：

| 形式 | 文件名 | 是否经过安装器 | 何时推荐 |
|---|---|---|---|
| 便携 ZIP | `…-<edition>-portable.zip` | 否：解压后直接运行 `aiphoto-workbench.exe` | **最推荐普通用户 / TEMP 不可写或被安全软件限制的电脑** |
| MSI | `…-<edition>.msi` | Windows Installer 服务（WiX 构建） | 需要开始菜单、卸载项时 |
| NSIS EXE | `…-<edition>-setup.exe` | NSIS，启动时自解压到 `%TEMP%` | 习惯双击 setup.exe 的用户 |

- `NSIS Error: Error writing temporary file. Make sure your temp folder is valid.` 是 NSIS 外壳（exehead）启动时写 `%TEMP%` 失败——属于用户电脑的 TEMP 环境问题（目录不存在/无权限/磁盘满/被杀软或“受控文件夹访问”拦截），发生在安装脚本运行之前，**无法在 NSIS install script 里兜底**。因此同时发布 MSI 与便携 ZIP，并在发布说明里引导优先用它们；仍用 NSIS 的排障步骤见 §7。
- 便携版 = 同一个 `aiphoto-workbench.exe` + `resources/`（backend、installer；full 版还有 runtime）。不用安装、不写注册表；配置写用户 app 配置目录，项目写「图片/AIPhotoEditing」，卸载只需删除文件夹；首次运行同样会进入配置向导。slim 便携版缺少的 Python/Codex 可在向导里点「重新下载缺失组件」。

## 5. 构建

前置：Node.js 18+、Rust stable + 平台工具链（Windows：MSVC + Windows SDK；macOS：Xcode CLT）、Python 3.10+。

```bash
cd desktop
npm install                    # 安装 @tauri-apps/cli 2.13.1（不进运行时）
node prepare.js                # 生成 app/ 与 resources/
npx tauri dev                  # 本地调试（安装向导可用 native_boot 判定）
```

### Windows

```powershell
powershell -ExecutionPolicy Bypass -File scripts\build-windows.ps1 -Edition both
# 或 -Edition slim / -Edition full
```

每个版本（slim / full）产出 3 个文件到 `desktop\dist\`（脚本会逐个打印 sha256 与大小）：

- `AIPhotoEditing-0.1.0-windows-x64-<edition>-setup.exe`（NSIS）
- `AIPhotoEditing-0.1.0-windows-x64-<edition>.msi`（WiX / Windows Installer）
- `AIPhotoEditing-0.1.0-windows-x64-<edition>-portable.zip`（便携 ZIP，解压即用）

### macOS

```bash
sh scripts/build-macos.sh both
```

产物 → `desktop/dist/…-macos-arm64-{slim,full}.dmg` 及同名 `.pkg`。

### CI（`.github/workflows/desktop-build.yml`）

- 手动 `workflow_dispatch`（选 `edition`）或推送 `desktop-v*` 标签。
- `windows-latest`：setup-node + setup-python + rust-toolchain → `npm install` → `scripts/build-windows.ps1 -Edition <input> -SkipInstall` → 上传 `desktop/dist/*.exe`、`*.msi`、`*-portable.zip`。
- `macos-latest`：同样步骤 → `sh scripts/build-macos.sh <input>` → 上传 `.dmg` / `.pkg`。
- `publish-release` job（`needs: [windows, macos]`，`permissions: contents: write, actions: read`）：构建成功后**在 GitHub runner 内**用 `actions/download-artifact@v4` 下载同一 run 的产物（不经过本机）、生成 `SHA256SUMS.txt`、`gh release create/edit` + `gh release upload --clobber` 发布到 GitHub Releases。触发条件：
  - 手动 `workflow_dispatch` 勾选 `publish_release`（boolean）并填 `release_tag`（如 `v0.1.0`；已存在则更新该 Release 并覆盖同名附件；`edition=both` 才会得到完整资产）；
  - 推送 `desktop-v*` 标签：自动构建并发布，Release tag 取去掉 `desktop-` 前缀的 `v*`（如 `desktop-v0.1.0` → Release `v0.1.0`）。
  - Release 说明取 `.github/release-notes/<tag>.md`（存在时），否则 `--generate-notes`。
- `.github/workflows/release.yml` 仅作为手动补发旧 run 的工具（`workflow_dispatch` 输入 `run_id` / `tag` / `title`）；正常流程不需要它。
- 未配置签名密钥；发布前需要补 codesign / notarize 与 Windows 代码签名（后续）。

## 6. 验证记录（2026-12-18，本机）

已在本机实际跑过：

| 项目 | 结果 |
|---|---|
| `node --check` prepare/bridge/setup/打包后 index 内联脚本；`py_compile auth_service.py` | 通过 |
| `tests/bridge.test.mjs`（Node，mock native_* 用真实文件系统） | **8/8** 通过：适配器增删读写、二进制往返、错误类型、对话框、配置、首次运行跳转、路径工具 |
| `tests/chrome-integration.mjs`（无头 Chrome，注入 `window.__TAURI__` 内存 FS mock） | **27/27** 通过：真实加载打包后的 index.html/setup.html；导入图片 → 保存（原图/清单写入“原生”目录）→ 新建 → 重开项目 → 导出保存对话框；首次运行自动跳向导 → 逐步点击 → 完成 → 回到主界面且配置生效；两阶段均无控制台异常。截图见 `docs/desktop-main.png` |
| Windows 安装脚本（真实下载流程） | 用本机 HTTP 服务器把清单 URL 指向已缓存归档跑通：Python 3.12.16 解压可运行（`python --version`）；Codex `codex-cli 0.179.0` 解压可运行（`--version`）；sha256 不一致/下载 404 时记为失败、继续其它项、写报告、退出码 2（均实测） |
| `powershell.exe`（5.1）解析安装脚本、`sh -n` macOS 脚本/模板 | 通过 |
| vendor 文件 sha256 与清单一致 | 通过 |

**未在本机执行（缺工具链，需在 CI 或带工具链的机器上做）**：

- `cargo check` / `tauri build`（本机没有 Rust 工具链与 MSVC；本机 `winget`/VS Build Tools 不可用）。
- NSIS 安装包 / 完整版打包 / macOS 任何打包（需 macOS）。
- 真实 GPT 授权、真实生图（涉及外部账号与网络，以及本机 8766 端口原有服务占用）。

> 提示：在受限环境里跑 `chrome-integration.mjs` 可能因沙箱阻止 Chrome 的 mojo/crashpad 而启动失败，
> 需在普通终端运行。脚本会在 `os.tmpdir()` 建临时 Chrome profile，结束时清理。

![桌面壳加载原型（无头 Chrome 集成测试截图）](docs/desktop-main.png)

## 7. 故障排查

- 想再次看向导：`aiphoto-workbench --setup`。
- 启动后没有项目目录 / 权限问题：向导和「设置 → 项目文件夹」都会调 `native_set_projects_root` 做创建+可写探测。
- 授权 / 识别不可用：先看向导「运行环境」里 Python、Codex CLI 是否就绪；`app_log_dir()/auth_service.log` 有服务日志；
  「运行环境」里点「重新检测」；缺 Codex 时可用 API Key 模式（设置 → GPT 接入方式）。
- 安装时依赖下载失败：`<InstallDir>\install-report.json` 有每项结果；NSIS 会弹提示；首次启动向导里能看到缺失项、
  手动安装链接，并可用「重新下载缺失组件」重试（下载到 `app_data_dir()/runtime`，无需管理员权限）。
- 网络需要代理时：可先设置 `HTTPS_PROXY` 环境变量再启动应用/安装器（Windows 安装脚本默认读它作为 `-ProxyUrl`）。
- **Windows 安装时出现 `NSIS Error: Error writing temporary file. Make sure your temp folder is valid.`**：
  这是 NSIS 自解压外壳写 `%TEMP%` 失败，不是依赖下载脚本的问题。最省事：改用同版本的 `…-portable.zip`（解压后运行 `aiphoto-workbench.exe`）或 `.msi`（Windows Installer）。
  要继续用 NSIS：在一个 cmd 窗口里先 `mkdir C:\Temp\aiphoto`，再 `set TEMP=C:\Temp\aiphoto` 和 `set TMP=%TEMP%`，然后从**同一个窗口**运行安装包；或者到「系统属性 → 环境变量」把用户变量 `TEMP` 与 `TMP` 都改成有效可写目录（如 `C:\Temp\aiphoto`）后重开窗口。另可检查：`%TEMP%` 是否存在并有写权限（`icacls "%TEMP%"`）、磁盘是否已满、Windows 安全中心「受控文件夹访问」/杀毒软件是否拦截、安装包是否在压缩包预览/网络盘里（先解压到本地）。

## 8. Docker 版（浏览器工作台镜像）

根目录 `Dockerfile` + `docker-compose.yml` + `.github/workflows/docker.yml`：把**同一份原型**封装成可访问 `http://localhost:8766/` 的容器镜像（浏览器版，不含 Tauri 窗口）。

- 镜像构建：`node:22-bookworm-slim` 阶段运行 `desktop/prepare.js` → `python:3.12-slim` 阶段复制 `desktop/app/` 与 `prototype-v1/auth_service.py`；非 root 用户 `aiphoto`；`HEALTHCHECK` 探测 `/favicon.ico`。
- Docker 下 `auth_service.py` 通过环境变量 `AIPHOTO_HOST=0.0.0.0`、`AIPHOTO_PORT=8766` 监听容器内所有网卡；`docker-compose.yml` 只映射 `127.0.0.1:8766:8766`（不暴露局域网）。默认（非 Docker）仍为 `127.0.0.1:8766`，行为不变。
- `auth_service.py` 静态路由扩展：除 `/tools.js` 外还服务 `/desktop-bridge.js`、`/vendor/jszip.min.js`、`/vendor/ag-psd.js`（本地化导出依赖，页面不再依赖 CDN）。
- 构建与发布：`.github/workflows/docker.yml` 在 main 变更（Dockerfile / prototype-v1 / desktop / 工作流）或手动触发时，用 `GITHUB_TOKEN` 登录 GHCR 构建推送 `ghcr.io/weimenet/aiphotoediting:latest` 与 `:0.1.0`。
- 使用：`docker pull ghcr.io/weimenet/aiphotoediting:latest` → `docker run --rm -p 127.0.0.1:8766:8766 ghcr.io/weimenet/aiphotoediting:latest` → 浏览器打开 `http://localhost:8766/`；或 `docker compose up -d --build` 本地构建。
- 边界：Docker 版没有 Tauri 原生目录/文件对话框，项目仍走浏览器版保存逻辑（IndexedDB 草稿 / 项目 ZIP）；配置保存在该浏览器 localStorage，GPT 识别推荐 API Key 模式；镜像内未安装 Codex CLI（账号授权在容器里需要额外配置登录，未内建）。
- 验证：本机用 `AIPHOTO_PORT=8790` 启动同一 `auth_service.py` + prepare 后的 app 目录模拟镜像文件布局，`/`、`/tools.js`、`/desktop-bridge.js`、两个 vendor 脚本均 200 且内容正确，index 无 CDN 残留；未在本机跑 `docker build`（本机无 Docker），由 GHCR workflow 实际构建验证。

## 9. 已知边界 / 建议的下一步

1. **凭据存储**：目前完整的 API 配置（含 `analysisKey` / `imageKey`）在 `desktop-config.json`（每用户），
   localStorage 只留脱敏副本。下一步可换 `keyring`（Windows Credential Manager / macOS Keychain）。
2. **签名与公证**：Windows Authenticode、macOS Developer ID + notary + hardened runtime 尚未配置；当前产物未签名。
3. **macOS 实机**：构建脚本/安装后脚本只做了语法检查，首次在 macOS 上跑需要按实际 `npx tauri build` 产物路径微调（尤其 `.pkg`）。
4. **Windows ARM64 / macOS x64**：清单和脚本都带上了对应资产，但本次只按 x64 Windows 做了下载实测；ARM64 未验证。
5. **WebView2**：精简版由安装脚本下载引导器，需要联网且可能受企业策略影响；失败会跳过并由向导提示手动安装。
6. **完整版体积**：Python 22MB + Codex(gz) 138MB（Windows）+ WebView2 离线安装器约 127MB，安装包显著变大；最终体积以实际打包为准。
7. **未做自动更新 / 多实例互斥 / 开机自启**（不在本次约定范围内）。
