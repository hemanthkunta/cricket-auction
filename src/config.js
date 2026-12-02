import path from 'node:path';
import { fileURLToPath } from 'node:url';

const __filename = fileURLToPath(import.meta.url);
const __dirname = path.dirname(__filename);
const DEFAULT_ROOT = path.resolve(__dirname, '..');

function parseTrustProxy(raw) {
  if (raw === undefined || raw === null || raw === '') return false;
  const s = String(raw).trim().toLowerCase();
  if (s === 'true' || s === 'yes') return true;
  if (s === 'false' || s === 'no' || s === '0') return false;
  if (/^\d+$/.test(s)) return Number(s);
  return String(raw).trim();
}

function parseOrigins(raw) {
  const list = String(raw || '')
    .split(',')
    .map((s) => s.trim().replace(/\/+$/, ''))
    .filter(Boolean);
  return new Set(list);
}

/**
 * Loads and validates application configuration from environment variables and overrides.
 * Fails fast in NODE_ENV=production if required secrets or strong passwords are missing.
 */
export function loadConfig(options = {}) {
  const env = options.env || process.env;
  const nodeEnv = String(options.nodeEnv || env.NODE_ENV || 'development').trim().toLowerCase();
  const isProduction = nodeEnv === 'production';
  const isTest = nodeEnv === 'test' || Boolean(env.NODE_TEST_CONTEXT);

  const portRaw = options.port ?? env.PORT ?? 3000;
  const port = Number(portRaw);
  if (!Number.isInteger(port) || port < 0 || port > 65535) {
    throw new Error(`Invalid PORT "${portRaw}". Expected an integer between 0 and 65535.`);
  }

  const host = String(options.host ?? env.HOST ?? '0.0.0.0').trim() || '0.0.0.0';
  const dataDir = path.resolve(options.dataDir || env.DATA_DIR || path.join(DEFAULT_ROOT, 'data'));
  const dbPath =
    options.dbPath ||
    env.DB_PATH ||
    path.join(dataDir, 'auction.db');
  const uploadsDir =
    options.uploadsDir ||
    env.UPLOADS_DIR ||
    path.join(dataDir, 'uploads');
  const backupsDir =
    options.backupsDir ||
    env.BACKUPS_DIR ||
    path.join(dataDir, 'backups');

  const backupIntervalRaw = options.backupIntervalMs ?? env.BACKUP_INTERVAL_MS ?? (isTest ? 0 : 30 * 60 * 1000);
  const backupIntervalMs = Math.max(0, Math.trunc(Number(backupIntervalRaw) || 0));

  const secret = options.secret ?? env.SESSION_SECRET ?? '';
  const adminUsername = String(options.seedUsers?.adminUsername || env.ADMIN_USERNAME || 'admin').trim();
  const adminPassword =
    options.seedUsers?.adminPassword ??
    env.ADMIN_PASSWORD ??
    (isProduction ? '' : 'Ppl002venu');
  const spectatorUsername = String(
    options.seedUsers?.spectatorUsername || env.SPECTATOR_USERNAME || 'spectator'
  ).trim();
  const spectatorPassword =
    options.seedUsers?.spectatorPassword ??
    env.SPECTATOR_PASSWORD ??
    (isProduction ? '' : 'spectator123');

  if (isProduction && !options.skipProductionValidation) {
    const failures = [];
    if (!secret || String(secret).trim().length < 32) {
      failures.push('SESSION_SECRET must be set and at least 32 characters in production.');
    }
    if (!adminPassword || adminPassword.length < 8 || adminPassword === 'Ppl002venu') {
      failures.push(
        'ADMIN_PASSWORD must be set (>= 8 chars) and cannot use the development default in production.'
      );
    }
    if (!spectatorPassword || spectatorPassword.length < 6 || spectatorPassword === 'spectator123') {
      failures.push(
        'SPECTATOR_PASSWORD must be set (>= 6 chars) and cannot use the development default in production.'
      );
    }
    if (failures.length) {
      throw new Error(`Invalid production configuration:\n- ${failures.join('\n- ')}`);
    }
  }

  const journalRaw = String(options.sqliteJournalMode || env.SQLITE_JOURNAL_MODE || 'WAL')
    .trim()
    .toUpperCase();
  const sqliteJournalMode = ['WAL', 'DELETE', 'TRUNCATE'].includes(journalRaw) ? journalRaw : 'WAL';

  return {
    nodeEnv,
    isProduction,
    port,
    host,
    dataDir,
    dbPath,
    uploadsDir,
    backupsDir,
    backupIntervalMs,
    sqliteJournalMode,
    secret,
    seedUsers: {
      adminUsername,
      adminPassword,
      spectatorUsername,
      spectatorPassword,
    },
    allowedOrigins: parseOrigins(options.allowedOrigins ?? env.ALLOWED_ORIGINS ?? ''),
    trustProxy: parseTrustProxy(options.trustProxy ?? env.TRUST_PROXY),
    logLevel: String(options.logLevel || env.LOG_LEVEL || (isTest ? 'silent' : 'info')),
  };
}
