/* AI 图层工作台 · 桌面壳桥接（Tauri 2）
 *
 * 仅在桌面壳里生效（window.__TAURI__ 存在时）。职责：
 *   1. 把原型使用的 File System Access API 子集（showDirectoryPicker 返回的目录/文件句柄）
 *      映射到 Rust 命令（native_stat / native_read_dir / native_mkdir / native_read_file / native_write_file），
 *      让「项目文件夹」读写、最近项目、项目 ZIP 导入导出原样工作，文件直接落盘，不再走浏览器下载。
 *   2. 配置读写：启动时从 Rust 读取 desktop-config.json（含 AI 设置），保存时写回；localStorage 只留非敏感副本。
 *   3. 导出下载：拦截 <a download>，用系统保存对话框选路径后直接写文件。
 *   4. 首次运行引导：native_boot 报告未完成安装向导 → 自动转到 setup.html。
 */
(function (root) {
  'use strict';
  const T = root.__TAURI__;
  if (!T || !T.core || typeof T.core.invoke !== 'function') return;
  if (root.AIPhotoDesktop) return;

  const invokeNative = (cmd, args) => T.core.invoke(cmd, args || {});
  const dialogApi = () => T.dialog || (T.plugins && T.plugins.dialog) || null;
  const openerApi = () => T.opener || (T.plugins && T.plugins.opener) || null;

  const state = {
    boot: null,
    config: null,
    projectsRoot: '',
    defaultProjectsRoot: '',
    platform: 'windows',
    sep: '\\'
  };

  // ───────────────────────── 路径与错误 ─────────────────────────

  function trimTrailing(path) {
    if (!path) return path;
    if (/^[A-Za-z]:[\\/]?$/.test(path)) return path;
    return path.replace(/[\\/]+$/, '') || path;
  }

  function joinPath(base, name) {
    const b = trimTrailing(String(base || ''));
    const n = String(name || '');
    if (!b) return n;
    if (/[\\/]$/.test(b)) return b + n;
    return b + state.sep + n;
  }

  function baseName(path) {
    const parts = trimTrailing(String(path || '')).split(/[\\/]/).filter(Boolean);
    return parts[parts.length - 1] || String(path || '');
  }

  function normParts(path) {
    return trimTrailing(String(path || '')).replace(/\\/g, '/').split('/').filter(Boolean);
  }

  function samePath(a, b) {
    const left = trimTrailing(String(a || '')).replace(/\\/g, '/');
    const right = trimTrailing(String(b || '')).replace(/\\/g, '/');
    return state.platform === 'windows' ? left.toLowerCase() === right.toLowerCase() : left === right;
  }

  /** 返回 child 相对 base 的路径片段；不在 base 之内返回 null。 */
  function relativeParts(base, child) {
    const a = normParts(base);
    const b = normParts(child);
    if (a.length > b.length) return null;
    for (let i = 0; i < a.length; i++) {
      const same = state.platform === 'windows'
        ? a[i].toLowerCase() === b[i].toLowerCase()
        : a[i] === b[i];
      if (!same) return null;
    }
    return b.slice(a.length);
  }

  function domError(name, message) {
    const error = new Error(message || name);
    error.name = name;
    return error;
  }

  function mapNativeError(error, path) {
    const text = typeof error === 'string' ? error : (error && error.message) ? error.message : String(error);
    if (text.indexOf('AIPHOTO_NOT_FOUND') >= 0) return domError('NotFoundError', '找不到路径：' + path);
    if (text.indexOf('AIPHOTO_ALREADY_EXISTS') >= 0) return domError('InvalidModificationError', '已存在同名项：' + path);
    if (text.indexOf('AIPHOTO_PERMISSION_DENIED') >= 0) return domError('NotAllowedError', '没有访问权限：' + path);
    return domError('InvalidStateError', text);
  }

  // ───────────────────────── 二进制工具 ─────────────────────────

  function bytesToBase64(bytes) {
    let binary = '';
    const chunk = 0x8000;
    for (let i = 0; i < bytes.length; i += chunk) {
      binary += String.fromCharCode.apply(null, bytes.subarray(i, i + chunk));
    }
    return btoa(binary);
  }

  function base64ToBytes(base64) {
    const binary = atob(base64);
    const length = binary.length;
    const bytes = new Uint8Array(length);
    for (let i = 0; i < length; i++) bytes[i] = binary.charCodeAt(i);
    return bytes;
  }

  const MIME_BY_EXT = {
    png: 'image/png', jpg: 'image/jpeg', jpeg: 'image/jpeg', webp: 'image/webp', gif: 'image/gif',
    bmp: 'image/bmp', tif: 'image/tiff', tiff: 'image/tiff', svg: 'image/svg+xml', avif: 'image/avif',
    json: 'application/json', txt: 'text/plain;charset=utf-8', zip: 'application/zip', psd: 'image/vnd.adobe.photoshop'
  };

  function mimeFor(name) {
    const match = /\.([a-z0-9]+)$/i.exec(String(name || ''));
    return (match && MIME_BY_EXT[match[1].toLowerCase()]) || 'application/octet-stream';
  }

  // ───────────────────────── File System Access 适配器 ─────────────────────────

  class DesktopFileHandle {
    constructor(path) {
      this.kind = 'file';
      this.path = trimTrailing(path);
      this.name = baseName(this.path);
    }
    async queryPermission() { return 'granted'; }
    async requestPermission() { return 'granted'; }
    isSameEntry(other) { return !!(other && other.kind === 'file' && samePath(other.path, this.path)); }
    async getFile() {
      let encoded;
      try {
        encoded = await invokeNative('native_read_file', { path: this.path });
      } catch (error) {
        throw mapNativeError(error, this.path);
      }
      const bytes = base64ToBytes(encoded);
      return new File([bytes], this.name, { type: mimeFor(this.name) });
    }
    createWritable() {
      const self = this;
      const chunks = [];
      let closed = false;
      return {
        async write(data) {
          if (closed) throw domError('InvalidStateError', '写入流已关闭');
          if (data instanceof Blob) {
            chunks.push(new Uint8Array(await data.arrayBuffer()));
          } else if (typeof data === 'string') {
            chunks.push(new TextEncoder().encode(data));
          } else if (data instanceof ArrayBuffer) {
            chunks.push(new Uint8Array(data));
          } else if (ArrayBuffer.isView(data)) {
            chunks.push(new Uint8Array(data.buffer, data.byteOffset, data.byteLength).slice());
          } else {
            chunks.push(new TextEncoder().encode(String(data)));
          }
        },
        async close() {
          if (closed) return;
          closed = true;
          let total = 0;
          for (const chunk of chunks) total += chunk.length;
          const merged = new Uint8Array(total);
          let offset = 0;
          for (const chunk of chunks) { merged.set(chunk, offset); offset += chunk.length; }
          try {
            await invokeNative('native_write_file', { path: self.path, data: bytesToBase64(merged) });
          } catch (error) {
            throw mapNativeError(error, self.path);
          } finally {
            chunks.length = 0;
          }
        },
        async abort() {
          closed = true;
          chunks.length = 0;
        }
      };
    }
  }

  class DesktopDirectoryHandle {
    constructor(path) {
      this.kind = 'directory';
      this.path = trimTrailing(path);
      this.name = baseName(this.path);
    }
    async queryPermission() { return 'granted'; }
    async requestPermission() { return 'granted'; }
    isSameEntry(other) { return !!(other && other.kind === 'directory' && samePath(other.path, this.path)); }
    async resolve(other) { return relativeParts(this.path, other && other.path); }
    async getDirectoryHandle(name, options) {
      const child = joinPath(this.path, name);
      let info;
      try { info = await invokeNative('native_stat', { path: child }); } catch (error) { throw mapNativeError(error, child); }
      if (info && info.exists) {
        if (!info.isDir) throw domError('TypeMismatchError', '已存在同名文件：' + child);
        return new DesktopDirectoryHandle(child);
      }
      if (!(options && options.create)) throw domError('NotFoundError', '找不到文件夹：' + child);
      try { await invokeNative('native_mkdir', { path: child }); } catch (error) { throw mapNativeError(error, child); }
      return new DesktopDirectoryHandle(child);
    }
    async getFileHandle(name, options) {
      const child = joinPath(this.path, name);
      let info;
      try { info = await invokeNative('native_stat', { path: child }); } catch (error) { throw mapNativeError(error, child); }
      if (info && info.exists) {
        if (info.isDir) throw domError('TypeMismatchError', '已存在同名文件夹：' + child);
        return new DesktopFileHandle(child);
      }
      if (!(options && options.create)) throw domError('NotFoundError', '找不到文件：' + child);
      try {
        await invokeNative('native_write_file', { path: child, data: '' });
      } catch (error) { throw mapNativeError(error, child); }
      return new DesktopFileHandle(child);
    }
    async *values() {
      let entries;
      try {
        entries = await invokeNative('native_read_dir', { path: this.path });
      } catch (error) {
        throw mapNativeError(error, this.path);
      }
      for (const entry of entries || []) {
        const child = joinPath(this.path, entry.name);
        yield entry.isDir ? new DesktopDirectoryHandle(child) : new DesktopFileHandle(child);
      }
    }
    async *entries() {
      for await (const handle of this.values()) yield [handle.name, handle];
    }
  }

  async function pickDirectory(defaultPath) {
    const dialog = dialogApi();
    if (!dialog || typeof dialog.open !== 'function') throw domError('NotSupportedError', '系统文件对话框不可用');
    const selected = await dialog.open({
      directory: true,
      multiple: false,
      title: '选择项目文件夹',
      defaultPath: defaultPath || state.projectsRoot || undefined
    });
    const path = Array.isArray(selected) ? selected[0] : selected;
    if (!path) throw domError('AbortError', 'The user aborted a request.');
    return new DesktopDirectoryHandle(String(path));
  }

  // ───────────────────────── 原生对话与导出 ─────────────────────────

  async function saveBlob(blob, name) {
    const safeName = String(name || ('导出-' + Date.now()));
    const dialog = dialogApi();
    if (!dialog || typeof dialog.save !== 'function') throw domError('NotSupportedError', '系统保存对话框不可用');
    let target = null;
    try {
      const suggestion = state.projectsRoot ? joinPath(state.projectsRoot, safeName) : safeName;
      target = await dialog.save({ title: '导出到…', defaultPath: suggestion });
    } catch (error) {
      if (typeof root.toast === 'function') root.toast('导出失败：' + (error && error.message || error));
      return;
    }
    if (!target) return; // 用户取消
    try {
      const bytes = new Uint8Array(await blob.arrayBuffer());
      await invokeNative('native_write_file', { path: String(target), data: bytesToBase64(bytes) });
      if (typeof root.toast === 'function') root.toast('已导出到 ' + target);
      return true;
    } catch (error) {
      console.error('[AIPhotoDesktop] export failed', error);
      if (typeof root.toast === 'function') root.toast('导出失败：' + (error && error.message || error));
    }
  }

  // ───────────────────────── 配置 ─────────────────────────

  function refreshPaths(boot) {
    state.boot = boot;
    state.config = boot.config && typeof boot.config === 'object' ? Object.assign({}, boot.config) : {};
    state.platform = boot.platform === 'macos' ? 'macos' : (boot.platform === 'windows' ? 'windows' : (String(boot.platform || '').toLowerCase()));
    state.sep = boot.pathSeparator || (state.platform === 'windows' ? '\\' : '/');
    state.projectsRoot = boot.projectsRoot || boot.defaultProjectsRoot || '';
    state.defaultProjectsRoot = boot.defaultProjectsRoot || '';
  }

  async function bootstrap() {
    if (state.boot) return true;
    let boot;
    try {
      boot = await invokeNative('native_boot');
    } catch (error) {
      console.error('[AIPhotoDesktop] native_boot failed', error);
      return true; // 不阻塞原型加载，退回浏览器模式（没有本地目录能力）
    }
    refreshPaths(boot || {});
    const onSetup = /\/setup\.html(?:[?#]|$)/i.test((root.location && root.location.pathname) || '');
    if ((boot && (boot.forceSetup || !boot.setupCompleted)) && !onSetup) {
      root.location.replace('setup.html');
      return false;
    }
    if (!onSetup) {
      try {
        await chatGptStatus();
      } catch (error) {
        state.config = Object.assign({}, state.config, { authLoggedIn: false, authDetail: String(error) });
      }
    }
    return true;
  }

  function loadConfigSync() {
    if (!state.boot) return null;
    return Object.assign({ analysisMode: 'local' }, state.config || {});
  }

  function saveConfig(config) {
    state.config = Object.assign({}, config);
    try {
      const redacted = Object.assign({}, config, { analysisKey: '', imageKey: '' });
      root.localStorage.setItem('aiphoto_api', JSON.stringify(redacted));
    } catch (error) { /* localStorage 不可用不影响桌面配置 */ }
    invokeNative('native_save_config', { config: JSON.stringify(config) }).catch(function (error) {
      console.error('[AIPhotoDesktop] save config failed', error);
      if (typeof root.toast === 'function') root.toast('保存 API 配置失败：' + (error && error.message || error));
    });
  }

  function rememberRoot(handle) {
    const path = handle && handle.path ? handle.path : String(handle || '');
    if (!path) return;
    state.projectsRoot = path;
    invokeNative('native_set_projects_root', { path: path }).catch(function (error) {
      console.error('[AIPhotoDesktop] set projects root failed', error);
      if (typeof root.toast === 'function') root.toast('无法保存项目路径：' + (error && error.message || error));
    });
  }

  function dirHandle(path) { return path ? new DesktopDirectoryHandle(path) : null; }
  function defaultRootHandle() { return state.projectsRoot ? new DesktopDirectoryHandle(state.projectsRoot) : null; }
  function folderLabel(handle) { return (handle && handle.path) || handle && handle.name || ''; }

  /** 把启动后的配置/路径变化同步给页面（设置向导完成返回后重新读取）。 */
  async function reloadBoot() {
    try { refreshPaths(await invokeNative('native_boot')); } catch (error) { console.warn(error); }
    return state.boot;
  }

  let dependencyDownload = null;
  let backendReady = null;
  let authStatusProbe = 0;

  async function chatGptStatus() {
    const probe = ++authStatusProbe;
    const auth = await invokeNative('native_chatgpt_status');
    if (probe === authStatusProbe) {
      state.config = Object.assign({}, state.config, { authLoggedIn: auth.loggedIn === true, authDetail: auth.email || auth.error || '' });
    }
    return auth;
  }

  async function ensureImageModelsBackend() {
    if (!backendReady) {
      backendReady = invokeNative('native_ensure_backend').finally(() => { backendReady = null; });
    }
    const result = await backendReady;
    if (!result?.ok) throw new Error(result?.error || '本机模型列表服务不可用。');
  }
  async function downloadDependencies(error, purpose) {
    const message = String(error?.message || error);
    if (!['AIPHOTO_CODEX_MISSING', 'AIPHOTO_PYTHON_MISSING'].includes(message)) throw error;
    const component = message === 'AIPHOTO_CODEX_MISSING' ? 'Codex CLI' : 'Python 运行时';
    if (!dependencyDownload) {
      const question = purpose + '需要 ' + component + '。现在下载并安装缺失组件？';
      if (!root.confirm(question)) throw new Error('缺少 ' + component + '。可在「运行环境」向导中下载。');
      if (typeof root.toast === 'function') root.toast('正在下载并校验组件…');
      dependencyDownload = invokeNative('native_install_dependencies')
        .finally(() => { dependencyDownload = null; });
    }
    const result = await dependencyDownload;
    if (!result?.ok) throw new Error('缺失组件未能下载，请检查网络后重试。');
  }

  async function authorizeChatGpt() {
    try {
      return await invokeNative('native_chatgpt_authorize');
    } catch (error) {
      await downloadDependencies(error, '浏览器授权');
    }
    try {
      return await invokeNative('native_chatgpt_authorize');
    } catch (error) {
      if (String(error?.message || error) === 'AIPHOTO_CODEX_MISSING') {
        throw new Error('下载后仍未检测到 Codex，请在「运行环境」中重新检测。');
      }
      throw error;
    }
  }

  async function analyzeWithChatGpt(kind, payload, signal) {
    signal?.throwIfAborted();
    const args = { kind, payload };
    try {
      const result = await invokeNative('native_chatgpt_analyze', args);
      signal?.throwIfAborted();
      return result;
    } catch (error) {
      signal?.throwIfAborted();
      await downloadDependencies(error, 'GPT 分析');
    }
    signal?.throwIfAborted();
    const result = await invokeNative('native_chatgpt_analyze', args);
    signal?.throwIfAborted();
    return result;
  }

  // ───────────────────────── 安装到全局 ─────────────────────────

  // ───────────────────────── 关闭窗口前先保存 ─────────────────────────

  let closeInFlight = null;
  /** Rust 壳拦截关闭请求后触发：先等页面保存项目（或确认无未保存改动），再通知壳放行关闭。 */
  function saveBeforeWindowClose() {
    if (closeInFlight) return closeInFlight;
    closeInFlight = (async function () {
      try {
        if (typeof root.AIPhotoSaveBeforeClose === 'function') await root.AIPhotoSaveBeforeClose();
      } catch (error) {
        console.error('[AIPhotoDesktop] save before close failed', error);
      }
      try {
        await invokeNative('native_close_ready');
      } catch (error) {
        console.error('[AIPhotoDesktop] native_close_ready failed', error);
      } finally {
        closeInFlight = null;
      }
    })();
    return closeInFlight;
  }

  function bindCloseGuard() {
    const eventApi = T.event || (T.plugins && T.plugins.event) || null;
    if (!eventApi || typeof eventApi.listen !== 'function') return;
    Promise.resolve()
      .then(function () { return eventApi.listen('aiphoto-save-before-close', function () { saveBeforeWindowClose(); }); })
      .catch(function (error) { console.error('[AIPhotoDesktop] close guard listen failed', error); });
  }

  root.showDirectoryPicker = function (options) {
    const startIn = options && options.startIn;
    return pickDirectory((startIn && startIn.path) || state.projectsRoot || undefined);
  };

  if (openerApi() && typeof openerApi().openUrl === 'function') {
    root.open = function (url) {
      try { openerApi().openUrl(String(url)); } catch (error) { console.warn('[AIPhotoDesktop] open failed', error); }
      return null;
    };
  }

  root.AIPhotoDesktop = {
    isDesktop: true,
    version: '0.2.0',
    state: state,
    bootstrap: bootstrap,
    reloadBoot: reloadBoot,
    loadConfigSync: loadConfigSync,
    saveConfig: saveConfig,
    rememberRoot: rememberRoot,
    dirHandle: dirHandle,
    defaultRootHandle: defaultRootHandle,
    folderLabel: folderLabel,
    showDirectoryPicker: pickDirectory,
    saveBlob: saveBlob,
    saveBeforeClose: saveBeforeWindowClose,
    authorizeChatGpt: authorizeChatGpt,
    chatGptStatus: chatGptStatus,
    ensureImageModelsBackend: ensureImageModelsBackend,
    analyzeWithChatGpt: analyzeWithChatGpt,
    invoke: invokeNative,
    DesktopDirectoryHandle: DesktopDirectoryHandle,
    DesktopFileHandle: DesktopFileHandle,
    _internal: { trimTrailing: trimTrailing, joinPath: joinPath, baseName: baseName, relativeParts: relativeParts, bytesToBase64: bytesToBase64, base64ToBytes: base64ToBytes }
  };

  bindCloseGuard();
})(typeof window !== 'undefined' ? window : globalThis);
