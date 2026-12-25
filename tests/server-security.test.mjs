import assert from 'node:assert/strict';
import { mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import test from 'node:test';
import {
  ensureBridgeServer,
  isAllowedBridgeOrigin,
  isLoopbackBridgeHost,
  stopBridgeServer,
  verifyBridgeToken,
} from '../sidecars/panel/lib/topbar.mjs';
import {
  appendHistory,
  readState,
  writeState,
} from '../sidecars/panel/lib/paths.mjs';
import { dispatchApi, isAllowedRequest } from '../sidecars/panel/main.mjs';

test('isAllowedRequest enforces loopback Host and trusted Origins', () => {
  assert.equal(isAllowedRequest({ headers: { host: '127.0.0.1:18421' } }), true);
  assert.equal(
    isAllowedRequest({
      headers: { host: '127.0.0.1:18421', origin: 'vscode-webview://abc123' },
    }),
    true
  );
  assert.equal(
    isAllowedRequest({
      headers: { host: 'evil.example.com' },
    }),
    false
  );
  assert.equal(
    isAllowedRequest({
      headers: { host: '127.0.0.1:18421', origin: 'https://evil.example.com' },
    }),
    false
  );
  assert.equal(
    isAllowedRequest({
      headers: { host: '127.0.0.1:18421', 'sec-fetch-site': 'cross-site' },
    }),
    false
  );
});

test('auto-update settings enforce consistent dependency between autoCheckUpdates and autoUpdate', async () => {
  const temp = mkdtempSync(join(tmpdir(), 'agypull-api-'));
  const dataDir = join(temp, 'data');
  try {
    // Turning on autoUpdate forces autoCheckUpdates on
    const res1 = await dispatchApi(
      '/api/auto-update-settings',
      'POST',
      { autoUpdate: true },
      null,
      { dataDir }
    );
    const body1 = JSON.parse(res1.body);
    assert.equal(body1.ok, true);
    assert.equal(body1.autoCheckUpdates, true);
    assert.equal(body1.autoUpdate, true);

    // Turning off autoCheckUpdates must also turn off autoUpdate
    const res2 = await dispatchApi(
      '/api/auto-update-settings',
      'POST',
      { autoCheckUpdates: false },
      null,
      { dataDir }
    );
    const body2 = JSON.parse(res2.body);
    assert.equal(body2.ok, true);
    assert.equal(body2.autoCheckUpdates, false);
    assert.equal(body2.autoUpdate, false);

    // Passing both where user unchecked autoCheckUpdates while autoUpdate was previously true
    await dispatchApi('/api/auto-update-settings', 'POST', { autoUpdate: true }, null, { dataDir });
    const res3 = await dispatchApi(
      '/api/auto-update-settings',
      'POST',
      { autoCheckUpdates: false, autoUpdate: true },
      null,
      { dataDir }
    );
    const body3 = JSON.parse(res3.body);
    assert.equal(body3.autoCheckUpdates, false);
    assert.equal(body3.autoUpdate, false);
  } finally {
    rmSync(temp, { recursive: true, force: true });
  }
});

test('bridge server enforces token, CORS origin, and body limits', async () => {
  assert.equal(isLoopbackBridgeHost('127.0.0.1:12345'), true);
  assert.equal(isLoopbackBridgeHost('evil.com:12345'), false);
  assert.equal(isAllowedBridgeOrigin('vscode-webview://abc'), true);
  assert.equal(isAllowedBridgeOrigin('http://127.0.0.1:8080'), true);
  assert.equal(isAllowedBridgeOrigin('https://attacker.example'), false);
  assert.equal(verifyBridgeToken('abc', 'abc'), true);
  assert.equal(verifyBridgeToken('abc', 'abd'), false);
  assert.equal(verifyBridgeToken('', 'abc'), false);

  const bridge = await ensureBridgeServer(async (pathname) => ({
    status: 200,
    contentType: 'application/json; charset=utf-8',
    body: JSON.stringify({ ok: true, pathname }),
  }));

  try {
    // Missing token -> 403
    const unauth = await fetch(`http://127.0.0.1:${bridge.port}/api/state`);
    assert.equal(unauth.status, 403);

    // Untrusted origin -> 403
    const badOrigin = await fetch(`http://127.0.0.1:${bridge.port}/api/state`, {
      headers: {
        Origin: 'https://attacker.example',
        'X-AgyPull-Token': bridge.token,
      },
    });
    assert.equal(badOrigin.status, 403);

    // Valid token + trusted origin -> 200
    const valid = await fetch(`http://127.0.0.1:${bridge.port}/api/state`, {
      headers: {
        Origin: 'vscode-webview://test-host',
        'X-AgyPull-Token': bridge.token,
      },
    });
    assert.equal(valid.status, 200);
    const json = await valid.json();
    assert.equal(json.ok, true);
    assert.equal(json.pathname, '/api/state');

    // Oversized body -> 413
    const oversized = await fetch(`http://127.0.0.1:${bridge.port}/api/state`, {
      method: 'POST',
      headers: {
        'Content-Type': 'application/json',
        'X-AgyPull-Token': bridge.token,
      },
      body: JSON.stringify({ pad: 'x'.repeat(70_000) }),
    });
    assert.equal(oversized.status, 413);
  } finally {
    stopBridgeServer();
  }
});

test('history API lists, caps at 100 entries, and clears history', async () => {
  const temp = mkdtempSync(join(tmpdir(), 'agypull-hist-api-'));
  const dataDir = join(temp, 'data');
  try {
    const st = readState(dataDir);
    for (let i = 0; i < 105; i++) {
      appendHistory(st, {
        action: 'update',
        trigger: i % 2 === 0 ? 'auto' : 'manual',
        status: 'success',
        pluginId: `global:p${i}`,
        pluginName: `Plugin ${i}`,
        fromSha: 'aaaaaaa',
        toSha: 'bbbbbbb',
      });
    }
    writeState(st, dataDir);

    const getRes = await dispatchApi('/api/history', 'GET', {}, null, { dataDir });
    const getBody = JSON.parse(getRes.body);
    assert.equal(getBody.ok, true);
    assert.equal(getBody.history.length, 100);
    assert.equal(getBody.history[0].pluginName, 'Plugin 104');

    const clearRes = await dispatchApi('/api/history/clear', 'POST', {}, null, { dataDir });
    const clearBody = JSON.parse(clearRes.body);
    assert.equal(clearBody.ok, true);
    assert.equal(clearBody.history.length, 0);
    assert.equal(readState(dataDir).history.length, 0);
  } finally {
    rmSync(temp, { recursive: true, force: true });
  }
});
