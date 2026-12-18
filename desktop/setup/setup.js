/* AI 图层工作台 · 初始设置向导（独立页面，由桌面壳在首次运行时打开）
 * 仅调用 Tauri 全局 API（withGlobalTauri）与本机授权服务 http://127.0.0.1:8766。
 */
(function () {
  'use strict';
  const T = window.__TAURI__;
  const invoke = (cmd, args) => T.core.invoke(cmd, args || {});
  const $ = (selector) => document.querySelector(selector);
  const $$ = (selector) => Array.from(document.querySelectorAll(selector));

  const BACKEND = 'http://127.0.0.1:8766';
  const CLIENT_HEADERS = { 'X-AIPhoto-Client': 'aiphoto-prototype-v1' };
  const GRSAI_URL = 'https://grsai.dakka.com.cn/v1/api/generate';
  const STEPS = ['env', 'gpt', 'image', 'folder', 'finish'];

  let boot = null;
  let deps = null;
  let backend = { ok: false };
  let rootPath = '';
  let polling = null;
  let current = 'env';
  const draft = {
    gptMode: 'local',
    authLoggedIn: false,
    authDetail: '',
    analysisUrl: '',
    analysisKey: '',
    analysisModel: '',
    imageUrl: GRSAI_URL,
    imageKey: '',
    imageModel: 'nano-banana-3'
  };

  function errText(error) {
    if (error === null || error === undefined) return '未知错误';
    if (typeof error === 'string') return error;
    return error.message || String(error);
  }

  function setLine(element, text, kind) {
    if (!element) return;
    element.textContent = text || '';
    element.className = 'status-line' + (kind ? ' ' + kind : '');
  }

  // ───────────────────────── 步骤切换 ─────────────────────────

  function showStep(name) {
    current = name;
    $$('.panel').forEach((panel) => { panel.hidden = panel.dataset.panel !== name; });
    const index = STEPS.indexOf(name);
    $$('#stepNav li').forEach((li, i) => {
      li.dataset.state = i === index ? 'active' : (i < index ? 'done' : '');
    });
    $('#backBtn').disabled = index === 0;
    $('#nextBtn').textContent = name === 'finish' ? '完成并打开工作台' : '下一步';
    $('#stepCount').textContent = '第 ' + (index + 1) + ' / ' + STEPS.length + ' 步';
    if (name === 'gpt') refreshGptStatus();
    if (name === 'finish') renderSummary();
  }

  // ───────────────────────── 运行环境 ─────────────────────────

  async function refreshDeps() {
    const list = $('#depList');
    try {
      deps = await invoke('native_check_dependencies');
    } catch (error) {
      deps = null;
      list.innerHTML = '<p class="muted">检测失败：' + escapeHtml(errText(error)) + '</p>';
      return;
    }
    renderDeps();
  }

  function escapeHtml(value) {
    return String(value === null || value === undefined ? '' : value)
      .replace(/&/g, '&amp;').replace(/</g, '&lt;').replace(/>/g, '&gt;').replace(/"/g, '&quot;');
  }

  function renderDeps() {
    const list = $('#depList');
    if (!deps || !Array.isArray(deps.items)) { list.innerHTML = '<p class="muted">没有检测结果</p>'; return; }
    list.innerHTML = deps.items.map((item) => {
      const ok = !!item.ok;
      const cls = ok ? 'ok' : 'missing';
      const icon = ok ? '✓' : '!';
      const version = item.version ? ' · ' + escapeHtml(item.version) : '';
      const path = item.path ? '<div class="dep-detail">' + escapeHtml(item.path) + '</div>' : '';
      const manual = ok || !item.manualUrl ? '' :
        '<div class="dep-manual"><a href="#" data-open-url="' + escapeHtml(item.manualUrl) + '">手动安装：' + escapeHtml(item.manualUrl) + '</a>' +
        (item.manualHint ? ' · ' + escapeHtml(item.manualHint) : '') + '</div>';
      return '<div class="dep-item ' + cls + '">' +
        '<div class="dep-icon">' + icon + '</div>' +
        '<div style="flex:1;min-width:0"><div class="dep-title">' + escapeHtml(item.label) +
        '<span class="dep-pill">' + (ok ? '已就绪' : '缺失') + '</span><span class="small">' + version + '</span></div>' +
        '<div class="dep-detail">' + escapeHtml(item.detail || '') + '</div>' + path + manual +
        '</div></div>';
    }).join('');
    $$('#depList [data-open-url]').forEach((link) => {
      link.addEventListener('click', (event) => {
        event.preventDefault();
        try { T.opener.openUrl(link.dataset.openUrl); } catch (error) { console.warn(error); }
      });
    });
    const missing = deps.items.filter((item) => !item.ok);
    const button = $('#downloadDepsBtn');
    button.disabled = false;
    button.textContent = missing.length ? '重新下载缺失组件' : '组件已就绪';
    if (!missing.length) button.disabled = true;
    if (missing.length) {
      $('#depsMessage').textContent = '缺失：' + missing.map((item) => item.label).join('、');
      $('#depsMessage').className = 'status-line';
    } else {
      $('#depsMessage').textContent = '运行环境已就绪';
      $('#depsMessage').className = 'status-line ok';
    }
  }

  async function downloadDeps() {
    const button = $('#downloadDepsBtn');
    button.disabled = true;
    setLine($('#depsMessage'), '正在下载并校验组件（Python 约 22MB；Codex CLI 约 120–400MB，视系统而定），可能需要数分钟…');
    try {
      const result = await invoke('native_install_dependencies');
      await refreshDeps();
      if (result && result.ok) {
        setLine($('#depsMessage'), '组件已下载并校验完成', 'ok');
      } else {
        const tail = result && (result.stderr || result.stdout || result.error);
        setLine($('#depsMessage'), '部分组件未能安装' + (tail ? '：' + String(tail).trim().split('\n').slice(-1)[0].slice(0, 200) : '，请手动安装后点击「重新检测」。'), 'error');
      }
    } catch (error) {
      setLine($('#depsMessage'), '下载失败：' + errText(error), 'error');
    }
    await prepareBackend();
    renderDeps();
  }

  // ───────────────────────── 本机授权服务 / GPT 授权 ─────────────────────────

  async function backendRequest(path, options) {
    const response = await fetch(BACKEND + path, Object.assign({
      cache: 'no-store',
      headers: Object.assign({}, CLIENT_HEADERS)
    }, options || {}));
    const data = await response.json().catch(() => ({}));
    if (!response.ok) throw new Error(data.error || data.message || ('本机服务返回 ' + response.status));
    return data;
  }

  async function backendPost(path, body) {
    return backendRequest(path, {
      method: 'POST',
      headers: Object.assign({ 'Content-Type': 'application/json' }, CLIENT_HEADERS),
      body: JSON.stringify(body || {})
    });
  }

  async function prepareBackend() {
    try {
      backend = await invoke('native_ensure_backend');
    } catch (error) {
      backend = { ok: false, error: errText(error) };
    }
    if (backend && backend.ok) {
      await refreshGptStatus();
      startPolling();
    } else {
      $('#gptDot').className = 'dot';
      $('#gptAuthStatus').textContent = '本机授权服务不可用';
      $('#gptAuthDetail').textContent = (backend && backend.error) || '缺少 Python 运行时。请回到上一步重新检测或手动安装。';
    }
  }

  async function refreshGptStatus() {
    if (!backend || !backend.ok) {
      try { backend = await invoke('native_ensure_backend'); } catch (error) { backend = { ok: false, error: errText(error) }; }
      if (!backend.ok) {
        $('#gptDot').className = 'dot';
        $('#gptAuthStatus').textContent = '本机授权服务不可用';
        $('#gptAuthDetail').textContent = backend.error || '缺少 Python 运行时。';
        return;
      }
    }
    const dot = $('#gptDot');
    try {
      const data = await backendRequest('/api/status');
      if (data.loggedIn) {
        draft.authLoggedIn = true;
        draft.authDetail = data.status || 'Codex 已登录';
        dot.className = 'dot ok';
        $('#gptAuthStatus').textContent = '已连接（ChatGPT 账号）';
        $('#gptAuthDetail').textContent = data.version ? ('Codex ' + data.version) : (data.status || '已授权');
        if (polling) { clearInterval(polling); polling = null; }
      } else {
        draft.authLoggedIn = false;
        dot.className = 'dot';
        $('#gptAuthStatus').textContent = '尚未授权';
        $('#gptAuthDetail').textContent = data.error || data.status || '点击「用浏览器授权」打开系统默认浏览器完成登录。';
      }
    } catch (error) {
      dot.className = 'dot';
      $('#gptAuthStatus').textContent = '无法连接本机授权服务';
      $('#gptAuthDetail').textContent = errText(error);
    }
  }

  function startPolling() {
    if (polling) return;
    polling = setInterval(() => {
      if (draft.authLoggedIn || current !== 'gpt') return;
      refreshGptStatus();
    }, 2500);
  }

  async function gptLogin() {
    const button = $('#gptLoginBtn');
    button.disabled = true;
    setLine($('#gptMessage'), '正在准备浏览器授权…');
    try {
      if (!backend || !backend.ok) backend = await invoke('native_ensure_backend');
      if (!backend.ok) throw new Error(backend.error || '本机授权服务不可用，请先准备 Python 运行时。');
      const data = await backendPost('/api/auth/browser', {});
      if (data.loggedIn) {
        await refreshGptStatus();
      } else {
        setLine($('#gptMessage'), data.message || '已打开系统浏览器，请在浏览器中完成登录。');
        startPolling();
        setTimeout(() => { setLine($('#gptMessage'), '请完成浏览器中的登录；本页会自动刷新授权状态。'); }, 200);
      }
    } catch (error) {
      setLine($('#gptMessage'), errText(error), 'error');
    } finally {
      button.disabled = false;
    }
  }

  function setGptMode(mode) {
    draft.gptMode = mode === 'key' ? 'key' : 'local';
    $$('[data-gpt-mode]').forEach((button) => button.classList.toggle('selected', button.dataset.gptMode === draft.gptMode));
    $('#gptAccountBox').hidden = draft.gptMode !== 'local';
    $('#gptKeyBox').hidden = draft.gptMode !== 'key';
    setLine($('#gptMessage'), '');
    if (draft.gptMode === 'local') refreshGptStatus();
  }

  // ───────────────────────── 生图 API ─────────────────────────

  function syncImageProvider() {
    const isGrsai = /^https?:\/\/(?:grsai\.dakka\.com\.cn|grsaiapi\.com|grsai\.com|grsai\.ai|grsai\.cn)\b/i.test($('#imageUrl').value.trim());
    const select = $('#imageProvider');
    select.value = (!select.dataset.touched && !isGrsai) ? 'custom' : (isGrsai ? 'grsai' : 'custom');
    if (isGrsai) select.value = 'grsai';
  }

  function applyProvider() {
    const provider = $('#imageProvider').value;
    if (provider === 'grsai') {
      const url = $('#imageUrl');
      const model = $('#imageModel');
      if (!url.value.trim() || /grsai/i.test(url.value)) url.value = GRSAI_URL;
      if (!model.value.trim() || /nano-banana/i.test(model.value)) model.value = 'nano-banana-3';
    }
    setLine($('#imageTestResult'), '');
  }

  async function testImage() {
    const button = $('#testImageBtn');
    const url = $('#imageUrl').value.trim();
    const key = $('#imageKey').value.trim();
    if (!url) { setLine($('#imageTestResult'), '请先填写生图接口地址', 'error'); return; }
    if (/^https?:\/\/(?:grsai\.dakka\.com\.cn|grsaiapi\.com)\/v1\/api\/generate\/?$/i.test(url)) {
      setLine($('#imageTestResult'), key ? 'Grsai 使用内置模型清单，已就绪（测试不生成图片，不扣积分）' : '请填写 Grsai 的 API Key', key ? 'ok' : 'error');
      return;
    }
    button.disabled = true;
    setLine($('#imageTestResult'), '正在检测接口…');
    try {
      if (!backend || !backend.ok) backend = await invoke('native_ensure_backend');
      if (!backend.ok) throw new Error(backend.error || '本机授权服务不可用（缺少 Python 运行时）');
      const data = await backendPost('/api/image-models', { url, key, force: true });
      const models = data.models || [];
      if (!models.length) throw new Error('接口没有返回可用模型');
      if (!$('#imageModel').value.trim() && data.defaultModel) $('#imageModel').value = data.defaultModel;
      setLine($('#imageTestResult'), '连接成功，可用模型 ' + models.length + ' 个（未生成图片，不消耗积分）', 'ok');
    } catch (error) {
      setLine($('#imageTestResult'), '连接失败：' + errText(error), 'error');
    } finally {
      button.disabled = false;
    }
  }

  // ───────────────────────── 项目保存位置 ─────────────────────────

  function updateRootDisplay() {
    $('#rootPath').textContent = rootPath || '（尚未设置）';
  }

  async function chooseRoot() {
    try {
      const selected = await T.dialog.open({ directory: true, multiple: false, title: '选择项目保存位置', defaultPath: rootPath || undefined });
      const path = Array.isArray(selected) ? selected[0] : selected;
      if (!path) return;
      const result = await invoke('native_set_projects_root', { path: String(path) });
      rootPath = result.projectsRoot;
      updateRootDisplay();
      setLine($('#rootMessage'), '已更新', 'ok');
    } catch (error) {
      setLine($('#rootMessage'), '设置失败：' + errText(error), 'error');
    }
  }

  async function resetRoot() {
    try {
      const result = await invoke('native_reset_projects_root');
      rootPath = result.projectsRoot;
      updateRootDisplay();
      setLine($('#rootMessage'), '已恢复默认位置', 'ok');
    } catch (error) {
      setLine($('#rootMessage'), '恢复失败：' + errText(error), 'error');
    }
  }

  // ───────────────────────── 完成 ─────────────────────────

  function collectConfig() {
    const analysisKey = $('#analysisKey').value.trim();
    return {
      analysisMode: draft.gptMode,
      serviceUrl: BACKEND,
      authLoggedIn: draft.gptMode === 'local' ? !!draft.authLoggedIn : false,
      authDetail: draft.authDetail || '',
      analysisUrl: $('#analysisUrl').value.trim(),
      analysisKey,
      analysisModel: $('#analysisModel').value.trim(),
      imageUrl: $('#imageUrl').value.trim(),
      imageKey: $('#imageKey').value.trim(),
      imageModel: $('#imageModel').value.trim()
    };
  }

  function renderSummary() {
    const config = collectConfig();
    const pythonOk = !!(deps && deps.pythonReady);
    const codexOk = !!(deps && deps.codexDetected);
    const gptOk = config.analysisMode === 'local' ? draft.authLoggedIn : !!(config.analysisUrl && config.analysisKey);
    const imageOk = !!(config.imageUrl && config.imageKey);
    const rows = [
      ['运行环境', pythonOk ? (codexOk ? 'Python、Codex CLI 已就绪' : 'Python 已就绪；Codex CLI 缺失（账号授权暂不可用）') : 'Python 缺失（账号授权 / 识别代理暂不可用）；本地编辑与导出不受影响', pythonOk && codexOk],
      ['GPT 授权', gptOk ? (config.analysisMode === 'local' ? '已连接 ChatGPT 账号' : '已填写 OpenAI API Key') : '尚未完成（AI 分析暂不可用，可稍后在设置里配置）', gptOk],
      ['生图 API', imageOk ? ('已填写 · ' + (config.imageModel || '使用默认模型')) : '尚未填写（图层生成暂不可用，可稍后在设置里配置）', imageOk],
      ['项目保存位置', rootPath || '未设置', !!rootPath]
    ];
    $('#finishSummary').innerHTML = rows.map(([label, text, ok]) =>
      '<li class="' + (ok ? 'ok' : 'warn') + '"><span>' + escapeHtml(label) + '</span><span style="flex:1"></span><span class="small" style="max-width:60%;text-align:right;word-break:break-all">' + escapeHtml(text) + '</span><span class="tag">' + (ok ? '已就绪' : '稍后配置') + '</span></li>'
    ).join('');
  }

  async function finish() {
    const button = $('#nextBtn');
    button.disabled = true;
    button.textContent = '正在保存…';
    try {
      const config = collectConfig();
      draft.authDetail = draft.authDetail || '';
      try { localStorage.setItem('aiphoto_api', JSON.stringify(Object.assign({}, config, { analysisKey: '', imageKey: '' }))); } catch (error) { /* ignore */ }
      await invoke('native_finish_setup', { config: JSON.stringify(config), projectsRoot: rootPath });
      location.replace('index.html');
    } catch (error) {
      button.disabled = false;
      button.textContent = '完成并打开工作台';
      alert('保存初始设置失败：' + errText(error));
    }
  }

  // ───────────────────────── 初始化 ─────────────────────────

  async function init() {
    try {
      boot = await invoke('native_boot');
    } catch (error) {
      boot = { config: {}, projectsRoot: '', defaultProjectsRoot: '', projectsRootError: errText(error) };
      setLine($('#rootMessage'), '读取启动信息失败：' + errText(error), 'error');
    }
    const config = boot.config || {};
    draft.gptMode = config.analysisMode === 'key' ? 'key' : 'local';
    draft.authLoggedIn = !!config.authLoggedIn;
    draft.authDetail = config.authDetail || '';
    draft.analysisUrl = config.analysisUrl || '';
    draft.analysisKey = config.analysisKey || '';
    draft.analysisModel = config.analysisModel || '';
    draft.imageUrl = config.imageUrl || GRSAI_URL;
    draft.imageKey = config.imageKey || '';
    draft.imageModel = config.imageModel || 'nano-banana-3';
    rootPath = boot.projectsRoot || boot.defaultProjectsRoot || '';

    $('#analysisUrl').value = draft.analysisUrl;
    $('#analysisKey').value = draft.analysisKey;
    $('#analysisModel').value = draft.analysisModel;
    $('#imageUrl').value = draft.imageUrl;
    $('#imageKey').value = draft.imageKey;
    $('#imageModel').value = draft.imageModel;
    syncImageProvider();

    $('#backBtn').addEventListener('click', () => {
      const index = STEPS.indexOf(current);
      if (index > 0) showStep(STEPS[index - 1]);
    });
    $('#nextBtn').addEventListener('click', () => {
      const index = STEPS.indexOf(current);
      if (current === 'finish') finish();
      else showStep(STEPS[index + 1]);
    });
    $$('#stepNav li button').forEach((button) => {
      button.addEventListener('click', () => showStep(button.parentElement.dataset.step));
    });
    $$('[data-gpt-mode]').forEach((button) => button.addEventListener('click', () => setGptMode(button.dataset.gptMode)));
    $('#redetectBtn').addEventListener('click', async () => { await refreshDeps(); await prepareBackend(); });
    $('#downloadDepsBtn').addEventListener('click', downloadDeps);
    $('#gptLoginBtn').addEventListener('click', gptLogin);
    $('#gptRefreshBtn').addEventListener('click', refreshGptStatus);
    $('#imageProvider').addEventListener('change', () => { $('#imageProvider').dataset.touched = '1'; applyProvider(); });
    $('#imageUrl').addEventListener('change', syncImageProvider);
    $('#testImageBtn').addEventListener('click', testImage);
    $('#chooseRootBtn').addEventListener('click', chooseRoot);
    $('#resetRootBtn').addEventListener('click', resetRoot);

    if (boot.projectsRootError) setLine($('#rootMessage'), boot.projectsRootError, 'error');
    if (config.authDetail) $('#gptAuthDetail').textContent = config.authDetail;
    updateRootDisplay();
    setGptMode(draft.gptMode);
    showStep('env');
    await refreshDeps();
    await prepareBackend();
    showStep('env');
  }

  if (document.readyState === 'loading') document.addEventListener('DOMContentLoaded', init);
  else init();
})();
