import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { after, before, describe, it } from 'node:test';
import { WebSocket } from 'ws';
import { createAppServer } from '../server.js';
import { loadConfig } from '../src/config.js';
import { savePhotoDataUrl, savePhotoFromUrl } from '../src/uploads.js';

function mergeCookieJar(jar, setCookieHeaders = []) {
  for (const raw of setCookieHeaders) {
    const [pair, ...attrs] = raw.split(';').map((s) => s.trim());
    const eqIdx = pair.indexOf('=');
    if (eqIdx === -1) continue;
    const name = pair.slice(0, eqIdx);
    const value = pair.slice(eqIdx + 1);
    const isExpired = attrs.some((a) => /^max-age=0$/i.test(a) || /^expires=thu, 01 jan 1970/i.test(a));
    if (isExpired || value === '') {
      jar.delete(name);
    } else {
      jar.set(name, value);
    }
  }
}

function formatJar(jar) {
  return [...jar.entries()].map(([k, v]) => `${k}=${v}`).join('; ');
}

describe('Phase 2 & 5 Security, Role Isolation, Revocation, SSRF, and WebSocket Controls', () => {
  let tempDir;
  let ctx;
  let baseUrl;
  let wsBaseUrl;

  before(async () => {
    tempDir = fs.mkdtempSync(path.join(os.tmpdir(), 'ppl-security-'));
    ctx = createAppServer({
      dbPath: path.join(tempDir, 'auction.db'),
      uploadsDir: path.join(tempDir, 'uploads'),
      backupsDir: path.join(tempDir, 'backups'),
      secret: 'super-strong-test-secret-with-at-least-32-chars',
      logLevel: 'silent',
      backupIntervalMs: 0,
      loginRateLimitMax: 15,
    });
    await new Promise((resolve) => ctx.server.listen(0, '127.0.0.1', resolve));
    const { port } = ctx.server.address();
    baseUrl = `http://127.0.0.1:${port}`;
    wsBaseUrl = `ws://127.0.0.1:${port}`;
  });

  after(() => {
    ctx.closeAll();
    fs.rmSync(tempDir, { recursive: true, force: true });
  });

  it('enforces strict production configuration validation at startup', () => {
    assert.throws(
      () =>
        loadConfig({
          nodeEnv: 'production',
          env: { NODE_ENV: 'production' },
        }),
      /SESSION_SECRET/i
    );
    const defaultPasswordsCfg = loadConfig({
      nodeEnv: 'production',
      env: {
        NODE_ENV: 'production',
        SESSION_SECRET: 'x'.repeat(40),
        ADMIN_PASSWORD: 'Ppl002venu',
        SPECTATOR_PASSWORD: 'spectator123',
      },
    });
    assert.equal(defaultPasswordsCfg.seedUsers.adminPassword, 'Ppl002venu');
    assert.equal(defaultPasswordsCfg.seedUsers.spectatorPassword, 'spectator123');
    const okCfg = loadConfig({
      nodeEnv: 'production',
      env: {
        NODE_ENV: 'production',
        PORT: '8080',
        SESSION_SECRET: 'y'.repeat(40),
        ADMIN_PASSWORD: 'VeryStrongAdminPassword!99',
        SPECTATOR_PASSWORD: 'StrongSpectatorPassword!77',
        ALLOWED_ORIGINS: 'https://auction.example.com',
        TRUST_PROXY: '1',
      },
    });
    assert.equal(okCfg.port, 8080);
    assert.equal(okCfg.trustProxy, 1);
    assert.equal(okCfg.allowedOrigins.has('https://auction.example.com'), true);
  });

  it('isolates admin and spectator session cookies inside a single browser cookie jar', async () => {
    const jar = new Map();

    // Admin logs in
    const rAdmin = await fetch(`${baseUrl}/api/auth/login`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ username: 'admin', password: 'Ppl002venu' }),
    });
    assert.equal(rAdmin.status, 200);
    mergeCookieJar(jar, rAdmin.headers.getSetCookie?.() || []);

    // Spectator logs in in the same browser cookie jar
    const rSpec = await fetch(`${baseUrl}/api/auth/login`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json', Cookie: formatJar(jar) },
      body: JSON.stringify({ username: 'spectator', password: 'spectator123' }),
    });
    assert.equal(rSpec.status, 200);
    mergeCookieJar(jar, rSpec.headers.getSetCookie?.() || []);

    // Tab 1 explicitly declaring X-Auction-Role: admin stays Admin!
    const adminCheck = await fetch(`${baseUrl}/api/users`, {
      headers: { Cookie: formatJar(jar), 'X-Auction-Role': 'admin' },
    });
    assert.equal(adminCheck.status, 200);

    // Tab 2 declaring X-Auction-Role: spectator stays read-only Spectator!
    const specCheck = await fetch(`${baseUrl}/api/users`, {
      headers: { Cookie: formatJar(jar), 'X-Auction-Role': 'spectator' },
    });
    assert.equal(specCheck.status, 403);

    // Role-scoped logout only logs out spectator while keeping admin active
    const specLogout = await fetch(`${baseUrl}/api/auth/logout`, {
      method: 'POST',
      headers: {
        'Content-Type': 'application/json',
        Cookie: formatJar(jar),
        'X-Auction-Role': 'spectator',
      },
      body: JSON.stringify({ role: 'spectator' }),
    });
    assert.equal(specLogout.status, 200);
    mergeCookieJar(jar, specLogout.headers.getSetCookie?.() || []);

    const adminStillOk = await fetch(`${baseUrl}/api/users`, {
      headers: { Cookie: formatJar(jar), 'X-Auction-Role': 'admin' },
    });
    assert.equal(adminStillOk.status, 200);
  });

  it('revokes deleted user tokens immediately and closes active WebSockets, plus manages passwords and secondary admins', async () => {
    const adminLogin = await fetch(`${baseUrl}/api/auth/login`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ username: 'admin', password: 'Ppl002venu' }),
    });
    const adminCookie = (adminLogin.headers.getSetCookie?.() || [])
      .map((c) => c.split(';')[0])
      .join('; ');

    // Create extra admin & temporary spectator
    const extraAdminRes = await fetch(`${baseUrl}/api/users`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json', Cookie: adminCookie },
      body: JSON.stringify({ username: 'co_admin', password: 'CoAdminPassword!1', role: 'admin' }),
    });
    assert.equal(extraAdminRes.status, 201);
    const extraAdminId = (await extraAdminRes.json()).user.id;

    // Cannot delete self
    const selfDel = await fetch(`${baseUrl}/api/users/${(await (await fetch(`${baseUrl}/api/auth/status`, { headers: { Cookie: adminCookie } })).json()).user.id}`, {
      method: 'DELETE',
      headers: { Cookie: adminCookie },
    });
    assert.equal(selfDel.status, 403);

    // Create spectator + connect WebSocket
    const tempSpecRes = await fetch(`${baseUrl}/api/users`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json', Cookie: adminCookie },
      body: JSON.stringify({ username: 'kicked_viewer', password: 'viewpass1', role: 'spectator' }),
    });
    assert.equal(tempSpecRes.status, 201);
    const tempSpecId = (await tempSpecRes.json()).user.id;

    const specLogin = await fetch(`${baseUrl}/api/auth/login`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ username: 'kicked_viewer', password: 'viewpass1' }),
    });
    const specCookie = (specLogin.headers.getSetCookie?.() || [])
      .map((c) => c.split(';')[0])
      .join('; ');

    // Open spectator WS and verify role-filtered presence (no onlineUsernames leaked to spectator!)
    const ws = new WebSocket(`${wsBaseUrl}/ws?role=spectator`, { headers: { Cookie: specCookie } });
    const firstMsg = await new Promise((resolve, reject) => {
      ws.once('error', reject);
      ws.once('message', (d) => resolve(JSON.parse(d.toString())));
    });
    assert.equal(firstMsg.type, 'state');
    assert.equal(firstMsg.presence.onlineUsernames, undefined);

    // Admin resets kicked_viewer password -> WebSocket receives 4401 and old cookie is invalidated!
    const closePromise = new Promise((resolve) => {
      ws.once('close', (code) => resolve(code));
    });
    const resetPw = await fetch(`${baseUrl}/api/users/${tempSpecId}/password`, {
      method: 'PATCH',
      headers: { 'Content-Type': 'application/json', Cookie: adminCookie },
      body: JSON.stringify({ password: 'newviewpass2' }),
    });
    assert.equal(resetPw.status, 200);
    assert.equal(await closePromise, 4401);

    // Old spectator cookie is now rejected by API (401)
    const oldStateAttempt = await fetch(`${baseUrl}/api/state`, { headers: { Cookie: specCookie } });
    assert.equal(oldStateAttempt.status, 401);

    // Login with new password succeeds & opens new WS -> Delete user kicks WS & invalidates token
    const specRelogin = await fetch(`${baseUrl}/api/auth/login`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ username: 'kicked_viewer', password: 'newviewpass2' }),
    });
    assert.equal(specRelogin.status, 200);
    const specCookie2 = (specRelogin.headers.getSetCookie?.() || [])
      .map((c) => c.split(';')[0])
      .join('; ');
    const ws2 = new WebSocket(`${wsBaseUrl}/ws?role=spectator`, { headers: { Cookie: specCookie2 } });
    await new Promise((resolve) => ws2.once('open', resolve));
    const close2 = new Promise((resolve) => ws2.once('close', (code) => resolve(code)));

    const delSpec = await fetch(`${baseUrl}/api/users/${tempSpecId}`, {
      method: 'DELETE',
      headers: { Cookie: adminCookie },
    });
    assert.equal(delSpec.status, 200);
    assert.equal(await close2, 4401);
    assert.equal((await fetch(`${baseUrl}/api/state`, { headers: { Cookie: specCookie2 } })).status, 401);

    // Admin change own password + revert cleanly
    const badOwn = await fetch(`${baseUrl}/api/auth/password`, {
      method: 'PATCH',
      headers: { 'Content-Type': 'application/json', Cookie: adminCookie },
      body: JSON.stringify({ currentPassword: 'wrong', newPassword: 'NewAdminPassword!88' }),
    });
    assert.equal(badOwn.status, 403);

    const goodOwn = await fetch(`${baseUrl}/api/auth/password`, {
      method: 'PATCH',
      headers: { 'Content-Type': 'application/json', Cookie: adminCookie },
      body: JSON.stringify({ currentPassword: 'Ppl002venu', newPassword: 'NewAdminPassword!88' }),
    });
    assert.equal(goodOwn.status, 200);
    const rotatedCookie = (goodOwn.headers.getSetCookie?.() || [])
      .map((c) => c.split(';')[0])
      .join('; ');
    // Old admin cookie revoked after password change
    assert.equal((await fetch(`${baseUrl}/api/state`, { headers: { Cookie: adminCookie } })).status, 401);
    // Revert back so default remains intact
    await fetch(`${baseUrl}/api/auth/password`, {
      method: 'PATCH',
      headers: { 'Content-Type': 'application/json', Cookie: rotatedCookie },
      body: JSON.stringify({ currentPassword: 'NewAdminPassword!88', newPassword: 'Ppl002venu' }),
    });

    // Clean up co_admin
    const latestAdminCookie = (
      await (
        await fetch(`${baseUrl}/api/auth/login`, {
          method: 'POST',
          headers: { 'Content-Type': 'application/json' },
          body: JSON.stringify({ username: 'admin', password: 'Ppl002venu' }),
        })
      ).headers.getSetCookie?.() || []
    )
      .map((c) => c.split(';')[0])
      .join('; ');
    const delCoAdmin = await fetch(`${baseUrl}/api/users/${extraAdminId}`, {
      method: 'DELETE',
      headers: { Cookie: latestAdminCookie },
    });
    assert.equal(delCoAdmin.status, 200);
  });

  it('blocks CSRF cross-origin POSTs, untrusted WebSocket Origins, SSRF redirects, CSV formula injection, and rate-limits logins', async () => {
    const loginRes = await fetch(`${baseUrl}/api/auth/login`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ username: 'admin', password: 'Ppl002venu' }),
    });
    const adminCookie = (loginRes.headers.getSetCookie?.() || [])
      .map((c) => c.split(';')[0])
      .join('; ');

    // Cross-site CSRF Origin rejected 403
    const csrfRes = await fetch(`${baseUrl}/api/reset`, {
      method: 'POST',
      headers: {
        Origin: 'https://evil-attacker.example',
        Cookie: adminCookie,
      },
    });
    assert.equal(csrfRes.status, 403);

    // Cross-origin WebSocket rejected at upgrade handshake
    await assert.rejects(
      new Promise((resolve, reject) => {
        const evilWs = new WebSocket(`${wsBaseUrl}/ws`, {
          headers: { Origin: 'https://evil-attacker.example', Cookie: adminCookie },
        });
        evilWs.once('open', () => resolve('opened'));
        evilWs.once('error', reject);
        evilWs.once('unexpected-response', (_req, res) => reject(new Error(`HTTP_${res.statusCode}`)));
      }),
      /HTTP_403|403/
    );

    // CSV formula injection escaping check
    const csvPlayer = await fetch(`${baseUrl}/api/players`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json', Cookie: adminCookie },
      body: JSON.stringify({ name: '=CMD|calc!A0', role: 'Batter', base: 300 }),
    });
    const csvPlayerId = (await csvPlayer.json()).player.id;
    const csvText = await (
      await fetch(`${baseUrl}/api/players/export.csv`, { headers: { Cookie: adminCookie } })
    ).text();
    assert.ok(csvText.includes(`"'=CMD|calc!A0"`), 'Formula cell must be escaped with leading quote');
    await fetch(`${baseUrl}/api/players/${csvPlayerId}`, {
      method: 'DELETE',
      headers: { Cookie: adminCookie },
    });

    // SSRF direct & manual-redirect hop protection (initial private IP + 302 redirect to metadata IP 169.254.169.254)
    await assert.rejects(
      () => savePhotoFromUrl(path.join(tempDir, 'uploads'), 'http://127.0.0.1:9999/start.png', { allowLocalhost: false }),
      /not allowed/i
    );

    const realFetch = globalThis.fetch;
    globalThis.fetch = async () =>
      new Response('', {
        status: 302,
        headers: { Location: 'http://169.254.169.254/latest/meta-data/' },
      });
    try {
      await assert.rejects(
        () =>
          savePhotoFromUrl(path.join(tempDir, 'uploads'), 'https://1.1.1.1/avatar.png', {
            allowLocalhost: false,
          }),
        /not allowed/i
      );
    } finally {
      globalThis.fetch = realFetch;
    }

    // Uploads validation (JPEG/WebP headers & invalid data URLs)
    const jpegUrl = savePhotoDataUrl(
      path.join(tempDir, 'uploads'),
      `data:image/jpeg;base64,${Buffer.from([0xff, 0xd8, 0xff, 0xe0, 0x00]).toString('base64')}`
    );
    assert.ok(jpegUrl.endsWith('.jpg'));
    const webpUrl = savePhotoDataUrl(
      path.join(tempDir, 'uploads'),
      `data:image/webp;base64,${Buffer.from('RIFF\x00\x00\x00\x00WEBP').toString('base64')}`
    );
    assert.ok(webpUrl.endsWith('.webp'));
    assert.throws(() => savePhotoDataUrl(path.join(tempDir, 'uploads'), 'data:text/plain;base64,QQ=='), /JPEG, PNG, or WebP/i);

    // Login rate limiter triggers 429 on excessive brute-force attempts
    let hitRateLimit = false;
    for (let i = 0; i < 20; i += 1) {
      const r = await fetch(`${baseUrl}/api/auth/login`, {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({ username: 'admin', password: 'wrongpassword' }),
      });
      if (r.status === 429) {
        hitRateLimit = true;
        break;
      }
    }
    assert.equal(hitRateLimit, true);
  });
});
