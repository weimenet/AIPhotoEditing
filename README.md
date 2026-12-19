# AI 图层工作台（AIPhotoEditing）

面向 Banana 3（Nano Banana 3）的图形化 AI 图层拆分 / 修图工作台：纯前端单页原型 + Tauri 2 跨平台桌面壳。

**发布**见 [GitHub Releases](https://github.com/weimenet/AIPhotoEditing/releases/latest)。Windows 提供无签名 `setup.exe`，macOS 提供无签名 `.pkg`，均有精简版和完整版。Docker 浏览器版使用 `ghcr.io/weimenet/aiphotoediting:latest`。

## 目录

- [`prototype-v1/`](prototype-v1/index.html) —— 网页原型（`index.html`、`tools.js`、本机授权/识别代理 `auth_service.py`）
- [`desktop/`](desktop/README.md) —— 桌面版封装：Tauri 2 Rust 壳、桌面桥接、首次配置向导、依赖锁定清单、Windows NSIS / macOS `.dmg`·`.pkg` 安装脚本、构建脚本
- [`工程文档.md`](工程文档.md) —— 模块索引、数据模型、修改指南、测试清单、近期修改明细（§5.20 为桌面版封装）
- [`.github/workflows/desktop-build.yml`](.github/workflows/desktop-build.yml) —— Windows + macOS 安装包 CI

## 快速开始（网页原型）

在 `prototype-v1` 目录起静态服务后访问 `index.html`；需要账号授权或生图模型代理时运行 `auth_service.py` 并访问 `http://127.0.0.1:8766/`。

## 桌面版

封装细节、依赖版本锁、安装包说明与测试记录见 [`desktop/README.md`](desktop/README.md)。

```bash
cd desktop
npm install
node prepare.js
npx tauri dev      # 本地调试
```

出安装包（需要 Rust/平台工具链）：

```powershell
# Windows
powershell -ExecutionPolicy Bypass -File scripts\build-windows.ps1 -Edition both
```

```bash
# macOS
sh scripts/build-macos.sh both
```

推送与桌面版本匹配的 `desktop-v*` 标签后，GitHub Actions 自动构建并验证安装包和 Docker 镜像，在 GitHub Releases 发布 `.exe`、`.pkg` 和校验清单，并将 Docker 镜像发布到 GHCR。
> 如果安装时遇到 `NSIS Error: Error writing temporary file. Make sure your temp folder is valid.`，请改用便携 ZIP 或 MSI —— 那是用户电脑 `%TEMP%` 不可写导致的 NSIS 外壳报错，详见 [`desktop/README.md`](desktop/README.md) §4.1 / §7。

## Docker（浏览器版，GHCR）

```bash
docker pull ghcr.io/weimenet/aiphotoediting:latest
docker run --rm -p 127.0.0.1:8766:8766 ghcr.io/weimenet/aiphotoediting:latest
# 浏览器打开 http://localhost:8766/
```

或从源码构建：`docker compose up -d --build`。

- 镜像 = 与桌面版同源的网页工作台（`prepare.js` 生成：CDN 依赖改为本地 vendor）+ 本机授权/识别代理 `auth_service.py`（仅 Python 标准库）。
- 只映射到本机回环地址；通过环境变量 `AIPHOTO_HOST` / `AIPHOTO_PORT` 可改监听地址与端口（默认 `127.0.0.1:8766`）。
- 配置（GPT 接入方式、API Key 等）保存在浏览器 localStorage；Docker 版推荐用 API Key 方式做 GPT 识别。不包含桌面壳的原生文件系统项目目录（仍使用浏览器版的项目保存方式）。
- Docker 版随正式发行发布版本标签和 `latest`。`main` 的预览镜像使用 `edge`。 [Docker 工作流](.github/workflows/docker.yml)

## 技术要点

- 图层拆分、组变换、剪切蒙版、调整层、生成历史、项目文件夹保存、项目 ZIP 导入导出均在 `prototype-v1/index.html`。
- 桌面壳直接加载同一份原型，仅通过 `desktop/bridge/desktop-bridge.js`（`window.AIPhotoDesktop` 开关）接管配置、原生目录选择、保存对话框与首次运行向导；浏览器直接打开时行为不变。
- 桌面配置写入 `app_config_dir()/desktop-config.json`；默认项目目录 `图片/AIPhotoEditing`；本机授权服务由桌面壳自动拉起。
- 依赖版本锁定见 `desktop/config/dependencies.json`（Python 3.12.16、Codex CLI rust-v0.179.0、JSZip 3.10.1、ag-psd 34.2.6）。
