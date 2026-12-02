import http from 'node:http';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import express from 'express';
import { WebSocketServer, WebSocket } from 'ws';
import { AuctionDatabase, DomainError } from './src/db.js';
import { createAuth } from './src/auth.js';
import {
  savePhotoDataUrl,
  savePhotoFromUrl,
  extractAndMatchZipPhotos,
  deleteUploadFile,
} from './src/uploads.js';
import {
  parseExcelPlayers,
  buildTemplateWorkbookBuffer,
  buildAuctionExportWorkbookBuffer,
} from './src/excelImport.js';

const __filename = fileURLToPath(import.meta.url);
const __dirname = path.dirname(__filename);

/**
 * Builds the Express + WebSocket + SQLite auction server.
 * Accepts optional overrides for testing.
 */
export function createAppServer(options = {}) {
  const dbPath = options.dbPath || process.env.DB_PATH || path.join(__dirname, 'data', 'auction.db');
  const uploadsDir =
    options.uploadsDir || process.env.UPLOADS_DIR || path.join(__dirname, 'data', 'uploads');
  const publicDir = options.publicDir || path.join(__dirname, 'public');

  const db = new AuctionDatabase(dbPath, options.seedUsers);
  const auth = createAuth({
    db,
    secret: options.secret,
  });

  const app = express();
  app.disable('x-powered-by');
  app.use(express.json({ limit: '50mb' }));

  app.use((_req, res, next) => {
    res.setHeader('X-Content-Type-Options', 'nosniff');
    next();
  });

  const server = http.createServer(app);
  const wss = new WebSocketServer({ server, path: '/ws' });

  function getPresenceStats() {
    let totalClients = 0;
    let adminCount = 0;
    let spectatorCount = 0;
    const usernames = new Set();

    for (const client of wss.clients) {
      if (client.readyState !== WebSocket.OPEN) continue;
      totalClients += 1;
      const isWatcher =
        client.user?.role === 'spectator' || client.viewMode === 'spectator';
      if (isWatcher) {
        spectatorCount += 1;
      } else {
        adminCount += 1;
      }
      if (client.user?.username) {
        usernames.add(client.user.username);
      }
    }

    return {
      totalClients,
      adminCount,
      spectatorCount,
      onlineUsernames: [...usernames],
    };
  }

  function buildPresenceForRole(role, stats = getPresenceStats()) {
    if (role === 'admin') return stats;
    return {
      totalClients: stats.totalClients,
      adminCount: stats.adminCount,
      spectatorCount: stats.spectatorCount,
    };
  }

  function broadcastState(event = null) {
    const data = db.getFullState();
    const stats = getPresenceStats();
    const adminPayload = JSON.stringify({
      type: 'state',
      data,
      connectedClients: stats.totalClients,
      presence: stats,
      event,
    });
    const publicPayload = JSON.stringify({
      type: 'state',
      data,
      connectedClients: stats.totalClients,
      presence: buildPresenceForRole('spectator', stats),
      event,
    });

    for (const client of wss.clients) {
      if (client.readyState === WebSocket.OPEN) {
        client.send(client.user?.role === 'admin' ? adminPayload : publicPayload);
      }
    }
  }

  function broadcastPresence() {
    const stats = getPresenceStats();
    const adminPayload = JSON.stringify({
      type: 'presence',
      connectedClients: stats.totalClients,
      presence: stats,
    });
    const publicPayload = JSON.stringify({
      type: 'presence',
      connectedClients: stats.totalClients,
      presence: buildPresenceForRole('spectator', stats),
    });

    for (const client of wss.clients) {
      if (client.readyState === WebSocket.OPEN) {
        client.send(client.user?.role === 'admin' ? adminPayload : publicPayload);
      }
    }
  }

  function disconnectUserSockets(userId, reason = 'Session revoked') {
    if (!userId) return 0;
    let closedCount = 0;
    for (const client of wss.clients) {
      if (client.user?.id === userId) {
        closedCount += 1;
        try {
          if (client.readyState === WebSocket.OPEN) {
            client.send(JSON.stringify({ type: 'auth:revoked', reason }));
          }
          client.close(4401, reason);
        } catch {
          client.terminate();
        }
      }
    }
    if (closedCount > 0) broadcastPresence();
    return closedCount;
  }

  wss.on('connection', (ws, req) => {
    const session = auth.getSession(req);
    if (!session) {
      ws.close(4401, 'Authentication required');
      return;
    }
    ws.user = session;
    ws.viewMode = session.role === 'spectator' ? 'spectator' : 'control';
    ws.isAlive = true;
    ws.on('pong', () => {
      ws.isAlive = true;
    });

    const stats = getPresenceStats();
    ws.send(
      JSON.stringify({
        type: 'state',
        data: db.getFullState(),
        connectedClients: stats.totalClients,
        presence: buildPresenceForRole(session.role, stats),
      })
    );
    broadcastPresence();

    ws.on('message', (raw) => {
      ws.isAlive = true;
      try {
        const msg = JSON.parse(raw.toString());
        if (msg?.type === 'client:mode' && session.role === 'admin') {
          const nextMode = msg.viewMode === 'spectator' ? 'spectator' : 'control';
          if (ws.viewMode !== nextMode) {
            ws.viewMode = nextMode;
            broadcastPresence();
          }
        }
      } catch {
        // Ignore non-JSON frames
      }
    });

    ws.on('close', () => {
      broadcastPresence();
    });
  });

  // Periodic WebSocket heartbeat keeps idle client streams open and prunes stale sockets
  const wsHeartbeatTimer = setInterval(() => {
    let pruned = false;
    for (const client of wss.clients) {
      if (client.isAlive === false) {
        client.terminate();
        pruned = true;
        continue;
      }
      client.isAlive = false;
      try {
        client.ping();
      } catch {
        client.terminate();
        pruned = true;
      }
    }
    if (pruned) broadcastPresence();
  }, 15000);
  wsHeartbeatTimer.unref();

  // --- Static files ---
  app.use('/uploads', express.static(uploadsDir, { fallthrough: true, maxAge: '7d' }));
  app.use(
    express.static(publicDir, {
      setHeaders: (res) => {
        res.setHeader('Cache-Control', 'no-cache');
      },
    })
  );

  // --- Health, Auth & Read endpoints ---
  app.get('/api/health', (_req, res) => {
    const stats = getPresenceStats();
    res.json({ ok: true, clients: stats.totalClients, spectators: stats.spectatorCount });
  });

  app.get('/api/auth/status', auth.statusHandler);
  app.post('/api/auth/login', auth.loginHandler);
  app.post('/api/auth/logout', (req, res) => {
    const session = auth.getSession(req);
    auth.logoutHandler(req, res);
    if (session?.id) {
      for (const client of wss.clients) {
        if (
          client.user?.id === session.id &&
          (!session.jti || client.user?.jti === session.jti || !client.user?.jti)
        ) {
          try {
            if (client.readyState === WebSocket.OPEN) {
              client.send(JSON.stringify({ type: 'auth:revoked', reason: 'Signed out' }));
            }
            client.close(4401, 'Signed out');
          } catch {
            client.terminate();
          }
        }
      }
      broadcastPresence();
    }
  });

  app.patch('/api/auth/password', auth.requireAuth, (req, res, next) => {
    try {
      const { currentPassword, newPassword } = req.body || {};
      const updatedUser = db.changeOwnPassword(req.user.id, currentPassword, newPassword);
      if (req.user.jti) auth.revokeJti(req.user.jti, req.user.iat);
      disconnectUserSockets(req.user.id, 'Password changed');
      auth.issueSessionCookies(req, res, updatedUser);
      res.json({
        ok: true,
        user: {
          id: updatedUser.id,
          username: updatedUser.username,
          role: updatedUser.role,
        },
      });
    } catch (err) {
      next(err);
    }
  });

  app.get('/api/state', auth.requireAuth, (req, res) => {
    const stats = getPresenceStats();
    res.json({
      ...db.getFullState(),
      connectedClients: stats.totalClients,
      presence: buildPresenceForRole(req.user?.role, stats),
    });
  });

  app.get('/api/players/export.csv', auth.requireAdmin, (_req, res) => {
    const csv = db.exportPlayersCsv();
    res.setHeader('Content-Type', 'text/csv; charset=utf-8');
    res.setHeader('Content-Disposition', 'attachment; filename="PPL_Auction_Results.csv"');
    res.send(csv);
  });

  app.get('/api/players/export.xlsx', auth.requireAdmin, (req, res) => {
    const rawStatus = String(req.query.status || 'all').trim().toLowerCase();
    const status = ['all', 'sold', 'unsold', 'pending'].includes(rawStatus) ? rawStatus : 'all';
    const buf = buildAuctionExportWorkbookBuffer(db.getFullState(), status);
    const filename =
      status === 'all'
        ? 'PPL_Auction_All_Data.xlsx'
        : `PPL_Auction_${status.charAt(0).toUpperCase()}${status.slice(1)}.xlsx`;
    res.setHeader(
      'Content-Type',
      'application/vnd.openxmlformats-officedocument.spreadsheetml.sheet'
    );
    res.setHeader('Content-Disposition', `attachment; filename="${filename}"`);
    res.send(buf);
  });

  // --- Admin User / Spectator Account Management ---
  app.get('/api/users', auth.requireAdmin, (_req, res) => {
    res.json({ users: db.listUsers(), presence: getPresenceStats() });
  });

  app.post('/api/users', auth.requireAdmin, (req, res, next) => {
    try {
      const user = db.createUser(req.body || {});
      res.status(201).json({ user, users: db.listUsers(), presence: getPresenceStats() });
    } catch (err) {
      next(err);
    }
  });

  app.patch('/api/users/:id/password', auth.requireAdmin, (req, res, next) => {
    try {
      const { password } = req.body || {};
      const updated = db.resetUserPassword(req.params.id, password);
      disconnectUserSockets(req.params.id, 'Password reset by administrator');
      if (updated.id === req.user.id) {
        if (req.user.jti) auth.revokeJti(req.user.jti, req.user.iat);
        auth.issueSessionCookies(req, res, updated);
      }
      res.json({
        ok: true,
        user: { id: updated.id, username: updated.username, role: updated.role },
        users: db.listUsers(),
        presence: getPresenceStats(),
      });
    } catch (err) {
      next(err);
    }
  });

  app.delete('/api/users/:id', auth.requireAdmin, (req, res, next) => {
    try {
      db.deleteUser(req.params.id, req.user.id);
      disconnectUserSockets(req.params.id, 'Account removed');
      res.json({ ok: true, users: db.listUsers(), presence: getPresenceStats() });
    } catch (err) {
      next(err);
    }
  });

  // --- Mutating Control Room endpoints (Admin only) ---
  app.post('/api/teams', auth.requireAdmin, (req, res, next) => {
    try {
      const team = db.addTeam(req.body || {});
      broadcastState({ action: 'team:added', summary: `Added franchise ${team.name}` });
      res.status(201).json({ team, state: db.getFullState() });
    } catch (err) {
      next(err);
    }
  });

  app.patch('/api/teams/:id', auth.requireAdmin, (req, res, next) => {
    try {
      const team = db.updateTeam(req.params.id, req.body || {});
      broadcastState({ action: 'team:updated', summary: `Updated franchise ${team.name}` });
      res.json({ team, state: db.getFullState() });
    } catch (err) {
      next(err);
    }
  });

  app.delete('/api/teams/:id', auth.requireAdmin, (req, res, next) => {
    try {
      const team = db.deleteTeam(req.params.id);
      broadcastState({ action: 'team:deleted', summary: `Removed franchise ${team.name}` });
      res.json({ ok: true, state: db.getFullState() });
    } catch (err) {
      next(err);
    }
  });

  app.get('/api/players/import-template.xlsx', auth.requireAdmin, (_req, res) => {
    const buf = buildTemplateWorkbookBuffer();
    res.setHeader(
      'Content-Type',
      'application/vnd.openxmlformats-officedocument.spreadsheetml.sheet'
    );
    res.setHeader('Content-Disposition', 'attachment; filename="PPL_Players_Template.xlsx"');
    res.send(buf);
  });

  app.post('/api/players/import', auth.requireAdmin, async (req, res, next) => {
    try {
      req.setTimeout(0);
      res.setTimeout(0);

      const rawData = String(req.body?.fileDataBase64 || '').trim();
      if (!rawData) {
        throw new DomainError('Please select an Excel (.xlsx/.xls) or CSV file to upload.');
      }
      const base64 = rawData.replace(/^data:[^;]+;base64,/i, '').replace(/\s+/g, '');
      const buffer = Buffer.from(base64, 'base64');
      const rows = parseExcelPlayers(buffer, String(req.body?.fileName || ''));

      const warnings = [];
      const photoWarnings = [];
      const errors = [];
      const downloadedPhotos = new Array(rows.length).fill('');

      // Fetch remote image links concurrently (up to 12 at once) so 200+ player sheets finish quickly
      let cursor = 0;
      const workerCount = Math.min(12, rows.length);
      await Promise.all(
        Array.from({ length: workerCount }, async () => {
          while (cursor < rows.length) {
            const idx = cursor;
            cursor += 1;
            const row = rows[idx];
            if (!row.name || !row.photoLink) continue;
            try {
              downloadedPhotos[idx] = await savePhotoFromUrl(uploadsDir, row.photoLink, {
                allowLocalhost: Boolean(options.allowLocalhostImageFetch),
                timeoutMs: 5000,
              });
            } catch (err) {
              const label = row.rowLabel || `Row ${row.rowNumber}`;
              warnings.push(`${label} (${row.name}): photo link skipped (${err.message})`);
              photoWarnings.push({
                rowLabel: label,
                playerNo: row.playerNo || '',
                name: row.name,
                photoLink: row.photoLink,
                reason: err.message,
              });
            }
          }
        })
      );

      const bulkResult = db.addPlayersBulk(
        rows.map((row, idx) => ({
          index: idx,
          rowLabel: row.rowLabel || `Row ${row.rowNumber}`,
          playerNo: row.playerNo,
          name: row.name,
          fatherName: row.fatherName,
          age: row.age,
          role: row.role,
          battingStyle: row.battingStyle,
          bowlingStyle: row.bowlingStyle,
          base: row.base,
          photoUrl: downloadedPhotos[idx],
        }))
      );

      const importedCount = bulkResult.importedCount;
      const photosSaved = bulkResult.inserted.filter((r) => Boolean(r.photoUrl)).length;
      for (const fail of bulkResult.errors) {
        if (fail.photoUrl) deleteUploadFile(uploadsDir, fail.photoUrl);
        errors.push(`${fail.rowLabel}${fail.name ? ` (${fail.name})` : ''}: ${fail.message}`);
      }

      if (importedCount > 0) {
        broadcastState({
          action: 'players:imported',
          summary: `Imported ${importedCount} player${importedCount === 1 ? '' : 's'} from Excel`,
        });
      }

      res.status(201).json({
        importedCount,
        totalRows: rows.length,
        sheetCount: rows[0]?.sheetCount || 1,
        photosSaved,
        skippedCount: errors.length,
        warnings,
        photoWarnings,
        errors,
        state: db.getFullState(),
      });
    } catch (err) {
      next(err);
    }
  });

  app.post('/api/players/import-photos-zip', auth.requireAdmin, (req, res, next) => {
    try {
      const rawData = String(req.body?.zipDataBase64 || '').trim();
      if (!rawData) {
        throw new DomainError('Please choose a .zip file containing player photos.');
      }
      const base64 = rawData.replace(/^data:[^;]+;base64,/i, '').replace(/\s+/g, '');
      const zipBuffer = Buffer.from(base64, 'base64');
      const players = db.getFullState().players;
      const result = extractAndMatchZipPhotos(uploadsDir, zipBuffer, players);

      const applied = [];
      for (const item of result.matched) {
        try {
          const { previousPhoto } = db.updatePlayerPhoto(item.playerId, item.photoUrl);
          if (previousPhoto) deleteUploadFile(uploadsDir, previousPhoto);
          applied.push(item);
        } catch (err) {
          deleteUploadFile(uploadsDir, item.photoUrl);
          result.unmatched.push({ fileName: item.fileName, reason: err.message });
        }
      }

      if (applied.length > 0) {
        broadcastState({
          action: 'players:photos-imported',
          summary: `Updated photos for ${applied.length} player${applied.length === 1 ? '' : 's'}`,
        });
      }

      res.status(200).json({
        matchedCount: applied.length,
        unmatchedCount: result.unmatched.length,
        matched: applied,
        unmatched: result.unmatched,
        state: db.getFullState(),
      });
    } catch (err) {
      next(err);
    }
  });

  app.post('/api/players', auth.requireAdmin, (req, res, next) => {
    try {
      const {
        playerNo,
        name,
        fatherName,
        age,
        role,
        battingStyle,
        bowlingStyle,
        base,
        photoDataUrl,
      } = req.body || {};
      const photoUrl = photoDataUrl ? savePhotoDataUrl(uploadsDir, photoDataUrl) : '';
      try {
        const player = db.addPlayer({
          playerNo,
          name,
          fatherName,
          age,
          role,
          battingStyle,
          bowlingStyle,
          base,
          photoUrl,
        });
        broadcastState({
          action: 'player:added',
          summary: `Registered ${player.playerCode} ${player.name}`,
        });
        res.status(201).json({ player, state: db.getFullState() });
      } catch (err) {
        if (photoUrl) deleteUploadFile(uploadsDir, photoUrl);
        throw err;
      }
    } catch (err) {
      next(err);
    }
  });

  app.patch('/api/players/:id', auth.requireAdmin, (req, res, next) => {
    try {
      const {
        playerNo,
        name,
        fatherName,
        age,
        role,
        battingStyle,
        bowlingStyle,
        base,
        photoDataUrl,
        removePhoto,
      } = req.body || {};
      let photoUrl;
      if (removePhoto) {
        photoUrl = '';
      } else if (photoDataUrl) {
        photoUrl = savePhotoDataUrl(uploadsDir, photoDataUrl);
      }

      try {
        const { player, previousPhoto } = db.updatePlayer(req.params.id, {
          playerNo,
          name,
          fatherName,
          age,
          role,
          battingStyle,
          bowlingStyle,
          base,
          photoUrl,
        });
        if (previousPhoto) deleteUploadFile(uploadsDir, previousPhoto);
        broadcastState({ action: 'player:updated', summary: `Updated ${player.name}` });
        res.json({ player, state: db.getFullState() });
      } catch (err) {
        if (photoUrl) deleteUploadFile(uploadsDir, photoUrl);
        throw err;
      }
    } catch (err) {
      next(err);
    }
  });

  app.post('/api/players/:id/requeue', auth.requireAdmin, (req, res, next) => {
    try {
      const player = db.requeuePlayer(req.params.id);
      broadcastState({ action: 'player:requeued', summary: `Moved ${player.name} back to Pending` });
      res.json({ player, state: db.getFullState() });
    } catch (err) {
      next(err);
    }
  });

  app.post('/api/players/requeue-unsold', auth.requireAdmin, (_req, res, next) => {
    try {
      const { count } = db.requeueAllUnsold();
      broadcastState({
        action: 'players:requeued-unsold',
        summary: `Re-queued ${count} unsold player${count === 1 ? '' : 's'}`,
      });
      res.json({ count, state: db.getFullState() });
    } catch (err) {
      next(err);
    }
  });

  app.post('/api/players/requeue-selected', auth.requireAdmin, (req, res, next) => {
    try {
      const { count } = db.requeueSelectedPlayers(req.body?.ids);
      broadcastState({
        action: 'players:requeued-selected',
        summary: `Re-queued ${count} selected player${count === 1 ? '' : 's'}`,
      });
      res.json({ count, state: db.getFullState() });
    } catch (err) {
      next(err);
    }
  });

  const handleDeleteAllPlayers = (_req, res, next) => {
    try {
      const { count, photoUrls } = db.deleteAllPlayers();
      for (const url of photoUrls) {
        deleteUploadFile(uploadsDir, url);
      }
      if (count > 0) {
        broadcastState({
          action: 'players:deleted-all',
          summary: `Deleted all ${count} player${count === 1 ? '' : 's'}`,
        });
      }
      res.json({ count, state: db.getFullState() });
    } catch (err) {
      next(err);
    }
  };

  app.delete('/api/players', auth.requireAdmin, handleDeleteAllPlayers);
  app.post('/api/players/delete-all', auth.requireAdmin, handleDeleteAllPlayers);

  app.post('/api/players/delete-selected', auth.requireAdmin, (req, res, next) => {
    try {
      const { count, photoUrls } = db.deleteSelectedPlayers(req.body?.ids);
      for (const url of photoUrls) {
        deleteUploadFile(uploadsDir, url);
      }
      if (count > 0) {
        broadcastState({
          action: 'players:deleted-selected',
          summary: `Deleted ${count} selected player${count === 1 ? '' : 's'}`,
        });
      }
      res.json({ count, state: db.getFullState() });
    } catch (err) {
      next(err);
    }
  });

  app.delete('/api/players/:id', auth.requireAdmin, (req, res, next) => {
    try {
      const { deleted, photoUrl } = db.deletePlayer(req.params.id);
      if (photoUrl) deleteUploadFile(uploadsDir, photoUrl);
      broadcastState({ action: 'player:deleted', summary: `Deleted ${deleted.name}` });
      res.json({ ok: true, state: db.getFullState() });
    } catch (err) {
      next(err);
    }
  });

  app.post('/api/auction/select', auth.requireAdmin, (req, res, next) => {
    try {
      const player = db.selectPlayer(req.body?.playerId || '');
      broadcastState({
        action: 'auction:select',
        summary: player ? `On the block: ${player.name}` : 'Cleared active player',
      });
      res.json({ state: db.getFullState() });
    } catch (err) {
      next(err);
    }
  });

  app.post('/api/auction/bid', auth.requireAdmin, (req, res, next) => {
    try {
      const result = db.placeBid(req.body || {});
      broadcastState({
        action: 'auction:bid',
        summary: `${result.team.name} bid ₹${result.amount.toLocaleString('en-IN')} for ${result.player.name}`,
      });
      res.json({ state: db.getFullState() });
    } catch (err) {
      next(err);
    }
  });

  app.post('/api/auction/undo-bid', auth.requireAdmin, (_req, res, next) => {
    try {
      db.undoLastBid();
      broadcastState({ action: 'auction:undo-bid', summary: 'Undid last bid' });
      res.json({ state: db.getFullState() });
    } catch (err) {
      next(err);
    }
  });

  app.post('/api/auction/reset-bid', auth.requireAdmin, (_req, res, next) => {
    try {
      db.resetBid();
      broadcastState({ action: 'auction:reset-bid', summary: 'Reset current bid' });
      res.json({ state: db.getFullState() });
    } catch (err) {
      next(err);
    }
  });

  app.post('/api/auction/sold', auth.requireAdmin, (req, res, next) => {
    try {
      const result = db.markSold(req.body || {});
      broadcastState({
        action: 'auction:sold',
        summary: `SOLD! ${result.player.name} to ${result.team.name} for ₹${result.finalBid.toLocaleString('en-IN')}`,
      });
      res.json({ state: db.getFullState() });
    } catch (err) {
      next(err);
    }
  });

  app.post('/api/auction/undo-sold', auth.requireAdmin, (_req, res, next) => {
    try {
      const result = db.undoSold();
      broadcastState({
        action: 'auction:undo-sold',
        summary: `Undid sale for ${result.player.name}`,
      });
      res.json({ state: db.getFullState() });
    } catch (err) {
      next(err);
    }
  });

  app.post('/api/auction/unsold', auth.requireAdmin, (_req, res, next) => {
    try {
      const result = db.markUnsold();
      broadcastState({
        action: 'auction:unsold',
        summary: `${result.player.name} marked Unsold`,
      });
      res.json({ state: db.getFullState() });
    } catch (err) {
      next(err);
    }
  });

  app.post('/api/reset', auth.requireAdmin, (_req, res, next) => {
    try {
      const { photoUrls } = db.resetAll();
      for (const url of photoUrls) {
        deleteUploadFile(uploadsDir, url);
      }
      broadcastState({ action: 'auction:reset', summary: 'Reset auction data to 6 demo franchises' });
      res.json({ state: db.getFullState() });
    } catch (err) {
      next(err);
    }
  });

  // Error handler
  app.use((err, _req, res, _next) => {
    if (err instanceof DomainError) {
      return res.status(err.status).json({ error: err.message });
    }
    if (err?.type === 'entity.too.large') {
      return res.status(413).json({ error: 'Payload too large. Please use a smaller image.' });
    }
    console.error('[server error]', err);
    return res.status(500).json({ error: 'Internal server error.' });
  });

  function closeAll() {
    clearInterval(wsHeartbeatTimer);
    for (const client of wss.clients) {
      client.terminate();
    }
    wss.close();
    server.close();
    db.close();
  }

  return { app, server, wss, db, closeAll };
}

// Start server when run directly
const isMain = process.argv[1] && path.resolve(process.argv[1]) === __filename;
if (isMain) {
  const port = Number(process.env.PORT || 3000);
  const { server } = createAppServer();
  server.listen(port, () => {
    console.log(`PPL Season 2 Auction Control Room running at http://localhost:${port}`);
  });
}
