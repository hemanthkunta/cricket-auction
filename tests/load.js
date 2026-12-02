import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import autocannon from 'autocannon';
import { WebSocket } from 'ws';
import { createAppServer } from '../server.js';

async function main() {
  const tempDir = fs.mkdtempSync(path.join(os.tmpdir(), 'ppl-load-'));
  const ctx = createAppServer({
    dbPath: path.join(tempDir, 'auction.db'),
    uploadsDir: path.join(tempDir, 'uploads'),
    backupsDir: path.join(tempDir, 'backups'),
    secret: 'load-test-secret-minimum-32-characters-long',
    logLevel: 'silent',
    backupIntervalMs: 0,
    loginRateLimitMax: 5000,
    importRateLimitMax: 5000,
  });

  await new Promise((resolve) => ctx.server.listen(0, '127.0.0.1', resolve));
  const { port } = ctx.server.address();
  const baseUrl = `http://127.0.0.1:${port}`;
  const wsUrl = `ws://127.0.0.1:${port}/ws`;

  try {
    const login = async (username, password) => {
      const r = await fetch(`${baseUrl}/api/auth/login`, {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({ username, password }),
      });
      return (r.headers.getSetCookie?.() || []).map((c) => c.split(';')[0]).join('; ');
    };

    const adminCookie = await login('admin', 'Ppl002venu');
    const spectatorCookie = await login('spectator', 'spectator123');

    // Seed team with large purse and a pending player for burst bidding
    const tRes = await fetch(`${baseUrl}/api/teams`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json', Cookie: adminCookie },
      body: JSON.stringify({ name: 'Load Titans', purse: 500_000_000 }),
    }).then((r) => r.json());
    const teamId = tRes.team.id;

    const pRes = await fetch(`${baseUrl}/api/players`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json', Cookie: adminCookie },
      body: JSON.stringify({ playerNo: 1, name: 'Load Star', role: 'All-rounder', base: 100 }),
    }).then((r) => r.json());
    await fetch(`${baseUrl}/api/auction/select`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json', Cookie: adminCookie },
      body: JSON.stringify({ playerId: pRes.player.id }),
    });

    // Connect 200 concurrent authenticated WebSocket spectators (ramped in waves of 40 so macOS somaxconn isn't overflowed)
    const CONCURRENT_SPECTATORS = 200;
    const sockets = [];
    let broadcastReceives = 0;

    for (let wave = 0; wave < CONCURRENT_SPECTATORS; wave += 40) {
      const waveCount = Math.min(40, CONCURRENT_SPECTATORS - wave);
      await Promise.all(
        Array.from({ length: waveCount }, () =>
          new Promise((resolve, reject) => {
            const ws = new WebSocket(`${wsUrl}?role=spectator`, {
              headers: { Cookie: spectatorCookie },
            });
            ws.on('message', (raw) => {
              const msg = JSON.parse(raw.toString());
              if (msg.type === 'state' && msg.event?.action === 'auction:bid') {
                broadcastReceives += 1;
              }
            });
            ws.once('open', () => {
              sockets.push(ws);
              resolve();
            });
            ws.once('error', reject);
          })
        )
      );
    }

    const cpuBefore = process.cpuUsage();
    const memBefore = process.memoryUsage();
    const startTime = Date.now();

    // Run HTTP burst bidding via autocannon while 200 spectators listen
    const result = await autocannon({
      url: `${baseUrl}/api/auction/bid`,
      method: 'POST',
      connections: 10,
      duration: 3,
      headers: {
        'Content-Type': 'application/json',
        Cookie: adminCookie,
      },
      body: JSON.stringify({ teamId, increment: 100 }),
    });

    // Brief settle for async WS frames
    await new Promise((resolve) => setTimeout(resolve, 250));
    const elapsedMs = Date.now() - startTime;
    const cpuDelta = process.cpuUsage(cpuBefore);
    const memAfter = process.memoryUsage();

    const summary = {
      concurrentWebSockets: sockets.length,
      durationMs: elapsedMs,
      httpRequests2xx: result['2xx'],
      httpErrors: result.errors + result.non2xx,
      reqPerSecAvg: result.requests.average,
      latencyMs: {
        p50: result.latency.p50,
        p95: result.latency.p97_5,
        p99: result.latency.p99,
        max: result.latency.max,
      },
      wsBroadcastFramesDelivered: broadcastReceives,
      rssMb: Math.round((memAfter.rss / (1024 * 1024)) * 10) / 10,
      heapUsedMb: Math.round((memAfter.heapUsed / (1024 * 1024)) * 10) / 10,
      rssGrowthMb: Math.round(((memAfter.rss - memBefore.rss) / (1024 * 1024)) * 10) / 10,
      cpuUserMs: Math.round(cpuDelta.user / 1000),
      cpuSystemMs: Math.round(cpuDelta.system / 1000),
    };

    console.log(JSON.stringify(summary, null, 2));

    for (const ws of sockets) {
      ws.close();
    }
    await new Promise((resolve) => setTimeout(resolve, 100));

    if (summary.httpErrors > 0 || summary.httpRequests2xx === 0 || summary.wsBroadcastFramesDelivered === 0) {
      process.exitCode = 1;
    }
  } finally {
    ctx.closeAll();
    fs.rmSync(tempDir, { recursive: true, force: true });
  }
}

main().catch((err) => {
  console.error(err);
  process.exit(1);
});
