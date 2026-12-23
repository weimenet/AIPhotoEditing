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

## 画布对比

批量修图可对比原图与修好样图，也可审查每张待修图的成片。批量换装可选择 A 参考图、审查 JPG 或分层结果进行对比。

- 并排时，两侧默认联动缩放和移动。构图不同时，关闭联动可单独调整一侧。
- 点击「叠合对比」，再用「对比原图」在同一位置切换前后画面。点击「并排对比」返回双画布。

## 批量换装

1. 点击「批量换装」，拖入包含 A、B 的项目目录，或拖入多个项目的父目录。也可以点击作业区选择文件夹。
2. A 放参考图，B 放待修改的底图。每个项目独立运行，同一套参考用于该项目的每张底图。
   - 在 A 中放一个空的「全身搭配.txt」，所有参考图都会按全身搭配使用。也支持「参考上衣.txt」「参考面部.txt」等用途文件名，忽略正文。手动修改单张用途优先，清空可恢复整组用途。更换标注文件后重新导入文件夹即可。
   - 没有整组标注时，按图片文件名识别。例如 A 中有「参考上衣.jpg」「IMG_01.jpg」「参考面部.jpg」，第二张会补充上衣细节，第三张仅提供面部参考。只有面部参考时，仍需给其他图片标明用途。
   - 人脸参考用于还原脸型和五官，光线、明暗过渡、自然肤质和清晰度以底图为准。合成和审查会特别关注多余油光、突兀高光与过度锐化造成的虚假细节。若 A 中有「全身搭配.txt」，请把人脸图的单张用途改为「仅参考面部」。同一张图同时提供穿搭和人脸时，可填「全身搭配和人脸参考」。
3. 在右侧逐图修改用途。可先「分析参考组」并校正上身比例，再运行全部就绪项目。直接运行时会自动分析，缺少用途的项目会跳过。首次运行需允许写入目录。
4. 在「审查图」查看合成效果。脚下投影缺失或偏弱时，程序会尝试依据底图和干净背景恢复阴影，并提示复核。旧图可在「执行与审查」中点击「恢复阴影」，直接使用已保存的分层工程，不会重新生图。恢复成功后另存一个待审查版本，原工程保留，C 中的旧成片在新版本通过审查后才更新。已有阴影时不会重复叠加。
   - 点击「单图修改」可开关「地面阴影」或调整其不透明度。脚部裁切或缺少可靠的投影信息时，手动恢复会提示原因并保留原图。
5. 暂停会等待当前步骤结束，重新拖入同一目录可恢复已保存的任务。批量运行跳过已通过的成片。需要重做时可选择「重新生成此图」。
   - 如果旧版导出的 JPG 无法打开，请刷新工作台，再拖入包含 A、B、C 的作业目录。重新加载时，工作台会检查已通过的成片。若文件中保存的是与审查图完全一致的 Base64 文本，会直接恢复为原始 JPEG，无需重新生图。内容不符的异常文件会保留，并标为待审查。

分层工程、审查图、批次清单和主体素材保存在设置里的项目文件夹。通过审查后程序将成片输出到作业目录的 C 文件夹。重新生成使用新版本名。首次处理通常需要参考组分析、每张底图的定位与成片审查，以及主体、背景和换装三次生图。阴影检测和恢复在本地完成，模型调用会使用当前 API 配置和额度。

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
