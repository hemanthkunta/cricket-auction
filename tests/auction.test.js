import { describe, it, before, after } from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import http from 'node:http';
import os from 'node:os';
import path from 'node:path';
import WebSocket from 'ws';
import * as XLSX from 'xlsx';
import { createAppServer } from '../server.js';
import { savePhotoFromUrl, normalizeRemoteImageUrl } from '../src/uploads.js';

// Minimal valid 1x1 transparent PNG data URL
const SAMPLE_PNG_DATA_URL =
  'data:image/png;base64,iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAQAAAC1HAwCAAAAC0lEQVR42mNkYAAAAAYAAjCB0C8AAAAASUVORK5CYII=';

describe('PPL Season 2 Full-Stack Auction Server', () => {
  let tmpDir;
  let appServer;
  let baseUrl;
  let wsUrl;
  let authCookie = '';
  let spectatorCookie = '';

  async function request(urlPath, options = {}, cookieOverride = null) {
    const cookie = cookieOverride !== null ? cookieOverride : authCookie;
    const headers = {
      'Content-Type': 'application/json',
      ...(cookie ? { Cookie: cookie } : {}),
      ...(options.headers || {}),
    };
    const res = await fetch(`${baseUrl}${urlPath}`, { ...options, headers });
    const text = await res.text();
    let json = null;
    try {
      json = JSON.parse(text);
    } catch {
      // Non-JSON response (e.g. CSV)
    }
    return { res, text, json };
  }

  before(async () => {
    tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), 'ppl-auction-test-'));
    appServer = createAppServer({
      dbPath: path.join(tmpDir, 'test.db'),
      uploadsDir: path.join(tmpDir, 'uploads'),
      secret: 'test-session-secret',
      allowLocalhostImageFetch: true,
    });

    await new Promise((resolve) => {
      appServer.server.listen(0, '127.0.0.1', resolve);
    });
    const addr = appServer.server.address();
    baseUrl = `http://127.0.0.1:${addr.port}`;
    wsUrl = `ws://127.0.0.1:${addr.port}/ws`;
  });

  after(() => {
    appServer.closeAll();
    fs.rmSync(tmpDir, { recursive: true, force: true });
  });

  it('serves health check and frontend assets while blocking unauthenticated state/actions', async () => {
    const htmlRes = await fetch(`${baseUrl}/`);
    assert.equal(htmlRes.status, 200);
    assert.ok((await htmlRes.text()).includes('PPL Season 2 | Auction Control'));

    const cssRes = await fetch(`${baseUrl}/styles.css`);
    assert.equal(cssRes.status, 200);

    const jsRes = await fetch(`${baseUrl}/app.js`);
    assert.equal(jsRes.status, 200);

    const bgRes = await fetch(`${baseUrl}/cricker.jpeg`);
    assert.equal(bgRes.status, 200);

    const health = await request('/api/health');
    assert.equal(health.res.status, 200);
    assert.equal(health.json.ok, true);

    const unauthState = await request('/api/state', {}, '');
    assert.equal(unauthState.res.status, 401);
  });

  it('enforces admin and read-only spectator accounts for API and WebSocket access', async () => {
    const unauth = await request('/api/teams', {
      method: 'POST',
      body: JSON.stringify({ name: 'Unauthorized Team', purse: 5000 }),
    });
    assert.equal(unauth.res.status, 401);
    assert.equal(unauth.json.code, 'AUTH_REQUIRED');

    // Unauthenticated WebSocket is rejected
    const unauthWsCode = await new Promise((resolve) => {
      const badWs = new WebSocket(wsUrl);
      badWs.once('close', (code) => resolve(code));
    });
    assert.equal(unauthWsCode, 4401);

    const badLogin = await request('/api/auth/login', {
      method: 'POST',
      body: JSON.stringify({ username: 'admin', password: 'wrong' }),
    });
    assert.equal(badLogin.res.status, 401);

    // Spectator login succeeds and can read state, but cannot mutate or export CSV
    const specLogin = await request('/api/auth/login', {
      method: 'POST',
      body: JSON.stringify({ username: 'spectator', password: 'spectator123' }),
    });
    assert.equal(specLogin.res.status, 200);
    assert.equal(specLogin.json.user.role, 'spectator');
    spectatorCookie = specLogin.res.headers.get('set-cookie').split(';')[0];

    const specState = await request('/api/state', {}, spectatorCookie);
    assert.equal(specState.res.status, 200);
    assert.equal(specState.json.teams.length, 6);

    const specMutate = await request(
      '/api/teams',
      { method: 'POST', body: JSON.stringify({ name: 'Blocked Team', purse: 5000 }) },
      spectatorCookie
    );
    assert.equal(specMutate.res.status, 403);
    assert.equal(specMutate.json.code, 'FORBIDDEN');

    const specCsv = await request('/api/players/export.csv', {}, spectatorCookie);
    assert.equal(specCsv.res.status, 403);

    // Admin login succeeds with configured admin credentials
    const adminLogin = await request('/api/auth/login', {
      method: 'POST',
      body: JSON.stringify({ username: 'admin', password: 'Ppl002venu' }),
    });
    assert.equal(adminLogin.res.status, 200);
    assert.equal(adminLogin.json.authenticated, true);
    assert.equal(adminLogin.json.user.role, 'admin');

    const setCookie = adminLogin.res.headers.get('set-cookie');
    assert.ok(setCookie && setCookie.includes('ppl_session='));
    authCookie = setCookie.split(';')[0];

    // Admin can create and remove additional spectator accounts
    const createSpec = await request('/api/users', {
      method: 'POST',
      body: JSON.stringify({ username: 'audience1', password: 'watch2026' }),
    });
    assert.equal(createSpec.res.status, 201);
    assert.equal(createSpec.json.user.role, 'spectator');

    const delSpec = await request(`/api/users/${createSpec.json.user.id}`, {
      method: 'DELETE',
    });
    assert.equal(delSpec.res.status, 200);
  });

  it('registers players with validated PNG uploads, serves photos, and supports live bidding + WebSocket sync', async () => {
    // Connect an authenticated WebSocket spectator client
    const wsMessages = [];
    const ws = new WebSocket(wsUrl, {
      headers: { Cookie: spectatorCookie },
    });
    let resolveInitialState;
    const initialStateReceived = new Promise((resolve) => {
      resolveInitialState = resolve;
    });
    let resolveSoldBroadcast;
    const soldBroadcastReceived = new Promise((resolve) => {
      resolveSoldBroadcast = resolve;
    });

    ws.on('message', (raw) => {
      const parsed = JSON.parse(raw.toString());
      wsMessages.push(parsed);
      if (parsed.type === 'state') resolveInitialState();
      if (parsed.event?.action === 'auction:sold') resolveSoldBroadcast(parsed);
    });

    await new Promise((resolve, reject) => {
      ws.once('open', resolve);
      ws.once('error', reject);
    });
    await initialStateReceived;
    assert.ok(wsMessages.some((m) => m.type === 'state'));

    // Admin sees connected spectator watcher count and online username in /api/state and /api/users
    const adminPresenceState = await request('/api/state');
    assert.equal(adminPresenceState.json.connectedClients, 1);
    assert.equal(adminPresenceState.json.presence.spectatorCount, 1);
    assert.ok(adminPresenceState.json.presence.onlineUsernames.includes('spectator'));

    const adminUsersPresence = await request('/api/users');
    assert.equal(adminUsersPresence.json.presence.spectatorCount, 1);
    assert.ok(adminUsersPresence.json.presence.onlineUsernames.includes('spectator'));

    // Spectator state exposes counts only, without onlineUsernames list
    const specPresenceState = await request('/api/state', {}, spectatorCookie);
    assert.equal(specPresenceState.json.presence.spectatorCount, 1);
    assert.equal(specPresenceState.json.presence.onlineUsernames, undefined);

    // An admin tab viewing Spectator Stream View is also counted when reporting client:mode
    const adminWs = new WebSocket(wsUrl, { headers: { Cookie: authCookie } });
    await new Promise((resolve) => adminWs.once('open', resolve));
    const presenceUpdatePromise = new Promise((resolve) => {
      adminWs.on('message', (raw) => {
        const msg = JSON.parse(raw.toString());
        if (msg.type === 'presence' && msg.presence?.spectatorCount === 2) {
          resolve(msg);
        }
      });
    });
    adminWs.send(JSON.stringify({ type: 'client:mode', viewMode: 'spectator' }));
    const updatedPresenceMsg = await presenceUpdatePromise;
    assert.equal(updatedPresenceMsg.presence.spectatorCount, 2);
    adminWs.close();

    // Register player with full profile & PNG upload
    const addPlayer = await request('/api/players', {
      method: 'POST',
      body: JSON.stringify({
        name: 'Virat Test',
        fatherName: 'Prem Test',
        age: 24,
        role: 'Batter',
        battingStyle: 'Right-hand bat',
        bowlingStyle: 'Right-arm medium',
        base: 500,
        photoDataUrl: SAMPLE_PNG_DATA_URL,
      }),
    });
    assert.equal(addPlayer.res.status, 201);
    const player = addPlayer.json.player;
    assert.equal(player.playerNo, 1);
    assert.equal(player.playerCode, 'PPL001');
    assert.equal(player.fatherName, 'Prem Test');
    assert.equal(player.age, 24);
    assert.equal(player.battingStyle, 'Right-hand bat');
    assert.equal(player.bowlingStyle, 'Right-arm medium');
    assert.ok(player.photo.startsWith('/uploads/') && player.photo.endsWith('.png'));

    // Verify uploaded image is served over HTTP
    const imgRes = await fetch(`${baseUrl}${player.photo}`);
    assert.equal(imgRes.status, 200);
    assert.ok(imgRes.headers.get('content-type').includes('image/png'));

    const teams = addPlayer.json.state.teams;
    const teamA = teams[0];
    const teamB = teams[1];

    // Select player on bidding desk
    const selectRes = await request('/api/auction/select', {
      method: 'POST',
      body: JSON.stringify({ playerId: player.id }),
    });
    assert.equal(selectRes.res.status, 200);
    assert.equal(selectRes.json.state.current.id, player.id);
    assert.equal(selectRes.json.state.current.bid, 500);

    // Open bid at base price
    const openBid = await request('/api/auction/bid', {
      method: 'POST',
      body: JSON.stringify({ teamId: teamA.id, atBase: true }),
    });
    assert.equal(openBid.res.status, 200);
    assert.equal(openBid.json.state.current.bid, 500);
    assert.equal(openBid.json.state.current.teamId, teamA.id);

    // Increment bid by 1000 from teamB
    const incBid = await request('/api/auction/bid', {
      method: 'POST',
      body: JSON.stringify({ teamId: teamB.id, increment: 1000 }),
    });
    assert.equal(incBid.res.status, 200);
    assert.equal(incBid.json.state.current.bid, 1500);
    assert.equal(incBid.json.state.current.teamId, teamB.id);

    // Undo last bid -> restores teamA @ 500
    const undoRes = await request('/api/auction/undo-bid', { method: 'POST' });
    assert.equal(undoRes.res.status, 200);
    assert.equal(undoRes.json.state.current.bid, 500);
    assert.equal(undoRes.json.state.current.teamId, teamA.id);

    // Bid again +500 from teamB -> 1000, then mark SOLD
    await request('/api/auction/bid', {
      method: 'POST',
      body: JSON.stringify({ teamId: teamB.id, increment: 500 }),
    });

    const soldRes = await request('/api/auction/sold', { method: 'POST' });
    assert.equal(soldRes.res.status, 200);
    const updatedTeamB = soldRes.json.state.teams.find((t) => t.id === teamB.id);
    assert.equal(updatedTeamB.spent, 1000);
    assert.equal(soldRes.json.state.stats.sold, 1);
    assert.equal(soldRes.json.state.stats.totalSpent, 1000);
    // Sold player remains on stage so the SOLD stamp is shown on their profile
    assert.equal(soldRes.json.state.current.id, player.id);
    assert.equal(soldRes.json.state.current.bid, 1000);
    assert.equal(soldRes.json.state.current.teamId, teamB.id);

    // Cannot undo or reset bids once the player is finalized as Sold
    const undoAfterSold = await request('/api/auction/undo-bid', { method: 'POST' });
    assert.equal(undoAfterSold.res.status, 400);
    const resetAfterSold = await request('/api/auction/reset-bid', { method: 'POST' });
    assert.equal(resetAfterSold.res.status, 400);

    // Verify WebSocket received the live auction:sold broadcast
    const soldBroadcast = await soldBroadcastReceived;
    assert.ok(soldBroadcast);
    assert.equal(soldBroadcast.data.stats.totalSpent, 1000);
    assert.equal(soldBroadcast.data.current.id, player.id);

    // Cannot delete franchise with sold players
    const delTeam = await request(`/api/teams/${teamB.id}`, { method: 'DELETE' });
    assert.equal(delTeam.res.status, 409);

    // Requeue sold player -> refunds purse and clears sold stage
    const requeue = await request(`/api/players/${player.id}/requeue`, { method: 'POST' });
    assert.equal(requeue.res.status, 200);
    const refundedTeamB = requeue.json.state.teams.find((t) => t.id === teamB.id);
    assert.equal(refundedTeamB.spent, 0);
    assert.equal(requeue.json.state.current.id, '');

    // Mark Unsold -> keeps player on stage for UNSOLD stamp, then requeue all unsold clears stage
    await request('/api/auction/select', {
      method: 'POST',
      body: JSON.stringify({ playerId: player.id }),
    });
    const unsoldRes = await request('/api/auction/unsold', { method: 'POST' });
    assert.equal(unsoldRes.json.state.stats.unsold, 1);
    assert.equal(unsoldRes.json.state.current.id, player.id);

    const requeueAll = await request('/api/players/requeue-unsold', { method: 'POST' });
    assert.equal(requeueAll.json.count, 1);
    assert.equal(requeueAll.json.state.stats.pending, 1);
    assert.equal(requeueAll.json.state.current.id, '');

    // Reject duplicate player ID number / PPL code
    const dupIdRes = await request('/api/players', {
      method: 'POST',
      body: JSON.stringify({ playerNo: 'PPL001', name: 'Duplicate ID', role: 'Batter', base: 500 }),
    });
    assert.equal(dupIdRes.res.status, 409);

    // CSV export includes registered player & profile fields
    const csvRes = await request('/api/players/export.csv');
    assert.equal(csvRes.res.status, 200);
    assert.ok(
      csvRes.text.includes(
        '"Player ID","Player","Father Name","Age","Role","Batting Style","Bowling Style","Base Price","Status","Franchise","Final Bid"'
      )
    );
    assert.ok(
      csvRes.text.includes(
        '"PPL001","Virat Test","Prem Test","24","Batter","Right-hand bat","Right-arm medium","500","Pending"'
      )
    );

    // Reset clears players and uploaded photo files
    const resetRes = await request('/api/reset', { method: 'POST' });
    assert.equal(resetRes.res.status, 200);
    assert.equal(resetRes.json.state.players.length, 0);
    assert.equal(resetRes.json.state.teams.length, 6);

    const imgAfterReset = await fetch(`${baseUrl}${player.photo}`);
    assert.equal(imgAfterReset.status, 404);

    ws.close();
  });

  it('prevents bidding beyond a franchise remaining purse and rejects invalid uploads', async () => {
    const pRes = await request('/api/players', {
      method: 'POST',
      body: JSON.stringify({ name: 'Budget Check', role: 'Bowler', base: 9500 }),
    });
    const player = pRes.json.player;
    const team = pRes.json.state.teams[0];

    await request('/api/auction/select', {
      method: 'POST',
      body: JSON.stringify({ playerId: player.id }),
    });

    // 9500 + 1000 = 10500 > 10000 purse
    const overBid = await request('/api/auction/bid', {
      method: 'POST',
      body: JSON.stringify({ teamId: team.id, increment: 1000 }),
    });
    assert.equal(overBid.res.status, 400);
    assert.ok(overBid.json.error.includes('remaining purse'));

    // Reject forged/corrupted image upload
    const badPhoto = await request('/api/players', {
      method: 'POST',
      body: JSON.stringify({
        name: 'Bad Photo',
        role: 'Bowler',
        base: 500,
        photoDataUrl: 'data:image/png;base64,bm90LWEtcG5n',
      }),
    });
    assert.equal(badPhoto.res.status, 400);

    // Reject invalid age or style values
    const badAge = await request('/api/players', {
      method: 'POST',
      body: JSON.stringify({ name: 'Age Check', role: 'Batter', age: 200, base: 500 }),
    });
    assert.equal(badAge.res.status, 400);

    const badStyle = await request('/api/players', {
      method: 'POST',
      body: JSON.stringify({
        name: 'Style Check',
        role: 'Batter',
        battingStyle: 'Invalid-style',
        base: 500,
      }),
    });
    assert.equal(badStyle.res.status, 400);
  });

  it('imports players from Excel and downloads photo links with SSRF protection', async () => {
    // 1. Default SSRF protection blocks localhost/loopback links
    await assert.rejects(
      () => savePhotoFromUrl(path.join(tmpDir, 'uploads'), 'http://127.0.0.1:9999/photo.png'),
      /blocked|private|loopback|local/i
    );

    // Google Drive and Dropbox share links normalize to direct downloads
    assert.equal(
      normalizeRemoteImageUrl('https://drive.google.com/file/d/abc123XYZ/view?usp=sharing'),
      'https://drive.google.com/uc?export=download&id=abc123XYZ'
    );
    assert.equal(
      normalizeRemoteImageUrl('https://www.dropbox.com/s/testfile/avatar.jpg?dl=0'),
      'https://www.dropbox.com/s/testfile/avatar.jpg?dl=1'
    );

    // 2. Spectator cannot download template or import Excel
    const specTplRes = await fetch(`${baseUrl}/api/players/import-template.xlsx`, {
      headers: { Cookie: spectatorCookie },
    });
    assert.equal(specTplRes.status, 403);

    const specImportRes = await request(
      '/api/players/import',
      {
        method: 'POST',
        body: JSON.stringify({ fileName: 'players.xlsx', fileDataBase64: '' }),
      },
      spectatorCookie
    );
    assert.equal(specImportRes.res.status, 403);

    // 3. Admin can download sample template workbook
    const tplRes = await fetch(`${baseUrl}/api/players/import-template.xlsx`, {
      headers: { Cookie: authCookie },
    });
    assert.equal(tplRes.status, 200);
    const tplBuf = Buffer.from(await tplRes.arrayBuffer());
    const tplWb = XLSX.read(tplBuf, { type: 'buffer' });
    assert.ok(tplWb.SheetNames.length >= 1);

    // 4. Spin up local HTTP image fixture server (valid PNG + invalid non-image response)
    const pngBase64 = SAMPLE_PNG_DATA_URL.split(',')[1];
    const validPngBuf = Buffer.from(pngBase64, 'base64');
    const imgServer = http.createServer((req, res) => {
      if (req.url === '/player1.png') {
        res.writeHead(200, { 'Content-Type': 'image/png' });
        res.end(validPngBuf);
        return;
      }
      res.writeHead(200, { 'Content-Type': 'text/plain' });
      res.end('not-an-image');
    });

    await new Promise((resolve) => imgServer.listen(0, '127.0.0.1', resolve));
    const imgAddr = imgServer.address();
    const imgBaseUrl = `http://127.0.0.1:${imgAddr.port}`;

    try {
      // Build Excel workbook with:
      // - Row 1: Valid player + hyperlinked Photos cell pointing to valid PNG
      // - Row 2: Valid player + bad photo link (warns, still imports without photo)
      // - Row 3: Missing Name (skipped in errors)
      const ws = XLSX.utils.aoa_to_sheet([
        ['Player ID', 'Player Name', 'Father Name', 'Age', 'Role', 'Batting Style', 'Bowling Style', 'Base Price', 'Photos'],
        ['', 'Excel Star One', 'Ramesh One', 23, 'All-rounder', 'Right-hand bat', 'Right-arm fast', 300, 'View Photo'],
        ['PPL902', 'Excel Star Two', 'Suresh Two', 26, 'Bowler', 'Left-hand bat', 'Left-arm spin', 400, `${imgBaseUrl}/broken.txt`],
        ['', '', 'No Name Father', 21, 'Batter', 'Right-hand bat', 'None', 300, ''],
      ]);
      // Store photo URL as an Excel cell hyperlink target
      ws['I2'].l = { Target: `${imgBaseUrl}/player1.png` };

      const wb = XLSX.utils.book_new();
      XLSX.utils.book_append_sheet(wb, ws, 'Players');
      const xlsxBuf = XLSX.write(wb, { type: 'buffer', bookType: 'xlsx' });

      const importRes = await request('/api/players/import', {
        method: 'POST',
        body: JSON.stringify({
          fileName: 'squad.xlsx',
          fileDataBase64: xlsxBuf.toString('base64'),
        }),
      });

      assert.equal(importRes.res.status, 201);
      assert.equal(importRes.json.importedCount, 2);
      assert.equal(importRes.json.skippedCount, 1);
      assert.equal(importRes.json.warnings.length, 1);
      assert.equal(importRes.json.errors.length, 1);

      const importedOne = importRes.json.state.players.find((p) => p.name === 'Excel Star One');
      const importedTwo = importRes.json.state.players.find((p) => p.name === 'Excel Star Two');
      assert.ok(importedOne);
      assert.ok(importedTwo);
      assert.match(importedOne.playerCode, /^PPL\d{3}$/);
      assert.equal(importedTwo.playerCode, 'PPL902');
      assert.equal(importedOne.base, 300);
      assert.ok(importedOne.photo.startsWith('/uploads/') && importedOne.photo.endsWith('.png'));
      assert.equal(importedTwo.photo, '');

      // Downloaded photo is actually served
      const servedPhoto = await fetch(`${baseUrl}${importedOne.photo}`);
      assert.equal(servedPhoto.status, 200);
      assert.equal(Buffer.from(await servedPhoto.arrayBuffer()).equals(validPngBuf), true);

      // Also verifies Google Forms-style column headers & values (PLAYER FULL NAME, PLAYER PHOTO, RIGHT ARM)
      const gfWs = XLSX.utils.aoa_to_sheet([
        ['PLAYER ID', 'PLAYER FULL NAME ', "FATHER'S NAME ", 'AGE', 'PLAYING ROLE ', 'BATTING STYLE ', 'BOWLING STYLE ', 'PLAYER PHOTO'],
        ['PPL903', 'Forms Player', 'Mohan', 25, 'BATSMAN', 'RIGHT HAND', 'RIGHT ARM', `${imgBaseUrl}/player1.png`],
      ]);
      const gfWb = XLSX.utils.book_new();
      XLSX.utils.book_append_sheet(gfWb, gfWs, 'Form Responses 1');
      const gfBuf = XLSX.write(gfWb, { type: 'buffer', bookType: 'xlsx' });

      const gfRes = await request('/api/players/import', {
        method: 'POST',
        body: JSON.stringify({
          fileName: 'forms.xlsx',
          fileDataBase64: gfBuf.toString('base64'),
        }),
      });
      assert.equal(gfRes.res.status, 201);
      assert.equal(gfRes.json.importedCount, 1);
      const gfPlayer = gfRes.json.state.players.find((p) => p.name === 'Forms Player');
      assert.ok(gfPlayer);
      assert.equal(gfPlayer.role, 'Batter');
      assert.equal(gfPlayer.battingStyle, 'Right-hand bat');
      assert.equal(gfPlayer.bowlingStyle, 'Right-arm medium');
      assert.ok(gfPlayer.photo.startsWith('/uploads/'));
    } finally {
      await new Promise((resolve) => imgServer.close(resolve));
    }

    // Spectator cannot delete selected or all players
    const specDelSel = await request(
      '/api/players/delete-selected',
      { method: 'POST', body: JSON.stringify({ ids: ['any'] }) },
      spectatorCookie
    );
    assert.equal(specDelSel.res.status, 403);
    const specDelAll = await request('/api/players', { method: 'DELETE' }, spectatorCookie);
    assert.equal(specDelAll.res.status, 403);

    // Reject empty selection delete
    const emptyDelSel = await request('/api/players/delete-selected', {
      method: 'POST',
      body: JSON.stringify({ ids: [] }),
    });
    assert.equal(emptyDelSel.res.status, 400);

    // Sell one player and put another on stage
    const beforeDelState = (await request('/api/state')).json;
    const team0 = beforeDelState.teams[0];
    const pSell = beforeDelState.players.find((p) => p.name === 'Forms Player');
    const pStage = beforeDelState.players.find((p) => p.name === 'Excel Star One');
    const savedPhotoPath = pSell.photo;

    await request('/api/auction/select', {
      method: 'POST',
      body: JSON.stringify({ playerId: pSell.id }),
    });
    await request('/api/auction/bid', {
      method: 'POST',
      body: JSON.stringify({ teamId: team0.id, atBase: true }),
    });
    await request('/api/auction/sold', { method: 'POST' });
    await request('/api/auction/select', {
      method: 'POST',
      body: JSON.stringify({ playerId: pStage.id }),
    });

    // Delete only the selected sold player -> refunds purse, deletes photo, keeps others
    const delSelRes = await request('/api/players/delete-selected', {
      method: 'POST',
      body: JSON.stringify({ ids: [pSell.id] }),
    });
    assert.equal(delSelRes.res.status, 200);
    assert.equal(delSelRes.json.count, 1);
    assert.equal(delSelRes.json.state.teams[0].spent, 0);
    assert.ok(!delSelRes.json.state.players.some((p) => p.id === pSell.id));
    assert.ok(delSelRes.json.state.players.some((p) => p.id === pStage.id));
    const deletedImgRes = await fetch(`${baseUrl}${savedPhotoPath}`);
    assert.equal(deletedImgRes.status, 404);

    // Delete all remaining players (also clears active staged player)
    const delAllRes = await request('/api/players/delete-all', { method: 'POST' });
    assert.equal(delAllRes.res.status, 200);
    assert.ok(delAllRes.json.count >= 2);
    assert.equal(delAllRes.json.state.players.length, 0);
    assert.equal(delAllRes.json.state.current.id, '');
    assert.equal(delAllRes.json.state.teams.length, 6);
    assert.equal(delAllRes.json.state.teams[0].spent, 0);
  });

  it('imports 200 players across multiple sheets with banner title rows and messy age cells', async () => {
    const sheet1Rows = [
      ['PPL SEASON 2 AUCTION LIST'], // banner title row before real header
      ['Player ID', 'Player Full Name ', 'Father Name', 'Age', 'Playing Role ', 'Batting Style ', 'Bowling Style '],
    ];
    for (let i = 1; i <= 100; i += 1) {
      sheet1Rows.push([
        `PPL${String(i).padStart(3, '0')}`,
        `Squad Player ${i}`,
        `Father ${i}`,
        i % 2 === 0 ? `${18 + (i % 15)} yrs` : 18 + (i % 15),
        'BATSMAN',
        'RIGHT HAND',
        'RIGHT ARM',
      ]);
    }
    // Blank separator row should be silently ignored
    sheet1Rows.push(['', '', '', '', '', '', '']);

    const sheet2Rows = [
      ['Player ID', 'Player Full Name ', 'Father Name', 'Age', 'Playing Role '],
      // Duplicate PPL001 from sheet1 should merge cleanly instead of creating duplicate/error
      ['PPL001', 'Squad Player 1', 'Father 1', 19, 'BATSMAN'],
    ];
    for (let i = 101; i <= 200; i += 1) {
      sheet2Rows.push([
        `PPL${String(i).padStart(3, '0')}`,
        `Squad Player ${i}`,
        `Father ${i}`,
        'N/A',
        'ALL ROUNDER',
      ]);
    }

    const wb = XLSX.utils.book_new();
    XLSX.utils.book_append_sheet(wb, XLSX.utils.aoa_to_sheet(sheet1Rows), 'Sheet1');
    XLSX.utils.book_append_sheet(wb, XLSX.utils.aoa_to_sheet(sheet2Rows), 'Total Players');
    const buf = XLSX.write(wb, { type: 'buffer', bookType: 'xlsx' });

    const importRes = await request('/api/players/import', {
      method: 'POST',
      body: JSON.stringify({
        fileName: '200_players.xlsx',
        fileDataBase64: buf.toString('base64'),
      }),
    });

    assert.equal(importRes.res.status, 201);
    assert.equal(importRes.json.importedCount, 200);
    assert.equal(importRes.json.skippedCount, 0);
    assert.equal(importRes.json.sheetCount, 2);
    assert.equal(importRes.json.state.players.length, 200);

    // Clean up afterward
    const cleanup = await request('/api/players/delete-all', { method: 'POST' });
    assert.equal(cleanup.res.status, 200);
    assert.equal(cleanup.json.count, 200);
  });

  it('supports direct SOLD at base price without prior bidding increment', async () => {
    const createRes = await request('/api/players', {
      method: 'POST',
      body: JSON.stringify({ name: 'Direct Sale Star', role: 'Batter', base: 300 }),
    });
    assert.equal(createRes.res.status, 201);
    const player = createRes.json.player;
    const team = createRes.json.state.teams[0];
    const spentBefore = team.spent;

    await request('/api/auction/select', {
      method: 'POST',
      body: JSON.stringify({ playerId: player.id }),
    });

    // Without teamId and without any prior bid, sold fails with 400
    const missingTeamRes = await request('/api/auction/sold', { method: 'POST' });
    assert.equal(missingTeamRes.res.status, 400);

    // Direct sold with teamId succeeds at player's base price (300)
    const directSoldRes = await request('/api/auction/sold', {
      method: 'POST',
      body: JSON.stringify({ teamId: team.id }),
    });
    assert.equal(directSoldRes.res.status, 200);

    const soldPlayer = directSoldRes.json.state.players.find((p) => p.id === player.id);
    const updatedTeam = directSoldRes.json.state.teams.find((t) => t.id === team.id);
    assert.equal(soldPlayer.status, 'Sold');
    assert.equal(soldPlayer.teamId, team.id);
    assert.equal(soldPlayer.finalBid, 300);
    assert.equal(updatedTeam.spent, spentBefore + 300);
    assert.equal(directSoldRes.json.state.current.teamId, team.id);
    assert.equal(directSoldRes.json.state.current.bid, 300);
    assert.equal(directSoldRes.json.state.bidHistory[0]?.teamId, team.id);
    assert.equal(directSoldRes.json.state.bidHistory[0]?.amount, 300);

    // Add one unsold and one pending player so all statuses exist for Excel export
    const pUnsold = (
      await request('/api/players', {
        method: 'POST',
        body: JSON.stringify({ name: 'Unsold Sample', role: 'Bowler', base: 300 }),
      })
    ).json.player;
    await request('/api/auction/select', {
      method: 'POST',
      body: JSON.stringify({ playerId: pUnsold.id }),
    });
    await request('/api/auction/unsold', { method: 'POST' });

    await request('/api/players', {
      method: 'POST',
      body: JSON.stringify({ name: 'Pending Sample', role: 'All-rounder', base: 300 }),
    });

    // Spectator cannot export Excel
    const specXlsx = await fetch(`${baseUrl}/api/players/export.xlsx?status=all`, {
      headers: { Cookie: spectatorCookie },
    });
    assert.equal(specXlsx.status, 403);

    // Admin exports full multi-sheet Excel workbook + status-specific sheets
    const allXlsxRes = await fetch(`${baseUrl}/api/players/export.xlsx?status=all`, {
      headers: { Cookie: authCookie },
    });
    assert.equal(allXlsxRes.status, 200);
    const allWb = XLSX.read(Buffer.from(await allXlsxRes.arrayBuffer()), { type: 'buffer' });
    assert.deepEqual(allWb.SheetNames, [
      'Summary',
      'All Players',
      'Sold Members',
      'Unsold Members',
      'Pending Members',
      'Franchises',
    ]);
    assert.equal(XLSX.utils.sheet_to_json(allWb.Sheets['Sold Members']).length, 1);
    assert.equal(XLSX.utils.sheet_to_json(allWb.Sheets['Unsold Members']).length, 1);
    assert.equal(XLSX.utils.sheet_to_json(allWb.Sheets['Pending Members']).length, 1);

    const soldXlsxRes = await fetch(`${baseUrl}/api/players/export.xlsx?status=sold`, {
      headers: { Cookie: authCookie },
    });
    assert.equal(soldXlsxRes.status, 200);
    const soldWb = XLSX.read(Buffer.from(await soldXlsxRes.arrayBuffer()), { type: 'buffer' });
    assert.deepEqual(soldWb.SheetNames, ['Sold Members']);
    assert.equal(XLSX.utils.sheet_to_json(soldWb.Sheets['Sold Members'])[0]['Player Name'], 'Direct Sale Star');
  });
});
