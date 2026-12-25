const state = {
  plugins: [],
  globalDir: '',
  projectRoot: '',
  git: { available: true, version: '' },
  proxy: {},
  busy: false,
  openMenuId: null,
  pendingUninstall: null,
  pendingConvert: null,
  bannerTimer: null,
};

const el = {
  form: document.getElementById('install-form'),
  repoInput: document.getElementById('repo-input'),
  installBtn: document.getElementById('install-btn'),
  optionsToggle: document.getElementById('options-toggle'),
  optionsDrawer: document.getElementById('install-options'),
  scopeSelect: document.getElementById('scope-select'),
  refInput: document.getElementById('ref-input'),
  projectRootRow: document.getElementById('project-root-row'),
  projectRootInput: document.getElementById('project-root-input'),
  saveProjectBtn: document.getElementById('save-project-btn'),
  autoDepsCheckbox: document.getElementById('auto-deps-checkbox'),
  autoCheckCheckbox: document.getElementById('auto-check-checkbox'),
  autoIntervalSelect: document.getElementById('auto-interval-select'),
  autoUpdateCheckbox: document.getElementById('auto-update-checkbox'),
  checkAllBtn: document.getElementById('check-all-btn'),
  banner: document.getElementById('status-banner'),
  summaryText: document.getElementById('summary-text'),
  gitBadge: document.getElementById('git-badge'),
  topbarToggle: document.getElementById('topbar-toggle'),
  pluginList: document.getElementById('plugin-list'),
  confirmModal: document.getElementById('confirm-modal'),
  confirmTitle: document.getElementById('confirm-title'),
  confirmMessage: document.getElementById('confirm-message'),
  unmanagedConfirmRow: document.getElementById('unmanaged-confirm-row'),
  unmanagedConfirmCheck: document.getElementById('unmanaged-confirm-check'),
  confirmCancelBtn: document.getElementById('confirm-cancel-btn'),
  confirmOkBtn: document.getElementById('confirm-ok-btn'),
  convertModal: document.getElementById('convert-modal'),
  convertForm: document.getElementById('convert-form'),
  convertMessage: document.getElementById('convert-message'),
  convertRepoInput: document.getElementById('convert-repo-input'),
  convertRefInput: document.getElementById('convert-ref-input'),
  convertDepsCheckbox: document.getElementById('convert-deps-checkbox'),
  convertCancelBtn: document.getElementById('convert-cancel-btn'),
  convertOkBtn: document.getElementById('convert-ok-btn'),
};

function escapeHtml(text) {
  return String(text ?? '')
    .replace(/&/g, '&amp;')
    .replace(/</g, '&lt;')
    .replace(/>/g, '&gt;')
    .replace(/"/g, '&quot;');
}

function showBanner(message, type = 'info', autoHideMs = 0) {
  if (state.bannerTimer) {
    clearTimeout(state.bannerTimer);
    state.bannerTimer = null;
  }
  el.banner.className = `status-banner ${type}`;
  el.banner.innerHTML = `<span>${escapeHtml(message)}</span><button class="status-close" type="button" aria-label="关闭">×</button>`;
  el.banner.querySelector('.status-close').addEventListener('click', () => {
    el.banner.hidden = true;
  });
  el.banner.hidden = false;
  if (autoHideMs > 0) {
    state.bannerTimer = setTimeout(() => {
      el.banner.hidden = true;
    }, autoHideMs);
  }
}

async function sidecarFetch(path, init) {
  if (typeof window !== 'undefined' && typeof window.sidecar?.fetch === 'function') {
    return window.sidecar.fetch(path, init);
  }
  return window.fetch(path, init);
}

async function api(path, method = 'GET', body) {
  const controller = typeof AbortController === 'function' ? new AbortController() : null;
  const timer = controller ? setTimeout(() => controller.abort(), 65_000) : null;
  try {
    const res = await sidecarFetch(path, {
      method,
      headers: method === 'POST' ? { 'Content-Type': 'application/json' } : undefined,
      body: method === 'POST' ? JSON.stringify(body || {}) : undefined,
      ...(controller ? { signal: controller.signal } : {}),
    });
    const text = typeof res.text === 'function' ? await res.text() : '';
    let data;
    try {
      data = text ? JSON.parse(text) : {};
    } catch {
      data = { ok: false, error: `HTTP ${res.status}` };
    }
    if (!res.ok || data.ok === false) {
      const err = new Error(data.error || `请求失败 (${res.status})`);
      err.code = data.code;
      throw err;
    }
    return data;
  } catch (err) {
    if (err?.name === 'AbortError') {
      throw new Error('请求超时，请稍后重试。');
    }
    throw err;
  } finally {
    if (timer) clearTimeout(timer);
  }
}

function setBusy(busy) {
  state.busy = busy;
  el.installBtn.disabled = busy;
  el.checkAllBtn.disabled = busy;
  const svg = el.checkAllBtn.querySelector('svg');
  if (svg) svg.classList.toggle('spin', busy);
  renderPlugins();
}

function sourceLabel(sourceType) {
  if (sourceType === 'managed') return { text: 'AgyPull', cls: 'success' };
  if (sourceType === 'git-manual') return { text: 'Git 手动', cls: '' };
  return { text: '本地/未托管', cls: 'warn' };
}

function renderPlugins() {
  const plugins = state.plugins;
  const updateCount = plugins.filter((p) => p.updateAvailable).length;
  el.summaryText.textContent = updateCount
    ? `${plugins.length} 个插件 · ${updateCount} 个可更新`
    : `${plugins.length} 个插件`;

  if (!state.git.available) {
    el.gitBadge.textContent = '未检测到 Git';
    el.gitBadge.className = 'meta-pill danger';
    el.gitBadge.hidden = false;
  } else {
    el.gitBadge.hidden = true;
  }

  if (!plugins.length) {
    el.pluginList.innerHTML = `<div class="empty-state">未发现已安装插件，可在上方输入 GitHub 仓库地址安装。</div>`;
    return;
  }

  el.pluginList.innerHTML = plugins
    .map((p, idx) => {
      const src = sourceLabel(p.sourceType);
      const scopeText = p.scope === 'global' ? '全局' : '项目';
      const versionPart = p.shortSha
        ? `${p.version ? `v${p.version} · ` : ''}${p.shortSha}`
        : p.version
          ? `v${p.version}`
          : '';
      const menuOpen = state.openMenuId === p.id;
      const openUp = plugins.length >= 2 && idx >= plugins.length - 1;
      const canCheck = Boolean(p.repoUrl);
      const canUninstall = !p.isSelf;
      const busyDis = state.busy ? 'disabled' : '';

      return `
        <article class="plugin-card ${p.updateAvailable ? 'has-update' : ''}" data-id="${escapeHtml(p.id)}">
          <div class="card-top">
            <div class="card-title-group">
              <span class="plugin-name" title="${escapeHtml(p.displayName)}">${escapeHtml(p.displayName)}</span>
              ${p.updateAvailable ? `<span class="meta-pill update">可更新</span>` : ''}
              ${p.pendingRestart ? `<span class="meta-pill warn">待重启</span>` : ''}
              ${!p.valid ? `<span class="meta-pill danger" title="${escapeHtml(p.invalidReason)}">清单异常</span>` : ''}
            </div>
            <div class="card-actions">
              ${
                p.updateAvailable && canCheck
                  ? `<button class="btn btn-primary btn-xs" type="button" data-action="update" data-id="${escapeHtml(p.id)}" ${busyDis}>更新</button>`
                  : ''
              }
              <div class="menu-wrap">
                <button
                  class="btn btn-icon-xs"
                  type="button"
                  data-action="menu"
                  data-id="${escapeHtml(p.id)}"
                  title="更多操作"
                  aria-label="更多操作"
                >⋯</button>
                ${
                  menuOpen
                    ? `
                    <div class="dropdown-menu${openUp ? ' open-up' : ''}">
                      ${
                        canCheck
                          ? `<button class="dropdown-item" type="button" data-action="check" data-id="${escapeHtml(p.id)}" ${busyDis}>检查更新</button>`
                          : `<button class="dropdown-item" type="button" data-action="convert" data-id="${escapeHtml(p.id)}" ${canUninstall && !state.busy ? '' : 'disabled'}>转为 GitHub 版</button>`
                      }
                      <button class="dropdown-item" type="button" data-action="open-dir" data-id="${escapeHtml(p.id)}">打开目录</button>
                      ${
                        p.repoWebUrl
                          ? `<button class="dropdown-item" type="button" data-action="copy-url" data-url="${escapeHtml(p.repoWebUrl)}">复制仓库链接</button>`
                          : ''
                      }
                      <button
                        class="dropdown-item danger"
                        type="button"
                        data-action="uninstall"
                        data-id="${escapeHtml(p.id)}"
                        ${canUninstall && !state.busy ? '' : 'disabled'}
                      >卸载</button>
                    </div>
                  `
                    : ''
                }
              </div>
            </div>
          </div>
          <div class="card-meta">
            <span class="meta-pill">${scopeText}</span>
            <span class="meta-pill ${src.cls}">${src.text}</span>
            ${versionPart ? `<span class="mono">${escapeHtml(versionPart)}</span>` : ''}
            ${
              p.repoSlug
                ? `<a class="repo-link" href="${escapeHtml(p.repoWebUrl)}" target="_blank" rel="noopener noreferrer">${escapeHtml(p.repoSlug)}</a>`
                : `<span class="mono">${escapeHtml(p.dirName)}</span>`
            }
          </div>
        </article>
      `;
    })
    .join('');
}

async function loadState() {
  try {
    const data = await api('/api/state', 'GET');
    state.plugins = data.plugins || [];
    state.globalDir = data.globalDir || '';
    state.projectRoot = data.projectRoot || '';
    state.git = data.git || { available: true };
    state.proxy = data.proxy || {};
    if (el.topbarToggle) {
      el.topbarToggle.checked = Boolean(data.showTopbar);
    }
    if (el.autoCheckCheckbox) {
      el.autoCheckCheckbox.checked = Boolean(data.autoCheckUpdates);
    }
    if (el.autoUpdateCheckbox) {
      el.autoUpdateCheckbox.checked = Boolean(data.autoUpdate);
    }
    if (el.autoIntervalSelect && data.autoCheckIntervalMin) {
      const val = String(data.autoCheckIntervalMin);
      if (!Array.from(el.autoIntervalSelect.options).some((opt) => opt.value === val)) {
        const opt = document.createElement('option');
        opt.value = val;
        opt.textContent = `每 ${val} 分钟`;
        el.autoIntervalSelect.appendChild(opt);
      }
      el.autoIntervalSelect.value = val;
    }
    if (el.projectRootInput && !el.projectRootInput.value) {
      el.projectRootInput.value = state.projectRoot;
    }
    renderPlugins();
    if (!state.git.available) {
      showBanner('未检测到 Git，请先安装 Git 并加入 PATH。', 'error');
    }
  } catch (err) {
    el.summaryText.textContent = '加载失败';
    showBanner(err.message || '扫描插件失败。', 'error');
  }
}

async function handleInstall(event) {
  event.preventDefault();
  const repoUrl = el.repoInput.value.trim();
  if (!repoUrl) {
    el.repoInput.focus();
    return;
  }
  const scope = el.scopeSelect.value;
  if (scope === 'project' && !state.projectRoot) {
    el.optionsDrawer.hidden = false;
    el.projectRootRow.hidden = false;
    el.optionsToggle.setAttribute('aria-expanded', 'true');
    el.projectRootInput.focus();
    showBanner('请先设置当前项目根目录并点击「应用」。', 'warning');
    return;
  }

  setBusy(true);
  showBanner(`正在拉取并校验 ${repoUrl}...`, 'info');
  try {
    const res = await api('/api/install', 'POST', {
      repoUrl,
      ref: el.refInput.value.trim(),
      scope,
      autoInstallDeps: el.autoDepsCheckbox.checked,
    });
    el.repoInput.value = '';
    el.refInput.value = '';
    const extra = res.depsWarning ? `（${res.depsWarning}）` : '';
    showBanner(
      `已安装 ${res.name}${res.shortSha ? ` (${res.shortSha})` : ''}${extra}`,
      res.depsWarning ? 'warning' : 'success',
      res.depsWarning ? 0 : 4500
    );
    await loadState();
  } catch (err) {
    showBanner(err.message, 'error');
  } finally {
    setBusy(false);
  }
}

async function handleCheckAll() {
  setBusy(true);
  showBanner('正在检查更新...', 'info');
  try {
    const res = await api('/api/check-all-updates', 'POST');
    await loadState();
    const errs = (res.results || []).filter((r) => !r.ok);
    if (errs.length) {
      showBanner(
        `已检查 ${res.checkedCount} 个仓库，${res.updatesCount} 个可更新，${errs.length} 个失败：${errs[0].error}`,
        'warning'
      );
    } else if (res.updatesCount > 0) {
      showBanner(`发现 ${res.updatesCount} 个插件有新版本。`, 'info', 4000);
    } else {
      showBanner(`已检查 ${res.checkedCount} 个仓库，全部为最新。`, 'success', 3500);
    }
  } catch (err) {
    showBanner(err.message, 'error');
  } finally {
    setBusy(false);
  }
}

async function handleCheckSingle(pluginId) {
  setBusy(true);
  showBanner('正在检查更新...', 'info');
  try {
    const res = await api('/api/check-update', 'POST', { pluginId });
    await loadState();
    showBanner(res.message, res.updateAvailable ? 'info' : 'success', 4000);
  } catch (err) {
    showBanner(err.message, 'error');
  } finally {
    setBusy(false);
  }
}

async function handleUpdate(pluginId) {
  const plugin = state.plugins.find((p) => p.id === pluginId);
  setBusy(true);
  showBanner(`正在更新 ${plugin?.displayName || '插件'}...`, 'info');
  try {
    const res = await api('/api/update', 'POST', {
      pluginId,
      autoInstallDeps: true,
    });
    await loadState();
    showBanner(res.message, res.pendingRestart ? 'warning' : 'success', res.pendingRestart ? 0 : 4500);
  } catch (err) {
    showBanner(err.message, 'error');
  } finally {
    setBusy(false);
  }
}

function openConvertModal(pluginId) {
  const plugin = state.plugins.find((p) => p.id === pluginId);
  if (!plugin) return;
  state.pendingConvert = plugin;
  el.convertMessage.textContent = `将「${plugin.displayName}」替换为 GitHub 仓库版。会自动备份原目录并保留 .env / *.local.* 配置。`;
  el.convertRepoInput.value = '';
  el.convertRefInput.value = '';
  el.convertDepsCheckbox.checked = false;
  el.convertModal.hidden = false;
  setTimeout(() => el.convertRepoInput.focus(), 0);
}

function closeConvertModal() {
  state.pendingConvert = null;
  el.convertModal.hidden = true;
}

async function handleConvertSubmit(event) {
  event.preventDefault();
  const plugin = state.pendingConvert;
  if (!plugin) return;
  const repoUrl = el.convertRepoInput.value.trim();
  if (!repoUrl) {
    el.convertRepoInput.focus();
    return;
  }

  closeConvertModal();
  setBusy(true);
  showBanner(`正在将「${plugin.displayName}」转为 ${repoUrl}...`, 'info');
  try {
    const res = await api('/api/convert', 'POST', {
      pluginId: plugin.id,
      repoUrl,
      ref: el.convertRefInput.value.trim(),
      autoInstallDeps: el.convertDepsCheckbox.checked,
    });
    await loadState();
    const extra = res.depsWarning ? `（${res.depsWarning}）` : '';
    showBanner(
      `${res.message}${extra}`,
      res.pendingRestart || res.depsWarning ? 'warning' : 'success',
      res.pendingRestart || res.depsWarning ? 0 : 4500
    );
  } catch (err) {
    showBanner(err.message, 'error');
  } finally {
    setBusy(false);
  }
}

function openUninstallModal(pluginId) {
  const plugin = state.plugins.find((p) => p.id === pluginId);
  if (!plugin) return;
  state.pendingUninstall = plugin;
  const isUnmanaged = plugin.sourceType === 'unmanaged';
  el.confirmTitle.textContent = isUnmanaged ? '卸载未托管插件' : '确认卸载';
  el.confirmMessage.textContent = isUnmanaged
    ? `「${plugin.displayName}」为本地/未托管目录，删除后无法从 GitHub 自动恢复。目录：${plugin.path}`
    : `确定要卸载「${plugin.displayName}」吗？目录将被移除：${plugin.path}`;
  el.unmanagedConfirmRow.hidden = !isUnmanaged;
  el.unmanagedConfirmCheck.checked = false;
  el.confirmOkBtn.disabled = isUnmanaged;
  el.confirmModal.hidden = false;
}

function closeUninstallModal() {
  state.pendingUninstall = null;
  el.confirmModal.hidden = true;
}

async function confirmUninstall() {
  const plugin = state.pendingUninstall;
  if (!plugin) return;
  const isUnmanaged = plugin.sourceType === 'unmanaged';
  if (isUnmanaged && !el.unmanagedConfirmCheck.checked) return;

  closeUninstallModal();
  setBusy(true);
  try {
    const res = await api('/api/uninstall', 'POST', {
      pluginId: plugin.id,
      confirmUnmanaged: isUnmanaged,
    });
    await loadState();
    showBanner(res.message, 'success', 3500);
  } catch (err) {
    showBanner(err.message, 'error');
  } finally {
    setBusy(false);
  }
}

// Event wiring
window.addEventListener('error', (event) => {
  showBanner(`界面异常：${event.message || '未知错误'}`, 'error');
});
window.addEventListener('unhandledrejection', (event) => {
  const msg = event.reason?.message || String(event.reason || '未知错误');
  showBanner(`请求异常：${msg}`, 'error');
});

el.form.addEventListener('submit', handleInstall);
el.checkAllBtn.addEventListener('click', handleCheckAll);

if (el.topbarToggle) {
  el.topbarToggle.addEventListener('change', async () => {
    const enabled = el.topbarToggle.checked;
    el.topbarToggle.disabled = true;
    try {
      const res = await api('/api/topbar', 'POST', { enabled });
      if (enabled && res.warning) {
        showBanner(res.warning, 'warning');
      } else {
        showBanner(enabled ? '已在顶栏显示 AgyPull。' : '已关闭顶栏显示。', 'success', 2500);
      }
    } catch (err) {
      el.topbarToggle.checked = !enabled;
      showBanner(err.message, 'error');
    } finally {
      el.topbarToggle.disabled = false;
    }
  });
}

async function saveAutoUpdateSettings(payload) {
  try {
    const res = await api('/api/auto-update-settings', 'POST', payload);
    if (el.autoCheckCheckbox) el.autoCheckCheckbox.checked = Boolean(res.autoCheckUpdates);
    if (el.autoUpdateCheckbox) el.autoUpdateCheckbox.checked = Boolean(res.autoUpdate);
    showBanner('已保存自动更新设置。', 'success', 2000);
  } catch (err) {
    showBanner(err.message, 'error');
  }
}

el.autoCheckCheckbox?.addEventListener('change', () => {
  void saveAutoUpdateSettings({ autoCheckUpdates: Boolean(el.autoCheckCheckbox.checked) });
});
el.autoUpdateCheckbox?.addEventListener('change', () => {
  void saveAutoUpdateSettings({ autoUpdate: Boolean(el.autoUpdateCheckbox.checked) });
});
el.autoIntervalSelect?.addEventListener('change', () => {
  void saveAutoUpdateSettings({ autoCheckIntervalMin: Number(el.autoIntervalSelect.value || 60) });
});

el.optionsToggle.addEventListener('click', () => {
  const next = el.optionsDrawer.hidden;
  el.optionsDrawer.hidden = !next;
  el.optionsToggle.setAttribute('aria-expanded', String(next));
});

el.scopeSelect.addEventListener('change', () => {
  el.projectRootRow.hidden = el.scopeSelect.value !== 'project';
});

el.saveProjectBtn.addEventListener('click', async () => {
  try {
    const res = await api('/api/project-root', 'POST', {
      projectRoot: el.projectRootInput.value.trim(),
    });
    state.projectRoot = res.projectRoot || '';
    state.plugins = res.plugins || [];
    renderPlugins();
    showBanner(state.projectRoot ? `已切换项目目录：${state.projectRoot}` : '已清除项目目录', 'success', 3000);
  } catch (err) {
    showBanner(err.message, 'error');
  }
});

el.pluginList.addEventListener('click', async (event) => {
  const btn = event.target.closest('[data-action]');
  if (!btn) return;
  const action = btn.dataset.action;
  const id = btn.dataset.id;

  if (action === 'menu') {
    event.stopPropagation();
    state.openMenuId = state.openMenuId === id ? null : id;
    renderPlugins();
    return;
  }

  state.openMenuId = null;
  renderPlugins();

  if (action === 'update') {
    await handleUpdate(id);
  } else if (action === 'check') {
    await handleCheckSingle(id);
  } else if (action === 'open-dir') {
    try {
      await api('/api/open-dir', 'POST', { pluginId: id });
    } catch (err) {
      showBanner(err.message, 'error');
    }
  } else if (action === 'copy-url') {
    const url = btn.dataset.url;
    try {
      await navigator.clipboard.writeText(url);
      showBanner('已复制仓库链接。', 'success', 2500);
    } catch {
      showBanner(`仓库链接：${url}`, 'info', 4000);
    }
  } else if (action === 'convert') {
    openConvertModal(id);
  } else if (action === 'uninstall') {
    openUninstallModal(id);
  }
});

document.addEventListener('click', (event) => {
  if (state.openMenuId && !event.target.closest('.menu-wrap')) {
    state.openMenuId = null;
    renderPlugins();
  }
});

el.unmanagedConfirmCheck.addEventListener('change', () => {
  el.confirmOkBtn.disabled = !el.unmanagedConfirmCheck.checked;
});
el.confirmCancelBtn.addEventListener('click', closeUninstallModal);
el.confirmOkBtn.addEventListener('click', confirmUninstall);
el.confirmModal.addEventListener('click', (event) => {
  if (event.target === el.confirmModal) closeUninstallModal();
});
el.convertForm.addEventListener('submit', handleConvertSubmit);
el.convertCancelBtn.addEventListener('click', closeConvertModal);
el.convertModal.addEventListener('click', (event) => {
  if (event.target === el.convertModal) closeConvertModal();
});

document.addEventListener('keydown', (event) => {
  if (event.key !== 'Escape') return;
  if (!el.confirmModal.hidden) {
    closeUninstallModal();
  } else if (!el.convertModal.hidden) {
    closeConvertModal();
  } else if (state.openMenuId) {
    state.openMenuId = null;
    renderPlugins();
  }
});

let lastSilentRefreshAt = 0;
function refreshOnResume() {
  if (state.busy || document.hidden) return;
  const now = Date.now();
  if (now - lastSilentRefreshAt < 3000) return;
  lastSilentRefreshAt = now;
  void loadState();
}

document.addEventListener('visibilitychange', refreshOnResume);
window.addEventListener('focus', refreshOnResume);

loadState();
