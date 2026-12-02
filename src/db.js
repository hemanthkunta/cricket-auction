import { DatabaseSync } from 'node:sqlite';
import { randomBytes, randomUUID, scryptSync, timingSafeEqual } from 'node:crypto';
import fs from 'node:fs';
import path from 'node:path';

export const ALLOWED_ROLES = ['Batter', 'Bowler', 'All-rounder', 'Wicketkeeper'];
export const ALLOWED_BATTING_STYLES = [
  '',
  'Right-hand bat',
  'Left-hand bat',
  'Right-hand opener',
  'Left-hand opener',
  'Right-hand middle order',
  'Left-hand middle order',
  'Right-hand finisher',
  'Left-hand finisher',
];
export const ALLOWED_BOWLING_STYLES = [
  '',
  'None / Does not bowl',
  'Right-arm fast',
  'Left-arm fast',
  'Right-arm medium',
  'Left-arm medium',
  'Right-arm off-break',
  'Right-arm leg-break',
  'Left-arm orthodox',
  'Left-arm unorthodox',
];
export const DEFAULT_TEAMS = [
  'PPL Tigers',
  'PPL Kings',
  'PPL Warriors',
  'PPL Strikers',
  'PPL Royals',
  'PPL Challengers',
];

export const MAX_MONEY = 1_000_000_000;

function parseWholeNumber(value, { label, min = 0, max = MAX_MONEY }) {
  if (value === '' || value === null || value === undefined || typeof value === 'boolean') {
    throw new DomainError(`Enter a valid ${label.toLowerCase()}.`);
  }
  const n = typeof value === 'number' ? value : Number(String(value).trim());
  if (!Number.isSafeInteger(n) || n < min || n > max) {
    if (!Number.isFinite(n) || !Number.isInteger(n)) {
      throw new DomainError(`${label} must be a whole number (decimals are not allowed).`);
    }
    if (n < min) {
      throw new DomainError(`${label} must be at least ${min.toLocaleString('en-IN')}.`);
    }
    throw new DomainError(
      `${label} exceeds maximum allowed limit (${max.toLocaleString('en-IN')}).`
    );
  }
  return n;
}

export function formatPlayerCode(playerNo) {
  return playerNo ? `PPL${String(playerNo).padStart(3, '0')}` : '';
}

export class DomainError extends Error {
  /**
   * Business rule or validation error mapped cleanly to HTTP status codes.
   * @param {string} message
   * @param {number} [status=400]
   */
  constructor(message, status = 400) {
    super(message);
    this.name = 'DomainError';
    this.status = status;
  }
}

export class AuctionDatabase {
  /**
   * @param {string} dbPath
   * @param {{ adminUsername?: string, adminPassword?: string, spectatorUsername?: string, spectatorPassword?: string }} [seedUsers]
   * @param {{ journalMode?: 'WAL'|'DELETE'|'TRUNCATE' }} [dbOptions]
   */
  constructor(dbPath, seedUsers = {}, dbOptions = {}) {
    if (dbPath !== ':memory:') {
      fs.mkdirSync(path.dirname(dbPath), { recursive: true });
    }
    this.seedUsers = seedUsers;
    this.instanceId = randomUUID();
    this.stateVersion = 1;
    this.db = new DatabaseSync(dbPath);
    const mode = ['WAL', 'DELETE', 'TRUNCATE'].includes(String(dbOptions.journalMode || '').toUpperCase())
      ? String(dbOptions.journalMode).toUpperCase()
      : 'WAL';
    const syncMode = mode === 'WAL' ? 'NORMAL' : 'FULL';
    this.db.exec(`
      PRAGMA journal_mode = ${mode};
      PRAGMA synchronous = ${syncMode};
      PRAGMA busy_timeout = 5000;
      PRAGMA foreign_keys = ON;
    `);
    this.#initSchema();
    this.#seedIfEmpty();
  }

  close() {
    this.db.close();
  }

  #tx(fn) {
    this.db.exec('BEGIN IMMEDIATE');
    try {
      const result = fn();
      this.db.exec('COMMIT');
      this.stateVersion += 1;
      return result;
    } catch (err) {
      try {
        this.db.exec('ROLLBACK');
      } catch {
        // Ignore rollback failure if transaction was already closed.
      }
      throw err;
    }
  }

  #initSchema() {
    this.db.exec(`
      CREATE TABLE IF NOT EXISTS teams (
        id TEXT PRIMARY KEY,
        name TEXT NOT NULL UNIQUE COLLATE NOCASE,
        purse INTEGER NOT NULL CHECK (purse > 0),
        spent INTEGER NOT NULL DEFAULT 0 CHECK (spent >= 0),
        created_at TEXT NOT NULL DEFAULT (datetime('now'))
      );

      CREATE TABLE IF NOT EXISTS players (
        id TEXT PRIMARY KEY,
        player_no INTEGER,
        name TEXT NOT NULL,
        father_name TEXT NOT NULL DEFAULT '',
        age INTEGER,
        role TEXT NOT NULL CHECK (role IN ('Batter', 'Bowler', 'All-rounder', 'Wicketkeeper')),
        batting_style TEXT NOT NULL DEFAULT '',
        bowling_style TEXT NOT NULL DEFAULT '',
        base INTEGER NOT NULL CHECK (base >= 0),
        photo_url TEXT NOT NULL DEFAULT '',
        status TEXT NOT NULL DEFAULT 'Pending' CHECK (status IN ('Pending', 'Sold', 'Unsold')),
        team_id TEXT REFERENCES teams(id) ON DELETE SET NULL,
        final_bid INTEGER NOT NULL DEFAULT 0 CHECK (final_bid >= 0),
        sold_at TEXT,
        created_at TEXT NOT NULL DEFAULT (datetime('now'))
      );

      CREATE TABLE IF NOT EXISTS auction_state (
        id INTEGER PRIMARY KEY CHECK (id = 1),
        started INTEGER NOT NULL DEFAULT 0,
        current_player_id TEXT REFERENCES players(id) ON DELETE SET NULL,
        current_bid INTEGER NOT NULL DEFAULT 0,
        current_team_id TEXT REFERENCES teams(id) ON DELETE SET NULL,
        updated_at TEXT NOT NULL DEFAULT (datetime('now'))
      );

      CREATE TABLE IF NOT EXISTS bid_history (
        id TEXT PRIMARY KEY,
        player_id TEXT NOT NULL REFERENCES players(id) ON DELETE CASCADE,
        team_id TEXT NOT NULL REFERENCES teams(id) ON DELETE CASCADE,
        amount INTEGER NOT NULL CHECK (amount >= 0),
        created_at TEXT NOT NULL DEFAULT (datetime('now'))
      );

      CREATE TABLE IF NOT EXISTS users (
        id TEXT PRIMARY KEY,
        username TEXT NOT NULL UNIQUE COLLATE NOCASE,
        password_hash TEXT NOT NULL,
        role TEXT NOT NULL CHECK (role IN ('admin', 'spectator')),
        token_version INTEGER NOT NULL DEFAULT 1,
        created_at TEXT NOT NULL DEFAULT (datetime('now'))
      );

      CREATE INDEX IF NOT EXISTS idx_players_status ON players(status);
      CREATE INDEX IF NOT EXISTS idx_players_team ON players(team_id);
      CREATE INDEX IF NOT EXISTS idx_bid_history_player ON bid_history(player_id);

      CREATE TABLE IF NOT EXISTS schema_migrations (
        version INTEGER PRIMARY KEY,
        name TEXT NOT NULL,
        applied_at TEXT NOT NULL DEFAULT (datetime('now'))
      );
    `);

    const applyMigration = (version, name, fn) => {
      const done = this.db
        .prepare('SELECT version FROM schema_migrations WHERE version = ?')
        .get(version);
      if (done) return;
      fn();
      this.db.prepare('INSERT INTO schema_migrations (version, name) VALUES (?, ?)').run(version, name);
    };

    applyMigration(1, 'initial_schema_and_indexes', () => {
      // Base tables and hot indexes ensured above
    });

    applyMigration(2, 'player_profile_columns', () => {
      const cols = new Set(
        this.db
          .prepare('PRAGMA table_info(players)')
          .all()
          .map((c) => c.name)
      );
      if (!cols.has('father_name')) {
        this.db.exec("ALTER TABLE players ADD COLUMN father_name TEXT NOT NULL DEFAULT ''");
      }
      if (!cols.has('age')) {
        this.db.exec('ALTER TABLE players ADD COLUMN age INTEGER');
      }
      if (!cols.has('batting_style')) {
        this.db.exec("ALTER TABLE players ADD COLUMN batting_style TEXT NOT NULL DEFAULT ''");
      }
      if (!cols.has('bowling_style')) {
        this.db.exec("ALTER TABLE players ADD COLUMN bowling_style TEXT NOT NULL DEFAULT ''");
      }
      if (!cols.has('player_no')) {
        this.db.exec('ALTER TABLE players ADD COLUMN player_no INTEGER');
      }

      const missingNoRows = this.db
        .prepare('SELECT id FROM players WHERE player_no IS NULL ORDER BY rowid ASC')
        .all();
      if (missingNoRows.length) {
        let nextNo =
          (this.db.prepare('SELECT COALESCE(MAX(player_no), 0) AS maxNo FROM players').get()
            ?.maxNo || 0) + 1;
        const updateNo = this.db.prepare('UPDATE players SET player_no = ? WHERE id = ?');
        for (const row of missingNoRows) {
          updateNo.run(nextNo, row.id);
          nextNo += 1;
        }
      }
    });

    this.db.exec(
      'CREATE UNIQUE INDEX IF NOT EXISTS idx_players_player_no ON players(player_no) WHERE player_no IS NOT NULL'
    );

    applyMigration(3, 'user_token_version', () => {
      const userCols = new Set(
        this.db
          .prepare('PRAGMA table_info(users)')
          .all()
          .map((c) => c.name)
      );
      if (!userCols.has('token_version')) {
        this.db.exec('ALTER TABLE users ADD COLUMN token_version INTEGER NOT NULL DEFAULT 1');
      }
    });

    // Migration 4: Update admin/spectator passwords to match current environment variables
    applyMigration(4, 'update_user_passwords', () => {
      const isProd = String(process.env.NODE_ENV || '').toLowerCase() === 'production';
      const adminUser = this.seedUsers?.adminUsername || process.env.ADMIN_USERNAME || 'admin';
      const adminPass =
        this.seedUsers?.adminPassword ??
        process.env.ADMIN_PASSWORD ??
        (isProd ? '' : 'Ppl002venu');
      const spectatorUser =
        this.seedUsers?.spectatorUsername || process.env.SPECTATOR_USERNAME || 'spectator';
      const spectatorPass =
        this.seedUsers?.spectatorPassword ??
        process.env.SPECTATOR_PASSWORD ??
        (isProd ? '' : 'spectator123');

      if (adminPass) {
        const adminHash = this.#hashPassword(adminPass);
        this.db
          .prepare('UPDATE users SET password_hash = ?, token_version = token_version + 1 WHERE username = ? AND role = \'admin\'')
          .run(adminHash, adminUser);
      }
      if (spectatorPass) {
        const spectatorHash = this.#hashPassword(spectatorPass);
        this.db
          .prepare('UPDATE users SET password_hash = ?, token_version = token_version + 1 WHERE username = ? AND role = \'spectator\'')
          .run(spectatorHash, spectatorUser);
      }
    });
  }

  getSchemaVersion() {
    return Number(
      this.db.prepare('SELECT COALESCE(MAX(version), 0) AS v FROM schema_migrations').get()?.v || 0
    );
  }

  createBackupSnapshot(destPath) {
    const resolved = path.resolve(destPath);
    fs.mkdirSync(path.dirname(resolved), { recursive: true });
    if (fs.existsSync(resolved)) {
      fs.unlinkSync(resolved);
    }
    const escaped = resolved.replace(/'/g, "''");
    this.db.exec(`VACUUM INTO '${escaped}'`);
    return resolved;
  }

  #hashPassword(password) {
    const salt = randomBytes(16).toString('hex');
    const derived = scryptSync(String(password), salt, 64).toString('hex');
    return `${salt}:${derived}`;
  }

  #verifyPassword(password, storedHash) {
    const parts = String(storedHash || '').split(':');
    if (parts.length !== 2) return false;
    const [salt, hex] = parts;
    const expectedBuf = Buffer.from(hex, 'hex');
    const actualBuf = scryptSync(String(password), salt, 64);
    if (expectedBuf.length !== actualBuf.length) return false;
    return timingSafeEqual(expectedBuf, actualBuf);
  }

  #seedIfEmpty() {
    this.#tx(() => {
      const stateRow = this.db.prepare('SELECT id FROM auction_state WHERE id = 1').get();
      if (!stateRow) {
        this.db.prepare('INSERT INTO auction_state (id, started, current_bid) VALUES (1, 0, 0)').run();
      }
      const teamCount = this.db.prepare('SELECT COUNT(*) AS cnt FROM teams').get().cnt;
      const playerCount = this.db.prepare('SELECT COUNT(*) AS cnt FROM players').get().cnt;
      if (teamCount === 0 && playerCount === 0) {
        const insertTeam = this.db.prepare(
          'INSERT INTO teams (id, name, purse, spent) VALUES (?, ?, ?, 0)'
        );
        for (const name of DEFAULT_TEAMS) {
          insertTeam.run(randomUUID(), name, 10000);
        }
      }

      const isProd = String(process.env.NODE_ENV || '').toLowerCase() === 'production';
      const adminUser = this.seedUsers?.adminUsername || process.env.ADMIN_USERNAME || 'admin';
      const adminPass =
        this.seedUsers?.adminPassword ??
        process.env.ADMIN_PASSWORD ??
        (isProd ? '' : 'Ppl002venu');
      const spectatorUser =
        this.seedUsers?.spectatorUsername || process.env.SPECTATOR_USERNAME || 'spectator';
      const spectatorPass =
        this.seedUsers?.spectatorPassword ??
        process.env.SPECTATOR_PASSWORD ??
        (isProd ? '' : 'spectator123');

      const existingAdmins = this.db
        .prepare("SELECT COUNT(*) AS cnt FROM users WHERE role = 'admin'")
        .get().cnt;
      if (existingAdmins === 0) {
        if (!adminPass) {
          throw new Error('ADMIN_PASSWORD must be configured before initializing a production database.');
        }
        this.db
          .prepare('INSERT INTO users (id, username, password_hash, role, token_version) VALUES (?, ?, ?, ?, 1)')
          .run(randomUUID(), adminUser, this.#hashPassword(adminPass), 'admin');
      }

      const existingSpectators = this.db
        .prepare("SELECT COUNT(*) AS cnt FROM users WHERE role = 'spectator'")
        .get().cnt;
      if (existingSpectators === 0 && spectatorPass) {
        const spectatorDup = this.db
          .prepare('SELECT id FROM users WHERE username = ?')
          .get(spectatorUser);
        if (!spectatorDup) {
          this.db
            .prepare(
              'INSERT INTO users (id, username, password_hash, role, token_version) VALUES (?, ?, ?, ?, 1)'
            )
            .run(randomUUID(), spectatorUser, this.#hashPassword(spectatorPass), 'spectator');
        }
      }
    });
  }

  authenticateUser(username, password) {
    const cleanUser = String(username || '').trim();
    const rawPass = String(password || '');
    if (!cleanUser || !rawPass) return null;

    const user = this.db
      .prepare(
        'SELECT id, username, password_hash, role, COALESCE(token_version, 1) AS tokenVersion FROM users WHERE username = ?'
      )
      .get(cleanUser);
    if (!user) return null;
    if (!this.#verifyPassword(rawPass, user.password_hash)) return null;
    return {
      id: user.id,
      username: user.username,
      role: user.role,
      tokenVersion: Number(user.tokenVersion || 1),
    };
  }

  getAuthUserById(id) {
    if (!id) return null;
    const user = this.db
      .prepare(
        'SELECT id, username, role, COALESCE(token_version, 1) AS tokenVersion FROM users WHERE id = ?'
      )
      .get(String(id));
    if (!user) return null;
    return {
      id: user.id,
      username: user.username,
      role: user.role,
      tokenVersion: Number(user.tokenVersion || 1),
    };
  }

  listUsers() {
    return this.db
      .prepare('SELECT id, username, role, created_at AS createdAt FROM users ORDER BY rowid ASC')
      .all();
  }

  createUser({ username, password, role = 'spectator' }) {
    const cleanUser = String(username || '').trim();
    const rawPass = String(password || '');
    const cleanRole = String(role || 'spectator').trim().toLowerCase();
    if (cleanRole !== 'spectator' && cleanRole !== 'admin') {
      throw new DomainError('Account role must be either spectator or admin.');
    }
    if (!cleanUser || cleanUser.length < 3 || cleanUser.length > 40) {
      throw new DomainError('Username must be between 3 and 40 characters.');
    }
    if (!/^[A-Za-z0-9_.-]+$/.test(cleanUser)) {
      throw new DomainError('Username may only contain letters, numbers, dots, underscores, or hyphens.');
    }
    const minPassLen = cleanRole === 'admin' ? 8 : 4;
    if (rawPass.length < minPassLen || rawPass.length > 100) {
      throw new DomainError(
        cleanRole === 'admin'
          ? 'Admin password must be between 8 and 100 characters.'
          : 'Password must be between 4 and 100 characters.'
      );
    }

    return this.#tx(() => {
      const exists = this.db.prepare('SELECT id FROM users WHERE username = ?').get(cleanUser);
      if (exists) throw new DomainError('A user with that username already exists.', 409);

      const id = randomUUID();
      this.db
        .prepare(
          'INSERT INTO users (id, username, password_hash, role, token_version) VALUES (?, ?, ?, ?, 1)'
        )
        .run(id, cleanUser, this.#hashPassword(rawPass), cleanRole);

      return this.db
        .prepare('SELECT id, username, role, created_at AS createdAt FROM users WHERE id = ?')
        .get(id);
    });
  }

  createSpectatorUser({ username, password }) {
    return this.createUser({ username, password, role: 'spectator' });
  }

  changeOwnPassword(userId, currentPassword, newPassword) {
    const rawCurrent = String(currentPassword || '');
    const rawNext = String(newPassword || '');
    if (!rawCurrent) {
      throw new DomainError('Enter your current password.');
    }
    if (rawNext.length < 6 || rawNext.length > 100) {
      throw new DomainError('New password must be between 6 and 100 characters.');
    }

    return this.#tx(() => {
      const user = this.db
        .prepare(
          'SELECT id, username, password_hash, role, COALESCE(token_version, 1) AS tokenVersion FROM users WHERE id = ?'
        )
        .get(userId);
      if (!user) throw new DomainError('Account not found.', 404);
      if (!this.#verifyPassword(rawCurrent, user.password_hash)) {
        throw new DomainError('Current password is incorrect.', 403);
      }

      const nextVersion = Number(user.tokenVersion || 1) + 1;
      this.db
        .prepare('UPDATE users SET password_hash = ?, token_version = ? WHERE id = ?')
        .run(this.#hashPassword(rawNext), nextVersion, user.id);

      return {
        id: user.id,
        username: user.username,
        role: user.role,
        tokenVersion: nextVersion,
      };
    });
  }

  resetUserPassword(targetUserId, newPassword) {
    const rawNext = String(newPassword || '');
    if (rawNext.length < 4 || rawNext.length > 100) {
      throw new DomainError('New password must be between 4 and 100 characters.');
    }

    return this.#tx(() => {
      const user = this.db
        .prepare('SELECT id, username, role, COALESCE(token_version, 1) AS tokenVersion FROM users WHERE id = ?')
        .get(targetUserId);
      if (!user) throw new DomainError('User not found.', 404);
      if (user.role === 'admin' && rawNext.length < 8) {
        throw new DomainError('Admin password must be at least 8 characters.');
      }

      const nextVersion = Number(user.tokenVersion || 1) + 1;
      this.db
        .prepare('UPDATE users SET password_hash = ?, token_version = ? WHERE id = ?')
        .run(this.#hashPassword(rawNext), nextVersion, user.id);

      return {
        id: user.id,
        username: user.username,
        role: user.role,
        tokenVersion: nextVersion,
      };
    });
  }

  deleteUser(id, actorUserId = '') {
    return this.#tx(() => {
      const user = this.db.prepare('SELECT id, username, role FROM users WHERE id = ?').get(id);
      if (!user) throw new DomainError('User not found.', 404);
      if (actorUserId && user.id === actorUserId) {
        throw new DomainError('You cannot delete your own active account.', 403);
      }
      if (user.role === 'admin') {
        const adminCount = this.db
          .prepare("SELECT COUNT(*) AS cnt FROM users WHERE role = 'admin'")
          .get().cnt;
        if (adminCount <= 1) {
          throw new DomainError('Cannot delete the last remaining admin account.', 403);
        }
      }
      this.db.prepare('DELETE FROM users WHERE id = ?').run(id);
      return user;
    });
  }

  deleteSpectatorUser(id) {
    return this.#tx(() => {
      const user = this.db.prepare('SELECT id, username, role FROM users WHERE id = ?').get(id);
      if (!user) throw new DomainError('User not found.', 404);
      if (user.role === 'admin') {
        throw new DomainError('Cannot delete an admin account.', 403);
      }
      this.db.prepare('DELETE FROM users WHERE id = ?').run(id);
      return user;
    });
  }

  getFullState() {
    const teams = this.db
      .prepare(
        `SELECT id, name, purse, spent, created_at AS createdAt
         FROM teams
         ORDER BY rowid ASC`
      )
      .all();

    const players = this.db
      .prepare(
        `SELECT id, player_no AS playerNo, name, father_name AS fatherName, age, role,
                batting_style AS battingStyle, bowling_style AS bowlingStyle,
                base, photo_url AS photo, status,
                COALESCE(team_id, '') AS teamId, final_bid AS finalBid,
                sold_at AS soldAt, created_at AS createdAt
         FROM players
         ORDER BY rowid ASC`
      )
      .all()
      .map((p) => ({ ...p, playerCode: formatPlayerCode(p.playerNo) }));

    const auction = this.db
      .prepare(
        `SELECT started,
                COALESCE(current_player_id, '') AS id,
                current_bid AS bid,
                COALESCE(current_team_id, '') AS teamId,
                updated_at AS updatedAt
         FROM auction_state
         WHERE id = 1`
      )
      .get();

    const bidHistory = this.db
      .prepare(
        `SELECT b.id, b.player_id AS playerId, p.name AS playerName,
                b.team_id AS teamId, t.name AS teamName,
                b.amount, b.created_at AS createdAt
         FROM bid_history b
         JOIN players p ON p.id = b.player_id
         JOIN teams t ON t.id = b.team_id
         ORDER BY b.rowid DESC
         LIMIT 30`
      )
      .all();

    const soldPlayers = players.filter((p) => p.status === 'Sold');
    const unsoldPlayers = players.filter((p) => p.status === 'Unsold');
    const pendingPlayers = players.filter((p) => p.status === 'Pending');
    const totalSpent = soldPlayers.reduce((sum, p) => sum + p.finalBid, 0);

    return {
      teams,
      players,
      started: Boolean(auction?.started),
      current: {
        id: auction?.id || '',
        bid: auction?.bid || 0,
        teamId: auction?.teamId || '',
      },
      bidHistory,
      stats: {
        registered: players.length,
        pending: pendingPlayers.length,
        sold: soldPlayers.length,
        unsold: unsoldPlayers.length,
        totalSpent,
      },
      serverInstanceId: this.instanceId,
      stateVersion: this.stateVersion,
      updatedAt: auction?.updatedAt || new Date().toISOString(),
    };
  }

  addTeam({ name, purse }) {
    const cleanName = String(name || '').trim();
    const numPurse = parseWholeNumber(purse, { label: 'Starting purse', min: 1 });
    if (!cleanName) throw new DomainError('Enter a franchise name.');
    if (cleanName.length > 80) throw new DomainError('Franchise name is too long (max 80 chars).');

    return this.#tx(() => {
      const existing = this.db.prepare('SELECT id FROM teams WHERE name = ?').get(cleanName);
      if (existing) throw new DomainError('A franchise with that name already exists.', 409);

      const id = randomUUID();
      this.db
        .prepare('INSERT INTO teams (id, name, purse, spent) VALUES (?, ?, ?, 0)')
        .run(id, cleanName, numPurse);
      return this.db
        .prepare('SELECT id, name, purse, spent, created_at AS createdAt FROM teams WHERE id = ?')
        .get(id);
    });
  }

  updateTeam(id, { name, purse }) {
    const cleanName = String(name || '').trim();
    const numPurse = parseWholeNumber(purse, { label: 'Starting purse', min: 1 });
    if (!cleanName) throw new DomainError('Enter a franchise name.');
    if (cleanName.length > 80) throw new DomainError('Franchise name is too long (max 80 chars).');

    return this.#tx(() => {
      const team = this.db.prepare('SELECT id, spent FROM teams WHERE id = ?').get(id);
      if (!team) throw new DomainError('Franchise not found.', 404);
      if (numPurse < team.spent) {
        throw new DomainError(`Purse cannot be less than already spent (₹${team.spent}).`);
      }
      const dup = this.db
        .prepare('SELECT id FROM teams WHERE name = ? AND id != ?')
        .get(cleanName, id);
      if (dup) throw new DomainError('Another franchise already uses that name.', 409);

      this.db
        .prepare('UPDATE teams SET name = ?, purse = ? WHERE id = ?')
        .run(cleanName, numPurse, id);
      return this.db
        .prepare('SELECT id, name, purse, spent, created_at AS createdAt FROM teams WHERE id = ?')
        .get(id);
    });
  }

  deleteTeam(id) {
    return this.#tx(() => {
      const team = this.db.prepare('SELECT id, name FROM teams WHERE id = ?').get(id);
      if (!team) throw new DomainError('Franchise not found.', 404);

      const hasPlayers = this.db
        .prepare('SELECT id FROM players WHERE team_id = ? LIMIT 1')
        .get(id);
      if (hasPlayers) {
        throw new DomainError(
          'This franchise has sold players. Re-queue or remove those players first.',
          409
        );
      }

      const activeBid = this.db
        .prepare('SELECT id FROM auction_state WHERE id = 1 AND current_team_id = ?')
        .get(id);
      if (activeBid) {
        throw new DomainError(
          'This franchise holds the active bid. Reset the current bid before removing it.',
          409
        );
      }

      this.db.prepare('DELETE FROM teams WHERE id = ?').run(id);
      return team;
    });
  }

  #normalizePlayerInput({
    playerNo = '',
    name,
    fatherName = '',
    age = '',
    role,
    battingStyle = '',
    bowlingStyle = '',
    base,
  }) {
    const cleanName = String(name || '').trim();
    const cleanFatherName = String(fatherName || '').trim();
    const cleanBattingStyle = String(battingStyle || '').trim();
    const cleanBowlingStyle = String(bowlingStyle || '').trim();
    const numBase = parseWholeNumber(base, { label: 'Base price', min: 0 });

    let parsedPlayerNo = null;
    if (playerNo !== '' && playerNo !== null && playerNo !== undefined) {
      const rawNo = String(playerNo).trim().replace(/^(ppl\s*-?|#)/i, '');
      const no = Number(rawNo);
      if (!/^\d+$/.test(rawNo) || !Number.isInteger(no) || no < 1 || no > 999999) {
        throw new DomainError('Player ID must be a positive number or PPL code (e.g. PPL001).');
      }
      parsedPlayerNo = no;
    }

    if (!cleanName) throw new DomainError('Enter a player name.');
    if (cleanName.length > 100) throw new DomainError('Player name is too long (max 100 chars).');
    if (cleanFatherName.length > 100) {
      throw new DomainError('Father name is too long (max 100 chars).');
    }

    let parsedAge = null;
    if (age !== '' && age !== null && age !== undefined) {
      const n = Number(age);
      if (!Number.isInteger(n) || n < 5 || n > 99) {
        throw new DomainError('Enter a valid age between 5 and 99.');
      }
      parsedAge = n;
    }

    if (!ALLOWED_ROLES.includes(role)) throw new DomainError('Select a valid player role.');
    if (!ALLOWED_BATTING_STYLES.includes(cleanBattingStyle)) {
      throw new DomainError('Select a valid batting style.');
    }
    if (!ALLOWED_BOWLING_STYLES.includes(cleanBowlingStyle)) {
      throw new DomainError('Select a valid bowling style.');
    }

    return {
      parsedPlayerNo,
      cleanName,
      cleanFatherName,
      parsedAge,
      role,
      cleanBattingStyle,
      cleanBowlingStyle,
      numBase,
    };
  }

  addPlayer(input) {
    const {
      parsedPlayerNo,
      cleanName,
      cleanFatherName,
      parsedAge,
      role,
      cleanBattingStyle,
      cleanBowlingStyle,
      numBase,
    } = this.#normalizePlayerInput(input);
    const photoUrl = input.photoUrl || '';

    return this.#tx(() => {
      const assignedNo =
        parsedPlayerNo ??
        (this.db.prepare('SELECT COALESCE(MAX(player_no), 0) + 1 AS nextNo FROM players').get()
          ?.nextNo || 1);

      const dup = this.db.prepare('SELECT id FROM players WHERE player_no = ?').get(assignedNo);
      if (dup) {
        throw new DomainError(`Player ID ${formatPlayerCode(assignedNo)} is already assigned.`, 409);
      }

      const id = randomUUID();
      this.db
        .prepare(
          `INSERT INTO players (id, player_no, name, father_name, age, role, batting_style, bowling_style, base, photo_url, status, final_bid)
           VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, 'Pending', 0)`
        )
        .run(
          id,
          assignedNo,
          cleanName,
          cleanFatherName,
          parsedAge,
          role,
          cleanBattingStyle,
          cleanBowlingStyle,
          numBase,
          photoUrl
        );

      const created = this.db
        .prepare(
          `SELECT id, player_no AS playerNo, name, father_name AS fatherName, age, role,
                  batting_style AS battingStyle, bowling_style AS bowlingStyle,
                  base, photo_url AS photo, status,
                  COALESCE(team_id, '') AS teamId, final_bid AS finalBid
           FROM players WHERE id = ?`
        )
        .get(id);
      return { ...created, playerCode: formatPlayerCode(created.playerNo) };
    });
  }

  addPlayersBulk(items) {
    const rows = Array.isArray(items) ? items : [];
    const errors = [];
    const inserted = [];

    this.#tx(() => {
      let nextNo =
        (this.db.prepare('SELECT COALESCE(MAX(player_no), 0) AS nextNo FROM players').get()
          ?.nextNo || 0) + 1;
      const usedNos = new Set(
        this.db
          .prepare('SELECT player_no FROM players WHERE player_no IS NOT NULL')
          .all()
          .map((r) => Number(r.player_no))
      );

      const insertStmt = this.db.prepare(
        `INSERT INTO players (id, player_no, name, father_name, age, role, batting_style, bowling_style, base, photo_url, status, final_bid)
         VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, 'Pending', 0)`
      );

      for (const item of rows) {
        try {
          const normalized = this.#normalizePlayerInput(item);
          let assignedNo = normalized.parsedPlayerNo;
          if (assignedNo === null) {
            while (usedNos.has(nextNo)) nextNo += 1;
            assignedNo = nextNo;
            nextNo += 1;
          } else if (usedNos.has(assignedNo)) {
            throw new DomainError(`Player ID ${formatPlayerCode(assignedNo)} is already assigned.`, 409);
          }

          usedNos.add(assignedNo);
          const id = randomUUID();
          const photoUrl = String(item.photoUrl || '');
          insertStmt.run(
            id,
            assignedNo,
            normalized.cleanName,
            normalized.cleanFatherName,
            normalized.parsedAge,
            normalized.role,
            normalized.cleanBattingStyle,
            normalized.cleanBowlingStyle,
            normalized.numBase,
            photoUrl
          );
          inserted.push({ index: item.index, id, playerNo: assignedNo, photoUrl });
        } catch (err) {
          errors.push({
            index: item.index,
            rowLabel: item.rowLabel || '',
            name: item.name || '',
            photoUrl: item.photoUrl || '',
            message: err.message,
          });
        }
      }
    });

    return { importedCount: inserted.length, inserted, errors };
  }

  updatePlayer(id, input) {
    const {
      parsedPlayerNo,
      cleanName,
      cleanFatherName,
      parsedAge,
      role,
      cleanBattingStyle,
      cleanBowlingStyle,
      numBase,
    } = this.#normalizePlayerInput(input);
    const { photoUrl } = input;

    return this.#tx(() => {
      const existing = this.db.prepare('SELECT * FROM players WHERE id = ?').get(id);
      if (!existing) throw new DomainError('Player not found.', 404);

      const nextPlayerNo = parsedPlayerNo ?? existing.player_no;
      if (nextPlayerNo !== null && nextPlayerNo !== undefined) {
        const dup = this.db
          .prepare('SELECT id FROM players WHERE player_no = ? AND id != ?')
          .get(nextPlayerNo, id);
        if (dup) {
          throw new DomainError(
            `Player ID ${formatPlayerCode(nextPlayerNo)} is already assigned.`,
            409
          );
        }
      }

      const nextPhoto = photoUrl !== undefined ? photoUrl : existing.photo_url;
      const auctionPre = this.db.prepare('SELECT * FROM auction_state WHERE id = 1').get();
      if (
        auctionPre?.current_player_id === id &&
        auctionPre.current_team_id &&
        existing.status === 'Pending' &&
        numBase > auctionPre.current_bid
      ) {
        throw new DomainError(
          'Cannot raise base price above the active live bid. Reset bids first.',
          409
        );
      }

      this.db
        .prepare(
          `UPDATE players
           SET player_no = ?, name = ?, father_name = ?, age = ?, role = ?, batting_style = ?, bowling_style = ?, base = ?, photo_url = ?
           WHERE id = ?`
        )
        .run(
          nextPlayerNo,
          cleanName,
          cleanFatherName,
          parsedAge,
          role,
          cleanBattingStyle,
          cleanBowlingStyle,
          numBase,
          nextPhoto,
          id
        );

      const auction = this.db.prepare('SELECT * FROM auction_state WHERE id = 1').get();
      if (
        auction?.current_player_id === id &&
        !auction.current_team_id &&
        existing.status === 'Pending'
      ) {
        this.db
          .prepare(
            "UPDATE auction_state SET current_bid = ?, updated_at = datetime('now') WHERE id = 1"
          )
          .run(numBase);
      }

      const updated = this.db
        .prepare(
          `SELECT id, player_no AS playerNo, name, father_name AS fatherName, age, role,
                  batting_style AS battingStyle, bowling_style AS bowlingStyle,
                  base, photo_url AS photo, status,
                  COALESCE(team_id, '') AS teamId, final_bid AS finalBid
           FROM players WHERE id = ?`
        )
        .get(id);
      return {
        previousPhoto: photoUrl !== undefined && photoUrl !== existing.photo_url ? existing.photo_url : '',
        player: { ...updated, playerCode: formatPlayerCode(updated.playerNo) },
      };
    });
  }

  updatePlayerPhoto(id, photoUrl) {
    return this.#tx(() => {
      const existing = this.db.prepare('SELECT id, photo_url, player_no, name FROM players WHERE id = ?').get(id);
      if (!existing) throw new DomainError('Player not found.', 404);
      const nextPhoto = String(photoUrl || '').trim();
      this.db.prepare('UPDATE players SET photo_url = ? WHERE id = ?').run(nextPhoto, id);
      return {
        previousPhoto: nextPhoto !== existing.photo_url ? existing.photo_url : '',
        playerId: existing.id,
        playerNo: existing.player_no,
        name: existing.name,
      };
    });
  }

  deletePlayer(id) {
    return this.#tx(() => {
      const player = this.db.prepare('SELECT * FROM players WHERE id = ?').get(id);
      if (!player) throw new DomainError('Player not found.', 404);

      if (player.status === 'Sold' && player.team_id) {
        this.db
          .prepare('UPDATE teams SET spent = MAX(0, spent - ?) WHERE id = ?')
          .run(player.final_bid, player.team_id);
      }

      const auction = this.db.prepare('SELECT current_player_id FROM auction_state WHERE id = 1').get();
      if (auction?.current_player_id === id) {
        this.db
          .prepare(
            "UPDATE auction_state SET current_player_id = NULL, current_bid = 0, current_team_id = NULL, updated_at = datetime('now') WHERE id = 1"
          )
          .run();
      }

      this.db.prepare('DELETE FROM players WHERE id = ?').run(id);
      return { deleted: player, photoUrl: player.photo_url || '' };
    });
  }

  deleteAllPlayers() {
    return this.#tx(() => {
      const photoUrls = this.db
        .prepare("SELECT photo_url FROM players WHERE photo_url != ''")
        .all()
        .map((r) => r.photo_url);

      const count = Number(this.db.prepare('SELECT COUNT(*) AS c FROM players').get()?.c || 0);

      this.db.prepare('UPDATE teams SET spent = 0').run();
      this.db
        .prepare(
          "UPDATE auction_state SET current_player_id = NULL, current_bid = 0, current_team_id = NULL, updated_at = datetime('now') WHERE id = 1"
        )
        .run();
      this.db.prepare('DELETE FROM bid_history').run();
      this.db.prepare('DELETE FROM players').run();

      return { count, photoUrls };
    });
  }

  deleteSelectedPlayers(ids) {
    const cleanIds = [
      ...new Set(
        (Array.isArray(ids) ? ids : [])
          .map((id) => String(id || '').trim())
          .filter(Boolean)
      ),
    ];
    if (!cleanIds.length) {
      throw new DomainError('Select at least one player to delete.');
    }

    return this.#tx(() => {
      const placeholders = cleanIds.map(() => '?').join(', ');
      const targets = this.db
        .prepare(
          `SELECT id, status, team_id, final_bid, photo_url FROM players WHERE id IN (${placeholders})`
        )
        .all(...cleanIds);

      if (!targets.length) {
        return { count: 0, photoUrls: [] };
      }

      const refundStmt = this.db.prepare('UPDATE teams SET spent = MAX(0, spent - ?) WHERE id = ?');
      const photoUrls = [];
      const targetIds = new Set();

      for (const player of targets) {
        targetIds.add(player.id);
        if (player.status === 'Sold' && player.team_id) {
          refundStmt.run(player.final_bid, player.team_id);
        }
        if (player.photo_url) {
          photoUrls.push(player.photo_url);
        }
      }

      const auction = this.db.prepare('SELECT current_player_id FROM auction_state WHERE id = 1').get();
      if (auction?.current_player_id && targetIds.has(auction.current_player_id)) {
        this.db
          .prepare(
            "UPDATE auction_state SET current_player_id = NULL, current_bid = 0, current_team_id = NULL, updated_at = datetime('now') WHERE id = 1"
          )
          .run();
      }

      const delPlaceholders = targets.map(() => '?').join(', ');
      const delIds = targets.map((p) => p.id);
      this.db.prepare(`DELETE FROM bid_history WHERE player_id IN (${delPlaceholders})`).run(...delIds);
      const result = this.db
        .prepare(`DELETE FROM players WHERE id IN (${delPlaceholders})`)
        .run(...delIds);

      return { count: Number(result.changes || targets.length), photoUrls };
    });
  }

  selectPlayer(playerId) {
    const id = String(playerId || '').trim();
    return this.#tx(() => {
      if (!id) {
        this.db
          .prepare(
            "UPDATE auction_state SET current_player_id = NULL, current_bid = 0, current_team_id = NULL, updated_at = datetime('now') WHERE id = 1"
          )
          .run();
        return null;
      }

      const player = this.db.prepare('SELECT * FROM players WHERE id = ?').get(id);
      if (!player) throw new DomainError('Player not found.', 404);
      if (player.status !== 'Pending') {
        throw new DomainError('Only Pending players can be selected for live bidding.');
      }

      const auction = this.db.prepare('SELECT current_player_id FROM auction_state WHERE id = 1').get();
      if (auction?.current_player_id === id) {
        return player;
      }

      this.db.prepare('DELETE FROM bid_history WHERE player_id = ?').run(id);
      this.db
        .prepare(
          `UPDATE auction_state
           SET current_player_id = ?, current_bid = ?, current_team_id = NULL, updated_at = datetime('now')
           WHERE id = 1`
        )
        .run(id, player.base);
      return player;
    });
  }

  placeBid({ teamId, increment = 0, atBase = false, amount = undefined }) {
    const cleanTeamId = String(teamId || '').trim();
    if (!cleanTeamId) throw new DomainError('Add or select a valid franchise first.');

    return this.#tx(() => {
      const auction = this.db.prepare('SELECT * FROM auction_state WHERE id = 1').get();
      if (!auction?.current_player_id) {
        throw new DomainError('Select a player first.');
      }

      const player = this.db
        .prepare('SELECT * FROM players WHERE id = ?')
        .get(auction.current_player_id);
      if (!player || player.status !== 'Pending') {
        throw new DomainError('Current player is no longer open for bidding.');
      }

      const team = this.db.prepare('SELECT * FROM teams WHERE id = ?').get(cleanTeamId);
      if (!team) throw new DomainError('Add or select a valid franchise first.');

      let nextBid;
      if (atBase) {
        if (auction.current_team_id) {
          throw new DomainError('Opening bid has already been placed for this player.');
        }
        nextBid = player.base;
      } else if (amount !== undefined && amount !== null && amount !== '') {
        nextBid = parseWholeNumber(amount, { label: 'Bid amount', min: 0 });
        if (nextBid < player.base) {
          throw new DomainError(
            `Bid amount cannot be below the player base price (₹${player.base.toLocaleString('en-IN')}).`
          );
        }
        if (auction.current_team_id && nextBid <= auction.current_bid) {
          throw new DomainError(
            `Bid amount must exceed the current bid (₹${auction.current_bid.toLocaleString('en-IN')}).`
          );
        }
      } else {
        const numInc = parseWholeNumber(increment, { label: 'Bid increment', min: 1 });
        nextBid = auction.current_bid + numInc;
        if (nextBid > MAX_MONEY) {
          throw new DomainError(
            `Bid exceeds maximum allowed limit (₹${MAX_MONEY.toLocaleString('en-IN')}).`
          );
        }
        if (nextBid < player.base) {
          throw new DomainError('Bid amount cannot be below player base price.');
        }
      }

      const remaining = team.purse - team.spent;
      if (nextBid > remaining) {
        throw new DomainError(
          `${team.name} does not have enough remaining purse (₹${remaining.toLocaleString('en-IN')} left).`
        );
      }

      this.db
        .prepare(
          `INSERT INTO bid_history (id, player_id, team_id, amount)
           VALUES (?, ?, ?, ?)`
        )
        .run(randomUUID(), player.id, team.id, nextBid);

      this.db
        .prepare(
          `UPDATE auction_state
           SET started = 1, current_bid = ?, current_team_id = ?, updated_at = datetime('now')
           WHERE id = 1`
        )
        .run(nextBid, team.id);

      return { player, team, amount: nextBid };
    });
  }

  undoLastBid() {
    return this.#tx(() => {
      const auction = this.db.prepare('SELECT * FROM auction_state WHERE id = 1').get();
      if (!auction?.current_player_id) {
        throw new DomainError('No player is currently selected.');
      }

      const player = this.db
        .prepare('SELECT * FROM players WHERE id = ?')
        .get(auction.current_player_id);
      if (!player) throw new DomainError('Current player not found.', 404);
      if (player.status !== 'Pending') {
        throw new DomainError('Cannot undo bids after the player is finalized.');
      }

      const latest = this.db
        .prepare('SELECT id FROM bid_history WHERE player_id = ? ORDER BY rowid DESC LIMIT 1')
        .get(player.id);
      if (!latest) {
        throw new DomainError('No active bid to undo for the current player.');
      }

      this.db.prepare('DELETE FROM bid_history WHERE id = ?').run(latest.id);
      const prev = this.db
        .prepare(
          'SELECT team_id, amount FROM bid_history WHERE player_id = ? ORDER BY rowid DESC LIMIT 1'
        )
        .get(player.id);

      if (prev) {
        this.db
          .prepare(
            "UPDATE auction_state SET current_bid = ?, current_team_id = ?, updated_at = datetime('now') WHERE id = 1"
          )
          .run(prev.amount, prev.team_id);
      } else {
        this.db
          .prepare(
            "UPDATE auction_state SET current_bid = ?, current_team_id = NULL, updated_at = datetime('now') WHERE id = 1"
          )
          .run(player.base);
      }
      return { restoredBid: prev ? prev.amount : player.base };
    });
  }

  resetBid() {
    return this.#tx(() => {
      const auction = this.db.prepare('SELECT * FROM auction_state WHERE id = 1').get();
      if (!auction?.current_player_id) {
        this.db
          .prepare(
            "UPDATE auction_state SET current_bid = 0, current_team_id = NULL, updated_at = datetime('now') WHERE id = 1"
          )
          .run();
        return;
      }

      const player = this.db
        .prepare('SELECT * FROM players WHERE id = ?')
        .get(auction.current_player_id);
      if (player && player.status !== 'Pending') {
        throw new DomainError('Cannot reset bids after the player is finalized.');
      }
      this.db.prepare('DELETE FROM bid_history WHERE player_id = ?').run(auction.current_player_id);
      this.db
        .prepare(
          "UPDATE auction_state SET current_bid = ?, current_team_id = NULL, updated_at = datetime('now') WHERE id = 1"
        )
        .run(player ? player.base : 0);
    });
  }

  markSold({ teamId = '' } = {}) {
    const cleanDirectTeamId = String(teamId || '').trim();
    return this.#tx(() => {
      const auction = this.db.prepare('SELECT * FROM auction_state WHERE id = 1').get();
      if (!auction?.current_player_id) {
        throw new DomainError('Select a player first.');
      }

      const player = this.db
        .prepare('SELECT * FROM players WHERE id = ?')
        .get(auction.current_player_id);
      if (!player || player.status !== 'Pending') {
        throw new DomainError('Select a pending player before marking sold.');
      }

      const hasActiveBid = Boolean(auction.current_team_id);
      const targetTeamId = hasActiveBid ? auction.current_team_id : cleanDirectTeamId;
      if (!targetTeamId) {
        throw new DomainError('Select a franchise or place a bid before marking the player sold.');
      }

      const team = this.db.prepare('SELECT * FROM teams WHERE id = ?').get(targetTeamId);
      if (!team) throw new DomainError('Add or select a valid franchise first.', 404);

      const finalBid = hasActiveBid ? auction.current_bid : player.base;
      if (finalBid < 0) {
        throw new DomainError('Invalid sale price.');
      }

      const remaining = team.purse - team.spent;
      if (finalBid > remaining) {
        throw new DomainError(
          `${team.name} does not have enough remaining purse (₹${remaining.toLocaleString('en-IN')} left).`
        );
      }

      if (!hasActiveBid) {
        this.db
          .prepare(
            `INSERT INTO bid_history (id, player_id, team_id, amount)
             VALUES (?, ?, ?, ?)`
          )
          .run(randomUUID(), player.id, team.id, finalBid);
      }

      this.db
        .prepare(
          `UPDATE players
           SET status = 'Sold', team_id = ?, final_bid = ?, sold_at = datetime('now')
           WHERE id = ?`
        )
        .run(team.id, finalBid, player.id);

      this.db
        .prepare('UPDATE teams SET spent = spent + ? WHERE id = ?')
        .run(finalBid, team.id);

      this.db
        .prepare(
          `UPDATE auction_state
           SET started = 1, current_player_id = ?, current_bid = ?, current_team_id = ?, updated_at = datetime('now')
           WHERE id = 1`
        )
        .run(player.id, finalBid, team.id);

      return { player, team, finalBid };
    });
  }

  undoSold() {
    return this.#tx(() => {
      const auction = this.db.prepare('SELECT * FROM auction_state WHERE id = 1').get();
      if (!auction?.current_player_id) {
        throw new DomainError('Select a player first.');
      }

      const player = this.db
        .prepare('SELECT * FROM players WHERE id = ?')
        .get(auction.current_player_id);
      if (!player) throw new DomainError('Current player not found.', 404);
      if (player.status !== 'Sold') {
        throw new DomainError('Only a Sold player on the stage can have their sale undone.');
      }

      if (player.team_id) {
        this.db
          .prepare('UPDATE teams SET spent = MAX(0, spent - ?) WHERE id = ?')
          .run(player.final_bid, player.team_id);
      }

      this.db
        .prepare(
          "UPDATE players SET status = 'Pending', team_id = NULL, final_bid = 0, sold_at = NULL WHERE id = ?"
        )
        .run(player.id);

      const latestBid = this.db
        .prepare(
          'SELECT team_id, amount FROM bid_history WHERE player_id = ? ORDER BY rowid DESC LIMIT 1'
        )
        .get(player.id);

      const restoredBid = latestBid ? latestBid.amount : player.base;
      const restoredTeamId = latestBid ? latestBid.team_id : null;

      this.db
        .prepare(
          `UPDATE auction_state
           SET started = 1, current_player_id = ?, current_bid = ?, current_team_id = ?, updated_at = datetime('now')
           WHERE id = 1`
        )
        .run(player.id, restoredBid, restoredTeamId);

      return { player, refundedAmount: player.final_bid, restoredBid };
    });
  }

  markUnsold() {
    return this.#tx(() => {
      const auction = this.db.prepare('SELECT * FROM auction_state WHERE id = 1').get();
      if (!auction?.current_player_id) {
        throw new DomainError('Select a player first.');
      }

      const player = this.db
        .prepare('SELECT * FROM players WHERE id = ?')
        .get(auction.current_player_id);
      if (!player || player.status !== 'Pending') {
        throw new DomainError('Select a pending player first.');
      }

      this.db.prepare('DELETE FROM bid_history WHERE player_id = ?').run(player.id);
      this.db
        .prepare(
          "UPDATE players SET status = 'Unsold', team_id = NULL, final_bid = 0, sold_at = NULL WHERE id = ?"
        )
        .run(player.id);

      this.db
        .prepare(
          `UPDATE auction_state
           SET started = 1, current_player_id = ?, current_bid = ?, current_team_id = NULL, updated_at = datetime('now')
           WHERE id = 1`
        )
        .run(player.id, player.base);

      return { player };
    });
  }

  requeuePlayer(id) {
    return this.#tx(() => {
      const player = this.db.prepare('SELECT * FROM players WHERE id = ?').get(id);
      if (!player) throw new DomainError('Player not found.', 404);
      if (player.status === 'Pending') {
        throw new DomainError('Player is already Pending.');
      }

      if (player.status === 'Sold' && player.team_id) {
        this.db
          .prepare('UPDATE teams SET spent = MAX(0, spent - ?) WHERE id = ?')
          .run(player.final_bid, player.team_id);
      }

      this.db.prepare('DELETE FROM bid_history WHERE player_id = ?').run(id);
      this.db
        .prepare(
          "UPDATE players SET status = 'Pending', team_id = NULL, final_bid = 0, sold_at = NULL WHERE id = ?"
        )
        .run(id);

      const auction = this.db.prepare('SELECT current_player_id FROM auction_state WHERE id = 1').get();
      if (auction?.current_player_id === id) {
        this.db
          .prepare(
            "UPDATE auction_state SET current_player_id = NULL, current_bid = 0, current_team_id = NULL, updated_at = datetime('now') WHERE id = 1"
          )
          .run();
      }

      return player;
    });
  }

  requeueAllUnsold() {
    return this.#tx(() => {
      const auction = this.db.prepare('SELECT current_player_id FROM auction_state WHERE id = 1').get();
      if (auction?.current_player_id) {
        const cur = this.db
          .prepare('SELECT status FROM players WHERE id = ?')
          .get(auction.current_player_id);
        if (cur?.status === 'Unsold') {
          this.db
            .prepare(
              "UPDATE auction_state SET current_player_id = NULL, current_bid = 0, current_team_id = NULL, updated_at = datetime('now') WHERE id = 1"
            )
            .run();
        }
      }

      this.db
        .prepare("DELETE FROM bid_history WHERE player_id IN (SELECT id FROM players WHERE status = 'Unsold')")
        .run();

      const result = this.db
        .prepare(
          "UPDATE players SET status = 'Pending', team_id = NULL, final_bid = 0, sold_at = NULL WHERE status = 'Unsold'"
        )
        .run();
      return { count: Number(result.changes || 0) };
    });
  }

  requeueSelectedPlayers(ids) {
    const cleanIds = [
      ...new Set(
        (Array.isArray(ids) ? ids : [])
          .map((id) => String(id || '').trim())
          .filter(Boolean)
      ),
    ];
    if (!cleanIds.length) {
      throw new DomainError('Select at least one player to re-queue.');
    }

    return this.#tx(() => {
      const placeholders = cleanIds.map(() => '?').join(', ');
      const targets = this.db
        .prepare(`SELECT id, status, team_id, final_bid FROM players WHERE id IN (${placeholders})`)
        .all(...cleanIds)
        .filter((p) => p.status !== 'Pending');

      if (!targets.length) {
        return { count: 0 };
      }

      const targetIds = targets.map((p) => p.id);
      const targetPlaceholders = targetIds.map(() => '?').join(', ');

      for (const p of targets) {
        if (p.status === 'Sold' && p.team_id) {
          this.db
            .prepare('UPDATE teams SET spent = MAX(0, spent - ?) WHERE id = ?')
            .run(p.final_bid, p.team_id);
        }
      }

      this.db
        .prepare(`DELETE FROM bid_history WHERE player_id IN (${targetPlaceholders})`)
        .run(...targetIds);

      const res = this.db
        .prepare(
          `UPDATE players
           SET status = 'Pending', team_id = NULL, final_bid = 0, sold_at = NULL
           WHERE id IN (${targetPlaceholders})`
        )
        .run(...targetIds);

      const auction = this.db.prepare('SELECT current_player_id FROM auction_state WHERE id = 1').get();
      if (auction?.current_player_id && targetIds.includes(auction.current_player_id)) {
        this.db
          .prepare(
            "UPDATE auction_state SET current_player_id = NULL, current_bid = 0, current_team_id = NULL, updated_at = datetime('now') WHERE id = 1"
          )
          .run();
      }

      return { count: Number(res.changes || 0) };
    });
  }

  resetAll() {
    return this.#tx(() => {
      const photoUrls = this.db
        .prepare("SELECT photo_url FROM players WHERE photo_url != ''")
        .all()
        .map((r) => r.photo_url);

      this.db
        .prepare(
          "UPDATE auction_state SET started = 0, current_player_id = NULL, current_bid = 0, current_team_id = NULL, updated_at = datetime('now') WHERE id = 1"
        )
        .run();
      this.db.prepare('DELETE FROM bid_history').run();
      this.db.prepare('DELETE FROM players').run();
      this.db.prepare('DELETE FROM teams').run();

      const insertTeam = this.db.prepare(
        'INSERT INTO teams (id, name, purse, spent) VALUES (?, ?, ?, 0)'
      );
      for (const name of DEFAULT_TEAMS) {
        insertTeam.run(randomUUID(), name, 10000);
      }
      return { photoUrls };
    });
  }

  exportPlayersCsv() {
    const rows = this.db
      .prepare(
        `SELECT p.player_no AS playerNo, p.name, p.father_name AS fatherName, p.age, p.role,
                p.batting_style AS battingStyle, p.bowling_style AS bowlingStyle,
                p.base, p.status, COALESCE(t.name, '') AS teamName, p.final_bid AS finalBid
         FROM players p
         LEFT JOIN teams t ON t.id = p.team_id
         ORDER BY p.rowid ASC`
      )
      .all();

    const csvCell = (val) => {
      let s = String(val ?? '');
      if (/^[=+\-@\t\r]/.test(s)) {
        s = `'${s}`;
      }
      return `"${s.replace(/"/g, '""')}"`;
    };
    const header = [
      'Player ID',
      'Player',
      'Father Name',
      'Age',
      'Role',
      'Batting Style',
      'Bowling Style',
      'Base Price',
      'Status',
      'Franchise',
      'Final Bid',
    ];
    const lines = [
      header.map(csvCell).join(','),
      ...rows.map((r) =>
        [
          formatPlayerCode(r.playerNo),
          r.name,
          r.fatherName,
          r.age ?? '',
          r.role,
          r.battingStyle,
          r.bowlingStyle,
          r.base,
          r.status,
          r.teamName,
          r.finalBid || '',
        ]
          .map(csvCell)
          .join(',')
      ),
    ];
    return lines.join('\n');
  }
}
