import { spawn } from 'node:child_process';
import {
  chmodSync,
  cpSync,
  existsSync,
  readdirSync,
  renameSync,
  rmSync,
  statSync,
} from 'node:fs';
import { basename, delimiter, dirname, join, resolve } from 'node:path';
import {
  cloneRepository,
  getLocalGitInfo,
  getRemoteHead,
  GitError,
  parseGitHubInput,
} from './github.mjs';
import {
  appendHistory,
  createSameDriveTempDir,
  ensureDir,
  getBackupsDir,
  getGlobalPluginsDir,
  getProjectPluginsDir,
  getStagingDir,
  isDirectChildOf,
  isValidDirName,
  makePluginKey,
  mutateState,
  readState,
  sanitizeDirName,
} from './paths.mjs';
import { detectPackageDependencies, scanAllPlugins, validatePluginDir } from './scanner.mjs';

const LOCK_ERROR_CODES = new Set(['EBUSY', 'EPERM', 'EACCES', 'ENOTEMPTY']);
const MAX_BACKUPS_PER_PLUGIN = 3;
const CHECK_ALL_CONCURRENCY = 4;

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

// Per-plugin in-process mutex to prevent concurrent mutations on the same directory
const pluginLocks = new Map();

function withPluginLock(lockKey, fn) {
  const key = String(lockKey || '__global__').toLowerCase();
  const prev = pluginLocks.get(key) || Promise.resolve();
  const next = prev.then(fn);
  const tail = next.then(
    () => {},
    () => {}
  );
  const cleanup = tail.finally(() => {
    if (pluginLocks.get(key) === cleanup) {
      pluginLocks.delete(key);
    }
  });
  pluginLocks.set(key, cleanup);
  return next;
}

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

function isNodeExecutable(execPath) {
  const base = basename(String(execPath || '')).toLowerCase();
  return base === 'node' || base === 'node.exe';
}

function collectSearchDirs() {
  const dirs = [];
  const add = (dir) => {
    if (!dir) return;
    const resolved = resolve(dir);
    if (!dirs.includes(resolved)) dirs.push(resolved);
  };

  if (isNodeExecutable(process.execPath)) {
    add(dirname(process.execPath));
  }
  if (process.env.NVM_SYMLINK) add(process.env.NVM_SYMLINK);
  if (process.env.PATH) {
    for (const seg of process.env.PATH.split(delimiter)) {
      if (seg.trim()) add(seg.trim());
    }
  }
  if (process.platform === 'win32') {
    if (process.env.ProgramFiles) add(join(process.env.ProgramFiles, 'nodejs'));
    if (process.env.LOCALAPPDATA) add(join(process.env.LOCALAPPDATA, 'Programs', 'nodejs'));
  } else {
    add('/usr/local/bin');
    add('/opt/homebrew/bin');
    add('/usr/bin');
  }
  return dirs;
}

/**
 * Safely locate a real Node executable and `npm-cli.js` (including when running inside
 * Antigravity's Electron Sidecar where `process.execPath` is `Antigravity.exe`) so we
 * can execute npm with `shell: false`.
 */
export function findNodeAndNpmCli() {
  const nodeBinName = process.platform === 'win32' ? 'node.exe' : 'node';
  const dirs = collectSearchDirs();

  let nodePath = isNodeExecutable(process.execPath) ? process.execPath : '';
  if (!nodePath) {
    for (const dir of dirs) {
      const candidate = join(dir, nodeBinName);
      if (existsSync(candidate)) {
        nodePath = candidate;
        break;
      }
    }
  }

  const npmCandidates = [];
  if (process.env.npm_execpath) npmCandidates.push(process.env.npm_execpath);
  const addNpmFromDir = (dir) => {
    npmCandidates.push(join(dir, 'node_modules', 'npm', 'bin', 'npm-cli.js'));
    npmCandidates.push(join(dir, '..', 'lib', 'node_modules', 'npm', 'bin', 'npm-cli.js'));
  };
  if (nodePath) addNpmFromDir(dirname(nodePath));
  addNpmFromDir(dirname(process.execPath));
  for (const dir of dirs) {
    if (existsSync(join(dir, process.platform === 'win32' ? 'npm.cmd' : 'npm'))) {
      addNpmFromDir(dir);
    }
  }

  let npmCli = '';
  for (const c of npmCandidates) {
    if (c && existsSync(c)) {
      npmCli = c;
      break;
    }
  }

  return {
    nodePath: nodePath || process.execPath,
    useElectronAsNode: !nodePath,
    npmCli,
  };
}

export function runNpmInstall(pluginDir, { timeoutMs = 120_000 } = {}) {
  const { nodePath, useElectronAsNode, npmCli } = findNodeAndNpmCli();
  if (!npmCli) {
    return Promise.reject(new Error('未找到 npm-cli.js，请手动进入插件目录执行 npm install。'));
  }

  return new Promise((resolvePromise, rejectPromise) => {
    let stderr = '';
    let timedOut = false;
    const env = { ...process.env };
    if (useElectronAsNode) env.ELECTRON_RUN_AS_NODE = '1';

    const child = spawn(
      nodePath,
      [npmCli, 'install', '--omit=dev', '--no-audit', '--no-fund'],
      {
        cwd: pluginDir,
        env,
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

function pruneOldBackups(backupsDir, dirName, keepCount = MAX_BACKUPS_PER_PLUGIN) {
  try {
    const prefix = `${sanitizeDirName(dirName)}-`;
    const entries = readdirSync(backupsDir, { withFileTypes: true })
      .filter((e) => e.isDirectory() && e.name.startsWith(prefix))
      .map((e) => {
        const full = join(backupsDir, e.name);
        let mtime = 0;
        try {
          mtime = statSync(full).mtimeMs;
        } catch {
          // ignore
        }
        return { name: e.name, full, mtime };
      })
      .sort((a, b) => b.mtime - a.mtime || b.name.localeCompare(a.name));

    for (const stale of entries.slice(keepCount)) {
      removeDirSafe(stale.full, { ignoreErrors: true });
    }
  } catch {
    // non-fatal
  }
}

function restoreFromBackupIfInvalid(backupDir, targetDir) {
  if (!backupDir || !existsSync(backupDir)) return;
  if (!existsSync(targetDir) || !validatePluginDir(targetDir).valid) {
    try {
      copyDirInPlace(backupDir, targetDir, { pruneStale: false, strictCritical: false });
    } catch {
      // leave backupDir intact for manual recovery
    }
  }
}

function isIgnorableGitPackPath(relPath) {
  const normalized = String(relPath || '').replace(/\\/g, '/').toLowerCase();
  return normalized.startsWith('.git/objects/pack/');
}

function pruneStaleFiles(sourceDir, targetDir, rel = '') {
  let entries;
  try {
    entries = readdirSync(targetDir, { withFileTypes: true });
  } catch {
    return;
  }
  for (const entry of entries) {
    if (entry.name === '.git') continue;
    const tFull = join(targetDir, entry.name);
    const sFull = join(sourceDir, entry.name);
    const nextRel = rel ? join(rel, entry.name) : entry.name;

    if (!existsSync(sFull)) {
      if (entry.isFile() && isLocalConfigFile(entry.name)) continue;
      if (entry.isDirectory()) {
        if (collectLocalConfigFiles(tFull).length > 0) {
          // Preserve directory tree containing local config files
          pruneStaleFiles(sFull, tFull, nextRel);
        } else {
          removeDirSafe(tFull, { ignoreErrors: true });
        }
      } else {
        try {
          chmodSync(tFull, 0o666);
          rmSync(tFull, { force: true });
        } catch {
          // ignore locked stale file
        }
      }
      continue;
    }

    if (entry.isDirectory()) {
      pruneStaleFiles(sFull, tFull, nextRel);
    }
  }
}

/**
 * Overwrite `targetDir` in-place from `sourceDir` when Windows prevents renaming `targetDir`
 * because a running process holds the directory handle.
 * Throws LOCKED if any non-pack critical file could not be written (when `strictCritical` is true),
 * preventing partial half-updated plugins from being reported as succeeded.
 */
function copyDirInPlace(sourceDir, targetDir, { pruneStale = true, strictCritical = true } = {}) {
  clearReadOnlyRecursive(targetDir);
  let updatedCount = 0;
  const skippedFiles = [];
  const criticalSkipped = [];

  const walk = (src, dst, rel = '') => {
    ensureDir(dst);
    let entries;
    try {
      entries = readdirSync(src, { withFileTypes: true });
    } catch {
      const p = rel || src;
      skippedFiles.push(p);
      if (!isIgnorableGitPackPath(p)) criticalSkipped.push(p);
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
        } catch {
          skippedFiles.push(nextRel);
          if (!isIgnorableGitPackPath(nextRel)) {
            criticalSkipped.push(nextRel);
          }
        }
      }
    }
  };

  walk(sourceDir, targetDir);

  if (updatedCount === 0 && skippedFiles.length > 0) {
    throw new GitError('LOCKED', `目标目录完全被占用，无法写入：${skippedFiles[0]}`);
  }
  if (strictCritical && criticalSkipped.length > 0) {
    throw new GitError('LOCKED', `核心文件被占用无法覆盖：${criticalSkipped[0]}`);
  }

  if (pruneStale) {
    pruneStaleFiles(sourceDir, targetDir);
  }

  return { ok: true, updatedCount, skippedFiles };
}

/**
 * Unified replacement engine shared by `updatePlugin`, `convertToGitHubPlugin`,
 * and `applyPendingUpdates`.
 *
 * Strategy:
 * 1. Create a full backup of existing `targetDir` (with rotation).
 * 2. Attempt atomic same-drive `renameSync` swap (except for `isSelf`).
 * 3. On `isSelf`, `EXDEV`, or lock errors, fall back to strict `copyDirInPlace`.
 * 4. Validate `plugin.json` after swap; on failure, restore from backup.
 * 5. If truly locked and `stagingDir` is provided, stage `sourceDir` and return `pendingRestart: true`.
 */
function replacePluginDirectory({
  sourceDir,
  targetDir,
  tempRoot,
  backupDir,
  backupsDir,
  dirName,
  stagingDir = '',
  isSelf = false,
  rollbackCode = 'UPDATE_ROLLBACK',
  rollbackMessage = '更新失败并已自动回滚到原版本',
}) {
  let backupCreated = false;
  let movedOldToPark = false;
  const oldParkedDir = join(tempRoot, 'old-parked');

  const tryRestoreOld = () => {
    if (movedOldToPark && !existsSync(targetDir) && existsSync(oldParkedDir)) {
      try {
        moveDir(oldParkedDir, targetDir);
        movedOldToPark = false;
        return;
      } catch {
        // fall through to backup copy
      }
    }
    if (backupCreated) {
      restoreFromBackupIfInvalid(backupDir, targetDir);
    }
  };

  try {
    if (existsSync(targetDir)) {
      cpSync(targetDir, backupDir, { recursive: true, preserveTimestamps: true });
      backupCreated = true;
      if (backupsDir && dirName) {
        pruneOldBackups(backupsDir, dirName);
      }
    }

    let usedInPlace = false;
    let skippedFiles = [];

    if (!existsSync(targetDir)) {
      moveDirSafeOrCopy(sourceDir, targetDir);
    } else if (isSelf) {
      const inPlace = copyDirInPlace(sourceDir, targetDir, { pruneStale: true, strictCritical: true });
      removeDirSafe(sourceDir, { ignoreErrors: true });
      usedInPlace = true;
      skippedFiles = inPlace.skippedFiles;
    } else {
      try {
        moveDir(targetDir, oldParkedDir);
        movedOldToPark = true;
        moveDir(sourceDir, targetDir);
        removeDirSafe(oldParkedDir, { ignoreErrors: true });
        movedOldToPark = false;
      } catch (swapErr) {
        tryRestoreOld();

        if (swapErr?.code === 'EXDEV' || isLockError(swapErr)) {
          try {
            const inPlace = copyDirInPlace(sourceDir, targetDir, {
              pruneStale: true,
              strictCritical: true,
            });
            if (!validatePluginDir(targetDir).valid) {
              throw new GitError('INVALID_PLUGIN', '热覆盖后插件清单校验失败。');
            }
            removeDirSafe(sourceDir, { ignoreErrors: true });
            usedInPlace = true;
            skippedFiles = inPlace.skippedFiles;
          } catch (inPlaceErr) {
            // Restore clean backup state before staging so we never leave a half-written plugin
            if (backupCreated) {
              try {
                copyDirInPlace(backupDir, targetDir, { pruneStale: false, strictCritical: false });
              } catch {
                // ignore
              }
            }
            if (stagingDir) {
              removeDirSafe(stagingDir, { ignoreErrors: true });
              moveDirSafeOrCopy(sourceDir, stagingDir);
              return {
                pendingRestart: true,
                inPlace: false,
                stagedPath: stagingDir,
                backupDir: backupCreated ? backupDir : '',
                skippedFiles: [],
              };
            }
            throw inPlaceErr;
          }
        } else {
          throw new GitError(rollbackCode, `${rollbackMessage}：${swapErr.message}`);
        }
      }
    }

    if (!validatePluginDir(targetDir).valid) {
      if (backupCreated) {
        try {
          copyDirInPlace(backupDir, targetDir, { pruneStale: false, strictCritical: false });
        } catch {
          // ignore
        }
      }
      throw new GitError(rollbackCode, '替换后插件清单异常，已从备份自动恢复。');
    }

    return {
      pendingRestart: false,
      inPlace: usedInPlace,
      stagedPath: '',
      backupDir: backupCreated ? backupDir : '',
      skippedFiles,
    };
  } catch (err) {
    tryRestoreOld();
    throw err;
  }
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
  const normalizedScope = scope === 'project' ? 'project' : 'global';
  const baseDir = getScopeBaseDir(normalizedScope, { globalDir, projectRoot });

  const tempRoot = createSameDriveTempDir(baseDir, '.agypull-install-', dataDir);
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

    const key = makePluginKey(normalizedScope, targetDir);

    return await withPluginLock(key, async () => {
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
      const displayName = validation.manifest.displayName || validation.manifest.name || dirName;
      await mutateState((state) => {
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
        appendHistory(state, {
          timestamp: now,
          action: 'install',
          trigger: 'manual',
          status: 'success',
          pluginId: key,
          pluginName: displayName,
          scope: normalizedScope,
          repoSlug: parsed.slug,
          toVersion: validation.manifest.version || '',
          toSha: gitInfo.shortSha || '',
          summary: `已安装 ${displayName}${gitInfo.shortSha ? ` (${gitInfo.shortSha})` : ''}`,
        });
      }, dataDir);

      return {
        ok: true,
        dirName,
        path: targetDir,
        scope: normalizedScope,
        name: displayName,
        repoSlug: parsed.slug,
        shortSha: gitInfo.shortSha || '',
        hasDependencies: validation.hasDependencies,
        dependencyCount: validation.dependencyCount,
        depsInstalled,
        depsWarning,
      };
    });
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
  await mutateState((state) => {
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
  }, dataDir);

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
  concurrency = CHECK_ALL_CONCURRENCY,
}) {
  const scan = await scanAllPlugins({ globalDir, projectRoot, dataDir });
  const targets = scan.plugins.filter((p) => Boolean(p.repoUrl));
  if (!targets.length) {
    return { ok: true, checkedCount: 0, updatesCount: 0, results: [] };
  }

  const results = new Array(targets.length);
  const stateUpdates = [];
  let cursor = 0;

  const worker = async () => {
    while (cursor < targets.length) {
      const idx = cursor++;
      const plugin = targets[idx];
      try {
        const remote = await remoteHeadFn(plugin.repoUrl, plugin.branch || '');
        const now = new Date().toISOString();
        const updateAvailable = Boolean(plugin.commitSha && remote.commitSha !== plugin.commitSha);
        stateUpdates.push({ plugin, remote, now });
        results[idx] = {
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
      } catch (err) {
        results[idx] = {
          ok: false,
          pluginId: plugin.id,
          status: 'error',
          error: err.message,
          code: err.code || 'ERROR',
        };
      }
    }
  };

  const workerCount = Math.max(1, Math.min(concurrency, targets.length));
  await Promise.all(Array.from({ length: workerCount }, () => worker()));

  if (stateUpdates.length > 0) {
    await mutateState((state) => {
      for (const { plugin, remote, now } of stateUpdates) {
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
      }
    }, dataDir);
  }

  const updatesCount = results.filter((r) => r?.ok && r.updateAvailable).length;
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
  trigger = 'manual',
  globalDir,
  projectRoot,
  dataDir,
  cloneFn = cloneRepository,
  npmInstallFn = runNpmInstall,
}) {
  return withPluginLock(pluginId, async () => {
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

    const tempRoot = createSameDriveTempDir(baseDir, '.agypull-update-', dataDir);
    const tempNewDir = join(tempRoot, 'next');
    const backupsDir = getBackupsDir(dataDir);
    const stamp = new Date().toISOString().replace(/[:.]/g, '-');
    const backupDir = join(backupsDir, `${sanitizeDirName(plugin.dirName)}-${stamp}`);
    const stagingDir = join(
      getStagingDir(dataDir),
      `${plugin.scope}-${sanitizeDirName(plugin.dirName)}`
    );

    try {
      await cloneFn(plugin.repoUrl, tempNewDir, { ref: plugin.branch || '' });

      const validation = validatePluginDir(tempNewDir);
      if (!validation.valid) {
        throw new GitError('INVALID_PLUGIN', `更新内容不是合法插件，已放弃更新：${validation.reason}`);
      }

      const restoredConfigs = restoreLocalConfigFiles(plugin.path, tempNewDir);

      const pkgInfo = detectPackageDependencies(tempNewDir);
      if (pkgInfo.hasDependencies && autoInstallDeps) {
        await npmInstallFn(tempNewDir);
      }

      const swap = replacePluginDirectory({
        sourceDir: tempNewDir,
        targetDir: plugin.path,
        tempRoot,
        backupDir,
        backupsDir,
        dirName: plugin.dirName,
        stagingDir,
        isSelf: plugin.isSelf,
        rollbackCode: 'UPDATE_ROLLBACK',
        rollbackMessage: '更新失败并已自动回滚到原版本',
      });

      if (swap.pendingRestart) {
        const stagedGit = await getLocalGitInfo(swap.stagedPath);
        const now = new Date().toISOString();
        const msg = '目标插件文件正在被占用，新版本已暂存，请重启 Antigravity 后生效。';
        await mutateState((state) => {
          state.pendingUpdates[plugin.id] = {
            stagedPath: swap.stagedPath,
            targetPath: plugin.path,
            scope: plugin.scope,
            dirName: plugin.dirName,
            pluginName: plugin.displayName,
            repoSlug: plugin.repoSlug,
            repoUrl: plugin.repoUrl,
            repoWebUrl: plugin.repoWebUrl,
            ref: plugin.branch || stagedGit.branch || '',
            commitSha: stagedGit.commitSha || '',
            previousCommitSha: plugin.commitSha || '',
            previousVersion: plugin.version || '',
            stagedAt: now,
          };
          appendHistory(state, {
            timestamp: now,
            action: 'update',
            trigger,
            status: 'pending-restart',
            pluginId: plugin.id,
            pluginName: plugin.displayName,
            scope: plugin.scope,
            repoSlug: plugin.repoSlug,
            fromVersion: plugin.version || '',
            toVersion: validation.manifest.version || '',
            fromSha: plugin.shortSha || '',
            toSha: stagedGit.shortSha || '',
            summary: `新版本 ${stagedGit.shortSha || ''} 已暂存，待重启生效`,
          });
        }, dataDir);

        return {
          ok: true,
          pendingRestart: true,
          pluginId: plugin.id,
          shortSha: stagedGit.shortSha || '',
          restoredConfigs,
          message: msg,
        };
      }

      const newGitInfo = await getLocalGitInfo(plugin.path);
      const now = new Date().toISOString();
      const message = `${swap.inPlace ? '已热覆盖更新至' : '已更新至'} ${newGitInfo.shortSha || '最新版本'}${
        restoredConfigs.length ? `（已保留 ${restoredConfigs.length} 个本地配置）` : ''
      }`;
      await mutateState((state) => {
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
        appendHistory(state, {
          timestamp: now,
          action: 'update',
          trigger,
          status: 'success',
          pluginId: plugin.id,
          pluginName: validation.manifest.displayName || plugin.displayName,
          scope: plugin.scope,
          repoSlug: plugin.repoSlug,
          fromVersion: plugin.version || '',
          toVersion: validation.manifest.version || '',
          fromSha: plugin.shortSha || '',
          toSha: newGitInfo.shortSha || '',
          summary: message,
        });
      }, dataDir);

      return {
        ok: true,
        pendingRestart: false,
        inPlace: swap.inPlace,
        pluginId: plugin.id,
        previousShortSha: plugin.shortSha,
        shortSha: newGitInfo.shortSha || '',
        restoredConfigs,
        skippedFiles: swap.skippedFiles,
        backupDir: swap.backupDir,
        message,
      };
    } catch (err) {
      await mutateState((state) => {
        appendHistory(state, {
          action: 'update',
          trigger,
          status: 'failed',
          pluginId: plugin.id,
          pluginName: plugin.displayName,
          scope: plugin.scope,
          repoSlug: plugin.repoSlug,
          fromVersion: plugin.version || '',
          fromSha: plugin.shortSha || '',
          summary: '更新失败',
          error: err?.message || '未知错误',
        });
      }, dataDir).catch(() => {});
      throw err;
    } finally {
      removeDirSafe(tempRoot, { ignoreErrors: true });
    }
  });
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
  return withPluginLock(pluginId, async () => {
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

    const tempRoot = createSameDriveTempDir(baseDir, '.agypull-convert-', dataDir);
    const tempNewDir = join(tempRoot, 'repo');
    const backupsDir = getBackupsDir(dataDir);
    const stamp = new Date().toISOString().replace(/[:.]/g, '-');
    const backupDir = join(backupsDir, `${sanitizeDirName(plugin.dirName)}-pre-convert-${stamp}`);
    const stagingDir = join(
      getStagingDir(dataDir),
      `${plugin.scope}-${sanitizeDirName(plugin.dirName)}`
    );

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

      const swap = replacePluginDirectory({
        sourceDir: tempNewDir,
        targetDir: plugin.path,
        tempRoot,
        backupDir,
        backupsDir,
        dirName: plugin.dirName,
        stagingDir,
        isSelf: false,
        rollbackCode: 'CONVERT_ROLLBACK',
        rollbackMessage: '转换失败并已回滚到原本地插件',
      });

      if (swap.pendingRestart) {
        const stagedGit = await getLocalGitInfo(swap.stagedPath);
        const now = new Date().toISOString();
        await mutateState((state) => {
          state.pendingUpdates[plugin.id] = {
            stagedPath: swap.stagedPath,
            targetPath: plugin.path,
            scope: plugin.scope,
            dirName: plugin.dirName,
            pluginName: plugin.displayName,
            repoSlug: parsed.slug,
            repoUrl: parsed.url,
            repoWebUrl: parsed.webUrl,
            ref: parsed.ref || stagedGit.branch || '',
            commitSha: stagedGit.commitSha || '',
            previousCommitSha: plugin.commitSha || '',
            previousVersion: plugin.version || '',
            stagedAt: now,
          };
          appendHistory(state, {
            timestamp: now,
            action: 'convert',
            trigger: 'manual',
            status: 'pending-restart',
            pluginId: plugin.id,
            pluginName: plugin.displayName,
            scope: plugin.scope,
            repoSlug: parsed.slug,
            fromVersion: plugin.version || '',
            toVersion: validation.manifest.version || '',
            fromSha: plugin.shortSha || '',
            toSha: stagedGit.shortSha || '',
            summary: `转为 ${parsed.slug} 已暂存，待重启生效`,
          });
        }, dataDir);

        return {
          ok: true,
          pendingRestart: true,
          pluginId: plugin.id,
          repoSlug: parsed.slug,
          shortSha: stagedGit.shortSha || '',
          restoredConfigs,
          backupDir: swap.backupDir,
          depsInstalled,
          depsWarning,
          message: '目标插件文件正在被占用，GitHub 仓库版已暂存，请重启 Antigravity 后生效。',
        };
      }

      const gitInfo = await getLocalGitInfo(plugin.path);
      const now = new Date().toISOString();
      const message = `${swap.inPlace ? '已热覆盖转为' : '已转为'} ${parsed.slug} (${gitInfo.shortSha || 'HEAD'})${
        restoredConfigs.length ? `，保留了 ${restoredConfigs.length} 个本地配置` : ''
      }`;
      await mutateState((state) => {
        const existing = state.plugins[plugin.id] || {};
        state.plugins[plugin.id] = {
          ...existing,
          managedByAgyPull: true,
          repoSlug: parsed.slug,
          repoUrl: parsed.url,
          repoWebUrl: parsed.webUrl,
          ref: parsed.ref || gitInfo.branch || '',
          previousCommitSha: plugin.commitSha || '',
          commitSha: gitInfo.commitSha || '',
          latestCommitSha: gitInfo.commitSha || '',
          installedAt: existing.installedAt || now,
          convertedAt: now,
          updatedAt: now,
          lastCheckedAt: now,
        };
        delete state.pendingUpdates[plugin.id];
        appendHistory(state, {
          timestamp: now,
          action: 'convert',
          trigger: 'manual',
          status: 'success',
          pluginId: plugin.id,
          pluginName: validation.manifest.displayName || plugin.displayName,
          scope: plugin.scope,
          repoSlug: parsed.slug,
          fromVersion: plugin.version || '',
          toVersion: validation.manifest.version || '',
          fromSha: plugin.shortSha || '',
          toSha: gitInfo.shortSha || '',
          summary: message,
        });
      }, dataDir);

      return {
        ok: true,
        pendingRestart: false,
        inPlace: swap.inPlace,
        pluginId: plugin.id,
        repoSlug: parsed.slug,
        shortSha: gitInfo.shortSha || '',
        restoredConfigs,
        skippedFiles: swap.skippedFiles,
        backupDir: swap.backupDir,
        depsInstalled,
        depsWarning,
        message,
      };
    } catch (err) {
      await mutateState((state) => {
        appendHistory(state, {
          action: 'convert',
          trigger: 'manual',
          status: 'failed',
          pluginId: plugin.id,
          pluginName: plugin.displayName,
          scope: plugin.scope,
          repoSlug: parsed.slug,
          fromVersion: plugin.version || '',
          fromSha: plugin.shortSha || '',
          summary: `转为 ${parsed.slug} 失败`,
          error: err?.message || '未知错误',
        });
      }, dataDir).catch(() => {});
      throw err;
    } finally {
      removeDirSafe(tempRoot, { ignoreErrors: true });
    }
  });
}

/**
 * Apply any staged updates/conversions saved in `state.pendingUpdates` (typically on startup
 * after Antigravity restarts and releases file locks).
 */
export async function applyPendingUpdates({ globalDir, projectRoot, dataDir } = {}) {
  const initialState = readState(dataDir);
  const entries = Object.entries(initialState.pendingUpdates || {});
  if (!entries.length) {
    return { ok: true, applied: [], remaining: [] };
  }

  const applied = [];
  const remaining = [];
  const backupsDir = getBackupsDir(dataDir);

  for (const [pluginId, pending] of entries) {
    await withPluginLock(pluginId, async () => {
      const stagedPath = pending?.stagedPath ? resolve(pending.stagedPath) : '';
      const targetPath = pending?.targetPath ? resolve(pending.targetPath) : '';

      if (!stagedPath || !targetPath || !existsSync(stagedPath)) {
        await mutateState((state) => {
          delete state.pendingUpdates[pluginId];
        }, dataDir);
        return;
      }

      const baseDir = dirname(targetPath);
      if (!isDirectChildOf(baseDir, targetPath)) {
        await mutateState((state) => {
          delete state.pendingUpdates[pluginId];
        }, dataDir);
        return;
      }

      const validation = validatePluginDir(stagedPath);
      if (!validation.valid) {
        removeDirSafe(stagedPath, { ignoreErrors: true });
        await mutateState((state) => {
          delete state.pendingUpdates[pluginId];
        }, dataDir);
        return;
      }

      const tempRoot = createSameDriveTempDir(baseDir, '.agypull-apply-', dataDir);
      const stamp = new Date().toISOString().replace(/[:.]/g, '-');
      const dirName = pending.dirName || basename(targetPath) || 'plugin';
      const backupDir = join(backupsDir, `${sanitizeDirName(dirName)}-pending-${stamp}`);

      try {
        if (existsSync(targetPath)) {
          restoreLocalConfigFiles(targetPath, stagedPath);
        }

        replacePluginDirectory({
          sourceDir: stagedPath,
          targetDir: targetPath,
          tempRoot,
          backupDir,
          backupsDir,
          dirName,
          stagingDir: '',
          isSelf: false,
          rollbackCode: 'PENDING_APPLY_FAILED',
          rollbackMessage: '应用待重启更新失败并已恢复原插件',
        });

        const gitInfo = await getLocalGitInfo(targetPath);
        const now = new Date().toISOString();
        const postValidation = validatePluginDir(targetPath);
        const pluginName =
          postValidation.manifest?.displayName ||
          postValidation.manifest?.name ||
          pending.pluginName ||
          dirName;
        await mutateState((state) => {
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
          appendHistory(state, {
            timestamp: now,
            action: 'apply-pending',
            trigger: 'startup',
            status: 'success',
            pluginId,
            pluginName,
            scope: pending.scope === 'project' ? 'project' : 'global',
            repoSlug: pending.repoSlug || gitInfo.github?.slug || existing.repoSlug || '',
            fromVersion: pending.previousVersion || '',
            toVersion: postValidation.manifest?.version || '',
            fromSha: (pending.previousCommitSha || '').slice(0, 7),
            toSha: commitSha.slice(0, 7),
            summary: `重启后已生效至 ${commitSha.slice(0, 7) || '最新版本'}`,
          });
        }, dataDir);

        applied.push(pluginId);
      } catch (err) {
        await mutateState((state) => {
          appendHistory(state, {
            action: 'apply-pending',
            trigger: 'startup',
            status: 'failed',
            pluginId,
            pluginName: pending.pluginName || dirName,
            scope: pending.scope === 'project' ? 'project' : 'global',
            repoSlug: pending.repoSlug || '',
            fromSha: (pending.previousCommitSha || '').slice(0, 7),
            toSha: (pending.commitSha || '').slice(0, 7),
            summary: '重启后应用暂存更新失败',
            error: err?.message || String(err),
          });
        }, dataDir).catch(() => {});
        remaining.push({ pluginId, error: err?.message || String(err) });
      } finally {
        removeDirSafe(tempRoot, { ignoreErrors: true });
      }
    });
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
  return withPluginLock(pluginId, async () => {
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

    const validParents = new Set([
      resolve(getGlobalPluginsDir(globalDir)).toLowerCase(),
      ...scan.projectDirs.map((d) => resolve(d).toLowerCase()),
    ]);
    if (!validParents.has(resolve(dirname(plugin.path)).toLowerCase())) {
      throw new GitError('INVALID_PATH', '目标父目录不受信任，已拒绝删除。');
    }

    removeDirSafe(plugin.path);

    await mutateState((state) => {
      delete state.plugins[plugin.id];
      delete state.pendingUpdates[plugin.id];
      appendHistory(state, {
        action: 'uninstall',
        trigger: 'manual',
        status: 'success',
        pluginId: plugin.id,
        pluginName: plugin.displayName,
        scope: plugin.scope,
        repoSlug: plugin.repoSlug || '',
        fromVersion: plugin.version || '',
        fromSha: plugin.shortSha || '',
        summary: `已卸载 ${plugin.displayName}`,
      });
    }, dataDir);

    return {
      ok: true,
      pluginId: plugin.id,
      dirName: plugin.dirName,
      message: `已卸载 ${plugin.displayName}`,
    };
  });
}

export async function setProjectRoot({ projectRoot, dataDir }) {
  const trimmed = String(projectRoot || '').trim();
  if (trimmed) {
    const abs = resolve(trimmed);
    if (!existsSync(abs) || !statSync(abs).isDirectory()) {
      throw new GitError('NO_PROJECT_ROOT', `目录不存在或不是文件夹：${trimmed}`);
    }
    await mutateState((state) => {
      state.projectRoot = abs;
    }, dataDir);
    return { ok: true, projectRoot: abs };
  }
  await mutateState((state) => {
    state.projectRoot = '';
  }, dataDir);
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
