import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { after, before, describe, it } from 'node:test';
import { chromium } from 'playwright';
import * as XLSX from 'xlsx';
import { createAppServer } from '../../server.js';

function getLaunchOptions() {
  const macChrome = '/Applications/Google Chrome.app/Contents/MacOS/Google Chrome';
  const executablePath =
    process.env.PLAYWRIGHT_EXECUTABLE_PATH || (fs.existsSync(macChrome) ? macChrome : undefined);
  return {
    headless: true,
    ...(executablePath ? { executablePath } : {}),
  };
}

describe('Phase 4 Playwright Browser End-to-End Auction Suite', () => {
  let tempDir;
  let ctx;
  let baseUrl;
  let browser;

  before(async () => {
    tempDir = fs.mkdtempSync(path.join(os.tmpdir(), 'ppl-e2e-'));
    ctx = createAppServer({
      dbPath: path.join(tempDir, 'auction.db'),
      uploadsDir: path.join(tempDir, 'uploads'),
      backupsDir: path.join(tempDir, 'backups'),
      secret: 'e2e-browser-test-secret-with-min-32-bytes',
      logLevel: 'silent',
      backupIntervalMs: 0,
    });
    await new Promise((resolve) => ctx.server.listen(0, '127.0.0.1', resolve));
    const { port } = ctx.server.address();
    baseUrl = `http://127.0.0.1:${port}`;
    browser = await chromium.launch(getLaunchOptions());
  });

  after(async () => {
    await browser?.close();
    ctx.closeAll();
    fs.rmSync(tempDir, { recursive: true, force: true });
  });

  it('completes full multi-browser auction flow across projector (1920x1080) and mobile viewports with zero console errors', async () => {
    const consoleErrors = [];
    const pageErrors = [];
    const badHttpResponses = [];
    const attachErrorCollectors = (page, label) => {
      page.on('console', (msg) => {
        if (msg.type() === 'error') {
          consoleErrors.push(`[${label}] ${msg.text()}`);
        }
      });
      page.on('pageerror', (err) => {
        pageErrors.push(`[${label}] ${err.message}`);
      });
      page.on('response', (res) => {
        if (res.status() === 404 || res.status() >= 500) {
          badHttpResponses.push(`[${label}] ${res.status()} ${res.url()}`);
        }
      });
    };

    const adminContext = await browser.newContext({
      viewport: { width: 1280, height: 900 },
      acceptDownloads: true,
    });
    const spectatorContext = await browser.newContext({
      viewport: { width: 1920, height: 1080 },
    });

    const adminPage = await adminContext.newPage();
    const specPage = await spectatorContext.newPage();
    attachErrorCollectors(adminPage, 'admin');
    attachErrorCollectors(specPage, 'spectator');

    try {
      // 1. Login validation, Enter -> password jump, bad password shake & clear
      await adminPage.goto(baseUrl, { waitUntil: 'domcontentloaded' });
      await adminPage.fill('#loginUsername', 'admin');
      await adminPage.press('#loginUsername', 'Enter');
      const focusedId = await adminPage.evaluate(() => document.activeElement?.id);
      assert.equal(focusedId, 'loginPassword');

      await adminPage.fill('#loginPassword', 'wrong-pass');
      await adminPage.click('#loginSubmitBtn');
      await adminPage.waitForSelector('#loginError:not([hidden])');
      assert.equal(await adminPage.inputValue('#loginUsername'), '');
      assert.equal(await adminPage.inputValue('#loginPassword'), '');
      // Reset console error collector after intentional 401 bad-password test
      consoleErrors.length = 0;

      // 2. Valid Admin sign-in
      await adminPage.fill('#loginUsername', 'admin');
      await adminPage.fill('#loginPassword', 'Ppl002venu');
      await adminPage.click('#loginSubmitBtn');
      await adminPage.waitForSelector('#appMain:not([hidden])');

      // 3. Spectator browser signs in cleanly on 1920x1080 projector viewport
      await specPage.goto(`${baseUrl}/?view=spectator`, { waitUntil: 'domcontentloaded' });
      await specPage.fill('#loginUsername', 'spectator');
      await specPage.fill('#loginPassword', 'spectator123');
      await specPage.click('#loginSubmitBtn');
      await specPage.waitForSelector('#appMain:not([hidden])');
      assert.equal(await specPage.locator('#biddingControls').isVisible(), false);

      // 4. Admin opens Players tab and imports Excel workbook
      await adminPage.click('#tab-players');
      await adminPage.click('#openImportExcelBtn');

      const importPath = path.join(tempDir, 'e2e_squad.xlsx');
      const ws = XLSX.utils.aoa_to_sheet([
        ['Player ID', 'Player Name', 'Role', 'Base Price'],
        ['PPL001', 'Aarav Opener', 'Batter', 500],
        ['PPL002', 'Vikram Paceman', 'Bowler', 400],
      ]);
      const wb = XLSX.utils.book_new();
      XLSX.utils.book_append_sheet(wb, ws, 'Players');
      fs.writeFileSync(importPath, XLSX.write(wb, { type: 'buffer', bookType: 'xlsx' }));

      await adminPage.setInputFiles('#excelFileInput', importPath);
      await adminPage.click('#importExcelSubmitBtn');
      await adminPage.waitForSelector('#importExcelResult:not([hidden])');
      const resText = await adminPage.textContent('#importExcelResult');
      assert.match(resText, /Imported 2 players/i);
      await adminPage.click('#importExcelCancelBtn');

      // 5. Return to Live Auction & select player using keyboard search + Enter
      await adminPage.click('#tab-live');
      await adminPage.fill('#livePlayerSearch', 'Vikram');
      await adminPage.waitForSelector('#liveSearchMatches:not([hidden]) button[data-select-player]');
      await adminPage.press('#livePlayerSearch', 'ArrowDown');
      await adminPage.press('#livePlayerSearch', 'Enter');
      await adminPage.waitForFunction(
        () => document.getElementById('pName')?.textContent?.includes('Vikram Paceman')
      );

      // Spectator live WebSocket sync shows Vikram Paceman immediately, and connectionBanner stays hidden!
      await specPage.waitForFunction(
        () => document.getElementById('pName')?.textContent?.includes('Vikram Paceman')
      );
      assert.equal(await adminPage.locator('#connectionBanner').isVisible(), false);
      assert.equal(await specPage.locator('#connectionBanner').isVisible(), false);

      // 6. Bid, undo bid, bid again, mark SOLD -> verify Spectator updates live
      await adminPage.click('#placeBidBtn');
      await adminPage.waitForFunction(
        () => document.getElementById('currentBid')?.textContent?.includes('900')
      );
      await specPage.waitForFunction(
        () => document.getElementById('currentBid')?.textContent?.includes('900')
      );

      await adminPage.click('#undoBidBtn');
      await adminPage.waitForFunction(
        () => document.getElementById('currentBid')?.textContent?.includes('400')
      );

      await adminPage.click('#placeBidBtn');
      await adminPage.click('#markSoldBtn');
      await adminPage.waitForSelector('#undoSoldBtn:not([hidden])');
      await specPage.waitForSelector('#soldStamp:not([hidden])');

      // 7. Undo Sold with confirmation modal -> restores Pending state
      await adminPage.click('#undoSoldBtn');
      await adminPage.waitForSelector('#confirmDialog[open]');
      await adminPage.click('#confirmOkBtn');
      await adminPage.locator('#undoSoldBtn').waitFor({ state: 'hidden' });

      // 8. Mark Unsold -> go to Players -> bulk select + Re-queue selected
      await adminPage.click('#markUnsoldBtn');
      await adminPage.waitForFunction(
        () => document.getElementById('soldStampText')?.textContent === 'UNSOLD'
      );

      await adminPage.click('#tab-players');
      const vikramCb = adminPage.locator('.player-select-checkbox').nth(1);
      await vikramCb.check();
      await adminPage.click('#requeueSelectedPlayersBtn');
      await adminPage.waitForSelector('#confirmDialog[open]');
      await adminPage.click('#confirmOkBtn');
      await adminPage.waitForFunction(
        () => document.querySelectorAll('#playersTable .pill.pending').length === 2
      );

      // 9. Select Aarav Opener & sell -> Export XLSX & CSV downloads cleanly
      await adminPage.click('#tab-live');
      await adminPage.selectOption('#playerSelect', { index: 1 });
      await adminPage.click('#placeBidBtn');
      await adminPage.click('#markSoldBtn');

      await adminPage.click('#tab-results');
      const [xlsxDownload] = await Promise.all([
        adminPage.waitForEvent('download'),
        adminPage.click('#exportExcelResultsBtn'),
      ]);
      const xlsxSaved = await xlsxDownload.path();
      assert.ok(fs.statSync(xlsxSaved).size > 1000);

      const [csvDownload] = await Promise.all([
        adminPage.waitForEvent('download'),
        adminPage.click('#exportCsvResultsBtn'),
      ]);
      const csvSaved = await csvDownload.path();
      const csvStr = fs.readFileSync(csvSaved, 'utf8');
      assert.match(csvStr, /Aarav Opener/);

      // 10. Mobile viewport responsive overflow check (390x844) + Sign out
      await specPage.setViewportSize({ width: 390, height: 844 });
      await specPage.waitForTimeout(100);
      const hasOverflow = await specPage.evaluate(
        () => document.documentElement.scrollWidth > window.innerWidth + 2
      );
      assert.equal(hasOverflow, false, 'Mobile viewport should have no horizontal scroll overflow');

      await adminPage.click('#settingsBtn');
      await adminPage.click('#logoutBtn');
      await adminPage.waitForSelector('#loginScreen:not([hidden])');

      // 11. Footer credits & Contact Us modal verification
      const footerText = await adminPage.textContent('#siteFooter');
      assert.match(footerText, /Produced by\s+Narsanolla Venu/i);
      assert.match(footerText, /All rights reserved/i);
      await adminPage.click('#contactUsBtn');
      await adminPage.waitForSelector('#contactUsDialog[open]');
      const contactText = await adminPage.textContent('#contactUsDialog');
      assert.match(contactText, /K\. Hemanth/);
      assert.match(contactText, /\+91\s*9392339856/);
      assert.match(contactText, /hemanthkuntanani999@gmail\.com/);
      assert.match(contactText, /V\. Sai Panindra/);
      assert.match(contactText, /\+91\s*6303480824/);
      assert.match(contactText, /saipanindra1234@gmail\.com/);
      await adminPage.click('#contactUsCloseBtn');

      assert.deepEqual(badHttpResponses, [], `Unexpected 404/5xx responses: ${badHttpResponses.join('; ')}`);
      assert.deepEqual(consoleErrors, [], `Unexpected console errors: ${consoleErrors.join('; ')}`);
      assert.deepEqual(pageErrors, [], `Unexpected page errors: ${pageErrors.join('; ')}`);
    } finally {
      await adminContext.close();
      await spectatorContext.close();
    }
  });
});
