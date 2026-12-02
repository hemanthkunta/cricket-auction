import { createHmac, randomBytes, timingSafeEqual } from 'node:crypto';

const COOKIE_NAME = 'ppl_session';
const SESSION_TTL_MS = 24 * 60 * 60 * 1000;

function parseCookies(cookieHeader = '') {
  const cookies = {};
  for (const part of cookieHeader.split(';')) {
    const eqIdx = part.indexOf('=');
    if (eqIdx === -1) continue;
    const key = part.slice(0, eqIdx).trim();
    const val = part.slice(eqIdx + 1).trim();
    if (key) cookies[key] = decodeURIComponent(val);
  }
  return cookies;
}

function safeEqualText(a, b) {
  const bufA = Buffer.from(String(a));
  const bufB = Buffer.from(String(b));
  if (bufA.length !== bufB.length) return false;
  return timingSafeEqual(bufA, bufB);
}

/**
 * Creates username/password role-based session authentication middleware.
 * @param {{ db: import('./db.js').AuctionDatabase, secret?: string }} options
 */
export function createAuth(options = {}) {
  const { db } = options;
  const secret = options.secret || process.env.SESSION_SECRET || randomBytes(32).toString('hex');

  function signToken(user) {
    const payloadObj = {
      u: user.username,
      r: user.role,
      iat: Date.now(),
    };
    const payload = Buffer.from(JSON.stringify(payloadObj)).toString('base64url');
    const sig = createHmac('sha256', secret).update(payload).digest('base64url');
    return `${payload}.${sig}`;
  }

  function verifyToken(token) {
    if (!token || typeof token !== 'string') return null;
    const parts = token.split('.');
    if (parts.length !== 2) return null;
    const [payload, sig] = parts;
    const expectedSig = createHmac('sha256', secret).update(payload).digest('base64url');
    if (!safeEqualText(sig, expectedSig)) return null;

    try {
      const data = JSON.parse(Buffer.from(payload, 'base64url').toString('utf8'));
      if (!data?.u || (data.r !== 'admin' && data.r !== 'spectator')) return null;
      if (!Number.isFinite(data.iat) || Date.now() - data.iat > SESSION_TTL_MS) return null;
      return { username: data.u, role: data.r };
    } catch {
      return null;
    }
  }

  function getSession(req) {
    const cookies = parseCookies(req.headers.cookie);
    return verifyToken(cookies[COOKIE_NAME]);
  }

  function statusHandler(req, res) {
    const session = getSession(req);
    res.json({
      authenticated: Boolean(session),
      user: session,
    });
  }

  function loginHandler(req, res) {
    const { username, password } = req.body || {};
    const user = db.authenticateUser(username, password);
    if (!user) {
      return res.status(401).json({ error: 'Invalid username or password.' });
    }
    const token = signToken(user);
    res.cookie(COOKIE_NAME, token, {
      httpOnly: true,
      sameSite: 'lax',
      maxAge: SESSION_TTL_MS,
      path: '/',
    });
    return res.json({
      authenticated: true,
      user: { username: user.username, role: user.role },
    });
  }

  function logoutHandler(_req, res) {
    res.clearCookie(COOKIE_NAME, { path: '/' });
    res.json({ authenticated: false, user: null });
  }

  function requireAuth(req, res, next) {
    const session = getSession(req);
    if (!session) {
      return res.status(401).json({
        error: 'Please sign in to access the auction.',
        code: 'AUTH_REQUIRED',
      });
    }
    req.user = session;
    return next();
  }

  function requireAdmin(req, res, next) {
    const session = getSession(req);
    if (!session) {
      return res.status(401).json({
        error: 'Please sign in as admin to perform control room actions.',
        code: 'AUTH_REQUIRED',
      });
    }
    if (session.role !== 'admin') {
      return res.status(403).json({
        error: 'Spectator accounts are read-only and cannot perform control actions.',
        code: 'FORBIDDEN',
      });
    }
    req.user = session;
    return next();
  }

  return {
    getSession,
    statusHandler,
    loginHandler,
    logoutHandler,
    requireAuth,
    requireAdmin,
  };
}
