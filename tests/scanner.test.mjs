import assert from 'node:assert/strict';
import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import test from 'node:test';
import { runGit } from '../sidecars/panel/lib/github.mjs';
import { scanAllPlugins, validatePluginDir } from '../sidecars/panel/lib/scanner.mjs';

test('validatePluginDir parses JSONC plugin.json and detects dependencies', () => {
  const root = mkdtempSync(join(tmpdir(), 'agypull-scan-'));
  try {
    writeFileSync(
      join(root, 'plugin.json'),
      `{
        // comment
        "name": "demo-plugin",
        "displayName": "Demo Plugin",
        "version": "1.0.0",
      }`
    );
    writeFileSync(
      join(root, 'package.json'),
      JSON.stringify({ name: 'demo-plugin', dependencies: { lodash: '^4.17.0' } })
    );
    const res = validatePluginDir(root);
    assert.equal(res.valid, true);
    assert.equal(res.manifest.name, 'demo-plugin');
    assert.equal(res.hasDependencies, true);
    assert.equal(res.dependencyCount, 1);
  } finally {
    rmSync(root, { recursive: true, force: true });
  }
});

test('validatePluginDir rejects directories without plugin.json', () => {
  const root = mkdtempSync(join(tmpdir(), 'agypull-invalid-'));
  try {
    const res = validatePluginDir(root);
    assert.equal(res.valid, false);
  } finally {
    rmSync(root, { recursive: true, force: true });
  }
});

test('scanAllPlugins detects unmanaged and manual GitHub git plugins', async () => {
  const temp = mkdtempSync(join(tmpdir(), 'agypull-scan-all-'));
  const globalDir = join(temp, 'global');
  const dataDir = join(temp, 'data');
  const unmanagedDir = join(globalDir, 'local-only');
  const manualGitDir = join(globalDir, 'manual-gh');

  try {
    mkdirSync(unmanagedDir, { recursive: true });
    writeFileSync(join(unmanagedDir, 'plugin.json'), JSON.stringify({ name: 'local-only' }));

    mkdirSync(manualGitDir, { recursive: true });
    writeFileSync(join(manualGitDir, 'plugin.json'), JSON.stringify({ name: 'manual-gh' }));
    await runGit(['init'], { cwd: manualGitDir });
    await runGit(['config', 'user.email', 'test@example.com'], { cwd: manualGitDir });
    await runGit(['config', 'user.name', 'Test'], { cwd: manualGitDir });
    await runGit(['add', '.'], { cwd: manualGitDir });
    await runGit(['commit', '-m', 'init'], { cwd: manualGitDir });
    await runGit(['remote', 'add', 'origin', 'https://github.com/octocat/manual-gh.git'], {
      cwd: manualGitDir,
    });

    const scan = await scanAllPlugins({ globalDir, projectRoot: '', dataDir });
    const localPlugin = scan.plugins.find((p) => p.dirName === 'local-only');
    const gitPlugin = scan.plugins.find((p) => p.dirName === 'manual-gh');

    assert.equal(localPlugin.sourceType, 'unmanaged');
    assert.equal(gitPlugin.sourceType, 'git-manual');
    assert.equal(gitPlugin.repoSlug, 'octocat/manual-gh');
    assert.equal(gitPlugin.shortSha.length, 7);
  } finally {
    rmSync(temp, { recursive: true, force: true });
  }
});
