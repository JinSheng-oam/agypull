import assert from 'node:assert/strict';
import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import test from 'node:test';
import {
  buildGitEnv,
  getLocalGitInfo,
  parseGitHubInput,
  parseGitHubRemoteOrigin,
  runGit,
  validateRef,
} from '../sidecars/panel/lib/github.mjs';

test('parseGitHubInput accepts owner/repo and full https URLs', () => {
  const a = parseGitHubInput('octocat/hello-world');
  assert.equal(a.slug, 'octocat/hello-world');
  assert.equal(a.url, 'https://github.com/octocat/hello-world.git');
  assert.equal(a.webUrl, 'https://github.com/octocat/hello-world');
  assert.equal(a.ref, '');

  const b = parseGitHubInput('https://github.com/octocat/hello-world.git');
  assert.equal(b.slug, 'octocat/hello-world');

  const c = parseGitHubInput('https://github.com/octocat/hello-world/tree/release/v1.0');
  assert.equal(c.slug, 'octocat/hello-world');
  assert.equal(c.ref, 'release/v1.0');
});

test('parseGitHubInput rejects non-GitHub hosts, credentials, and injection attempts', () => {
  assert.throws(() => parseGitHubInput(''));
  assert.throws(() => parseGitHubInput('--upload-pack=evil'));
  assert.throws(() => parseGitHubInput('http://github.com/a/b'));
  assert.throws(() => parseGitHubInput('https://evil.com/a/b'));
  assert.throws(() => parseGitHubInput('https://user:pass@github.com/a/b'));
  assert.throws(() => parseGitHubInput('octocat/../evil'));
  assert.throws(() => parseGitHubInput('https://github.com/octocat/repo?foo=bar'));
  assert.throws(
    () => parseGitHubInput('https://github.com/octocat/repo/tree/%ZZ'),
    (err) => err.code === 'INVALID_URL'
  );
});

test('validateRef blocks unsafe refs', () => {
  assert.equal(validateRef('main'), 'main');
  assert.equal(validateRef('v1.2.3-beta.1'), 'v1.2.3-beta.1');
  assert.throws(() => validateRef('-bad'));
  assert.throws(() => validateRef('a..b'));
  assert.throws(() => validateRef('branch.lock'));
  assert.throws(() => validateRef('a@{1}'));
});

test('parseGitHubRemoteOrigin handles https and ssh origins', () => {
  assert.equal(
    parseGitHubRemoteOrigin('https://github.com/foo/bar.git')?.slug,
    'foo/bar'
  );
  assert.equal(
    parseGitHubRemoteOrigin('git@github.com:foo/bar.git')?.slug,
    'foo/bar'
  );
  assert.equal(
    parseGitHubRemoteOrigin('ssh://git@github.com/foo/bar')?.slug,
    'foo/bar'
  );
  assert.equal(parseGitHubRemoteOrigin('https://gitlab.com/foo/bar.git'), null);
});

test('buildGitEnv disables interactive prompts and preserves proxy vars', () => {
  const prev = process.env.HTTPS_PROXY;
  process.env.HTTPS_PROXY = 'http://127.0.0.1:7890';
  try {
    const env = buildGitEnv();
    assert.equal(env.GIT_TERMINAL_PROMPT, '0');
    assert.equal(env.GCM_INTERACTIVE, 'never');
    assert.equal(env.HTTPS_PROXY, 'http://127.0.0.1:7890');
  } finally {
    if (prev === undefined) delete process.env.HTTPS_PROXY;
    else process.env.HTTPS_PROXY = prev;
  }
});

test('getLocalGitInfo fast reader resolves branch, commit SHA, and GitHub origin', async () => {
  const dir = mkdtempSync(join(tmpdir(), 'agypull-gitinfo-'));
  try {
    mkdirSync(dir, { recursive: true });
    writeFileSync(join(dir, 'README.md'), 'hello');
    await runGit(['init'], { cwd: dir });
    await runGit(['config', 'user.email', 'test@example.com'], { cwd: dir });
    await runGit(['config', 'user.name', 'Test'], { cwd: dir });
    await runGit(['add', '.'], { cwd: dir });
    await runGit(['commit', '-m', 'init'], { cwd: dir });
    await runGit(['remote', 'add', 'origin', 'https://github.com/octocat/fast-repo.git'], { cwd: dir });

    const info = await getLocalGitInfo(dir);
    assert.equal(info.isGit, true);
    assert.equal(info.commitSha.length, 40);
    assert.equal(info.shortSha.length, 7);
    assert.equal(info.github?.slug, 'octocat/fast-repo');
    assert.ok(info.branch.length > 0);
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
});
