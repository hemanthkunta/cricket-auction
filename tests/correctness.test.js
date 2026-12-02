import assert from 'node:assert/strict';
import fs from 'node:fs';
import http from 'node:http';
import os from 'node:os';
import path from 'node:path';
import { after, before, describe, it } from 'node:test';
import AdmZip from 'adm-zip';
import * as XLSX from 'xlsx';
import { createAppServer } from '../server.js';
import { formatPlayerCode } from '../src/db.js';
import { parseExcelPlayers, buildAuctionExportWorkbookBuffer } from '../src/excelImport.js';

const TINY_PNG_BASE64 =
  'iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAYAAAAfFcSJAAAADUlEQVR42mNk+M9QDwADhgGAWjR9awAAAABJRU5ErkJggg==';
const TINY_PNG_BUF = Buffer.from(TINY_PNG_BASE64, 'base64');

async function startTestServer(extraOptions = {}) {
  const tempDir = fs.mkdtempSync(path.join(os.tmpdir(), 'ppl-correctness-'));
  const ctx = createAppServer({
    dbPath: path.join(tempDir, 'auction.db'),
    uploadsDir: path.join(tempDir, 'uploads'),
    backupsDir: path.join(tempDir, 'backups'),
    secret: 'test-secret-key-for-correctness-suite-123456',
    logLevel: 'silent',
    backupIntervalMs: 0,
    ...extraOptions,
  });
  await new Promise((resolve) => ctx.server.listen(0, '127.0.0.1', resolve));
  const { port } = ctx.server.address();
  const baseUrl = `http://127.0.0.1:${port}`;
  return { tempDir, ctx, baseUrl };
}

async function loginAs(baseUrl, username, password) {
  const res = await fetch(`${baseUrl}/api/auth/login`, {
    method: 'POST',
    headers: { 'Content-Type': 'application/json' },
    body: JSON.stringify({ username, password }),
  });
  assert.equal(res.status, 200);
  const cookieHeader = (res.headers.getSetCookie?.() || [])
    .map((c) => c.split(';')[0])
    .join('; ');
  return cookieHeader;
}

async function apiReq(baseUrl, cookie, pathName, options = {}) {
  const res = await fetch(`${baseUrl}${pathName}`, {
    ...options,
    headers: {
      'Content-Type': 'application/json',
      ...(cookie ? { Cookie: cookie } : {}),
      ...(options.headers || {}),
    },
  });
  const text = await res.text();
  let json;
  try {
    json = JSON.parse(text);
  } catch {
    json = { raw: text };
  }
  return { res, json, text };
}

describe('Phase 2 & 3 Auction Correctness, Edge Cases & Concurrency', () => {
  let tempDir;
  let ctx;
  let baseUrl;
  let adminCookie;

  before(async () => {
    ({ tempDir, ctx, baseUrl } = await startTestServer());
    adminCookie = await loginAs(baseUrl, 'admin', 'Ppl002venu');
  });

  after(() => {
    ctx.closeAll();
    fs.rmSync(tempDir, { recursive: true, force: true });
  });

  it('validates money integers, floats, negative values, bid floors, and team purse protection', async () => {
    const teamA = await apiReq(baseUrl, adminCookie, '/api/teams', {
      method: 'POST',
      body: JSON.stringify({ name: 'FloatRejects', purse: 100.5 }),
    });
    assert.equal(teamA.res.status, 400);

    const negTeam = await apiReq(baseUrl, adminCookie, '/api/teams', {
      method: 'POST',
      body: JSON.stringify({ name: 'ZeroPurse', purse: 0 }),
    });
    assert.equal(negTeam.res.status, 400);

    const teamCreated = await apiReq(baseUrl, adminCookie, '/api/teams', {
      method: 'POST',
      body: JSON.stringify({ name: 'Apex Falcons', purse: 1000 }),
    });
    assert.equal(teamCreated.res.status, 201);
    const teamId = teamCreated.json.team.id;

    // Duplicate franchise name (case-insensitive)
    const dupTeam = await apiReq(baseUrl, adminCookie, '/api/teams', {
      method: 'POST',
      body: JSON.stringify({ name: 'apex falcons', purse: 2000 }),
    });
    assert.equal(dupTeam.res.status, 409);

    // Invalid player inputs (negative/float base, huge age, >100 char name)
    for (const badPlayer of [
      { name: 'BadBase', role: 'Batter', base: -10 },
      { name: 'FloatBase', role: 'Batter', base: 300.25 },
      { name: 'HugeBase', role: 'Batter', base: 2_000_000_000 },
      { name: 'YoungAge', role: 'Batter', base: 300, age: 4 },
      { name: 'OldAge', role: 'Batter', base: 300, age: 150 },
      { name: 'X'.repeat(101), role: 'Batter', base: 300 },
    ]) {
      const r = await apiReq(baseUrl, adminCookie, '/api/players', {
        method: 'POST',
        body: JSON.stringify(badPlayer),
      });
      assert.equal(r.res.status, 400);
    }

    // Valid player + Unicode name
    const p1 = await apiReq(baseUrl, adminCookie, '/api/players', {
      method: 'POST',
      body: JSON.stringify({
        playerNo: 'PPL501',
        name: 'José విరాట్ 🏏',
        age: 26,
        role: 'All-rounder',
        base: 500,
      }),
    });
    assert.equal(p1.res.status, 201);
    const playerId = p1.json.player.id;

    // Duplicate playerNo rejected
    const pDup = await apiReq(baseUrl, adminCookie, '/api/players', {
      method: 'POST',
      body: JSON.stringify({ playerNo: 501, name: 'Other Player', role: 'Batter', base: 300 }),
    });
    assert.equal(pDup.res.status, 409);

    // Select player
    const sel = await apiReq(baseUrl, adminCookie, '/api/auction/select', {
      method: 'POST',
      body: JSON.stringify({ playerId }),
    });
    assert.equal(sel.res.status, 200);

    // Undo bid when no bid exists fails cleanly
    const undoEmpty = await apiReq(baseUrl, adminCookie, '/api/auction/undo-bid', {
      method: 'POST',
    });
    assert.equal(undoEmpty.res.status, 400);

    // Selling with no bids and no direct teamId fails
    const sellEmpty = await apiReq(baseUrl, adminCookie, '/api/auction/sold', {
      method: 'POST',
      body: JSON.stringify({}),
    });
    assert.equal(sellEmpty.res.status, 400);

    // Invalid bids (negative, zero, float, NaN, below base, huge overflow, exceeding purse)
    for (const badBid of [
      { teamId, increment: -100 },
      { teamId, increment: 0 },
      { teamId, increment: 50.5 },
      { teamId, increment: 'NaN' },
      { teamId, amount: 400 },
      { teamId, increment: 2_000_000_000 },
    ]) {
      const br = await apiReq(baseUrl, adminCookie, '/api/auction/bid', {
        method: 'POST',
        body: JSON.stringify(badBid),
      });
      assert.equal(br.res.status, 400);
    }

    // Place opening bid at base (500), then cannot bid atBase again or below current bid
    const openBid = await apiReq(baseUrl, adminCookie, '/api/auction/bid', {
      method: 'POST',
      body: JSON.stringify({ teamId, atBase: true }),
    });
    assert.equal(openBid.res.status, 200);
    assert.equal(openBid.json.state.current.bid, 500);

    const openAgain = await apiReq(baseUrl, adminCookie, '/api/auction/bid', {
      method: 'POST',
      body: JSON.stringify({ teamId, atBase: true }),
    });
    assert.equal(openAgain.res.status, 400);

    const belowCurrent = await apiReq(baseUrl, adminCookie, '/api/auction/bid', {
      method: 'POST',
      body: JSON.stringify({ teamId, amount: 500 }),
    });
    assert.equal(belowCurrent.res.status, 400);

    // Cannot raise player base above active live bid
    const raiseBase = await apiReq(baseUrl, adminCookie, `/api/players/${playerId}`, {
      method: 'PATCH',
      body: JSON.stringify({ name: 'José విరాట్ 🏏', role: 'All-rounder', base: 800 }),
    });
    assert.equal(raiseBase.res.status, 409);

    // Cannot delete team holding active bid
    const delActiveTeam = await apiReq(baseUrl, adminCookie, `/api/teams/${teamId}`, {
      method: 'DELETE',
    });
    assert.equal(delActiveTeam.res.status, 409);

    // Bid +300 -> 800, then +300 -> 1100 exceeds 1000 purse
    assert.equal(
      (
        await apiReq(baseUrl, adminCookie, '/api/auction/bid', {
          method: 'POST',
          body: JSON.stringify({ teamId, increment: 300 }),
        })
      ).res.status,
      200
    );
    const overPurse = await apiReq(baseUrl, adminCookie, '/api/auction/bid', {
      method: 'POST',
      body: JSON.stringify({ teamId, increment: 300 }),
    });
    assert.equal(overPurse.res.status, 400);
    assert.match(overPurse.json.error, /remaining purse/i);

    // Concurrent double markSold: one must succeed (200), one must fail (400), spent must be 800 once!
    const [soldA, soldB] = await Promise.all([
      apiReq(baseUrl, adminCookie, '/api/auction/sold', { method: 'POST', body: '{}' }),
      apiReq(baseUrl, adminCookie, '/api/auction/sold', { method: 'POST', body: '{}' }),
    ]);
    assert.equal([soldA.res.status, soldB.res.status].sort().join(','), '200,400');

    const postSaleState = await apiReq(baseUrl, adminCookie, '/api/state');
    const updatedTeam = postSaleState.json.teams.find((t) => t.id === teamId);
    assert.equal(updatedTeam.spent, 800);

    // Undo bid after sale fails cleanly
    const undoSoldBid = await apiReq(baseUrl, adminCookie, '/api/auction/undo-bid', {
      method: 'POST',
    });
    assert.equal(undoSoldBid.res.status, 400);

    // Cannot delete team with sold players, nor shrink purse below spent
    assert.equal(
      (await apiReq(baseUrl, adminCookie, `/api/teams/${teamId}`, { method: 'DELETE' })).res.status,
      409
    );
    assert.equal(
      (
        await apiReq(baseUrl, adminCookie, `/api/teams/${teamId}`, {
          method: 'PATCH',
          body: JSON.stringify({ name: 'Apex Falcons', purse: 700 }),
        })
      ).res.status,
      400
    );

    // Undo Sold on Live Desk restores player to Pending and refunds purse cleanly
    const undoSoldRes = await apiReq(baseUrl, adminCookie, '/api/auction/undo-sold', {
      method: 'POST',
    });
    assert.equal(undoSoldRes.res.status, 200);
    const undonePlayer = undoSoldRes.json.state.players.find((p) => p.id === playerId);
    const refundedTeam = undoSoldRes.json.state.teams.find((t) => t.id === teamId);
    assert.equal(undonePlayer.status, 'Pending');
    assert.equal(undonePlayer.teamId, '');
    assert.equal(undonePlayer.finalBid, 0);
    assert.equal(undonePlayer.soldAt, null);
    assert.equal(refundedTeam.spent, 0);

    // Undo Sold when player is Pending fails
    const undoSoldAgain = await apiReq(baseUrl, adminCookie, '/api/auction/undo-sold', {
      method: 'POST',
    });
    assert.equal(undoSoldAgain.res.status, 400);

    // Mark unsold -> cannot select while Unsold -> bulk Re-queue selected -> select & sell again
    assert.equal(
      (await apiReq(baseUrl, adminCookie, '/api/auction/unsold', { method: 'POST' })).res.status,
      200
    );
    assert.equal(
      (
        await apiReq(baseUrl, adminCookie, '/api/auction/select', {
          method: 'POST',
          body: JSON.stringify({ playerId }),
        })
      ).res.status,
      400
    );
    const reqSel = await apiReq(baseUrl, adminCookie, '/api/players/requeue-selected', {
      method: 'POST',
      body: JSON.stringify({ ids: [playerId] }),
    });
    assert.equal(reqSel.res.status, 200);
    assert.equal(reqSel.json.count, 1);

    // Cleanup players/team
    await apiReq(baseUrl, adminCookie, `/api/players/${playerId}`, { method: 'DELETE' });
    await apiReq(baseUrl, adminCookie, `/api/teams/${teamId}`, { method: 'DELETE' });
  });

  it('handles messy Excel edge cases, merged/formula/error cells, 10,000-row import, and Summary integrity', async () => {
    // Reject wrong binary file type disguised as xlsx/csv and empty buffer
    assert.throws(() => parseExcelPlayers(Buffer.alloc(0), 'empty.xlsx'), /empty/i);
    assert.throws(
      () => parseExcelPlayers(Buffer.concat([Buffer.from('%PDF-1.4 dummy')]), 'fake.xlsx'),
      /Invalid spreadsheet/i
    );
    assert.throws(() => parseExcelPlayers(Buffer.from('a,b'), 'photo.png'), /Unsupported file type/i);

    // Sheet with merged vertical categorical cells, Excel error strings, negative age, huge age, formula value
    const ws = XLSX.utils.aoa_to_sheet([
      ['Player Name', 'Age', 'Role', 'Base Price'],
      ['Merged Player 1', '-25', 'Bowler', 400],
      ['Merged Player 2', 999999, '', ''],
      ['Error Cell Player', '#REF!', 'Batter', '=invalid'],
    ]);
    ws['!merges'] = [
      { s: { r: 1, c: 2 }, e: { r: 2, c: 2 } }, // vertical merge for Role ('Bowler')
      { s: { r: 1, c: 3 }, e: { r: 2, c: 3 } }, // vertical merge for Base Price (400)
    ];
    const wb = XLSX.utils.book_new();
    XLSX.utils.book_append_sheet(wb, ws, 'EdgeSheet');
    const edgeRows = parseExcelPlayers(XLSX.write(wb, { type: 'buffer', bookType: 'xlsx' }), 'edge.xlsx');
    assert.equal(edgeRows.length, 3);
    assert.equal(edgeRows[0].age, ''); // -25 rejected cleanly
    assert.equal(edgeRows[1].age, ''); // 999999 rejected cleanly
    assert.equal(edgeRows[1].role, 'Bowler'); // inherited from vertical merge
    assert.equal(edgeRows[1].base, 400); // inherited from vertical merge
    assert.equal(edgeRows[2].age, ''); // #REF! treated as blank
    assert.equal(edgeRows[2].base, 300); // invalid formula falls back to default 300

    // 10,000-row Excel stress import
    await apiReq(baseUrl, adminCookie, '/api/players/delete-all', { method: 'POST' });
    const bigRows = [['Player ID', 'Player Name', 'Role', 'Base Price']];
    for (let i = 1; i <= 10000; i += 1) {
      bigRows.push([i, `Mega Player ${i}`, 'Batter', 300]);
    }
    const bigWb = XLSX.utils.book_new();
    XLSX.utils.book_append_sheet(bigWb, XLSX.utils.aoa_to_sheet(bigRows), 'All');
    const bigBuf = XLSX.write(bigWb, { type: 'buffer', bookType: 'xlsx' });

    const startMs = Date.now();
    const bigRes = await apiReq(baseUrl, adminCookie, '/api/players/import', {
      method: 'POST',
      body: JSON.stringify({ fileName: '10k.xlsx', fileDataBase64: bigBuf.toString('base64') }),
    });
    const elapsedMs = Date.now() - startMs;
    assert.equal(bigRes.res.status, 201);
    assert.equal(bigRes.json.importedCount, 10000);
    assert.ok(elapsedMs < 15000, `Expected 10k import < 15s, took ${elapsedMs}ms`);

    // Verify ZIP photo bulk upload matches by Player ID & Player Name
    const zip = new AdmZip();
    zip.addFile('PPL001.png', TINY_PNG_BUF);
    zip.addFile('Mega Player 2.png', TINY_PNG_BUF);
    zip.addFile('not-an-image.png', Buffer.from('not valid png bytes'));
    zip.addFile('Unknown Player 999999.png', TINY_PNG_BUF);
    const zipRes = await apiReq(baseUrl, adminCookie, '/api/players/import-photos-zip', {
      method: 'POST',
      body: JSON.stringify({ zipDataBase64: zip.toBuffer().toString('base64') }),
    });
    assert.equal(zipRes.res.status, 200);
    assert.equal(zipRes.json.matchedCount, 2);
    assert.equal(zipRes.json.unmatchedCount, 2);

    // Export workbook Summary consistency check after selling 2 players
    const stateRes = await apiReq(baseUrl, adminCookie, '/api/state');
    const teams = stateRes.json.teams;
    const playerOne = stateRes.json.players.find((p) => p.playerCode === 'PPL001');
    const playerTwo = stateRes.json.players.find((p) => p.playerCode === 'PPL002');
    await apiReq(baseUrl, adminCookie, '/api/auction/select', {
      method: 'POST',
      body: JSON.stringify({ playerId: playerOne.id }),
    });
    await apiReq(baseUrl, adminCookie, '/api/auction/sold', {
      method: 'POST',
      body: JSON.stringify({ teamId: teams[0].id }),
    });
    await apiReq(baseUrl, adminCookie, '/api/auction/select', {
      method: 'POST',
      body: JSON.stringify({ playerId: playerTwo.id }),
    });
    await apiReq(baseUrl, adminCookie, '/api/auction/bid', {
      method: 'POST',
      body: JSON.stringify({ teamId: teams[1].id, increment: 700 }),
    });
    await apiReq(baseUrl, adminCookie, '/api/auction/sold', {
      method: 'POST',
      body: JSON.stringify({}),
    });

    const finalState = (await apiReq(baseUrl, adminCookie, '/api/state')).json;
    const exportBuf = buildAuctionExportWorkbookBuffer(finalState, 'all');
    const outWb = XLSX.read(exportBuf, { type: 'buffer' });
    const summaryRows = XLSX.utils.sheet_to_json(outWb.Sheets.Summary);
    const totalSpendRow = summaryRows.find((r) => r.Metric === 'Total Auction Spend');
    const soldCountRow = summaryRows.find((r) => r.Metric === 'Total Sold Members');
    assert.equal(soldCountRow.Count, 2);
    assert.equal(totalSpendRow.Count, 300 + 1000);

    await apiReq(baseUrl, adminCookie, '/api/reset', { method: 'POST' });
    assert.equal(formatPlayerCode(12), 'PPL012');
  });

  it('persists full auction state across server restart mid-auction and creates valid DB backup', async () => {
    const { tempDir: rDir, ctx: c1, baseUrl: url1 } = await startTestServer();
    const dbPath = path.join(rDir, 'auction.db');
    try {
      const cookie1 = await loginAs(url1, 'admin', 'Ppl002venu');
      const created = await apiReq(url1, cookie1, '/api/players', {
        method: 'POST',
        body: JSON.stringify({ playerNo: 77, name: 'Persist Star', role: 'Bowler', base: 400 }),
      });
      const playerId = created.json.player.id;
      const state1 = (await apiReq(url1, cookie1, '/api/state')).json;
      await apiReq(url1, cookie1, '/api/auction/select', {
        method: 'POST',
        body: JSON.stringify({ playerId }),
      });
      await apiReq(url1, cookie1, '/api/auction/bid', {
        method: 'POST',
        body: JSON.stringify({ teamId: state1.teams[0].id, increment: 500 }),
      });

      // Verify on-demand DB backup endpoint produces a valid SQLite file
      const backupRes = await fetch(`${url1}/api/admin/backup`, { headers: { Cookie: cookie1 } });
      assert.equal(backupRes.status, 200);
      const backupBuf = Buffer.from(await backupRes.arrayBuffer());
      assert.equal(backupBuf.subarray(0, 15).toString('ascii'), 'SQLite format 3');

      c1.closeAll();

      // Reopen a brand new server instance pointing to the exact same SQLite DB
      const c2 = createAppServer({
        dbPath,
        uploadsDir: path.join(rDir, 'uploads'),
        backupsDir: path.join(rDir, 'backups'),
        secret: 'test-secret-key-for-correctness-suite-123456',
        logLevel: 'silent',
        backupIntervalMs: 0,
      });
      await new Promise((resolve) => c2.server.listen(0, '127.0.0.1', resolve));
      try {
        const url2 = `http://127.0.0.1:${c2.server.address().port}`;
        const cookie2 = await loginAs(url2, 'admin', 'Ppl002venu');
        const restored = (await apiReq(url2, cookie2, '/api/state')).json;
        assert.equal(restored.started, true);
        assert.equal(restored.current.id, playerId);
        assert.equal(restored.current.bid, 900);
        assert.equal(restored.current.teamId, state1.teams[0].id);
        assert.equal(restored.players.find((p) => p.id === playerId).name, 'Persist Star');
      } finally {
        c2.closeAll();
      }
    } finally {
      fs.rmSync(rDir, { recursive: true, force: true });
    }
  });

  it('produces clear per-row photo warnings for private Google Drive links', async () => {
    const driveMock = http.createServer((_req, res) => {
      res.writeHead(200, { 'Content-Type': 'text/html; charset=utf-8' });
      res.end('<html><body>Sign in - Google Accounts</body></html>');
    });
    await new Promise((resolve) => driveMock.listen(0, '127.0.0.1', resolve));
    const drivePort = driveMock.address().port;

    const { tempDir: dDir, ctx: dCtx, baseUrl: dUrl } = await startTestServer({
      allowLocalhostImageFetch: true,
    });
    try {
      const cookie = await loginAs(dUrl, 'admin', 'Ppl002venu');
      const ws = XLSX.utils.aoa_to_sheet([
        ['Player ID', 'Player Name', 'Role', 'Base Price', 'Photos'],
        ['PPL321', 'Private Drive Player', 'Batter', 300, `http://127.0.0.1:${drivePort}/file/d/abc/view`],
      ]);
      const wb = XLSX.utils.book_new();
      XLSX.utils.book_append_sheet(wb, ws, 'Players');
      const res = await apiReq(dUrl, cookie, '/api/players/import', {
        method: 'POST',
        body: JSON.stringify({
          fileName: 'drive.xlsx',
          fileDataBase64: XLSX.write(wb, { type: 'buffer', bookType: 'xlsx' }).toString('base64'),
        }),
      });
      assert.equal(res.res.status, 201);
      assert.equal(res.json.importedCount, 1);
      assert.equal(res.json.photoWarnings.length, 1);
      assert.equal(res.json.photoWarnings[0].playerNo, 'PPL321');
      assert.match(res.json.photoWarnings[0].reason, /HTML page/i);
    } finally {
      dCtx.closeAll();
      driveMock.close();
      fs.rmSync(dDir, { recursive: true, force: true });
    }
  });
});
