import fs from 'node:fs';
import http from 'node:http';
import os from 'node:os';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import compression from 'compression';
import express from 'express';
import rateLimit from 'express-rate-limit';
import helmet from 'helmet';
import { WebSocketServer, WebSocket } from 'ws';
import { loadConfig } from './src/config.js';
import { createLogger, createHttpLogger } from './src/logger.js';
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

function isOriginAllowed(originOrReferer, req, allowedOrigins) {
  if (!originOrReferer) return true;
  let parsed;
  try {
    parsed = new URL(originOrReferer);
  } catch {
    return false;
  }
  const normalized = `${parsed.protocol}//${parsed.host}`;
  if (allowedOrigins?.has(normalized)) return true;

  const rawHost = String(req?.headers?.['x-forwarded-host'] || req?.headers?.host || '')
    .split(',')[0]
    .trim();
  if (!rawHost) return false;
  return parsed.host.toLowerCase() === rawHost.toLowerCase();
}

/**
 * Builds the Express + WebSocket + SQLite auction server.
 * Accepts optional overrides for testing.
 */
export function createAppServer(options = {}) {
  const config = loadConfig(options);
  const logger = options.logger || createLogger(config.logLevel);
  const publicDir = options.publicDir || path.join(__dirname, 'public');
  const uploadsDir = config.uploadsDir;
  const dbPath = config.dbPath;
  const backupsDir = config.backupsDir;

  const db = new AuctionDatabase(dbPath, config.seedUsers, {
    journalMode: config.sqliteJournalMode,
  });
  const auth = createAuth({
    db,
    secret: config.secret,
  });

  const app = express();
  app.disable('x-powered-by');
  if (config.trustProxy !== false) {
    app.set('trust proxy', config.trustProxy);
  }

  app.use(createHttpLogger(logger));
  app.use(
    helmet({
      crossOriginEmbedderPolicy: false,
      hsts: false,
      referrerPolicy: { policy: 'strict-origin-when-cross-origin' },
      contentSecurityPolicy: {
        directives: {
          defaultSrc: ["'self'"],
          scriptSrc: ["'self'"],
          styleSrc: ["'self'", "'unsafe-inline'", 'https://fonts.googleapis.com'],
          fontSrc: ["'self'", 'https://fonts.gstatic.com'],
          imgSrc: ["'self'", 'data:', 'blob:'],
          connectSrc: ["'self'", 'ws:', 'wss:'],
          objectSrc: ["'none'"],
          baseUri: ["'self'"],
          frameAncestors: ["'none'"],
          formAction: ["'self'"],
          upgradeInsecureRequests: null,
        },
      },
    })
  );
  app.use(compression());
  app.use(express.json({ limit: '50mb' }));

  // CSRF Origin / Referer protection for state-changing requests
  app.use((req, res, next) => {
    if (!['POST', 'PATCH', 'PUT', 'DELETE'].includes(req.method)) {
      return next();
    }
    const origin = req.headers.origin;
    const referer = req.headers.referer;
    if (origin && !isOriginAllowed(origin, req, config.allowedOrigins)) {
      return res.status(403).json({
        error: 'Cross-site request blocked (invalid Origin).',
        code: 'CSRF_ORIGIN_BLOCKED',
      });
    }
    if (!origin && referer && !isOriginAllowed(referer, req, config.allowedOrigins)) {
      return res.status(403).json({
        error: 'Cross-site request blocked (invalid Referer).',
        code: 'CSRF_REFERER_BLOCKED',
      });
    }
    return next();
  });

  const loginLimiter = rateLimit({
    windowMs: Number(options.loginRateLimitWindowMs || 15 * 60 * 1000),
    limit: Number(options.loginRateLimitMax || 25),
    standardHeaders: 'draft-7',
    legacyHeaders: false,
    message: {
      error: 'Too many login attempts. Please wait a few minutes and try again.',
      code: 'RATE_LIMITED',
    },
  });

  const heavyOpLimiter = rateLimit({
    windowMs: 60 * 1000,
    limit: Number(options.importRateLimitMax || 30),
    standardHeaders: 'draft-7',
    legacyHeaders: false,
    message: {
      error: 'Too many import or backup requests. Please wait a moment and try again.',
      code: 'RATE_LIMITED',
    },
  });

  const server = http.createServer(app);
  const wss = new WebSocketServer({
    server,
    path: '/ws',
    perMessageDeflate: false,
    verifyClient: ({ origin, req }, cb) => {
      if (!isOriginAllowed(origin, req, config.allowedOrigins)) {
        return cb(false, 403, 'Origin not allowed');
      }
      return cb(true);
    },
  });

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

  let presenceBroadcastTimer = null;
  function broadcastPresence() {
    clearTimeout(presenceBroadcastTimer);
    presenceBroadcastTimer = setTimeout(() => {
      presenceBroadcastTimer = null;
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
    }, 30);
    presenceBroadcastTimer.unref?.();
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
  app.get('/favicon.ico', (_req, res) => res.status(204).end());
  app.use('/uploads', express.static(uploadsDir, { fallthrough: true, maxAge: '7d', immutable: true }));
  app.use(
    express.static(publicDir, {
      setHeaders: (res, filePath) => {
        if (/\.(html|js|css)$/i.test(filePath)) {
          res.setHeader('Cache-Control', 'no-cache');
        } else {
          res.setHeader('Cache-Control', 'public, max-age=86400');
        }
      },
    })
  );

  // --- Health, Auth & Read endpoints ---
  app.get('/api/health', (_req, res) => {
    const stats = getPresenceStats();
    res.json({
      ok: true,
      uptimeSeconds: Math.floor(process.uptime()),
      schemaVersion: db.getSchemaVersion(),
      clients: stats.totalClients,
      spectators: stats.spectatorCount,
    });
  });

  app.get('/api/auth/status', auth.statusHandler);
  app.post('/api/auth/login', loginLimiter, auth.loginHandler);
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

  app.post('/api/players/import', auth.requireAdmin, heavyOpLimiter, async (req, res, next) => {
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

  app.post('/api/players/import-photos-zip', auth.requireAdmin, heavyOpLimiter, (req, res, next) => {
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

  app.get('/api/admin/backup', auth.requireAdmin, heavyOpLimiter, (_req, res, next) => {
    const stamp = new Date().toISOString().replace(/[:.]/g, '-');
    const tmpFile = path.join(os.tmpdir(), `ppl-backup-${stamp}-${process.pid}.db`);
    try {
      db.createBackupSnapshot(tmpFile);
      res.setHeader('Content-Type', 'application/octet-stream');
      res.setHeader(
        'Content-Disposition',
        `attachment; filename="ppl-auction-backup-${stamp}.db"`
      );
      const buf = fs.readFileSync(tmpFile);
      res.send(buf);
    } catch (err) {
      next(err);
    } finally {
      try {
        if (fs.existsSync(tmpFile)) fs.unlinkSync(tmpFile);
      } catch {
        // Ignore cleanup failure
      }
    }
  });

  // Restore database from backup file
  app.post('/api/admin/restore', auth.requireAdmin, heavyOpLimiter, express.raw({ type: 'application/octet-stream', limit: '100mb' }), async (req, res, next) => {
    try {
      if (!req.body || !req.body.length) {
        return res.status(400).json({ error: 'No backup file provided.' });
      }
      if (req.body.length > 100 * 1024 * 1024) {
        return res.status(413).json({ error: 'Backup file too large (max 100MB).' });
      }

      // Validate it's a SQLite database (check header)
      const header = req.body.subarray(0, 16).toString('binary');
      if (!header.startsWith('SQLite format 3')) {
        return res.status(400).json({ error: 'Invalid backup file: not a SQLite database.' });
      }

      const dbPath = config.dbPath;
      const tmpPath = dbPath + '.restore.tmp';
      const oldPath = dbPath + '.old';

      // Write new database to temp file
      fs.writeFileSync(tmpPath, req.body);

      // Validate the new database can be opened and has required tables
      const DatabaseSync = require('node:sqlite').DatabaseSync;
      let testDb;
      try {
        testDb = new DatabaseSync(tmpPath);
        const tables = testDb.prepare("SELECT name FROM sqlite_master WHERE type='table'").all().map(t => t.name);
        const requiredTables = ['players', 'teams', 'users', 'auction_state', 'schema_migrations'];
        const missing = requiredTables.filter(t => !tables.includes(t));
        if (missing.length) {
          throw new Error(`Missing required tables: ${missing.join(', ')}`);
        }
        testDb.close();
      } catch (err) {
        try { fs.unlinkSync(tmpPath); } catch (_e) { /* ignore cleanup error */ }
        return res.status(400).json({ error: `Invalid backup database: ${err.message}` });
      }

      // Close current database connection
      db.close();

      // Backup current database (just in case)
      try {
        if (fs.existsSync(dbPath)) {
          fs.copyFileSync(dbPath, oldPath);
        }
      } catch (_e) { /* ignore backup error */ }

      // Replace with new database
      fs.renameSync(tmpPath, dbPath);

      // Reinitialize database connection
      // Note: This requires the server to be restarted or the db instance recreated
      // For now, we'll return success and the admin needs to refresh
      res.json({ 
        ok: true, 
        message: 'Database restored successfully. Please refresh the page to reload data.' 
      });

      // Broadcast to all connected clients to refresh
      broadcastState({ 
        action: 'database:restored', 
        summary: 'Database restored from backup' 
      });

      // Schedule process exit to force restart (if using a process manager)
      // In Azure, this will cause the container to restart
      setTimeout(() => process.exit(0), 1000);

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

  // Safe error handler (never expose internal stack traces to clients)
  app.use((err, req, res, _next) => {
    if (err instanceof DomainError) {
      return res.status(err.status).json({ error: err.message });
    }
    if (err?.type === 'entity.too.large') {
      return res.status(413).json({ error: 'Payload too large. Please use a smaller file.' });
    }
    (req.log || logger).error({ err }, 'Unhandled server error');
    return res.status(500).json({ error: 'Internal server error.' });
  });

  let autoBackupTimer = null;
  function runAutoBackupSnapshot() {
    if (config.dbPath === ':memory:') return null;
    try {
      const stamp = new Date().toISOString().replace(/[:.]/g, '-');
      const target = path.join(backupsDir, `auction-${stamp}.db`);
      db.createBackupSnapshot(target);

      const files = fs
        .readdirSync(backupsDir)
        .filter((f) => f.startsWith('auction-') && f.endsWith('.db'))
        .sort();
      while (files.length > 10) {
        const oldest = files.shift();
        if (oldest) fs.unlinkSync(path.join(backupsDir, oldest));
      }
      return target;
    } catch (err) {
      logger.error({ err }, 'Scheduled database backup failed');
      return null;
    }
  }

  if (config.backupIntervalMs > 0 && config.dbPath !== ':memory:') {
    autoBackupTimer = setInterval(runAutoBackupSnapshot, config.backupIntervalMs);
    autoBackupTimer.unref();
  }

  let closed = false;
  function closeAll() {
    if (closed) return;
    closed = true;
    clearTimeout(presenceBroadcastTimer);
    clearInterval(wsHeartbeatTimer);
    if (autoBackupTimer) clearInterval(autoBackupTimer);
    for (const client of wss.clients) {
      try {
        client.close(1001, 'Server restarting');
      } catch {
        client.terminate();
      }
    }
    wss.close();
    server.close();
    db.close();
  }

  return { app, server, wss, db, logger, config, runAutoBackupSnapshot, closeAll };
}

// Start server when run directly
const isMain = process.argv[1] && path.resolve(process.argv[1]) === __filename;
if (isMain) {
  const { server, logger, config, closeAll } = createAppServer();

  const shutdown = (signal) => {
    logger.info({ signal }, 'Graceful shutdown initiated');
    closeAll();
    const forceTimer = setTimeout(() => process.exit(1), 5000);
    forceTimer.unref();
    server.once('close', () => process.exit(0));
  };

  process.on('SIGTERM', () => shutdown('SIGTERM'));
  process.on('SIGINT', () => shutdown('SIGINT'));
  process.on('unhandledRejection', (reason) => {
    logger.error({ err: reason }, 'Unhandled promise rejection');
  });
  process.on('uncaughtException', (err) => {
    logger.fatal({ err }, 'Uncaught exception');
    closeAll();
    process.exit(1);
  });

  server.listen(config.port, config.host, 1024, () => {
    logger.info({ host: config.host, port: config.port, env: config.nodeEnv }, 'PPL Season 2 Auction Control Room listening');
  });
}
