import { spawn } from 'node:child_process';
import {
  chmodSync,
  cpSync,
  existsSync,
  mkdtempSync,
  readdirSync,
  renameSync,
  rmSync,
  statSync,
} from 'node:fs';
import { tmpdir } from 'node:os';
import { dirname, join, resolve } from 'node:path';
import {
  cloneRepository,
  getLocalGitInfo,
  getRemoteHead,
  GitError,
  parseGitHubInput,
} from './github.mjs';
import {
  ensureDir,
  getBackupsDir,
  getGlobalPluginsDir,
  getProjectPluginsDir,
  getStagingDir,
  isDirectChildOf,
  isValidDirName,
  makePluginKey,
  readState,
  sanitizeDirName,
  writeState,
} from './paths.mjs';
import { detectPackageDependencies, scanAllPlugins, validatePluginDir } from './scanner.mjs';

const LOCK_ERROR_CODES = new Set(['EBUSY', 'EPERM', 'EACCES', 'ENOTEMPTY']);

const LOCAL_CONFIG_PATTERNS = [
  /^\.env$/i,
  /^\.env\.local$/i,
  /^\.env\..+\.local$/i,
  /^config\.local\..+$/i,
  /^settings\.local\..+$/i,
  /\.local\.json$/i,
  /\.local\.ya?ml$/i,
  /\.local\.toml$/i,
];

function isLocalConfigFile(filename) {
  return LOCAL_CONFIG_PATTERNS.some((re) => re.test(filename));
}

function collectLocalConfigFiles(dir, relBase = '', out = []) {
  if (!existsSync(dir)) return out;
  let entries;
  try {
    entries = readdirSync(dir, { withFileTypes: true });
  } catch {
    return out;
  }
  for (const entry of entries) {
    if (entry.name === '.git' || entry.name === 'node_modules') continue;
    const rel = relBase ? join(relBase, entry.name) : entry.name;
    const full = join(dir, entry.name);
    if (entry.isDirectory()) {
      collectLocalConfigFiles(full, rel, out);
    } else if (entry.isFile() && isLocalConfigFile(entry.name)) {
      out.push(rel);
    }
  }
  return out;
}

function restoreLocalConfigFiles(backupDir, targetDir) {
  const relFiles = collectLocalConfigFiles(backupDir);
  const restored = [];
  for (const rel of relFiles) {
    const src = join(backupDir, rel);
    const dst = join(targetDir, rel);
    try {
      ensureDir(dirname(dst));
      cpSync(src, dst, { force: true });
      restored.push(rel);
    } catch {
      // best effort
    }
  }
  return restored;
}

function isLockError(err) {
  return Boolean(err && LOCK_ERROR_CODES.has(err.code));
}

/**
 * Safely locate npm-cli.js so we can invoke it via `process.execPath` with `shell: false`.
 */
function findNpmCliJs() {
  if (process.env.npm_execpath && existsSync(process.env.npm_execpath)) {
    return process.env.npm_execpath;
  }
  const nodeDir = dirname(process.execPath);
  const candidates = [
    join(nodeDir, 'node_modules', 'npm', 'bin', 'npm-cli.js'),
    join(nodeDir, '..', 'lib', 'node_modules', 'npm', 'bin', 'npm-cli.js'),
  ];
  for (const c of candidates) {
    if (existsSync(c)) return c;
  }
  return '';
}

export function runNpmInstall(pluginDir, { timeoutMs = 120_000 } = {}) {
  const npmCli = findNpmCliJs();
  if (!npmCli) {
    return Promise.reject(new Error('未找到 npm-cli.js，请手动进入插件目录执行 npm install。'));
  }

  return new Promise((resolvePromise, rejectPromise) => {
    let stderr = '';
    let timedOut = false;
    const child = spawn(
      process.execPath,
      [npmCli, 'install', '--omit=dev', '--no-audit', '--no-fund'],
      {
        cwd: pluginDir,
        env: { ...process.env },
        shell: false,
        windowsHide: true,
      }
    );

    const timer = setTimeout(() => {
      timedOut = true;
      try {
        child.kill('SIGTERM');
      } catch {
        // ignore
      }
    }, timeoutMs);
    timer.unref?.();

    child.stderr?.on('data', (chunk) => {
      stderr += chunk.toString('utf8');
    });

    child.on('error', (err) => {
      clearTimeout(timer);
      rejectPromise(new Error(`依赖安装失败：${err.message}`));
    });

    child.on('close', (code) => {
      clearTimeout(timer);
      if (timedOut) {
        rejectPromise(new Error('依赖安装超时。'));
      } else if (code !== 0) {
        rejectPromise(new Error(`npm install 失败（退出码 ${code}）：${stderr.trim().slice(0, 300)}`));
      } else {
        resolvePromise({ ok: true });
      }
    });
  });
}

function getScopeBaseDir(scope, { globalDir, projectRoot }) {
  if (scope === 'project') {
    if (!projectRoot || !String(projectRoot).trim()) {
      throw new GitError('NO_PROJECT_ROOT', '请先设置当前项目目录，再安装到「项目」。');
    }
    const dir = getProjectPluginsDir(projectRoot);
    if (!existsSync(resolve(projectRoot))) {
      throw new GitError('NO_PROJECT_ROOT', `项目目录不存在：${projectRoot}`);
    }
    return ensureDir(dir);
  }
  return ensureDir(getGlobalPluginsDir(globalDir));
}

function createTempWorkDir(prefix = 'agypull-') {
  return mkdtempSync(join(tmpdir(), prefix));
}

function clearReadOnlyRecursive(targetPath) {
  let entries;
  try {
    chmodSync(targetPath, 0o777);
  } catch {
    // ignore
  }
  try {
    entries = readdirSync(targetPath, { withFileTypes: true });
  } catch {
    return;
  }
  for (const entry of entries) {
    const full = join(targetPath, entry.name);
    if (entry.isDirectory()) {
      clearReadOnlyRecursive(full);
    } else {
      try {
        chmodSync(full, 0o666);
      } catch {
        // ignore
      }
    }
  }
}

function removeDirSafe(dirPath, { ignoreErrors = false } = {}) {
  if (!dirPath || !existsSync(dirPath)) return;
  try {
    clearReadOnlyRecursive(dirPath);
    rmSync(dirPath, { recursive: true, force: true, maxRetries: 6, retryDelay: 150 });
  } catch (err) {
    if (!ignoreErrors) throw err;
  }
}

function moveDir(src, dst) {
  renameSync(src, dst);
}

/**
 * Safely move a freshly created temp/staging directory (never a live plugin directory)
 * to a destination, supporting cross-drive fallback via copy + cleanup.
 */
function moveDirSafeOrCopy(src, dst) {
  try {
    renameSync(src, dst);
  } catch (err) {
    if (err?.code === 'EXDEV') {
      cpSync(src, dst, { recursive: true, preserveTimestamps: true });
      removeDirSafe(src, { ignoreErrors: true });
      return;
    }
    throw err;
  }
}

function restoreFromBackupIfInvalid(backupDir, targetDir) {
  if (!backupDir || !existsSync(backupDir)) return;
  if (!existsSync(targetDir) || !validatePluginDir(targetDir).valid) {
    try {
      copyDirInPlace(backupDir, targetDir);
    } catch {
      // leave backupDir intact for manual recovery
    }
  }
}

/**
 * Overwrite `targetDir` in-place from `sourceDir` when Windows prevents renaming `targetDir`
 * because a running Node MCP server holds the directory handle.
 * Returns `{ ok: true, updatedCount, skippedFiles }`.
 */
function copyDirInPlace(sourceDir, targetDir) {
  clearReadOnlyRecursive(targetDir);
  let updatedCount = 0;
  const skippedFiles = [];

  const walk = (src, dst, rel = '') => {
    ensureDir(dst);
    let entries;
    try {
      entries = readdirSync(src, { withFileTypes: true });
    } catch (err) {
      skippedFiles.push(rel || src);
      return;
    }
    for (const entry of entries) {
      const sFull = join(src, entry.name);
      const dFull = join(dst, entry.name);
      const nextRel = rel ? join(rel, entry.name) : entry.name;
      if (entry.isDirectory()) {
        walk(sFull, dFull, nextRel);
      } else {
        try {
          if (existsSync(dFull)) {
            try {
              chmodSync(dFull, 0o666);
            } catch {
              // ignore
            }
          }
          cpSync(sFull, dFull, { force: true, preserveTimestamps: true });
          updatedCount++;
        } catch (err) {
          skippedFiles.push(nextRel);
        }
      }
    }
  };

  walk(sourceDir, targetDir);
  if (updatedCount === 0 && skippedFiles.length > 0) {
    throw new GitError('LOCKED', `目标目录完全被占用，无法写入：${skippedFiles[0]}`);
  }
  return { ok: true, updatedCount, skippedFiles };
}

export async function installFromGitHub({
  repoUrl,
  ref = '',
  scope = 'global',
  autoInstallDeps = false,
  globalDir,
  projectRoot,
  dataDir,
  cloneFn = cloneRepository,
  npmInstallFn = runNpmInstall,
}) {
  const parsed = parseGitHubInput(repoUrl, ref);
  const baseDir = getScopeBaseDir(scope === 'project' ? 'project' : 'global', {
    globalDir,
    projectRoot,
  });

  const tempRoot = createTempWorkDir('agypull-install-');
  const tempCloneDir = join(tempRoot, 'repo');

  try {
    await cloneFn(parsed.url, tempCloneDir, { ref: parsed.ref });

    const validation = validatePluginDir(tempCloneDir);
    if (!validation.valid) {
      throw new GitError('INVALID_PLUGIN', `目标仓库不是合法的 Antigravity 插件：${validation.reason}`);
    }

    const dirName = sanitizeDirName(validation.manifest.name || parsed.repo, parsed.repo);
    if (!isValidDirName(dirName)) {
      throw new GitError('INVALID_PATH', `插件目录名不合法：${dirName}`);
    }

    const targetDir = join(baseDir, dirName);
    if (!isDirectChildOf(baseDir, targetDir)) {
      throw new GitError('INVALID_PATH', '目标路径超出插件目录范围。');
    }

    if (existsSync(targetDir)) {
      throw new GitError(
        'ALREADY_EXISTS',
        `插件目录已存在：${dirName}。如需更新，请在列表中点击「更新」。`
      );
    }

    let depsInstalled = false;
    let depsWarning = '';
    if (validation.hasDependencies) {
      if (autoInstallDeps) {
        await npmInstallFn(tempCloneDir);
        depsInstalled = true;
      } else {
        depsWarning = `检测到 package.json 含 ${validation.dependencyCount} 个依赖，请确认是否需要安装依赖。`;
      }
    }

    moveDirSafeOrCopy(tempCloneDir, targetDir);

    const gitInfo = await getLocalGitInfo(targetDir);
    const now = new Date().toISOString();
    const state = readState(dataDir);
    const key = makePluginKey(scope === 'project' ? 'project' : 'global', targetDir);
    state.plugins[key] = {
      managedByAgyPull: true,
      repoSlug: parsed.slug,
      repoUrl: parsed.url,
      repoWebUrl: parsed.webUrl,
      ref: parsed.ref || gitInfo.branch || '',
      commitSha: gitInfo.commitSha || '',
      latestCommitSha: gitInfo.commitSha || '',
      installedAt: now,
      updatedAt: now,
      lastCheckedAt: now,
    };
    writeState(state, dataDir);

    return {
      ok: true,
      dirName,
      path: targetDir,
      scope: scope === 'project' ? 'project' : 'global',
      name: validation.manifest.displayName || validation.manifest.name || dirName,
      repoSlug: parsed.slug,
      shortSha: gitInfo.shortSha || '',
      hasDependencies: validation.hasDependencies,
      dependencyCount: validation.dependencyCount,
      depsInstalled,
      depsWarning,
    };
  } finally {
    removeDirSafe(tempRoot, { ignoreErrors: true });
  }
}

export async function checkPluginUpdate({
  pluginId,
  globalDir,
  projectRoot,
  dataDir,
  remoteHeadFn = getRemoteHead,
}) {
  const scan = await scanAllPlugins({ globalDir, projectRoot, dataDir });
  const plugin = scan.plugins.find((p) => p.id === pluginId);
  if (!plugin) {
    throw new GitError('NOT_FOUND', '未找到目标插件。');
  }
  if (!plugin.repoUrl) {
    return {
      ok: true,
      pluginId: plugin.id,
      status: 'unmanaged',
      updateAvailable: false,
      message: '本地/未托管插件，无关联 GitHub 仓库。',
    };
  }

  const remote = await remoteHeadFn(plugin.repoUrl, plugin.branch || '');
  const now = new Date().toISOString();
  const state = readState(dataDir);
  const existing = state.plugins[plugin.id] || {
    managedByAgyPull: plugin.sourceType === 'managed',
    repoSlug: plugin.repoSlug,
    repoUrl: plugin.repoUrl,
    repoWebUrl: plugin.repoWebUrl,
    ref: plugin.branch || '',
    commitSha: plugin.commitSha || '',
  };
  state.plugins[plugin.id] = {
    ...existing,
    latestCommitSha: remote.commitSha,
    lastCheckedAt: now,
  };
  writeState(state, dataDir);

  const updateAvailable = Boolean(plugin.commitSha && remote.commitSha !== plugin.commitSha);
  return {
    ok: true,
    pluginId: plugin.id,
    status: updateAvailable ? 'update-available' : 'up-to-date',
    updateAvailable,
    currentShortSha: plugin.shortSha,
    latestCommitSha: remote.commitSha,
    latestShortSha: remote.shortSha,
    message: updateAvailable
      ? `发现新版本 ${remote.shortSha}`
      : `已是最新 (${plugin.shortSha || remote.shortSha})`,
  };
}

export async function checkAllUpdates({
  globalDir,
  projectRoot,
  dataDir,
  remoteHeadFn = getRemoteHead,
}) {
  const scan = await scanAllPlugins({ globalDir, projectRoot, dataDir });
  const targets = scan.plugins.filter((p) => Boolean(p.repoUrl));
  const results = [];
  let updatesCount = 0;

  for (const plugin of targets) {
    try {
      const res = await checkPluginUpdate({
        pluginId: plugin.id,
        globalDir,
        projectRoot,
        dataDir,
        remoteHeadFn,
      });
      if (res.updateAvailable) updatesCount++;
      results.push(res);
    } catch (err) {
      results.push({
        ok: false,
        pluginId: plugin.id,
        status: 'error',
        error: err.message,
        code: err.code || 'ERROR',
      });
    }
  }

  return {
    ok: true,
    checkedCount: targets.length,
    updatesCount,
    results,
  };
}

export async function updatePlugin({
  pluginId,
  autoInstallDeps = true,
  globalDir,
  projectRoot,
  dataDir,
  cloneFn = cloneRepository,
  npmInstallFn = runNpmInstall,
}) {
  const scan = await scanAllPlugins({ globalDir, projectRoot, dataDir });
  const plugin = scan.plugins.find((p) => p.id === pluginId);
  if (!plugin) {
    throw new GitError('NOT_FOUND', '未找到目标插件。');
  }
  if (!plugin.repoUrl) {
    throw new GitError('UNMANAGED', '本地/未托管插件无法自动更新。');
  }

  const baseDir = dirname(plugin.path);
  if (!isDirectChildOf(baseDir, plugin.path)) {
    throw new GitError('INVALID_PATH', '插件路径校验失败。');
  }

  const tempRoot = createTempWorkDir('agypull-update-');
  const tempNewDir = join(tempRoot, 'next');
  const backupsDir = getBackupsDir(dataDir);
  const stamp = new Date().toISOString().replace(/[:.]/g, '-');
  const backupDir = join(backupsDir, `${sanitizeDirName(plugin.dirName)}-${stamp}`);

  let backupCreated = false;
  let movedOldToBackup = false;

  try {
    // 1. Clone latest revision into temp dir
    await cloneFn(plugin.repoUrl, tempNewDir, { ref: plugin.branch || '' });

    // 2. Validate new plugin manifest
    const validation = validatePluginDir(tempNewDir);
    if (!validation.valid) {
      throw new GitError('INVALID_PLUGIN', `更新内容不是合法插件，已放弃更新：${validation.reason}`);
    }

    // 3. Preserve local config files from current plugin directory
    const restoredConfigs = restoreLocalConfigFiles(plugin.path, tempNewDir);

    // 4. Optional dependency installation inside temp dir BEFORE swapping
    const pkgInfo = detectPackageDependencies(tempNewDir);
    if (pkgInfo.hasDependencies && autoInstallDeps) {
      await npmInstallFn(tempNewDir);
    }

    // 5. Create full backup of current plugin
    cpSync(plugin.path, backupDir, { recursive: true, preserveTimestamps: true });
    backupCreated = true;

    // 6. Apply update:
    // For running self-updates or cross-drive temp dirs (EXDEV), always use safe in-place
    // overlay so a live plugin directory is NEVER partially deleted.
    const oldParkedDir = join(tempRoot, 'old-parked');
    let usedInPlace = false;
    let skippedFiles = [];
    if (plugin.isSelf) {
      const inPlace = copyDirInPlace(tempNewDir, plugin.path);
      removeDirSafe(tempNewDir, { ignoreErrors: true });
      usedInPlace = true;
      skippedFiles = inPlace.skippedFiles;
    } else try {
      moveDir(plugin.path, oldParkedDir);
      movedOldToBackup = true;
      moveDir(tempNewDir, plugin.path);
      removeDirSafe(oldParkedDir, { ignoreErrors: true });
    } catch (swapErr) {
      if (movedOldToBackup && !existsSync(plugin.path) && existsSync(oldParkedDir)) {
        // Restore immediately
        try {
          moveDir(oldParkedDir, plugin.path);
        } catch {
          cpSync(backupDir, plugin.path, { recursive: true, preserveTimestamps: true });
        }
      }

      if (swapErr?.code === 'EXDEV' || isLockError(swapErr)) {
        // Fallback: overwrite files in-place (safe across drives and when a running Node MCP
        // server holds the directory handle so renameSync fails with EPERM/EXDEV).
        try {
          const inPlace = copyDirInPlace(tempNewDir, plugin.path);
          removeDirSafe(tempNewDir, { ignoreErrors: true });
          usedInPlace = true;
          skippedFiles = inPlace.skippedFiles;
        } catch {
          // Truly locked — fall back to staging below
        }
      }

      if (!usedInPlace) {
        if (isLockError(swapErr) || swapErr?.code === 'EXDEV') {
          const stagingDir = join(
            getStagingDir(dataDir),
            `${plugin.scope}-${sanitizeDirName(plugin.dirName)}`
          );
          removeDirSafe(stagingDir);
          moveDirSafeOrCopy(tempNewDir, stagingDir);
          const stagedGit = await getLocalGitInfo(stagingDir);
          const state = readState(dataDir);
          state.pendingUpdates[plugin.id] = {
            stagedPath: stagingDir,
            targetPath: plugin.path,
            scope: plugin.scope,
            dirName: plugin.dirName,
            repoSlug: plugin.repoSlug,
            repoUrl: plugin.repoUrl,
            repoWebUrl: plugin.repoWebUrl,
            ref: plugin.branch || stagedGit.branch || '',
            commitSha: stagedGit.commitSha || '',
            previousCommitSha: plugin.commitSha || '',
            stagedAt: new Date().toISOString(),
          };
          writeState(state, dataDir);

          return {
            ok: true,
            pendingRestart: true,
            pluginId: plugin.id,
            shortSha: stagedGit.shortSha || '',
            restoredConfigs,
            message: '目标插件文件正在被占用，新版本已暂存，请重启 Antigravity 后生效。',
          };
        }

        restoreFromBackupIfInvalid(backupDir, plugin.path);
        throw new GitError('UPDATE_ROLLBACK', `更新失败并已自动回滚到原版本：${swapErr.message}`);
      }
    }

    if (!validatePluginDir(plugin.path).valid) {
      restoreFromBackupIfInvalid(backupDir, plugin.path);
      throw new GitError('UPDATE_ROLLBACK', '更新后插件清单异常，已从备份自动恢复。');
    }

    const newGitInfo = await getLocalGitInfo(plugin.path);
    const now = new Date().toISOString();
    const state = readState(dataDir);
    const existing = state.plugins[plugin.id] || {};
    state.plugins[plugin.id] = {
      ...existing,
      managedByAgyPull: true,
      repoSlug: plugin.repoSlug,
      repoUrl: plugin.repoUrl,
      repoWebUrl: plugin.repoWebUrl,
      ref: plugin.branch || newGitInfo.branch || '',
      previousCommitSha: plugin.commitSha || '',
      commitSha: newGitInfo.commitSha || '',
      latestCommitSha: newGitInfo.commitSha || '',
      updatedAt: now,
      lastCheckedAt: now,
    };
    delete state.pendingUpdates[plugin.id];
    writeState(state, dataDir);

    return {
      ok: true,
      pendingRestart: false,
      inPlace: usedInPlace,
      pluginId: plugin.id,
      previousShortSha: plugin.shortSha,
      shortSha: newGitInfo.shortSha || '',
      restoredConfigs,
      skippedFiles,
      backupDir,
      message: `${usedInPlace ? '已热覆盖更新至' : '已更新至'} ${newGitInfo.shortSha || '最新版本'}${
        restoredConfigs.length ? `（已保留 ${restoredConfigs.length} 个本地配置）` : ''
      }`,
    };
  } catch (err) {
    if (backupCreated) {
      restoreFromBackupIfInvalid(backupDir, plugin.path);
    }
    throw err;
  } finally {
    removeDirSafe(tempRoot, { ignoreErrors: true });
  }
}

export async function convertToGitHubPlugin({
  pluginId,
  repoUrl,
  ref = '',
  autoInstallDeps = false,
  globalDir,
  projectRoot,
  dataDir,
  cloneFn = cloneRepository,
  npmInstallFn = runNpmInstall,
}) {
  const parsed = parseGitHubInput(repoUrl, ref);
  const scan = await scanAllPlugins({ globalDir, projectRoot, dataDir });
  const plugin = scan.plugins.find((p) => p.id === pluginId);
  if (!plugin) {
    throw new GitError('NOT_FOUND', '未找到目标插件。');
  }
  if (plugin.isSelf) {
    throw new GitError('SELF_PROTECTED', '无法转换 AgyPull 自身。');
  }

  const baseDir = dirname(plugin.path);
  if (!isDirectChildOf(baseDir, plugin.path)) {
    throw new GitError('INVALID_PATH', '插件路径校验失败。');
  }

  const validParents = new Set([
    resolve(getGlobalPluginsDir(globalDir)).toLowerCase(),
    ...scan.projectDirs.map((d) => resolve(d).toLowerCase()),
  ]);
  if (!validParents.has(resolve(baseDir).toLowerCase())) {
    throw new GitError('INVALID_PATH', '目标父目录不受信任，已拒绝操作。');
  }

  const tempRoot = createTempWorkDir('agypull-convert-');
  const tempNewDir = join(tempRoot, 'repo');
  const backupsDir = getBackupsDir(dataDir);
  const stamp = new Date().toISOString().replace(/[:.]/g, '-');
  const backupDir = join(backupsDir, `${sanitizeDirName(plugin.dirName)}-pre-convert-${stamp}`);

  let backupCreated = false;
  let movedOldToBackup = false;

  try {
    await cloneFn(parsed.url, tempNewDir, { ref: parsed.ref });

    const validation = validatePluginDir(tempNewDir);
    if (!validation.valid) {
      throw new GitError(
        'INVALID_PLUGIN',
        `目标仓库不是合法的 Antigravity 插件，原插件未改动：${validation.reason}`
      );
    }

    const restoredConfigs = restoreLocalConfigFiles(plugin.path, tempNewDir);

    let depsInstalled = false;
    let depsWarning = '';
    const pkgInfo = detectPackageDependencies(tempNewDir);
    if (pkgInfo.hasDependencies) {
      if (autoInstallDeps) {
        await npmInstallFn(tempNewDir);
        depsInstalled = true;
      } else {
        depsWarning = `检测到 package.json 含 ${pkgInfo.dependencyCount} 个依赖，请确认是否需要安装依赖。`;
      }
    }

    cpSync(plugin.path, backupDir, { recursive: true, preserveTimestamps: true });
    backupCreated = true;

    const oldParkedDir = join(tempRoot, 'old-parked');
    try {
      moveDir(plugin.path, oldParkedDir);
      movedOldToBackup = true;
      moveDir(tempNewDir, plugin.path);
      removeDirSafe(oldParkedDir);
    } catch (swapErr) {
      if (movedOldToBackup && !existsSync(plugin.path) && existsSync(oldParkedDir)) {
        try {
          moveDir(oldParkedDir, plugin.path);
        } catch {
          cpSync(backupDir, plugin.path, { recursive: true, preserveTimestamps: true });
        }
      }

      if (swapErr?.code === 'EXDEV' || isLockError(swapErr)) {
        // Fallback: overwrite files in-place (works on Windows when a running Node MCP server
        // holds the directory handle so renameSync fails with EPERM, yet files stay writable).
        try {
          const inPlace = copyDirInPlace(tempNewDir, plugin.path);
          removeDirSafe(tempNewDir, { ignoreErrors: true });
          const newGitInfo = await getLocalGitInfo(plugin.path);
          const now = new Date().toISOString();
          const state = readState(dataDir);
          const existing = state.plugins[plugin.id] || {};
          state.plugins[plugin.id] = {
            ...existing,
            managedByAgyPull: true,
            repoSlug: parsed.slug,
            repoUrl: parsed.url,
            repoWebUrl: parsed.webUrl,
            ref: parsed.ref || newGitInfo.branch || '',
            previousCommitSha: plugin.commitSha || '',
            commitSha: newGitInfo.commitSha || '',
            latestCommitSha: newGitInfo.commitSha || '',
            installedAt: existing.installedAt || now,
            convertedAt: now,
            updatedAt: now,
            lastCheckedAt: now,
          };
          delete state.pendingUpdates[plugin.id];
          writeState(state, dataDir);

          return {
            ok: true,
            pendingRestart: false,
            inPlace: true,
            pluginId: plugin.id,
            repoSlug: parsed.slug,
            shortSha: newGitInfo.shortSha || '',
            restoredConfigs,
            skippedFiles: inPlace.skippedFiles,
            backupDir,
            depsInstalled,
            depsWarning,
            message: `已热覆盖转为 ${parsed.slug} (${newGitInfo.shortSha || 'HEAD'})${
              restoredConfigs.length ? `，保留了 ${restoredConfigs.length} 个本地配置` : ''
            }`,
          };
        } catch {
          // Truly locked — fall back to staging
        }

        const stagingDir = join(
          getStagingDir(dataDir),
          `${plugin.scope}-${sanitizeDirName(plugin.dirName)}`
        );
        removeDirSafe(stagingDir);
        moveDirSafeOrCopy(tempNewDir, stagingDir);
        const stagedGit = await getLocalGitInfo(stagingDir);
        const state = readState(dataDir);
        state.pendingUpdates[plugin.id] = {
          stagedPath: stagingDir,
          targetPath: plugin.path,
          scope: plugin.scope,
          dirName: plugin.dirName,
          repoSlug: parsed.slug,
          repoUrl: parsed.url,
          repoWebUrl: parsed.webUrl,
          ref: parsed.ref || stagedGit.branch || '',
          commitSha: stagedGit.commitSha || '',
          previousCommitSha: plugin.commitSha || '',
          stagedAt: new Date().toISOString(),
        };
        writeState(state, dataDir);

        return {
          ok: true,
          pendingRestart: true,
          pluginId: plugin.id,
          repoSlug: parsed.slug,
          shortSha: stagedGit.shortSha || '',
          restoredConfigs,
          backupDir,
          depsInstalled,
          depsWarning,
          message: '目标插件文件正在被占用，GitHub 仓库版已暂存，请重启 Antigravity 后生效。',
        };
      }

      throw new GitError('CONVERT_ROLLBACK', `转换失败并已回滚到原本地插件：${swapErr.message}`);
    }

    const gitInfo = await getLocalGitInfo(plugin.path);
    const now = new Date().toISOString();
    const state = readState(dataDir);
    state.plugins[plugin.id] = {
      managedByAgyPull: true,
      repoSlug: parsed.slug,
      repoUrl: parsed.url,
      repoWebUrl: parsed.webUrl,
      ref: parsed.ref || gitInfo.branch || '',
      commitSha: gitInfo.commitSha || '',
      latestCommitSha: gitInfo.commitSha || '',
      installedAt: now,
      convertedAt: now,
      updatedAt: now,
      lastCheckedAt: now,
    };
    delete state.pendingUpdates[plugin.id];
    writeState(state, dataDir);

    return {
      ok: true,
      pendingRestart: false,
      pluginId: plugin.id,
      repoSlug: parsed.slug,
      shortSha: gitInfo.shortSha || '',
      restoredConfigs,
      backupDir,
      depsInstalled,
      depsWarning,
      message: `已转为 ${parsed.slug} (${gitInfo.shortSha || 'HEAD'})${
        restoredConfigs.length ? `，保留了 ${restoredConfigs.length} 个本地配置` : ''
      }`,
    };
  } catch (err) {
    if (backupCreated && !existsSync(plugin.path) && existsSync(backupDir)) {
      try {
        cpSync(backupDir, plugin.path, { recursive: true, preserveTimestamps: true });
      } catch {
        // leave backupDir for manual recovery
      }
    }
    throw err;
  } finally {
    removeDirSafe(tempRoot, { ignoreErrors: true });
  }
}

/**
 * Apply any staged updates/conversions saved in `state.pendingUpdates` (typically on startup
 * after Antigravity restarts and releases file locks).
 */
export async function applyPendingUpdates({ globalDir, projectRoot, dataDir } = {}) {
  const state = readState(dataDir);
  const entries = Object.entries(state.pendingUpdates || {});
  if (!entries.length) {
    return { ok: true, applied: [], remaining: [] };
  }

  const applied = [];
  const remaining = [];
  const backupsDir = getBackupsDir(dataDir);
  let stateDirty = false;

  for (const [pluginId, pending] of entries) {
    const stagedPath = pending?.stagedPath ? resolve(pending.stagedPath) : '';
    const targetPath = pending?.targetPath ? resolve(pending.targetPath) : '';

    if (!stagedPath || !targetPath || !existsSync(stagedPath)) {
      delete state.pendingUpdates[pluginId];
      stateDirty = true;
      continue;
    }

    const baseDir = dirname(targetPath);
    if (!isDirectChildOf(baseDir, targetPath)) {
      delete state.pendingUpdates[pluginId];
      stateDirty = true;
      continue;
    }

    const validation = validatePluginDir(stagedPath);
    if (!validation.valid) {
      removeDirSafe(stagedPath, { ignoreErrors: true });
      delete state.pendingUpdates[pluginId];
      stateDirty = true;
      continue;
    }

    const tempRoot = createTempWorkDir('agypull-apply-');
    const oldParkedDir = join(tempRoot, 'old-parked');
    const stamp = new Date().toISOString().replace(/[:.]/g, '-');
    const backupDir = join(backupsDir, `${sanitizeDirName(pending.dirName || 'plugin')}-pending-${stamp}`);
    let movedOld = false;

    try {
      if (existsSync(targetPath)) {
        restoreLocalConfigFiles(targetPath, stagedPath);
        cpSync(targetPath, backupDir, { recursive: true, preserveTimestamps: true });
        try {
          moveDir(targetPath, oldParkedDir);
          movedOld = true;
          moveDir(stagedPath, targetPath);
        } catch (swapErr) {
          if (movedOld && !existsSync(targetPath) && existsSync(oldParkedDir)) {
            try {
              moveDir(oldParkedDir, targetPath);
            } catch {
              cpSync(backupDir, targetPath, { recursive: true, preserveTimestamps: true });
            }
          }
          if (!isLockError(swapErr)) throw swapErr;
          copyDirInPlace(stagedPath, targetPath);
          removeDirSafe(stagedPath, { ignoreErrors: true });
        }
      } else {
        moveDir(stagedPath, targetPath);
      }
      if (movedOld) removeDirSafe(oldParkedDir, { ignoreErrors: true });

      const gitInfo = await getLocalGitInfo(targetPath);
      const now = new Date().toISOString();
      const existing = state.plugins[pluginId] || {};
      const commitSha = gitInfo.commitSha || pending.commitSha || existing.commitSha || '';
      state.plugins[pluginId] = {
        ...existing,
        managedByAgyPull: true,
        repoSlug: pending.repoSlug || gitInfo.github?.slug || existing.repoSlug || '',
        repoUrl: pending.repoUrl || gitInfo.github?.url || existing.repoUrl || '',
        repoWebUrl: pending.repoWebUrl || gitInfo.github?.webUrl || existing.repoWebUrl || '',
        ref: pending.ref || gitInfo.branch || existing.ref || '',
        previousCommitSha: pending.previousCommitSha || existing.commitSha || '',
        commitSha,
        latestCommitSha: commitSha,
        updatedAt: now,
        lastCheckedAt: now,
      };
      delete state.pendingUpdates[pluginId];
      stateDirty = true;
      applied.push(pluginId);
    } catch (err) {
      if (movedOld && !existsSync(targetPath) && existsSync(oldParkedDir)) {
        try {
          moveDir(oldParkedDir, targetPath);
        } catch {
          if (existsSync(backupDir)) {
            cpSync(backupDir, targetPath, { recursive: true, preserveTimestamps: true });
          }
        }
      }
      remaining.push({ pluginId, error: err?.message || String(err) });
    } finally {
      removeDirSafe(tempRoot, { ignoreErrors: true });
    }
  }

  if (stateDirty) {
    writeState(state, dataDir);
  }

  return { ok: true, applied, remaining };
}

export async function uninstallPlugin({
  pluginId,
  confirmUnmanaged = false,
  globalDir,
  projectRoot,
  dataDir,
}) {
  const scan = await scanAllPlugins({ globalDir, projectRoot, dataDir });
  const plugin = scan.plugins.find((p) => p.id === pluginId);
  if (!plugin) {
    throw new GitError('NOT_FOUND', '未找到目标插件。');
  }
  if (plugin.isSelf) {
    throw new GitError('SELF_PROTECTED', '无法卸载 AgyPull 自身，请通过 Antigravity 插件设置页卸载。');
  }
  if (plugin.sourceType === 'unmanaged' && !confirmUnmanaged) {
    throw new GitError('CONFIRM_REQUIRED', '该插件为本地/未托管目录，需要二次明确确认后才能卸载。');
  }

  const allowedRoot =
    plugin.scope === 'global'
      ? getGlobalPluginsDir(globalDir)
      : dirname(plugin.path);

  if (!isDirectChildOf(allowedRoot, plugin.path)) {
    throw new GitError('INVALID_PATH', '目标路径不在允许的插件目录内，已拒绝删除。');
  }

  // Verify the resolved parent matches a known global or project plugin directory.
  const validParents = new Set([
    resolve(getGlobalPluginsDir(globalDir)).toLowerCase(),
    ...scan.projectDirs.map((d) => resolve(d).toLowerCase()),
  ]);
  if (!validParents.has(resolve(dirname(plugin.path)).toLowerCase())) {
    throw new GitError('INVALID_PATH', '目标父目录不受信任，已拒绝删除。');
  }

  removeDirSafe(plugin.path);

  const state = readState(dataDir);
  delete state.plugins[plugin.id];
  delete state.pendingUpdates[plugin.id];
  writeState(state, dataDir);

  return {
    ok: true,
    pluginId: plugin.id,
    dirName: plugin.dirName,
    message: `已卸载 ${plugin.displayName}`,
  };
}

export function setProjectRoot({ projectRoot, dataDir }) {
  const trimmed = String(projectRoot || '').trim();
  if (trimmed) {
    const abs = resolve(trimmed);
    if (!existsSync(abs) || !statSync(abs).isDirectory()) {
      throw new GitError('NO_PROJECT_ROOT', `目录不存在或不是文件夹：${trimmed}`);
    }
    const state = readState(dataDir);
    state.projectRoot = abs;
    writeState(state, dataDir);
    return { ok: true, projectRoot: abs };
  }
  const state = readState(dataDir);
  state.projectRoot = '';
  writeState(state, dataDir);
  return { ok: true, projectRoot: '' };
}

export function openDirectoryInOS(targetPath) {
  const abs = resolve(String(targetPath || ''));
  if (!existsSync(abs)) {
    throw new GitError('NOT_FOUND', '目录不存在。');
  }

  let cmd = 'xdg-open';
  let args = [abs];
  if (process.platform === 'win32') {
    cmd = 'explorer.exe';
    args = [abs];
  } else if (process.platform === 'darwin') {
    cmd = 'open';
    args = [abs];
  }

  const child = spawn(cmd, args, {
    detached: true,
    stdio: 'ignore',
    shell: false,
    windowsHide: true,
  });
  child.unref();
  return { ok: true, path: abs };
}
