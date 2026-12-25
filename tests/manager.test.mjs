import assert from 'node:assert/strict';
import { existsSync, mkdirSync, mkdtempSync, readdirSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import test from 'node:test';
import { runGit } from '../sidecars/panel/lib/github.mjs';
import {
  applyPendingUpdates,
  checkAllUpdates,
  checkPluginUpdate,
  convertToGitHubPlugin,
  findNodeAndNpmCli,
  installFromGitHub,
  uninstallPlugin,
  updatePlugin,
} from '../sidecars/panel/lib/manager.mjs';
import {
  isPathStrictlyInside,
  makePluginKey,
  mutateState,
  readState,
  writeState,
} from '../sidecars/panel/lib/paths.mjs';
import { scanAllPlugins } from '../sidecars/panel/lib/scanner.mjs';

async function initGitRepo(dir, files) {
  mkdirSync(dir, { recursive: true });
  for (const [name, content] of Object.entries(files)) {
    writeFileSync(join(dir, name), content);
  }
  await runGit(['init'], { cwd: dir });
  await runGit(['config', 'user.email', 'test@example.com'], { cwd: dir });
  await runGit(['config', 'user.name', 'Test'], { cwd: dir });
  await runGit(['add', '.'], { cwd: dir });
  await runGit(['commit', '-m', 'init'], { cwd: dir });
  const { stdout } = await runGit(['rev-parse', 'HEAD'], { cwd: dir });
  return stdout;
}

test('isPathStrictlyInside blocks traversal and root equality', () => {
  const base = tmpdir();
  assert.equal(isPathStrictlyInside(base, base), false);
  assert.equal(isPathStrictlyInside(base, join(base, '..', 'escape')), false);
  assert.equal(isPathStrictlyInside(base, join(base, 'child')), true);
});

test('install, check update, update preserving local configs, rollback on bad plugin, and uninstall', async () => {
  const temp = mkdtempSync(join(tmpdir(), 'agypull-mgr-'));
  const globalDir = join(temp, 'global');
  const dataDir = join(temp, 'data');
  const sourceV1 = join(temp, 'src-v1');
  const sourceV2 = join(temp, 'src-v2');
  const sourceBad = join(temp, 'src-bad');

  try {
    mkdirSync(globalDir, { recursive: true });
    const shaV1 = await initGitRepo(sourceV1, {
      'plugin.json': JSON.stringify({ name: 'sample-plugin', version: '1.0.0' }),
    });
    const shaV2 = await initGitRepo(sourceV2, {
      'plugin.json': JSON.stringify({ name: 'sample-plugin', version: '2.0.0' }),
    });
    await initGitRepo(sourceBad, {
      'README.md': 'not a plugin',
    });

    // Install v1 using injected local cloneFn
    const installed = await installFromGitHub({
      repoUrl: 'octocat/sample-plugin',
      scope: 'global',
      globalDir,
      dataDir,
      cloneFn: async (_url, dest) => {
        await runGit(['clone', '--', sourceV1, dest]);
      },
    });
    assert.equal(installed.ok, true);
    assert.equal(installed.dirName, 'sample-plugin');

    // Add local config file that must survive updates
    writeFileSync(join(installed.path, '.env'), 'API_TOKEN=keep-me\n');
    writeFileSync(join(installed.path, 'config.local.json'), '{"theme":"dark"}');

    const pluginId = makePluginKey('global', installed.path);

    // Check update against mocked remote HEAD = shaV2
    const checkRes = await checkPluginUpdate({
      pluginId,
      globalDir,
      dataDir,
      remoteHeadFn: async () => ({ commitSha: shaV2, shortSha: shaV2.slice(0, 7) }),
    });
    assert.equal(checkRes.updateAvailable, true);
    assert.notEqual(shaV1, shaV2);

    // Attempting to update with invalid plugin manifest must fail and keep v1 intact
    await assert.rejects(() =>
      updatePlugin({
        pluginId,
        globalDir,
        dataDir,
        cloneFn: async (_url, dest) => {
          await runGit(['clone', '--', sourceBad, dest]);
        },
      })
    );
    const stillV1 = JSON.parse(readFileSync(join(installed.path, 'plugin.json'), 'utf8'));
    assert.equal(stillV1.version, '1.0.0');

    // Update to v2 and verify local config files are preserved
    const updated = await updatePlugin({
      pluginId,
      globalDir,
      dataDir,
      cloneFn: async (_url, dest) => {
        await runGit(['clone', '--', sourceV2, dest]);
      },
    });
    assert.equal(updated.ok, true);
    assert.equal(updated.restoredConfigs.length, 2);
    const nowV2 = JSON.parse(readFileSync(join(installed.path, 'plugin.json'), 'utf8'));
    assert.equal(nowV2.version, '2.0.0');
    assert.equal(readFileSync(join(installed.path, '.env'), 'utf8'), 'API_TOKEN=keep-me\n');
    assert.equal(readFileSync(join(installed.path, 'config.local.json'), 'utf8'), '{"theme":"dark"}');

    // Uninstall
    const uninst = await uninstallPlugin({ pluginId, globalDir, dataDir });
    assert.equal(uninst.ok, true);
    assert.equal(existsSync(installed.path), false);

    // Verify history recorded install, failed update, successful update, and uninstall (newest first)
    const stAfter = readState(dataDir);
    assert.equal(stAfter.history.length, 4);
    assert.equal(stAfter.history[0].action, 'uninstall');
    assert.equal(stAfter.history[1].action, 'update');
    assert.equal(stAfter.history[1].status, 'success');
    assert.equal(stAfter.history[1].fromSha, shaV1.slice(0, 7));
    assert.equal(stAfter.history[1].toSha, shaV2.slice(0, 7));
    assert.equal(stAfter.history[2].action, 'update');
    assert.equal(stAfter.history[2].status, 'failed');
    assert.equal(stAfter.history[3].action, 'install');
    assert.equal(stAfter.history[3].status, 'success');
  } finally {
    rmSync(temp, { recursive: true, force: true });
  }
});

test('uninstall requires explicit confirmation for unmanaged plugins', async () => {
  const temp = mkdtempSync(join(tmpdir(), 'agypull-unmanaged-'));
  const globalDir = join(temp, 'global');
  const dataDir = join(temp, 'data');
  const localDir = join(globalDir, 'manual-local');

  try {
    mkdirSync(localDir, { recursive: true });
    writeFileSync(join(localDir, 'plugin.json'), JSON.stringify({ name: 'manual-local' }));
    const scan = await scanAllPlugins({ globalDir, dataDir });
    const pluginId = scan.plugins[0].id;

    await assert.rejects(
      () => uninstallPlugin({ pluginId, globalDir, dataDir, confirmUnmanaged: false }),
      (err) => err.code === 'CONFIRM_REQUIRED'
    );
    assert.equal(existsSync(localDir), true);

    const ok = await uninstallPlugin({ pluginId, globalDir, dataDir, confirmUnmanaged: true });
    assert.equal(ok.ok, true);
    assert.equal(existsSync(localDir), false);
  } finally {
    rmSync(temp, { recursive: true, force: true });
  }
});

test('convertToGitHubPlugin converts unmanaged local plugin with backup and config preservation', async () => {
  const temp = mkdtempSync(join(tmpdir(), 'agypull-convert-'));
  const globalDir = join(temp, 'global');
  const dataDir = join(temp, 'data');
  const localDir = join(globalDir, 'my-local');
  const remoteRepo = join(temp, 'remote-repo');
  const badRepo = join(temp, 'bad-repo');

  try {
    mkdirSync(localDir, { recursive: true });
    writeFileSync(join(localDir, 'plugin.json'), JSON.stringify({ name: 'my-local', version: '0.1.0' }));
    writeFileSync(join(localDir, '.env'), 'LOCAL_SECRET=123\n');
    writeFileSync(join(localDir, 'config.local.json'), '{"mode":"custom"}');

    const remoteSha = await initGitRepo(remoteRepo, {
      'plugin.json': JSON.stringify({ name: 'my-local', version: '1.2.0' }),
    });
    await initGitRepo(badRepo, {
      'README.md': 'missing plugin manifest',
    });

    const initialScan = await scanAllPlugins({ globalDir, dataDir });
    const pluginId = initialScan.plugins[0].id;
    assert.equal(initialScan.plugins[0].sourceType, 'unmanaged');

    // Invalid repo must fail and leave original local plugin untouched
    await assert.rejects(() =>
      convertToGitHubPlugin({
        pluginId,
        repoUrl: 'octocat/my-local',
        globalDir,
        dataDir,
        cloneFn: async (_url, dest) => {
          await runGit(['clone', '--', badRepo, dest]);
        },
      })
    );
    assert.equal(
      JSON.parse(readFileSync(join(localDir, 'plugin.json'), 'utf8')).version,
      '0.1.0'
    );

    // Valid repo converts cleanly, backs up old dir, preserves local configs
    const res = await convertToGitHubPlugin({
      pluginId,
      repoUrl: 'octocat/my-local',
      globalDir,
      dataDir,
      cloneFn: async (_url, dest) => {
        await runGit(['clone', '--', remoteRepo, dest]);
      },
    });
    assert.equal(res.ok, true);
    assert.equal(res.repoSlug, 'octocat/my-local');
    assert.equal(res.shortSha, remoteSha.slice(0, 7));
    assert.equal(res.restoredConfigs.length, 2);
    assert.equal(existsSync(res.backupDir), true);
    assert.equal(readFileSync(join(localDir, '.env'), 'utf8'), 'LOCAL_SECRET=123\n');
    assert.equal(readFileSync(join(localDir, 'config.local.json'), 'utf8'), '{"mode":"custom"}');

    const afterScan = await scanAllPlugins({ globalDir, dataDir });
    const converted = afterScan.plugins.find((p) => p.id === pluginId);
    assert.equal(converted.sourceType, 'managed');
    assert.equal(converted.repoSlug, 'octocat/my-local');
    assert.equal(converted.version, '1.2.0');
  } finally {
    rmSync(temp, { recursive: true, force: true });
  }
});

test('applyPendingUpdates applies staged update and clears pendingRestart flag', async () => {
  const temp = mkdtempSync(join(tmpdir(), 'agypull-pending-'));
  const globalDir = join(temp, 'global');
  const dataDir = join(temp, 'data');
  const targetDir = join(globalDir, 'locked-plugin');
  const stagedDir = join(dataDir, 'staging', 'global-locked-plugin');

  try {
    mkdirSync(targetDir, { recursive: true });
    writeFileSync(join(targetDir, 'plugin.json'), JSON.stringify({ name: 'locked-plugin', version: '1.0.0' }));
    writeFileSync(join(targetDir, '.env'), 'KEEP=yes\n');

    await initGitRepo(stagedDir, {
      'plugin.json': JSON.stringify({ name: 'locked-plugin', version: '2.0.0' }),
    });

    const pluginId = makePluginKey('global', targetDir);
    const st = readState(dataDir);
    st.pendingUpdates[pluginId] = {
      stagedPath: stagedDir,
      targetPath: targetDir,
      scope: 'global',
      dirName: 'locked-plugin',
      repoSlug: 'octocat/locked-plugin',
      repoUrl: 'https://github.com/octocat/locked-plugin.git',
      repoWebUrl: 'https://github.com/octocat/locked-plugin',
      ref: 'main',
    };
    writeState(st, dataDir);

    const res = await applyPendingUpdates({ globalDir, dataDir });
    assert.deepEqual(res.applied, [pluginId]);
    assert.equal(res.remaining.length, 0);

    const after = await scanAllPlugins({ globalDir, dataDir });
    const p = after.plugins.find((x) => x.id === pluginId);
    assert.equal(p.pendingRestart, false);
    assert.equal(p.sourceType, 'managed');
    assert.equal(p.version, '2.0.0');
    assert.equal(p.repoSlug, 'octocat/locked-plugin');
    assert.equal(readFileSync(join(targetDir, '.env'), 'utf8'), 'KEEP=yes\n');
  } finally {
    rmSync(temp, { recursive: true, force: true });
  }
});

test('mutateState serializes concurrent writes without losing keys', async () => {
  const temp = mkdtempSync(join(tmpdir(), 'agypull-state-lock-'));
  const dataDir = join(temp, 'data');
  try {
    await Promise.all(
      Array.from({ length: 10 }, (_, idx) =>
        mutateState((st) => {
          st.plugins[`k${idx}`] = { commitSha: `sha-${idx}` };
        }, dataDir)
      )
    );
    const finalState = readState(dataDir);
    assert.equal(Object.keys(finalState.plugins).length, 10);
    for (let i = 0; i < 10; i++) {
      assert.equal(finalState.plugins[`k${i}`].commitSha, `sha-${i}`);
    }
  } finally {
    rmSync(temp, { recursive: true, force: true });
  }
});

test('checkAllUpdates runs concurrently and rotates backups on repeated updates', async () => {
  const temp = mkdtempSync(join(tmpdir(), 'agypull-rotate-'));
  const globalDir = join(temp, 'global');
  const dataDir = join(temp, 'data');
  const repoA = join(temp, 'repo-a');
  const repoB = join(temp, 'repo-b');
  const repoAV2 = join(temp, 'repo-a-v2');

  try {
    mkdirSync(globalDir, { recursive: true });
    await initGitRepo(repoA, {
      'plugin.json': JSON.stringify({ name: 'plugin-a', version: '1.0.0' }),
      'old-file.txt': 'legacy',
    });
    const shaAV2 = await initGitRepo(repoAV2, {
      'plugin.json': JSON.stringify({ name: 'plugin-a', version: '2.0.0' }),
    });
    const shaB = await initGitRepo(repoB, {
      'plugin.json': JSON.stringify({ name: 'plugin-b', version: '1.0.0' }),
    });

    const instA = await installFromGitHub({
      repoUrl: 'octocat/plugin-a',
      globalDir,
      dataDir,
      cloneFn: async (_url, dest) => runGit(['clone', '--', repoA, dest]),
    });
    await installFromGitHub({
      repoUrl: 'octocat/plugin-b',
      globalDir,
      dataDir,
      cloneFn: async (_url, dest) => runGit(['clone', '--', repoB, dest]),
    });

    const checkAll = await checkAllUpdates({
      globalDir,
      dataDir,
      remoteHeadFn: async (url) => {
        if (url.includes('plugin-a')) return { commitSha: shaAV2, shortSha: shaAV2.slice(0, 7) };
        return { commitSha: shaB, shortSha: shaB.slice(0, 7) };
      },
    });
    assert.equal(checkAll.checkedCount, 2);
    assert.equal(checkAll.updatesCount, 1);

    const pluginAId = makePluginKey('global', instA.path);
    // Run 4 updates to verify backup rotation keeps at most 3 backups
    for (let i = 0; i < 4; i++) {
      await updatePlugin({
        pluginId: pluginAId,
        globalDir,
        dataDir,
        cloneFn: async (_url, dest) => runGit(['clone', '--', repoAV2, dest]),
      });
    }

    const backupsDir = join(dataDir, 'backups');
    const aBackups = readdirSync(backupsDir).filter((n) => n.startsWith('plugin-a-'));
    assert.ok(aBackups.length <= 3, `expected <=3 backups, got ${aBackups.length}`);
    assert.equal(existsSync(join(instA.path, 'old-file.txt')), false);
  } finally {
    rmSync(temp, { recursive: true, force: true });
  }
});

test('findNodeAndNpmCli resolves node runtime info', () => {
  const res = findNodeAndNpmCli();
  assert.ok(typeof res.nodePath === 'string' && res.nodePath.length > 0);
  assert.ok(typeof res.npmCli === 'string');
});
