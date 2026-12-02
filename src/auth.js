import { createHmac, randomBytes, randomUUID, timingSafeEqual } from 'node:crypto';

const COOKIE_NAME = 'ppl_session';
const ROLE_COOKIE_NAMES = {
  admin: 'ppl_admin_session',
  spectator: 'ppl_spectator_session',
};
const SESSION_TTL_MS = 24 * 60 * 60 * 1000;

function parseCookies(cookieHeader = '') {
  const cookies = {};
  for (const part of String(cookieHeader || '').split(';')) {
    const eqIdx = part.indexOf('=');
    if (eqIdx === -1) continue;
    const key = part.slice(0, eqIdx).trim();
    const val = part.slice(eqIdx + 1).trim();
    if (!key) continue;
    try {
      cookies[key] = decodeURIComponent(val);
    } catch {
      cookies[key] = val;
    }
  }
  return cookies;
}

function safeEqualText(a, b) {
  const bufA = Buffer.from(String(a));
  const bufB = Buffer.from(String(b));
  if (bufA.length !== bufB.length) return false;
  return timingSafeEqual(bufA, bufB);
}

function isSecureCookieRequest(req) {
  if (req?.secure) return true;
  const proto = String(req?.headers?.['x-forwarded-proto'] || '')
    .split(',')[0]
    .trim()
    .toLowerCase();
  return proto === 'https';
}

function getRequestedRoleHint(req) {
  const headerRole = String(req?.headers?.['x-auction-role'] || '')
    .trim()
    .toLowerCase();
  if (headerRole === 'admin' || headerRole === 'spectator') return headerRole;
  if (req?.url) {
    try {
      const url = new URL(req.url, 'http://localhost');
      const queryRole = String(url.searchParams.get('role') || '')
        .trim()
        .toLowerCase();
      if (queryRole === 'admin' || queryRole === 'spectator') return queryRole;
    } catch {
      // Ignore malformed request URL
    }
  }
  return '';
}

/**
 * Creates role-isolated, revocable HMAC session authentication middleware.
 * @param {{ db: import('./db.js').AuctionDatabase, secret?: string }} options
 */
export function createAuth(options = {}) {
  const { db } = options;
  const secret = options.secret || process.env.SESSION_SECRET || randomBytes(32).toString('hex');
  const revokedJtis = new Map();

  function pruneRevoked() {
    const now = Date.now();
    for (const [jti, expiresAt] of revokedJtis.entries()) {
      if (expiresAt <= now) revokedJtis.delete(jti);
    }
  }

  function revokeJti(jti, issuedAt = Date.now()) {
    if (!jti) return;
    if (revokedJtis.size > 5000) pruneRevoked();
    revokedJtis.set(String(jti), Number(issuedAt || Date.now()) + SESSION_TTL_MS);
  }

  function signToken(user) {
    const payloadObj = {
      id: user.id,
      u: user.username,
      r: user.role,
      tv: Number(user.tokenVersion ?? 1),
      jti: randomUUID(),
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
      if (data.jti && revokedJtis.has(data.jti)) return null;

      const dbUser = data.id ? db.getAuthUserById(data.id) : null;
      if (!dbUser) return null;
      if (dbUser.role !== data.r) return null;
      if (Number(dbUser.tokenVersion ?? 1) !== Number(data.tv ?? 1)) return null;

      return {
        id: dbUser.id,
        username: dbUser.username,
        role: dbUser.role,
        tokenVersion: dbUser.tokenVersion,
        jti: data.jti || '',
        iat: data.iat,
      };
    } catch {
      return null;
    }
  }

  function cookieOptions(req) {
    return {
      httpOnly: true,
      sameSite: 'lax',
      secure: isSecureCookieRequest(req),
      maxAge: SESSION_TTL_MS,
      path: '/',
    };
  }

  function issueSessionCookies(req, res, user) {
    const token = signToken(user);
    const opts = cookieOptions(req);
    const roleCookie = ROLE_COOKIE_NAMES[user.role];
    if (roleCookie) {
      res.cookie(roleCookie, token, opts);
    }
    res.cookie(COOKIE_NAME, token, opts);
    return token;
  }

  function getSession(req) {
    const cookies = parseCookies(req?.headers?.cookie);
    const roleHint = getRequestedRoleHint(req);

    if (roleHint) {
      const roleSession = verifyToken(cookies[ROLE_COOKIE_NAMES[roleHint]]);
      if (roleSession && roleSession.role === roleHint) return roleSession;
      const fallbackSession = verifyToken(cookies[COOKIE_NAME]);
      if (fallbackSession && fallbackSession.role === roleHint) return fallbackSession;
      return null;
    }

    const legacyOrLatest = verifyToken(cookies[COOKIE_NAME]);
    if (legacyOrLatest) return legacyOrLatest;
    return (
      verifyToken(cookies[ROLE_COOKIE_NAMES.admin]) ||
      verifyToken(cookies[ROLE_COOKIE_NAMES.spectator])
    );
  }

  function getAvailableRoles(req) {
    const cookies = parseCookies(req?.headers?.cookie);
    const roles = [];
    for (const role of ['admin', 'spectator']) {
      const s = verifyToken(cookies[ROLE_COOKIE_NAMES[role]]);
      if (s && s.role === role) {
        roles.push({ role: s.role, username: s.username });
      }
    }
    if (!roles.length) {
      const s = verifyToken(cookies[COOKIE_NAME]);
      if (s) roles.push({ role: s.role, username: s.username });
    }
    return roles;
  }

  function toPublicUser(session) {
    if (!session) return null;
    return {
      id: session.id,
      username: session.username,
      role: session.role,
    };
  }

  function statusHandler(req, res) {
    const session = getSession(req);
    res.json({
      authenticated: Boolean(session),
      user: toPublicUser(session),
      availableRoles: getAvailableRoles(req),
    });
  }

  function loginHandler(req, res) {
    const { username, password } = req.body || {};
    const user = db.authenticateUser(username, password);
    if (!user) {
      return res.status(401).json({ error: 'Invalid username or password.' });
    }
    issueSessionCookies(req, res, user);
    return res.json({
      authenticated: true,
      user: toPublicUser(user),
    });
  }

  function logoutHandler(req, res) {
    const cookies = parseCookies(req?.headers?.cookie);
    const bodyRole = String(req?.body?.role || '')
      .trim()
      .toLowerCase();
    const roleHint =
      getRequestedRoleHint(req) ||
      (bodyRole === 'admin' || bodyRole === 'spectator' ? bodyRole : '');
    const clearOpts = {
      path: '/',
      httpOnly: true,
      sameSite: 'lax',
      secure: isSecureCookieRequest(req),
    };

    if (roleHint) {
      const targetCookieName = ROLE_COOKIE_NAMES[roleHint];
      const targetSession = verifyToken(cookies[targetCookieName]);
      if (targetSession?.jti) revokeJti(targetSession.jti, targetSession.iat);
      res.clearCookie(targetCookieName, clearOpts);

      const legacySession = verifyToken(cookies[COOKIE_NAME]);
      if (!legacySession || legacySession.role === roleHint) {
        if (legacySession?.jti) revokeJti(legacySession.jti, legacySession.iat);
        res.clearCookie(COOKIE_NAME, clearOpts);
      }
    } else {
      for (const name of [COOKIE_NAME, ROLE_COOKIE_NAMES.admin, ROLE_COOKIE_NAMES.spectator]) {
        const s = verifyToken(cookies[name]);
        if (s?.jti) revokeJti(s.jti, s.iat);
        res.clearCookie(name, clearOpts);
      }
    }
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
    issueSessionCookies,
    revokeJti,
    requireAuth,
    requireAdmin,
  };
}
