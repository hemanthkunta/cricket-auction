// PPL Season 2 Full-Stack Auction Control Client

let state = {
  teams: [],
  players: [],
  started: false,
  current: { id: '', bid: 0, teamId: '' },
  bidHistory: [],
  stats: { registered: 0, pending: 0, sold: 0, unsold: 0, totalSpent: 0 },
};

let authStatus = {
  authenticated: false,
  user: null,
};

let usersList = [];
let connectedClients = 1;
let presenceStats = {
  totalClients: 1,
  adminCount: 1,
  spectatorCount: 0,
  onlineUsernames: [],
};
let ws = null;
let wsShouldReconnect = false;
let wsReconnectTimer = null;
let liveSyncTimer = null;
let isSyncInFlight = false;
let lastStateFingerprint = '';
let lastServerInstanceId = '';
let lastAppliedStateVersion = 0;
let lastWsStateAt = 0;
let syncDebounceTimer = null;
let reconnectDelayMs = 1000;
let spectatorMode = new URLSearchParams(window.location.search).get('view') === 'spectator';
let resultsStatusFilter = 'all';
let playersPage = 1;
const PLAYERS_PAGE_SIZE = 50;
let liveSearchActiveIndex = 0;
let lastSoldStampKey = '';
let hasCompletedInitialRender = false;
let soundEnabled = true;
let audioCtx = null;

function ensureAudioContext() {
  const Ctx = window.AudioContext || window.webkitAudioContext;
  if (!Ctx) return null;
  if (!audioCtx) {
    audioCtx = new Ctx();
  }
  if (audioCtx.state === 'suspended') {
    audioCtx.resume().catch(() => {});
  }
  return audioCtx;
}

for (const evt of ['pointerdown', 'keydown']) {
  window.addEventListener(
    evt,
    () => {
      if (soundEnabled) ensureAudioContext();
    },
    { passive: true }
  );
}

function playStampImpact(ctx, now) {
  // 1) Crisp rubber-stamp / gavel impact thud
  const thudOsc = ctx.createOscillator();
  const thudGain = ctx.createGain();
  thudOsc.type = 'triangle';
  thudOsc.frequency.setValueAtTime(160, now);
  thudOsc.frequency.exponentialRampToValueAtTime(46, now + 0.18);
  thudGain.gain.setValueAtTime(0.42, now);
  thudGain.gain.exponentialRampToValueAtTime(0.001, now + 0.2);
  thudOsc.connect(thudGain).connect(ctx.destination);
  thudOsc.start(now);
  thudOsc.stop(now + 0.21);

  // 2) Short filtered stamp snap
  const bufferSize = Math.floor(ctx.sampleRate * 0.05);
  const noiseBuffer = ctx.createBuffer(1, bufferSize, ctx.sampleRate);
  const data = noiseBuffer.getChannelData(0);
  for (let i = 0; i < bufferSize; i += 1) {
    data[i] = (Math.random() * 2 - 1) * Math.exp(-i / (bufferSize * 0.35));
  }
  const noise = ctx.createBufferSource();
  noise.buffer = noiseBuffer;
  const filter = ctx.createBiquadFilter();
  filter.type = 'bandpass';
  filter.frequency.value = 1100;
  const noiseGain = ctx.createGain();
  noiseGain.gain.setValueAtTime(0.24, now);
  noiseGain.gain.exponentialRampToValueAtTime(0.001, now + 0.05);
  noise.connect(filter).connect(noiseGain).connect(ctx.destination);
  noise.start(now);
}

function playSoldSound() {
  if (!soundEnabled) return;
  try {
    const ctx = ensureAudioContext();
    if (!ctx || ctx.state !== 'running') return;
    const now = ctx.currentTime;
    playStampImpact(ctx, now);

    // Uplifting auction SOLD chime
    const notes = [523.25, 659.25, 783.99, 1046.5];
    notes.forEach((freq, idx) => {
      const t = now + 0.08 + idx * 0.055;
      const osc = ctx.createOscillator();
      const gain = ctx.createGain();
      osc.type = 'sine';
      osc.frequency.setValueAtTime(freq, t);
      gain.gain.setValueAtTime(0.001, t);
      gain.gain.linearRampToValueAtTime(0.16, t + 0.015);
      gain.gain.exponentialRampToValueAtTime(0.001, t + 0.35);
      osc.connect(gain).connect(ctx.destination);
      osc.start(t);
      osc.stop(t + 0.36);
    });
  } catch {
    // Ignore audio synthesis errors on unsupported browsers
  }
}

function playUnsoldSound() {
  if (!soundEnabled) return;
  try {
    const ctx = ensureAudioContext();
    if (!ctx || ctx.state !== 'running') return;
    const now = ctx.currentTime;
    playStampImpact(ctx, now);

    // Descending two-note UNSOLD tone
    const notes = [392.0, 293.66];
    notes.forEach((freq, idx) => {
      const t = now + 0.09 + idx * 0.11;
      const osc = ctx.createOscillator();
      const gain = ctx.createGain();
      osc.type = 'triangle';
      osc.frequency.setValueAtTime(freq, t);
      gain.gain.setValueAtTime(0.001, t);
      gain.gain.linearRampToValueAtTime(0.18, t + 0.015);
      gain.gain.exponentialRampToValueAtTime(0.001, t + 0.28);
      osc.connect(gain).connect(ctx.destination);
      osc.start(t);
      osc.stop(t + 0.3);
    });
  } catch {
    // Ignore audio synthesis errors on unsupported browsers
  }
}

function playLoginSuccessSound() {
  if (!soundEnabled) return;
  try {
    const ctx = ensureAudioContext();
    if (!ctx || ctx.state !== 'running') return;
    const now = ctx.currentTime;
    const notes = [523.25, 659.25, 783.99, 1046.5];
    notes.forEach((freq, idx) => {
      const t = now + idx * 0.065;
      const osc = ctx.createOscillator();
      const gain = ctx.createGain();
      osc.type = 'sine';
      osc.frequency.setValueAtTime(freq, t);
      gain.gain.setValueAtTime(0.001, t);
      gain.gain.linearRampToValueAtTime(0.14, t + 0.015);
      gain.gain.exponentialRampToValueAtTime(0.001, t + 0.28);
      osc.connect(gain).connect(ctx.destination);
      osc.start(t);
      osc.stop(t + 0.3);
    });
  } catch {
    // Ignore audio synthesis errors on unsupported browsers
  }
}

function playLoginErrorSound() {
  if (!soundEnabled) return;
  try {
    const ctx = ensureAudioContext();
    if (!ctx || ctx.state !== 'running') return;
    const now = ctx.currentTime;
    // Gentle descending major third (C5 -> A4) - soft "wrong" tone
    const notes = [523.25, 440];
    notes.forEach((freq, idx) => {
      const t = now + idx * 0.12;
      const osc = ctx.createOscillator();
      const gain = ctx.createGain();
      osc.type = 'sine';
      osc.frequency.setValueAtTime(freq, t);
      gain.gain.setValueAtTime(0.001, t);
      gain.gain.linearRampToValueAtTime(0.06, t + 0.02);
      gain.gain.exponentialRampToValueAtTime(0.001, t + 0.35);
      osc.connect(gain).connect(ctx.destination);
      osc.start(t);
      osc.stop(t + 0.4);
    });
  } catch {
    // Ignore audio synthesis errors on unsupported browsers
  }
}

function triggerLoginShake() {
  for (const id of ['loginUsername', 'loginPassword']) {
    const el = document.getElementById(id);
    if (!el) continue;
    el.classList.remove('input-shake');
    void el.offsetWidth;
    el.classList.add('input-shake');
    el.addEventListener(
      'animationend',
      () => el.classList.remove('input-shake'),
      { once: true }
    );
  }
}

// Conditional fallback for <dialog closedby="any">
if (!('closedBy' in HTMLDialogElement.prototype)) {
  const outside = (e, dialog) => {
    const r = dialog.getBoundingClientRect();
    return e.clientX < r.left || e.clientX > r.right || e.clientY < r.top || e.clientY > r.bottom;
  };
  for (const dialog of document.querySelectorAll('dialog[closedby="any"]')) {
    let pressedOutside = false;
    dialog.addEventListener('pointerdown', (e) => {
      pressedOutside = outside(e, dialog);
    });
    dialog.addEventListener('pointerup', (e) => {
      if (pressedOutside && outside(e, dialog)) dialog.close();
    });
  }
}

function esc(value) {
  return String(value ?? '').replace(/[&<>"']/g, (c) => ({
    '&': '&amp;',
    '<': '&lt;',
    '>': '&gt;',
    '"': '&quot;',
    "'": '&#39;',
  }[c]));
}

function money(n) {
  return '₹' + Number(n || 0).toLocaleString('en-IN');
}

function teamById(id) {
  return state.teams.find((t) => t.id === id);
}

function currentPlayer() {
  return state.players.find((p) => p.id === state.current.id);
}

function announce(text) {
  const live = document.getElementById('liveAnnouncement');
  if (live) live.textContent = text;
}

function showToast(message, variant = 'info') {
  // Suppress background toasts while a modal dialog is open
  if (document.querySelector('dialog[open]')) {
    announce(message);
    return;
  }

  const region = document.getElementById('toastRegion');
  const toast = document.createElement('div');
  toast.className = `toast ${variant}`;
  toast.setAttribute('popover', 'manual');

  const span = document.createElement('span');
  span.textContent = message;

  const closeBtn = document.createElement('button');
  closeBtn.type = 'button';
  closeBtn.className = 'toast-close';
  closeBtn.setAttribute('aria-label', 'Dismiss notification');
  closeBtn.textContent = '✕';

  const dismiss = () => {
    clearTimeout(timer);
    if (toast.isConnected) {
      if (typeof toast.hidePopover === 'function') {
        try {
          toast.hidePopover();
        } catch {
          // Ignore if already hidden
        }
      }
      toast.remove();
    }
  };

  closeBtn.addEventListener('click', dismiss);
  toast.append(span, closeBtn);
  region.appendChild(toast);

  if (typeof toast.showPopover === 'function') {
    try {
      toast.showPopover();
    } catch {
      // Fallback styling keeps it visible
    }
  }

  announce(message);
  const timer = setTimeout(() => {
    if (!toast.contains(document.activeElement)) {
      dismiss();
    }
  }, 4000);
}

function openConfirm({ title, message, confirmText = 'Continue', danger = true }) {
  return new Promise((resolve) => {
    const dialog = document.getElementById('confirmDialog');
    document.getElementById('confirmTitle').textContent = title;
    document.getElementById('confirmMessage').textContent = message;
    const okBtn = document.getElementById('confirmOkBtn');
    okBtn.textContent = confirmText;
    okBtn.className = danger ? 'danger' : '';

    dialog.returnValue = '';
    const onClose = () => {
      const confirmed = dialog.returnValue === 'confirm';
      dialog.returnValue = '';
      resolve(confirmed);
    };
    dialog.addEventListener('close', onClose, { once: true });
    dialog.showModal();
  });
}

function getTabRole() {
  try {
    const r = sessionStorage.getItem('ppl_tab_role') || '';
    return r === 'admin' || r === 'spectator' ? r : '';
  } catch {
    return '';
  }
}

function setTabRole(role) {
  try {
    if (role === 'admin' || role === 'spectator') {
      sessionStorage.setItem('ppl_tab_role', role);
    } else {
      sessionStorage.removeItem('ppl_tab_role');
    }
  } catch {
    // Ignore storage errors in private browsing modes
  }
}

function getActiveRoleHint() {
  return authStatus.user?.role || getTabRole() || '';
}

function appendRoleQuery(url) {
  const role = getActiveRoleHint();
  if (!role) return url;
  const sep = url.includes('?') ? '&' : '?';
  return `${url}${sep}role=${encodeURIComponent(role)}`;
}

function shouldAcceptState(nextState) {
  if (!nextState || typeof nextState !== 'object') return false;
  const nextInstance = String(nextState.serverInstanceId || '');
  const nextVersion = Number(nextState.stateVersion || 0);
  if (
    lastServerInstanceId &&
    nextInstance &&
    nextInstance === lastServerInstanceId &&
    nextVersion > 0 &&
    nextVersion < lastAppliedStateVersion
  ) {
    return false;
  }
  if (nextInstance) lastServerInstanceId = nextInstance;
  if (nextVersion > 0) lastAppliedStateVersion = nextVersion;
  return true;
}

async function api(url, options = {}) {
  const role = getActiveRoleHint();
  const res = await fetch(url, {
    credentials: 'same-origin',
    cache: 'no-store',
    ...options,
    headers: {
      'Content-Type': 'application/json',
      ...(role ? { 'X-Auction-Role': role } : {}),
      ...(options.headers || {}),
    },
  });

  const body = await res.json().catch(() => ({}));
  if (res.status === 401 && body.code === 'AUTH_REQUIRED') {
    setTabRole('');
    authStatus = { authenticated: false, user: null };
    applyAuthUI();
    throw new Error(body.error || 'Please sign in to continue.');
  }
  if (!res.ok) {
    if (res.status === 404 && !body.error) {
      throw new Error(
        'Endpoint not found (404). Restart the server (Ctrl+C then npm start) to load the latest routes.'
      );
    }
    throw new Error(body.error || `Request failed (${res.status})`);
  }
  if (body.state && shouldAcceptState(body.state)) {
    state = body.state;
    render();
  }
  return body;
}

function renderHeaderAuth() {
  const isAuthed = Boolean(authStatus.authenticated && authStatus.user);
  const isAdmin = isAuthed && authStatus.user.role === 'admin';

  document.getElementById('syncStatus').hidden = !isAuthed;
  document.getElementById('auctionState').hidden = !isAuthed;
  const badge = document.getElementById('userRoleBadge');
  badge.hidden = !isAuthed;
  if (isAuthed) {
    badge.textContent = isAdmin
      ? `ADMIN: ${authStatus.user.username}`
      : `AUDIENCE: ${authStatus.user.username}`;
    badge.className = isAdmin ? 'pill sold' : 'pill';
  }

  document.getElementById('settingsBtn').hidden = !isAuthed;
  document.getElementById('soundToggleBtn').hidden = !isAuthed;
  document.getElementById('toggleSpectatorBtn').hidden = !isAdmin;
  document.getElementById('copySpectatorLinkBtn').hidden = !isAdmin;
  document.getElementById('exportCsvHeaderBtn').hidden = !isAdmin;
  const backupBtn = document.getElementById('downloadBackupBtn');
  if (backupBtn) backupBtn.hidden = !isAdmin;
  const restoreBtn = document.getElementById('restoreBackupBtn');
  if (restoreBtn) restoreBtn.hidden = !isAdmin;
  document.getElementById('resetAllBtn').hidden = !isAdmin;
  document.getElementById('logoutBtn').hidden = !isAuthed;
  const watermark = document.getElementById('liveWatchersWatermark');
  if (watermark) watermark.hidden = !isAdmin;
  if (!isAuthed) {
    closeSettingsMenu();
  }
}

function applyAuthUI() {
  const isAuthed = Boolean(authStatus.authenticated && authStatus.user);
  const isAdmin = isAuthed && authStatus.user.role === 'admin';

  document.getElementById('loginScreen').hidden = isAuthed;
  document.getElementById('appMain').hidden = !isAuthed;

  document.body.classList.toggle('role-admin', isAdmin);
  document.body.classList.toggle('role-spectator', isAuthed && !isAdmin);

  if (!isAuthed) {
    const banner = document.getElementById('connectionBanner');
    if (banner) banner.hidden = true;
    wsShouldReconnect = false;
    clearTimeout(wsReconnectTimer);
    stopLiveSyncLoop();
    if (ws) {
      ws.close();
      ws = null;
    }
    renderHeaderAuth();
    return;
  }

  if (!isAdmin) {
    spectatorMode = true;
  }
  renderHeaderAuth();
  applySpectatorMode();
}

function renderPresenceUI() {
  const spectators = Number(presenceStats.spectatorCount || 0);
  const total = Number(presenceStats.totalClients ?? connectedClients ?? 0);
  const clientAccountsCount = usersList.filter((u) => u.role === 'spectator').length;

  const watermark = document.getElementById('liveWatchersWatermark');
  const watermarkNum = document.getElementById('liveWatchersNumber');
  if (watermarkNum) watermarkNum.textContent = spectators;
  if (watermark) watermark.classList.toggle('has-viewers', spectators > 0);

  const acctSpecEl = document.getElementById('acctSpectatorsOnline');
  if (acctSpecEl) acctSpecEl.textContent = spectators;

  const acctTotalEl = document.getElementById('acctTotalConnected');
  if (acctTotalEl) acctTotalEl.textContent = total;

  const acctAcctsEl = document.getElementById('acctTotalAccounts');
  if (acctAcctsEl) acctAcctsEl.textContent = clientAccountsCount;

  const onlineBadge = document.getElementById('acctLiveOnlineBadge');
  if (onlineBadge) {
    onlineBadge.textContent = `${spectators} watching live`;
    onlineBadge.className = spectators > 0 ? 'pill live-ok' : 'pill';
  }

  const streamInput = document.getElementById('streamLinkDisplay');
  if (streamInput && !streamInput.value) {
    const streamUrl = new URL(window.location.href);
    streamUrl.searchParams.set('view', 'spectator');
    streamInput.value = streamUrl.toString();
  }
}

let lastPresenceFingerprint = '';

function updatePresence(presence, fallbackConnectedClients) {
  const prevClients = connectedClients;
  if (typeof fallbackConnectedClients === 'number') {
    connectedClients = fallbackConnectedClients;
  }
  if (presence && typeof presence === 'object') {
    presenceStats = {
      totalClients: Number(presence.totalClients ?? connectedClients ?? 0),
      adminCount: Number(presence.adminCount ?? 0),
      spectatorCount: Number(presence.spectatorCount ?? 0),
      onlineUsernames: Array.isArray(presence.onlineUsernames)
        ? presence.onlineUsernames
        : presenceStats.onlineUsernames,
    };
    connectedClients = presenceStats.totalClients;
  }
  const nextFingerprint = JSON.stringify({
    connectedClients,
    usersCount: usersList.length,
    ...presenceStats,
  });
  if (nextFingerprint === lastPresenceFingerprint && prevClients === connectedClients) {
    return;
  }
  lastPresenceFingerprint = nextFingerprint;
  renderPresenceUI();
  renderAccountsTable();
}

function renderSyncStatus(status, clients = connectedClients) {
  const pill = document.getElementById('syncStatus');
  const banner = document.getElementById('connectionBanner');
  const bannerText = document.getElementById('connectionBannerText');
  if (status === 'connected') {
    pill.className = 'pill live-ok';
    const spectators = Number(presenceStats.spectatorCount || 0);
    pill.textContent =
      spectators > 0
        ? `LIVE SYNC • ${spectators} WATCHING • ${clients} ONLINE`
        : `LIVE SYNC • ${clients} ${clients === 1 ? 'DEVICE' : 'DEVICES'}`;
    if (banner) banner.hidden = true;
  } else if (status === 'connecting') {
    pill.className = 'pill';
    pill.textContent = 'CONNECTING...';
    if (banner && navigator.onLine === false) {
      if (bannerText) bannerText.textContent = 'You appear offline. Reconnecting when network returns...';
      banner.hidden = false;
    } else if (banner) {
      banner.hidden = true;
    }
  } else {
    pill.className = 'pill live-off';
    pill.textContent = 'RECONNECTING...';
    if (banner && authStatus.authenticated) {
      if (bannerText) {
        bannerText.textContent =
          navigator.onLine === false
            ? 'Network offline — waiting for connection to resume live auction...'
            : 'Live connection dropped — reconnecting to auction server...';
      }
      banner.hidden = false;
    }
  }
}

function applySpectatorMode() {
  document.body.classList.toggle('spectator-mode', spectatorMode);
  const toggleBtn = document.getElementById('toggleSpectatorBtn');
  toggleBtn.textContent = spectatorMode ? 'Control Room' : 'Spectator View';

  const heading = document.getElementById('liveStageHeading');
  if (heading) {
    heading.textContent = spectatorMode ? 'Live Player on Stage' : 'Live bidding desk';
  }
  const spectatorBox = document.getElementById('spectatorSoldBox');
  if (spectatorBox) {
    spectatorBox.hidden = !spectatorMode;
  }
  if (spectatorMode) {
    const liveTab = document.getElementById('tab-live');
    if (liveTab && typeof activateTab === 'function') {
      activateTab(liveTab);
    }
  }
  sendClientViewMode();
}

function getStateFingerprint(s) {
  return JSON.stringify({
    started: Boolean(s?.started),
    current: s?.current || null,
    teams: s?.teams || [],
    players: s?.players || [],
    topBidId: s?.bidHistory?.[0]?.id || '',
    bidCount: s?.bidHistory?.length || 0,
  });
}

function render() {
  lastStateFingerprint = getStateFingerprint(state);
  const sold = state.players.filter((p) => p.status === 'Sold');
  const unsold = state.players.filter((p) => p.status === 'Unsold');
  const pending = state.players.filter((p) => p.status === 'Pending');

  document.getElementById('registered').textContent = state.players.length;
  document.getElementById('soldCount').textContent = sold.length;
  document.getElementById('unsoldCount').textContent = unsold.length;
  document.getElementById('pendingCountLabel').textContent = `${pending.length} pending`;

  document.getElementById('specRegisteredCount').textContent = state.players.length;
  document.getElementById('specSoldCount').textContent = sold.length;
  document.getElementById('specUnsoldCount').textContent = unsold.length;
  document.getElementById('specLeftCount').textContent = pending.length;

  const auctionPill = document.getElementById('auctionState');
  auctionPill.textContent = state.started ? 'AUCTION LIVE' : 'AUCTION NOT STARTED';
  auctionPill.className = state.started ? 'pill sold' : 'pill';

  // Live player card
  const p = currentPlayer();
  const isSoldOnStage = p?.status === 'Sold';
  const isUnsoldOnStage = p?.status === 'Unsold';
  const isFinalizedOnStage = isSoldOnStage || isUnsoldOnStage;
  const playerCard = document.getElementById('playerCard');
  const soldStamp = document.getElementById('soldStamp');
  const soldStampText = document.getElementById('soldStampText');
  const bidPriceLabel = document.getElementById('bidPriceLabel');

  playerCard.classList.toggle('is-sold', isSoldOnStage);
  playerCard.classList.toggle('is-unsold', isUnsoldOnStage);
  soldStamp.classList.toggle('is-unsold', isUnsoldOnStage);
  if (soldStampText) {
    soldStampText.textContent = isUnsoldOnStage ? 'UNSOLD' : 'SOLD';
  }
  soldStamp.hidden = !isFinalizedOnStage;

  if (isFinalizedOnStage) {
    const stampKey = `${p.id}:${p.status}:${p.finalBid}:${p.teamId}`;
    if (stampKey !== lastSoldStampKey) {
      lastSoldStampKey = stampKey;
      soldStamp.classList.remove('stamp-animate');
      void soldStamp.offsetWidth;
      soldStamp.classList.add('stamp-animate');
      if (hasCompletedInitialRender) {
        if (isSoldOnStage) playSoldSound();
        else playUnsoldSound();
      }
    }
  } else {
    lastSoldStampKey = '';
    soldStamp.classList.remove('stamp-animate');
  }
  bidPriceLabel.textContent = isSoldOnStage
    ? 'FINAL SOLD PRICE'
    : isUnsoldOnStage
      ? 'BASE PRICE'
      : 'CURRENT BID';

  document.getElementById('pName').textContent = p ? p.name : 'No player selected';
  const stageCode = playerCodeOf(p);
  document.getElementById('pRole').textContent = p
    ? `${stageCode ? `${stageCode} • ` : ''}${p.role} • Base price ${money(p.base)}`
    : 'Select a player to begin';

  const pBio = document.getElementById('pBio');
  if (p) {
    const bioParts = [];
    if (p.fatherName) bioParts.push(`S/o ${p.fatherName}`);
    if (p.age) bioParts.push(`Age ${p.age}`);
    if (p.battingStyle) bioParts.push(`Bat: ${p.battingStyle}`);
    if (p.bowlingStyle) bioParts.push(`Bowl: ${p.bowlingStyle}`);
    pBio.textContent = bioParts.join(' • ');
    pBio.hidden = bioParts.length === 0;
  } else {
    pBio.textContent = '';
    pBio.hidden = true;
  }

  let av = document.getElementById('avatar');
  if (p && p.photo) {
    if (av.tagName !== 'IMG') {
      const img = document.createElement('img');
      img.className = 'avatar';
      img.id = 'avatar';
      img.alt = `${p.name} photo`;
      av.replaceWith(img);
      av = img;
    }
    if (av.getAttribute('src') !== p.photo) {
      av.setAttribute('src', p.photo);
    }
    av.setAttribute('alt', `${p.name} photo`);
  } else {
    if (av.tagName === 'IMG') {
      const div = document.createElement('div');
      div.className = 'avatar';
      div.id = 'avatar';
      av.replaceWith(div);
      av = div;
    }
    av.textContent = p ? p.name.slice(0, 1).toUpperCase() : 'P';
  }

  document.getElementById('currentBid').textContent = money(state.current.bid);
  const activeTeam = teamById(state.current.teamId);
  const bidTeamEl = document.getElementById('bidTeam');
  const soldTeamSummaryEl = document.getElementById('soldTeamSummary');
  const soldStampTeamEl = document.getElementById('soldStampTeam');
  if (isSoldOnStage) {
    bidTeamEl.textContent = activeTeam ? `Sold to: ${activeTeam.name}` : 'Sold';
    bidTeamEl.className = 'bid-team-badge active';
    if (soldTeamSummaryEl) {
      soldTeamSummaryEl.hidden = false;
      soldTeamSummaryEl.classList.remove('is-unsold');
    }
    if (soldStampTeamEl) {
      soldStampTeamEl.textContent = activeTeam
        ? `${p.name} • Sold to ${activeTeam.name} • ${money(state.current.bid)}`
        : `${p.name} • Sold • ${money(state.current.bid)}`;
    }
  } else if (isUnsoldOnStage) {
    bidTeamEl.textContent = 'UNSOLD';
    bidTeamEl.className = 'bid-team-badge unsold';
    if (soldTeamSummaryEl) {
      soldTeamSummaryEl.hidden = false;
      soldTeamSummaryEl.classList.add('is-unsold');
    }
    if (soldStampTeamEl) {
      soldStampTeamEl.textContent = `${p.name} • Unsold`;
    }
  } else {
    bidTeamEl.textContent = activeTeam ? `Highest bid: ${activeTeam.name}` : 'No active bid';
    bidTeamEl.className = activeTeam ? 'bid-team-badge active' : 'bid-team-badge';
    if (soldTeamSummaryEl) {
      soldTeamSummaryEl.hidden = true;
      soldTeamSummaryEl.classList.remove('is-unsold');
    }
    if (soldStampTeamEl) {
      soldStampTeamEl.textContent = '';
    }
  }

  const isPendingOnStage = Boolean(p && p.status === 'Pending');
  const bidBaseBtn = document.getElementById('bidBaseBtn');
  if (isPendingOnStage && !activeTeam) {
    bidBaseBtn.hidden = false;
    bidBaseBtn.textContent = `Open at Base (${money(p.base)})`;
  } else {
    bidBaseBtn.hidden = true;
  }

  // Only disable action buttons when the player on stage is already finalized (Sold or Unsold),
  // so clicking Sold/Bid on a pending player always gives clear feedback instead of failing silently.
  document.getElementById('placeBidBtn').disabled = isFinalizedOnStage;
  document.getElementById('markSoldBtn').disabled = isFinalizedOnStage;
  document.getElementById('markUnsoldBtn').disabled = isFinalizedOnStage;
  document.getElementById('undoBidBtn').disabled = isFinalizedOnStage || !activeTeam;
  document.getElementById('resetBidBtn').disabled = isFinalizedOnStage || !activeTeam;
  const undoSoldBtn = document.getElementById('undoSoldBtn');
  if (undoSoldBtn) undoSoldBtn.hidden = !isSoldOnStage;
  document.getElementById('clearStageBtn').hidden = !isFinalizedOnStage;

  // Dropdowns (preserve franchise selection where possible)
  renderLivePlayerSelector(pending, p, isFinalizedOnStage, activeTeam);

  const bidFranchise = document.getElementById('bidFranchise');
  const prevFranchise = bidFranchise.value;
  bidFranchise.innerHTML = state.teams
    .map(
      (t) =>
        `<option value="${esc(t.id)}" ${t.id === prevFranchise ? 'selected' : ''}>${esc(t.name)} (${money(t.purse - t.spent)} left)</option>`
    )
    .join('');

  // Recent live bids for active player (or recent across auction)
  const activeBids = p
    ? state.bidHistory.filter((b) => b.playerId === p.id)
    : state.bidHistory.slice(0, 6);
  const historyList = document.getElementById('bidHistoryList');
  if (activeBids.length) {
    historyList.innerHTML = activeBids
      .slice(0, 8)
      .map(
        (b) =>
          `<li class="bid-history-item"><span><strong>${esc(b.teamName)}</strong> on ${esc(b.playerName)}</span><span class="bid-history-amount">${money(b.amount)}</span></li>`
      )
      .join('');
  } else {
    historyList.innerHTML =
      '<li class="muted">No bids placed yet for the active player.</li>';
  }

  // Teams
  document.getElementById('liveTeams').innerHTML =
    state.teams.map((t) => teamHTML(t, false)).join('') ||
    '<div class="empty">Add franchises to begin.</div>';

  renderSpectatorSold(sold);

  document.getElementById('teamCards').innerHTML =
    state.teams.map((t) => teamHTML(t, true)).join('') ||
    '<div class="empty">No franchises configured.</div>';

  const newPlayerNoEl = document.getElementById('newPlayerNo');
  if (newPlayerNoEl) {
    const maxNo = state.players.reduce((m, x) => Math.max(m, Number(x.playerNo || 0)), 0);
    newPlayerNoEl.placeholder = `Auto (PPL${String(maxNo + 1).padStart(3, '0')})`;
  }

  renderPlayersTable();
  renderResultsTable();
  renderHeaderAuth();
  hasCompletedInitialRender = true;
}

function renderSpectatorSold(soldPlayers) {
  const totalEl = document.getElementById('spectatorSoldTotal');
  const container = document.getElementById('spectatorTeamSold');
  if (!totalEl || !container) return;

  totalEl.textContent = `${soldPlayers.length} sold`;
  if (!state.teams.length) {
    container.innerHTML = '<div class="empty">No teams configured.</div>';
    return;
  }

  container.innerHTML = state.teams
    .map((t) => {
      const teamSold = soldPlayers.filter((p) => p.teamId === t.id);
      const listHtml = teamSold.length
        ? `<ul class="spectator-sold-list">${teamSold
            .map(
              (p) => `
              <li class="spectator-sold-item">
                <span><strong>${esc(p.name)}</strong> <span class="muted">(${esc(p.role)})</span></span>
                <span class="spectator-sold-price">SOLD • ${money(p.finalBid)}</span>
              </li>
            `
            )
            .join('')}</ul>`
        : '<div class="muted" style="font-size:13px">No players sold yet.</div>';

      return `
        <div class="teamcard">
          <div class="spectator-team-head">
            <h3>${esc(t.name)}</h3>
            <span class="pill ${teamSold.length ? 'sold' : ''}">${teamSold.length} SOLD</span>
          </div>
          ${listHtml}
        </div>
      `;
    })
    .join('');
}

function teamHTML(t, showActions) {
  const count = state.players.filter((p) => p.teamId === t.id && p.status === 'Sold').length;
  const remaining = t.purse - t.spent;
  const pct = t.purse > 0 ? Math.min(100, (t.spent / t.purse) * 100) : 0;

  return `
    <div class="teamcard">
      <h3>${esc(t.name)}</h3>
      <div class="muted">${count} ${count === 1 ? 'player' : 'players'} • ${money(remaining)} remaining</div>
      <div class="bar"><span style="width: ${pct.toFixed(1)}%"></span></div>
      <div class="row" style="justify-content: space-between">
        <small>Spent: ${money(t.spent)} / ${money(t.purse)}</small>
        <small>${pct.toFixed(0)}%</small>
      </div>
      ${
        showActions
          ? `<div class="actions admin-only">
              <button type="button" class="secondary sm" data-action="edit-team" data-id="${esc(t.id)}">Edit</button>
              <button type="button" class="danger sm" data-action="delete-team" data-id="${esc(t.id)}">Remove</button>
            </div>`
          : ''
      }
    </div>
  `;
}

function playerCodeOf(p) {
  if (!p) return '';
  if (p.playerCode) return p.playerCode;
  return p.playerNo ? `PPL${String(p.playerNo).padStart(3, '0')}` : '';
}

function matchesPlayerQuery(p, rawQuery) {
  const q = String(rawQuery || '').trim().toLowerCase();
  if (!q) return true;
  const code = playerCodeOf(p).toLowerCase();
  const normalizedId = q.replace(/^(ppl\s*-?|id\s*#?|#)/i, '');
  const numericQuery = /^\d+$/.test(normalizedId) ? String(Number(normalizedId)) : '';
  const teamName = teamById(p.teamId)?.name || '';
  const fields = [
    code,
    p.playerNo != null ? `#${p.playerNo}` : '',
    p.playerNo != null ? String(p.playerNo) : '',
    p.name,
    p.fatherName,
    p.age ?? '',
    p.role,
    p.battingStyle,
    p.bowlingStyle,
    p.status,
    p.base,
    teamName,
  ];
  return fields.some((v) => {
    const s = String(v ?? '').toLowerCase();
    return s.includes(q) || (numericQuery && s === numericQuery);
  });
}

function renderLivePlayerSelector(
  pending = state.players.filter((x) => x.status === 'Pending'),
  p = currentPlayer(),
  isFinalizedOnStage = p?.status === 'Sold' || p?.status === 'Unsold',
  activeTeam = teamById(state.current.teamId)
) {
  const searchInput = document.getElementById('livePlayerSearch');
  const countEl = document.getElementById('liveSearchCount');
  const matchesEl = document.getElementById('liveSearchMatches');
  const playerSelect = document.getElementById('playerSelect');
  if (!playerSelect) return;

  const q = (searchInput?.value || '').trim();
  const filtered = q ? pending.filter((x) => matchesPlayerQuery(x, q)) : pending;

  if (countEl) {
    countEl.textContent = q ? `${filtered.length} of ${pending.length} pending` : '';
  }

  const pCode = playerCodeOf(p);
  let topOption = `<option value="">${q && !filtered.length ? 'No matching pending players' : 'Choose pending player'}</option>`;
  if (isFinalizedOnStage && p) {
    if (p.status === 'Sold') {
      topOption = `<option value="" selected>✓ ${pCode ? `${pCode} ` : ''}${esc(p.name)} — SOLD${activeTeam ? ` to ${esc(activeTeam.name)}` : ''}</option>`;
    } else if (p.status === 'Unsold') {
      topOption = `<option value="" selected>✕ ${pCode ? `${pCode} ` : ''}${esc(p.name)} — UNSOLD</option>`;
    }
  }

  playerSelect.innerHTML =
    topOption +
    filtered
      .map((x) => {
        const xCode = playerCodeOf(x);
        return `<option value="${esc(x.id)}" ${x.id === state.current.id ? 'selected' : ''}>${xCode ? `${xCode} • ` : ''}${esc(x.name)} — ${esc(x.role)} (${money(x.base)})</option>`;
      })
      .join('');

  if (matchesEl) {
    if (q && filtered.length) {
      const visibleMatches = filtered.slice(0, 6);
      liveSearchActiveIndex = Math.max(
        0,
        Math.min(liveSearchActiveIndex, visibleMatches.length - 1)
      );
      matchesEl.hidden = false;
      matchesEl.innerHTML = visibleMatches
        .map((x, idx) => {
          const xCode = playerCodeOf(x);
          const activeClass = idx === liveSearchActiveIndex ? ' kb-active' : '';
          return `<button type="button" class="secondary sm${activeClass}" data-select-player="${esc(x.id)}">${xCode ? `${xCode} • ` : ''}${esc(x.name)} (${esc(x.role)})</button>`;
        })
        .join('');
    } else {
      liveSearchActiveIndex = 0;
      matchesEl.hidden = true;
      matchesEl.innerHTML = '';
    }
  }
}

const selectedPlayerIds = new Set();

function getFilteredPlayers() {
  const q = (document.getElementById('playerSearch')?.value || '').trim();
  return state.players.filter((p) => matchesPlayerQuery(p, q));
}

function syncPlayerSelectionUI(filtered = getFilteredPlayers()) {
  const existingIds = new Set(state.players.map((p) => p.id));
  for (const id of [...selectedPlayerIds]) {
    if (!existingIds.has(id)) selectedPlayerIds.delete(id);
  }

  const visibleSelectedCount = filtered.filter((p) => selectedPlayerIds.has(p.id)).length;
  const allVisibleSelected = filtered.length > 0 && visibleSelectedCount === filtered.length;

  const masterCb = document.getElementById('selectAllPlayersCheckbox');
  if (masterCb) {
    masterCb.disabled = filtered.length === 0;
    masterCb.checked = allVisibleSelected;
    masterCb.indeterminate = visibleSelectedCount > 0 && visibleSelectedCount < filtered.length;
  }

  const toggleBtn = document.getElementById('toggleSelectAllPlayersBtn');
  if (toggleBtn) {
    toggleBtn.disabled = filtered.length === 0;
    toggleBtn.textContent = allVisibleSelected ? 'Clear selection' : 'Select all';
  }

  const delSelBtn = document.getElementById('deleteSelectedPlayersBtn');
  if (delSelBtn) {
    const count = selectedPlayerIds.size;
    delSelBtn.disabled = count === 0;
    delSelBtn.textContent = count ? `Delete selected (${count})` : 'Delete selected';
  }

  const reqSelBtn = document.getElementById('requeueSelectedPlayersBtn');
  if (reqSelBtn) {
    const nonPendingSelected = state.players.filter(
      (p) => selectedPlayerIds.has(p.id) && p.status !== 'Pending'
    ).length;
    reqSelBtn.disabled = nonPendingSelected === 0;
    reqSelBtn.textContent = nonPendingSelected
      ? `Re-queue selected (${nonPendingSelected})`
      : 'Re-queue selected';
  }
}

function renderPlayersTable() {
  const q = (document.getElementById('playerSearch')?.value || '').trim();
  const filtered = getFilteredPlayers();

  document.getElementById('playerSearchCount').textContent = q
    ? `${filtered.length} of ${state.players.length} players found`
    : `${state.players.length} players`;

  const tbody = document.getElementById('playersTable');
  const pager = document.getElementById('playersPagination');
  const pageInfo = document.getElementById('playersPageInfo');
  const prevBtn = document.getElementById('playersPrevPageBtn');
  const nextBtn = document.getElementById('playersNextPageBtn');

  if (!filtered.length) {
    tbody.innerHTML = state.players.length
      ? '<tr><td colspan="8" class="empty">No matching players found.</td></tr>'
      : '<tr><td colspan="8" class="empty">No players added yet.</td></tr>';
    if (pager) pager.hidden = true;
    syncPlayerSelectionUI(filtered);
    return;
  }

  const totalPages = Math.max(1, Math.ceil(filtered.length / PLAYERS_PAGE_SIZE));
  playersPage = Math.max(1, Math.min(playersPage, totalPages));
  const startIdx = (playersPage - 1) * PLAYERS_PAGE_SIZE;
  const pageRows = filtered.slice(startIdx, startIdx + PLAYERS_PAGE_SIZE);

  if (pager) {
    pager.hidden = totalPages <= 1;
    if (pageInfo) {
      pageInfo.textContent = `Page ${playersPage} of ${totalPages} (showing ${startIdx + 1}–${Math.min(filtered.length, startIdx + pageRows.length)} of ${filtered.length})`;
    }
    if (prevBtn) prevBtn.disabled = playersPage <= 1;
    if (nextBtn) nextBtn.disabled = playersPage >= totalPages;
  }

  tbody.innerHTML = pageRows
    .map((p) => {
      const teamName = teamById(p.teamId)?.name || '—';
      const code = playerCodeOf(p);
      const bioBits = [];
      if (code) bioBits.push(esc(code));
      if (p.fatherName) bioBits.push(`S/o ${esc(p.fatherName)}`);
      if (p.age) bioBits.push(`Age ${esc(p.age)}`);

      const styleBits = [];
      if (p.battingStyle) styleBits.push(`Bat: ${esc(p.battingStyle)}`);
      if (p.bowlingStyle) styleBits.push(`Bowl: ${esc(p.bowlingStyle)}`);

      const requeueBtn =
        p.status !== 'Pending'
          ? `<button type="button" class="secondary sm" data-action="requeue-player" data-id="${esc(p.id)}">Re-auction</button>`
          : '';
      const isSelected = selectedPlayerIds.has(p.id);
      return `
        <tr class="${isSelected ? 'is-selected' : ''}">
          <td data-label="Select" class="admin-only col-select">
            <input type="checkbox" class="select-checkbox player-select-checkbox" data-id="${esc(p.id)}" aria-label="Select ${esc(p.name)}" ${isSelected ? 'checked' : ''}>
          </td>
          <td data-label="Player">
            <div class="player-cell">
              <div class="thumb-wrap">
                ${
                  p.photo
                    ? `<img class="player-thumb" src="${esc(p.photo)}" alt="">`
                    : `<span class="player-thumb-placeholder" aria-hidden="true">${esc(p.name.slice(0, 1).toUpperCase())}</span>`
                }
                ${p.status === 'Sold' ? '<span class="thumb-sold-stamp">SOLD</span>' : ''}
                ${p.status === 'Unsold' ? '<span class="thumb-unsold-stamp">UNSOLD</span>' : ''}
              </div>
              <div>
                <div>${esc(p.name)}</div>
                ${bioBits.length ? `<div class="player-sub">${bioBits.join(' • ')}</div>` : ''}
              </div>
            </div>
          </td>
          <td data-label="Role & Styles">
            <div>${esc(p.role)}</div>
            ${styleBits.length ? `<div class="player-sub">${styleBits.join(' • ')}</div>` : ''}
          </td>
          <td data-label="Base price">${money(p.base)}</td>
          <td data-label="Status"><span class="pill ${p.status.toLowerCase()}">${esc(p.status)}</span></td>
          <td data-label="Franchise">${esc(teamName)}</td>
          <td data-label="Final bid">${p.finalBid ? money(p.finalBid) : '—'}</td>
          <td data-label="Actions" class="admin-only">
            <div class="row">
              <button type="button" class="secondary sm" data-action="edit-player" data-id="${esc(p.id)}">Edit</button>
              ${requeueBtn}
              <button type="button" class="danger sm" data-action="delete-player" data-id="${esc(p.id)}">Delete</button>
            </div>
          </td>
        </tr>
      `;
    })
    .join('');

  syncPlayerSelectionUI(filtered);
}

function renderResultsTable() {
  const sold = state.players.filter((p) => p.status === 'Sold');
  const unsold = state.players.filter((p) => p.status === 'Unsold');
  const pending = state.players.filter((p) => p.status === 'Pending');

  const setTxt = (id, val) => {
    const el = document.getElementById(id);
    if (el) el.textContent = val;
  };
  setTxt('resultsMenuAllCount', state.players.length);
  setTxt('resultsMenuSoldCount', sold.length);
  setTxt('resultsMenuUnsoldCount', unsold.length);
  setTxt('resultsMenuPendingCount', pending.length);

  let filtered = state.players;
  let badgeLabel = `All (${state.players.length})`;
  if (resultsStatusFilter === 'sold') {
    filtered = sold;
    badgeLabel = `Sold (${sold.length})`;
  } else if (resultsStatusFilter === 'unsold') {
    filtered = unsold;
    badgeLabel = `Unsold (${unsold.length})`;
  } else if (resultsStatusFilter === 'pending') {
    filtered = pending;
    badgeLabel = `Pending (${pending.length})`;
  }
  setTxt('resultsFilterBadge', badgeLabel);

  for (const btn of document.querySelectorAll('#resultsMenu [data-results-filter]')) {
    btn.classList.toggle('active', btn.dataset.resultsFilter === resultsStatusFilter);
  }

  const tbody = document.getElementById('resultsTable');
  if (!filtered.length) {
    const emptyMsg =
      resultsStatusFilter === 'all'
        ? 'No results yet.'
        : `No ${resultsStatusFilter} members yet.`;
    tbody.innerHTML = `<tr><td colspan="5" class="empty">${emptyMsg}</td></tr>`;
    return;
  }
  tbody.innerHTML = filtered
    .map(
      (p) => `
      <tr>
        <td data-label="Player">${esc(p.name)}</td>
        <td data-label="Role">${esc(p.role)}</td>
        <td data-label="Status"><span class="pill ${p.status.toLowerCase()}">${esc(p.status)}</span></td>
        <td data-label="Franchise">${esc(teamById(p.teamId)?.name || '—')}</td>
        <td data-label="Final bid">${p.finalBid ? money(p.finalBid) : '—'}</td>
      </tr>
    `
    )
    .join('');
}

function resizePhoto(file) {
  return new Promise((resolve, reject) => {
    const reader = new FileReader();
    reader.onload = () => {
      const img = new Image();
      img.onload = () => {
        const canvas = document.createElement('canvas');
        const max = 1000;
        const scale = Math.min(1, max / Math.max(img.width, img.height));
        canvas.width = Math.round(img.width * scale);
        canvas.height = Math.round(img.height * scale);
        const ctx = canvas.getContext('2d');
        ctx.imageSmoothingEnabled = true;
        ctx.imageSmoothingQuality = 'high';
        ctx.drawImage(img, 0, 0, canvas.width, canvas.height);
        resolve(canvas.toDataURL('image/jpeg', 0.88));
      };
      img.onerror = () => reject(new Error('Could not decode image file.'));
      img.src = reader.result;
    };
    reader.onerror = () => reject(new Error('Could not read image file.'));
    reader.readAsDataURL(file);
  });
}

// Accessible tab switching + arrow-key navigation + Back history
const tabs = Array.from(document.querySelectorAll('[role="tab"]'));
const panels = Array.from(document.querySelectorAll('[role="tabpanel"]'));
const tabHistory = ['tab-live'];

function activateTab(targetTab, recordHistory = true) {
  const prevActive = tabs.find((t) => t.getAttribute('aria-selected') === 'true');
  if (recordHistory && prevActive && prevActive !== targetTab) {
    if (tabHistory[tabHistory.length - 1] !== prevActive.id) {
      tabHistory.push(prevActive.id);
    }
  }
  for (const tab of tabs) {
    const selected = tab === targetTab;
    tab.setAttribute('aria-selected', String(selected));
    tab.tabIndex = selected ? 0 : -1;
  }
  const targetName = targetTab.dataset.tab;
  for (const panel of panels) {
    const active = panel.id === `panel-${targetName}`;
    panel.hidden = !active;
  }
  targetTab.scrollIntoView({ block: 'nearest', inline: 'nearest' });
}

for (const backBtn of document.querySelectorAll('button[data-back-tab]')) {
  backBtn.addEventListener('click', () => {
    const prevId = tabHistory.pop() || `tab-${backBtn.dataset.backTab || 'live'}`;
    const target = document.getElementById(prevId) || document.getElementById('tab-live');
    if (target) {
      activateTab(target, false);
      target.focus();
    }
  });
}

for (const tab of tabs) {
  tab.addEventListener('click', () => activateTab(tab));
  tab.addEventListener('keydown', (e) => {
    const idx = tabs.indexOf(tab);
    let nextIdx = -1;
    if (e.key === 'ArrowRight') nextIdx = (idx + 1) % tabs.length;
    else if (e.key === 'ArrowLeft') nextIdx = (idx - 1 + tabs.length) % tabs.length;
    else if (e.key === 'Home') nextIdx = 0;
    else if (e.key === 'End') nextIdx = tabs.length - 1;
    if (nextIdx !== -1) {
      e.preventDefault();
      tabs[nextIdx].focus();
      activateTab(tabs[nextIdx]);
    }
  });
}

function sendClientViewMode() {
  if (ws && ws.readyState === WebSocket.OPEN) {
    ws.send(
      JSON.stringify({
        type: 'client:mode',
        viewMode: spectatorMode ? 'spectator' : 'control',
      })
    );
  }
}

// WebSocket Real-Time Sync
function connectWebSocket() {
  if (!authStatus.authenticated) return;
  wsShouldReconnect = true;
  clearTimeout(wsReconnectTimer);
  if (ws && (ws.readyState === WebSocket.OPEN || ws.readyState === WebSocket.CONNECTING)) {
    return;
  }

  const proto = window.location.protocol === 'https:' ? 'wss:' : 'ws:';
  const url = appendRoleQuery(`${proto}//${window.location.host}/ws`);
  renderSyncStatus('connecting');
  ws = new WebSocket(url);

  ws.addEventListener('open', () => {
    reconnectDelayMs = 1000;
    sendClientViewMode();
    renderSyncStatus('connected', connectedClients);
    syncLiveState();
  });

  ws.addEventListener('message', (event) => {
    try {
      const msg = JSON.parse(event.data);
      if (msg.type === 'state' && msg.data) {
        lastWsStateAt = Date.now();
        updatePresence(msg.presence, msg.connectedClients);
        if (shouldAcceptState(msg.data)) {
          state = msg.data;
          render();
        }
        renderSyncStatus('connected', connectedClients);
        if (msg.event?.summary) {
          announce(msg.event.summary);
        }
      } else if (msg.type === 'presence') {
        updatePresence(msg.presence, msg.connectedClients);
        renderSyncStatus('connected', connectedClients);
      } else if (msg.type === 'auth:revoked') {
        setTabRole('');
        authStatus = { authenticated: false, user: null };
        applyAuthUI();
        const errEl = document.getElementById('loginError');
        if (errEl) {
          errEl.textContent = msg.reason || 'Your session was revoked by an administrator.';
          errEl.hidden = false;
        }
      }
    } catch {
      // Ignore malformed messages
    }
  });

  ws.addEventListener('close', (e) => {
    ws = null;
    if (e.code === 4401) {
      setTabRole('');
      authStatus = { authenticated: false, user: null };
      applyAuthUI();
      if (e.reason && e.reason !== 'Authentication required') {
        const errEl = document.getElementById('loginError');
        if (errEl) {
          errEl.textContent = e.reason;
          errEl.hidden = false;
        }
      }
      return;
    }
    if (!wsShouldReconnect) return;
    renderSyncStatus('disconnected');
    wsReconnectTimer = setTimeout(connectWebSocket, reconnectDelayMs);
    reconnectDelayMs = Math.min(10000, Math.round(reconnectDelayMs * 1.5));
  });
}

async function syncLiveState() {
  if (!authStatus.authenticated || isSyncInFlight) return;
  if (!ws || ws.readyState === WebSocket.CLOSED) {
    connectWebSocket();
  }
  isSyncInFlight = true;
  try {
    const role = getActiveRoleHint();
    const res = await fetch('/api/state', {
      credentials: 'same-origin',
      cache: 'no-store',
      headers: role ? { 'X-Auction-Role': role } : {},
    });
    if (res.status === 401) {
      setTabRole('');
      authStatus = { authenticated: false, user: null };
      applyAuthUI();
      return;
    }
    if (!res.ok) return;
    const latest = await res.json();
    const prevFp = lastStateFingerprint;
    const nextFp = getStateFingerprint(latest);

    updatePresence(latest.presence, latest.connectedClients);
    if (ws && ws.readyState === WebSocket.OPEN) {
      renderSyncStatus('connected', connectedClients);
    }
    if (nextFp !== prevFp && shouldAcceptState(latest)) {
      state = latest;
      render();
    }
  } catch {
    // Ignore transient network failures during background sync
  } finally {
    isSyncInFlight = false;
  }
}

function scheduleSyncLiveState(delayMs = 180) {
  if (!authStatus.authenticated) return;
  clearTimeout(syncDebounceTimer);
  syncDebounceTimer = setTimeout(() => {
    syncDebounceTimer = null;
    syncLiveState();
  }, delayMs);
}

function startLiveSyncLoop() {
  stopLiveSyncLoop();
  liveSyncTimer = setInterval(() => {
    if (!authStatus.authenticated || document.visibilityState !== 'visible') return;
    const wsHealthy = ws && ws.readyState === WebSocket.OPEN;
    // Skip redundant HTTP polling while WebSocket just synced recently; keep a 10s safety fallback.
    if (wsHealthy && Date.now() - lastWsStateAt < 10000) return;
    scheduleSyncLiveState(0);
  }, 2500);
}

function stopLiveSyncLoop() {
  clearTimeout(syncDebounceTimer);
  syncDebounceTimer = null;
  if (liveSyncTimer) {
    clearInterval(liveSyncTimer);
    liveSyncTimer = null;
  }
}

document.addEventListener('visibilitychange', () => {
  if (document.visibilityState === 'visible' && authStatus.authenticated) {
    scheduleSyncLiveState(150);
  }
});

window.addEventListener('focus', () => {
  if (authStatus.authenticated) scheduleSyncLiveState(150);
});

window.addEventListener('online', () => {
  if (authStatus.authenticated) scheduleSyncLiveState(100);
});

// Settings Menu & Background Floating Lights
function initBackgroundLights() {
  const container = document.getElementById('bgLights');
  if (!container || container.childElementCount > 0) return;
  const tones = ['gold', 'white', 'sky', 'gold', 'emerald', 'white'];
  const count = 64;
  for (let i = 0; i < count; i += 1) {
    const dot = document.createElement('span');
    const tone = tones[i % tones.length];
    const size = 4 + ((i * 5) % 15);
    const left = (i * 17.3 + (i % 5) * 3.7) % 98;
    const dur = 8 + ((i * 3) % 16);
    const delay = -((i * 1.4) % 22);
    const drift = ((i % 2 === 0 ? 1 : -1) * (20 + ((i * 11) % 65)));
    const staticTop = 6 + ((i * 13) % 86);
    const peakOpacity = (0.55 + ((i * 13) % 40) / 100).toFixed(2);

    dot.className = `light-dot ${tone}`;
    dot.style.left = `${left.toFixed(1)}%`;
    dot.style.width = `${size}px`;
    dot.style.height = `${size}px`;
    dot.style.setProperty('--dur', `${dur}s`);
    dot.style.setProperty('--delay', `${delay.toFixed(1)}s`);
    dot.style.setProperty('--drift-x', `${drift}px`);
    dot.style.setProperty('--static-top', `${staticTop}%`);
    dot.style.setProperty('--peak-opacity', peakOpacity);
    container.appendChild(dot);
  }
}

function closeSettingsMenu() {
  const menu = document.getElementById('settingsMenu');
  const btn = document.getElementById('settingsBtn');
  if (menu) menu.hidden = true;
  if (btn) btn.setAttribute('aria-expanded', 'false');
}

document.getElementById('settingsBtn').addEventListener('click', (e) => {
  e.stopPropagation();
  const menu = document.getElementById('settingsMenu');
  const btn = document.getElementById('settingsBtn');
  const opening = menu.hidden;
  menu.hidden = !opening;
  btn.setAttribute('aria-expanded', String(opening));
});

document.getElementById('settingsBackBtn')?.addEventListener('click', () => {
  closeSettingsMenu();
  document.getElementById('settingsBtn')?.focus();
});

document.addEventListener('pointerdown', (e) => {
  const menu = document.getElementById('settingsMenu');
  const btn = document.getElementById('settingsBtn');
  if (!menu || menu.hidden) return;
  if (!menu.contains(e.target) && !btn.contains(e.target)) {
    closeSettingsMenu();
  }
});

document.addEventListener('keydown', (e) => {
  if (e.key === 'Escape') {
    closeSettingsMenu();
  }
});

// Header & Spectator Controls
document.getElementById('soundToggleBtn').addEventListener('click', () => {
  soundEnabled = !soundEnabled;
  const btn = document.getElementById('soundToggleBtn');
  btn.textContent = soundEnabled ? 'Sound: ON' : 'Sound: OFF';
  btn.setAttribute('aria-pressed', String(soundEnabled));
  if (soundEnabled) ensureAudioContext();
});

document.getElementById('toggleSpectatorBtn').addEventListener('click', () => {
  if (authStatus.user?.role !== 'admin') return;
  spectatorMode = !spectatorMode;
  applySpectatorMode();
  closeSettingsMenu();
});

async function copySpectatorStreamUrl() {
  closeSettingsMenu();
  const url = new URL(window.location.href);
  url.searchParams.set('view', 'spectator');
  try {
    await navigator.clipboard.writeText(url.toString());
    showToast('Stream View link copied to clipboard.', 'success');
  } catch {
    showToast(`Stream View URL: ${url.toString()}`);
  }
}

document.getElementById('copySpectatorLinkBtn').addEventListener('click', copySpectatorStreamUrl);
document.getElementById('copyStreamViewBtn')?.addEventListener('click', copySpectatorStreamUrl);

function closeResultsMenu() {
  const menu = document.getElementById('resultsMenu');
  const btn = document.getElementById('resultsMenuBtn');
  if (menu) menu.hidden = true;
  if (btn) btn.setAttribute('aria-expanded', 'false');
}

document.getElementById('resultsMenuBtn')?.addEventListener('click', (e) => {
  e.stopPropagation();
  const menu = document.getElementById('resultsMenu');
  const btn = document.getElementById('resultsMenuBtn');
  if (!menu || !btn) return;
  const open = menu.hidden;
  menu.hidden = !open;
  btn.setAttribute('aria-expanded', String(open));
});

document.getElementById('resultsMenuBackBtn')?.addEventListener('click', () => {
  closeResultsMenu();
  document.getElementById('resultsMenuBtn')?.focus();
});

document.addEventListener('click', (e) => {
  const menu = document.getElementById('resultsMenu');
  const btn = document.getElementById('resultsMenuBtn');
  if (menu && !menu.hidden && !menu.contains(e.target) && e.target !== btn) {
    closeResultsMenu();
  }
});

document.addEventListener('keydown', (e) => {
  if (e.key === 'Escape') {
    closeResultsMenu();
  }
});

document.getElementById('resultsMenu')?.addEventListener('click', (e) => {
  const filterBtn = e.target.closest('button[data-results-filter]');
  if (filterBtn) {
    resultsStatusFilter = filterBtn.dataset.resultsFilter || 'all';
    renderResultsTable();
    closeResultsMenu();
    return;
  }
  const exportBtn = e.target.closest('button[data-export-xlsx]');
  if (exportBtn) {
    const status = exportBtn.dataset.exportXlsx || 'all';
    closeResultsMenu();
    window.location.href = appendRoleQuery(
      `/api/players/export.xlsx?status=${encodeURIComponent(status)}`
    );
  }
});

function downloadCsv() {
  closeSettingsMenu();
  window.location.href = appendRoleQuery('/api/players/export.csv');
}
document.getElementById('exportCsvHeaderBtn').addEventListener('click', downloadCsv);
document.getElementById('downloadBackupBtn')?.addEventListener('click', () => {
  closeSettingsMenu();
  window.location.href = appendRoleQuery('/api/admin/backup');
});
document.getElementById('restoreBackupBtn')?.addEventListener('click', () => {
  closeSettingsMenu();
  document.getElementById('restoreBackupInput').click();
});
document.getElementById('restoreBackupInput')?.addEventListener('change', async (e) => {
  const file = e.target.files?.[0];
  if (!file) return;
  if (!file.name.endsWith('.db')) {
    showToast('Please select a .db backup file.', 'error');
    return;
  }
  if (!confirm('This will REPLACE the current database with the backup. All current data will be lost. Continue?')) {
    e.target.value = '';
    return;
  }
  showToast('Restoring database...', 'info');
  try {
    const res = await fetch(appendRoleQuery('/api/admin/restore'), {
      method: 'POST',
      headers: { 'Content-Type': 'application/octet-stream' },
      body: file,
    });
    const data = await res.json();
    if (!res.ok) throw new Error(data.error || 'Restore failed');
    showToast(data.message || 'Database restored. Refreshing...', 'success');
    setTimeout(() => window.location.reload(), 2000);
  } catch (err) {
    showToast(err.message, 'error');
  } finally {
    e.target.value = '';
  }
});
document.getElementById('exportCsvResultsBtn').addEventListener('click', downloadCsv);
document.getElementById('exportExcelResultsBtn')?.addEventListener('click', () => {
  window.location.href = appendRoleQuery('/api/players/export.xlsx?status=all');
});
document.getElementById('printResultsBtn').addEventListener('click', () => window.print());

// Auth Controls (Admin & Spectator Login / Logout)
document.getElementById('toggleLoginPwBtn').addEventListener('click', () => {
  const pwInput = document.getElementById('loginPassword');
  const btn = document.getElementById('toggleLoginPwBtn');
  const show = pwInput.type === 'password';
  pwInput.type = show ? 'text' : 'password';
  btn.setAttribute('aria-pressed', String(show));
  btn.setAttribute('aria-label', show ? 'Hide password' : 'Show password');
  btn.textContent = show ? 'Hide' : 'Show';
});

document.getElementById('loginUsername').addEventListener('keydown', (e) => {
  if (e.key !== 'Enter' || e.isComposing) return;
  if (!e.currentTarget.value.trim()) return;
  e.preventDefault();
  document.getElementById('loginError').hidden = true;
  document.getElementById('loginPassword').focus();
});

document.getElementById('loginForm').addEventListener('submit', async (e) => {
  e.preventDefault();
  const submitBtn = document.getElementById('loginSubmitBtn');
  const errEl = document.getElementById('loginError');
  const username = document.getElementById('loginUsername').value.trim();
  const password = document.getElementById('loginPassword').value;

  errEl.hidden = true;
  if (soundEnabled) ensureAudioContext();
  if (!username || !password) {
    playLoginErrorSound();
    triggerLoginShake();
    errEl.textContent = 'Enter both username and password.';
    errEl.hidden = false;
    return;
  }

  submitBtn.disabled = true;
  try {
    const res = await fetch('/api/auth/login', {
      method: 'POST',
      credentials: 'same-origin',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ username, password }),
    });
    const body = await res.json().catch(() => ({}));
    if (!res.ok) {
      playLoginErrorSound();
      triggerLoginShake();
      document.getElementById('loginUsername').value = '';
      document.getElementById('loginPassword').value = '';
      document.getElementById('loginUsername').focus();
      errEl.textContent = body.error || 'Invalid username or password.';
      errEl.hidden = false;
      return;
    }

    playLoginSuccessSound();
    setTabRole(body.user?.role || '');
    authStatus = { authenticated: true, user: body.user };
    const savedEl = document.getElementById('loginSavedSessions');
    if (savedEl) savedEl.hidden = true;
    if (body.user?.role === 'admin') {
      spectatorMode = new URLSearchParams(window.location.search).get('view') === 'spectator';
    } else {
      spectatorMode = true;
    }
    document.getElementById('loginForm').reset();
    await loadInitialSessionData();
  } catch {
    errEl.textContent = 'Network error while signing in.';
    errEl.hidden = false;
  } finally {
    submitBtn.disabled = false;
  }
});

document.getElementById('logoutBtn').addEventListener('click', async () => {
  const role = getActiveRoleHint();
  try {
    await fetch('/api/auth/logout', {
      method: 'POST',
      credentials: 'same-origin',
      headers: {
        'Content-Type': 'application/json',
        ...(role ? { 'X-Auction-Role': role } : {}),
      },
      body: JSON.stringify({ role }),
    });
  } catch {
    // Ignore network error on logout
  }
  setTabRole('');
  authStatus = { authenticated: false, user: null };
  usersList = [];
  hasCompletedInitialRender = false;
  lastSoldStampKey = '';
  spectatorMode = new URLSearchParams(window.location.search).get('view') === 'spectator';
  applyAuthUI();
  renderSavedLoginSessions();
  showToast('Signed out.');
});

function setDeskFeedback(message, variant = 'info') {
  const el = document.getElementById('deskFeedback');
  if (!el) return;
  if (!message) {
    el.hidden = true;
    el.textContent = '';
    el.className = 'desk-feedback';
    return;
  }
  el.textContent = message;
  el.className = `desk-feedback ${variant}`;
  el.hidden = false;
}

// Live Auction Controls
async function selectLivePlayer(playerId) {
  setDeskFeedback('');
  try {
    await api('/api/auction/select', {
      method: 'POST',
      body: JSON.stringify({ playerId }),
    });
  } catch (err) {
    setDeskFeedback(err.message, 'error');
    showToast(err.message, 'error');
    render();
  }
}

document.getElementById('livePlayerSearch').addEventListener('input', () => {
  liveSearchActiveIndex = 0;
  renderLivePlayerSelector();
});

function syncLiveSearchHighlight() {
  const btns = Array.from(
    document.querySelectorAll('#liveSearchMatches button[data-select-player]')
  );
  if (!btns.length) return [];
  liveSearchActiveIndex =
    ((liveSearchActiveIndex % btns.length) + btns.length) % btns.length;
  btns.forEach((b, idx) => b.classList.toggle('kb-active', idx === liveSearchActiveIndex));
  return btns;
}

document.getElementById('livePlayerSearch').addEventListener('keydown', async (e) => {
  if (e.isComposing) return;
  const btns = Array.from(
    document.querySelectorAll('#liveSearchMatches button[data-select-player]')
  );

  if (e.key === 'ArrowDown' || e.key === 'ArrowUp') {
    if (!btns.length) return;
    e.preventDefault();
    liveSearchActiveIndex += e.key === 'ArrowDown' ? 1 : -1;
    syncLiveSearchHighlight();
    return;
  }

  if (e.key !== 'Enter') return;
  const q = e.currentTarget.value.trim();
  if (!q) return;
  e.preventDefault();

  const pending = state.players.filter((x) => x.status === 'Pending');
  const filtered = pending.filter((x) => matchesPlayerQuery(x, q));
  const idClean = q.replace(/^(ppl\s*-?|id\s*#?|#)/i, '');
  const exactIdMatch = /^\d+$/.test(idClean)
    ? filtered.find((x) => Number(x.playerNo) === Number(idClean))
    : null;
  const highlightedId = btns[liveSearchActiveIndex]?.dataset.selectPlayer;
  const highlightedMatch = highlightedId
    ? filtered.find((x) => x.id === highlightedId)
    : null;
  const target = exactIdMatch || highlightedMatch || filtered[0] || null;
  if (target) {
    e.currentTarget.value = '';
    liveSearchActiveIndex = 0;
    await selectLivePlayer(target.id);
  } else if (!filtered.length) {
    setDeskFeedback('No pending player matched that search.', 'error');
  }
});

document.getElementById('liveSearchMatches').addEventListener('click', async (e) => {
  const btn = e.target.closest('button[data-select-player]');
  if (!btn) return;
  const searchInput = document.getElementById('livePlayerSearch');
  if (searchInput) searchInput.value = '';
  await selectLivePlayer(btn.dataset.selectPlayer);
});

document.getElementById('playerSelect').addEventListener('change', async (e) => {
  await selectLivePlayer(e.target.value);
});

document.getElementById('bidBaseBtn').addEventListener('click', async () => {
  setDeskFeedback('');
  const teamId = document.getElementById('bidFranchise').value;
  try {
    await api('/api/auction/bid', {
      method: 'POST',
      body: JSON.stringify({ teamId, atBase: true }),
    });
  } catch (err) {
    setDeskFeedback(err.message, 'error');
    showToast(err.message, 'error');
  }
});

document.getElementById('placeBidBtn').addEventListener('click', async () => {
  setDeskFeedback('');
  const teamId = document.getElementById('bidFranchise').value;
  const increment = Number(document.getElementById('increment').value);
  try {
    await api('/api/auction/bid', {
      method: 'POST',
      body: JSON.stringify({ teamId, increment }),
    });
  } catch (err) {
    setDeskFeedback(err.message, 'error');
    showToast(err.message, 'error');
  }
});

document.getElementById('markSoldBtn').addEventListener('click', async () => {
  setDeskFeedback('');
  const prevPlayer = currentPlayer();
  const prevTeam = teamById(state.current.teamId);
  const selectedFranchise = teamById(document.getElementById('bidFranchise')?.value);
  const targetTeam = prevTeam || selectedFranchise;

  if (!prevPlayer) {
    const msg = 'Select a player first before marking SOLD.';
    setDeskFeedback(msg, 'error');
    showToast(msg, 'error');
    return;
  }
  if (!targetTeam) {
    const msg = 'Select a franchise in "Franchise placing bid" before marking SOLD.';
    setDeskFeedback(msg, 'error');
    showToast(msg, 'error');
    return;
  }

  const finalBid = prevTeam ? state.current.bid : prevPlayer.base;
  try {
    await api('/api/auction/sold', {
      method: 'POST',
      body: JSON.stringify(prevTeam ? {} : { teamId: targetTeam.id }),
    });
    const msg = `SOLD! ${prevPlayer.name} → ${targetTeam.name} (${money(finalBid)})`;
    setDeskFeedback(msg, 'success');
    showToast(msg, 'success');
  } catch (err) {
    setDeskFeedback(err.message, 'error');
    showToast(err.message, 'error');
  }
});

document.getElementById('markUnsoldBtn').addEventListener('click', async () => {
  setDeskFeedback('');
  try {
    const prevPlayer = currentPlayer();
    await api('/api/auction/unsold', { method: 'POST' });
    if (prevPlayer) {
      const msg = `${prevPlayer.name} marked Unsold.`;
      setDeskFeedback(msg);
      showToast(msg);
    }
  } catch (err) {
    setDeskFeedback(err.message, 'error');
    showToast(err.message, 'error');
  }
});

document.getElementById('undoBidBtn').addEventListener('click', async () => {
  setDeskFeedback('');
  try {
    await api('/api/auction/undo-bid', { method: 'POST' });
    showToast('Undid last bid.');
  } catch (err) {
    setDeskFeedback(err.message, 'error');
    showToast(err.message, 'error');
  }
});

document.getElementById('resetBidBtn').addEventListener('click', async () => {
  setDeskFeedback('');
  try {
    await api('/api/auction/reset-bid', { method: 'POST' });
    showToast('Current bid reset to base price.');
  } catch (err) {
    setDeskFeedback(err.message, 'error');
    showToast(err.message, 'error');
  }
});

document.getElementById('undoSoldBtn')?.addEventListener('click', async () => {
  const p = currentPlayer();
  if (!p || p.status !== 'Sold') return;
  const teamName = teamById(p.teamId)?.name || 'the winning franchise';
  const ok = await openConfirm({
    title: 'Undo player sale?',
    message: `Revert SOLD status for "${p.name}" and refund ${money(p.finalBid)} back to ${teamName}?`,
    confirmText: 'Undo Sold',
    danger: true,
  });
  if (!ok) return;
  setDeskFeedback('');
  try {
    await api('/api/auction/undo-sold', { method: 'POST' });
    const msg = `Reverted sale of ${p.name}. Returned to Pending bidding.`;
    setDeskFeedback(msg);
    showToast(msg, 'success');
  } catch (err) {
    setDeskFeedback(err.message, 'error');
    showToast(err.message, 'error');
  }
});

document.getElementById('clearStageBtn').addEventListener('click', async () => {
  setDeskFeedback('');
  try {
    await api('/api/auction/select', {
      method: 'POST',
      body: JSON.stringify({ playerId: '' }),
    });
  } catch (err) {
    setDeskFeedback(err.message, 'error');
    showToast(err.message, 'error');
  }
});

// Reset All Demo Data
document.getElementById('resetAllBtn').addEventListener('click', async () => {
  closeSettingsMenu();
  const ok = await openConfirm({
    title: 'Reset demo data?',
    message: 'This clears all players, bids, and franchises, and restores six demo franchises.',
    confirmText: 'Reset all data',
    danger: true,
  });
  if (!ok) return;
  try {
    await api('/api/reset', { method: 'POST' });
    showToast('Auction data reset to 6 demo franchises.', 'success');
  } catch (err) {
    showToast(err.message, 'error');
  }
});

// Base price +/- stepper buttons (Add Player & Edit Player)
document.addEventListener('click', (e) => {
  const btn = e.target.closest('button.stepper-btn[data-step-target]');
  if (!btn) return;
  const target = document.getElementById(btn.dataset.stepTarget);
  if (!target) return;
  const delta = Number(btn.dataset.step || 0);
  const current = Math.trunc(Number(target.value || 0));
  const next = Math.max(0, (Number.isFinite(current) ? current : 0) + delta);
  target.value = String(next);
  target.dispatchEvent(new Event('input', { bubbles: true }));
});

// Add Player Form
document.getElementById('addPlayerForm').addEventListener('submit', async (e) => {
  e.preventDefault();
  const form = e.currentTarget;
  const submitBtn = document.getElementById('addPlayerSubmit');
  const playerNoInput = document.getElementById('newPlayerNo');
  const nameInput = document.getElementById('newName');
  const fatherInput = document.getElementById('newFatherName');
  const ageInput = document.getElementById('newAge');
  const roleInput = document.getElementById('newRole');
  const battingInput = document.getElementById('newBattingStyle');
  const bowlingInput = document.getElementById('newBowlingStyle');
  const baseInput = document.getElementById('newBase');
  const photoInput = document.getElementById('newPhoto');

  const playerNoRaw = playerNoInput.value.trim();
  const name = nameInput.value.trim();
  const fatherName = fatherInput.value.trim();
  const ageRaw = ageInput.value.trim();
  const base = Number(baseInput.value);
  if (playerNoRaw !== '') {
    const cleanNo = playerNoRaw.replace(/^(ppl\s*-?|#)/i, '');
    const noNum = Number(cleanNo);
    if (!/^\d+$/.test(cleanNo) || !Number.isInteger(noNum) || noNum < 1) {
      playerNoInput.focus();
      showToast('Player ID must be a number or PPL code (e.g. PPL001).', 'error');
      return;
    }
  }
  if (!name) {
    nameInput.focus();
    showToast('Enter a player name.', 'error');
    return;
  }
  if (ageRaw !== '') {
    const ageNum = Number(ageRaw);
    if (!Number.isInteger(ageNum) || ageNum < 5 || ageNum > 99) {
      ageInput.focus();
      showToast('Enter a valid age between 5 and 99.', 'error');
      return;
    }
  }
  if (!Number.isFinite(base) || base < 0) {
    baseInput.focus();
    showToast('Enter a valid base price.', 'error');
    return;
  }

  submitBtn.disabled = true;
  try {
    let photoDataUrl = '';
    const file = photoInput.files[0];
    if (file) {
      if (!file.type.startsWith('image/')) {
        throw new Error('Please select an image file (JPG, PNG, or WebP).');
      }
      photoDataUrl = await resizePhoto(file);
    }

    await api('/api/players', {
      method: 'POST',
      body: JSON.stringify({
        playerNo: playerNoRaw,
        name,
        fatherName,
        age: ageRaw === '' ? '' : Number(ageRaw),
        role: roleInput.value,
        battingStyle: battingInput.value,
        bowlingStyle: bowlingInput.value,
        base,
        photoDataUrl,
      }),
    });

    form.reset();
    baseInput.value = '300';
    showToast(`Added player ${name}.`, 'success');
  } catch (err) {
    showToast(err.message, 'error');
  } finally {
    submitBtn.disabled = false;
  }
});

function readFileAsBase64(file) {
  return new Promise((resolve, reject) => {
    const reader = new FileReader();
    reader.onload = () => resolve(String(reader.result || ''));
    reader.onerror = () => reject(new Error('Could not read file.'));
    reader.readAsDataURL(file);
  });
}

document.getElementById('openImportExcelBtn').addEventListener('click', () => {
  document.getElementById('excelFileInput').value = '';
  document.getElementById('importExcelError').hidden = true;
  const resultEl = document.getElementById('importExcelResult');
  resultEl.hidden = true;
  resultEl.innerHTML = '';
  document.getElementById('importExcelDialog').showModal();
});

document.getElementById('importExcelCancelBtn').addEventListener('click', () => {
  document.getElementById('importExcelDialog').close();
});

document.getElementById('downloadTemplateBtn').addEventListener('click', () => {
  window.location.href = appendRoleQuery('/api/players/import-template.xlsx');
});

document.getElementById('importExcelForm').addEventListener('submit', async (e) => {
  e.preventDefault();
  const fileInput = document.getElementById('excelFileInput');
  const submitBtn = document.getElementById('importExcelSubmitBtn');
  const errEl = document.getElementById('importExcelError');
  const resultEl = document.getElementById('importExcelResult');

  errEl.hidden = true;
  resultEl.hidden = true;
  resultEl.innerHTML = '';

  const file = fileInput.files[0];
  if (!file) {
    errEl.textContent = 'Please select an Excel (.xlsx/.xls) or CSV file.';
    errEl.hidden = false;
    fileInput.focus();
    return;
  }

  submitBtn.disabled = true;
  const prevLabel = submitBtn.textContent;
  submitBtn.textContent = 'Importing & loading photos...';

  try {
    const fileDataBase64 = await readFileAsBase64(file);
    const res = await api('/api/players/import', {
      method: 'POST',
      body: JSON.stringify({ fileName: file.name, fileDataBase64 }),
    });

    const metaBits = [];
    if (res.totalRows) {
      metaBits.push(
        `read ${res.totalRows} row${res.totalRows === 1 ? '' : 's'} across ${res.sheetCount || 1} sheet${(res.sheetCount || 1) === 1 ? '' : 's'}`
      );
    }
    if (res.photosSaved) metaBits.push(`${res.photosSaved} photo${res.photosSaved === 1 ? '' : 's'} saved`);
    if (res.skippedCount) metaBits.push(`${res.skippedCount} skipped`);

    const parts = [
      `<strong>Imported ${res.importedCount} player${res.importedCount === 1 ? '' : 's'}</strong>` +
        (metaBits.length ? ` (${metaBits.join(' • ')})` : '') +
        '.',
    ];
    if (res.photoWarnings?.length || res.warnings?.length) {
      const warningItems = res.photoWarnings?.length
        ? res.photoWarnings.map((w) => {
            const who = [w.rowLabel, w.playerNo, w.name].filter(Boolean).join(' • ');
            return `<li><strong>${esc(who)}</strong>: ${esc(w.reason)}</li>`;
          })
        : res.warnings.map((w) => `<li>${esc(w)}</li>`);
      parts.push(
        `<div style="margin-top:8px;color:#ffd88a">Photo warnings (${warningItems.length} skipped — upload a ZIP instead if Drive links are private):</div><ul>${warningItems.join('')}</ul>`
      );
      parts.push(
        `<div class="row" style="margin-top:8px;gap:8px"><button type="button" class="secondary sm" data-action="switch-to-zip-upload">Upload Photos (.zip)</button></div>`
      );
    }
    if (res.errors?.length) {
      parts.push(
        `<div style="margin-top:6px;color:#ffb8bf">Skipped rows:</div><ul>${res.errors
          .map((er) => `<li>${esc(er)}</li>`)
          .join('')}</ul>`
      );
    }
    resultEl.innerHTML = parts.join('');
    resultEl.hidden = false;

    if (res.importedCount > 0) {
      showToast(`Imported ${res.importedCount} player(s) from Excel.`, 'success');
      fileInput.value = '';
    }
  } catch (err) {
    errEl.textContent = err.message;
    errEl.hidden = false;
  } finally {
    submitBtn.disabled = false;
    submitBtn.textContent = prevLabel;
  }
});

document.getElementById('importExcelResult')?.addEventListener('click', (e) => {
  const btn = e.target.closest('button[data-action="switch-to-zip-upload"]');
  if (!btn) return;
  document.getElementById('importExcelDialog')?.close();
  document.getElementById('openImportPhotosZipBtn')?.click();
});

document.getElementById('openImportPhotosZipBtn')?.addEventListener('click', () => {
  document.getElementById('importPhotosZipError').hidden = true;
  document.getElementById('importPhotosZipResult').hidden = true;
  document.getElementById('importPhotosZipResult').innerHTML = '';
  document.getElementById('importPhotosZipForm').reset();
  document.getElementById('importPhotosZipDialog').showModal();
});

document.getElementById('importPhotosZipCancelBtn')?.addEventListener('click', () => {
  document.getElementById('importPhotosZipDialog').close();
});

document.getElementById('importPhotosZipForm')?.addEventListener('submit', async (e) => {
  e.preventDefault();
  const fileInput = document.getElementById('zipPhotosInput');
  const submitBtn = document.getElementById('importPhotosZipSubmitBtn');
  const errEl = document.getElementById('importPhotosZipError');
  const resultEl = document.getElementById('importPhotosZipResult');

  errEl.hidden = true;
  resultEl.hidden = true;
  resultEl.innerHTML = '';

  const file = fileInput.files[0];
  if (!file) {
    errEl.textContent = 'Please select a .zip archive.';
    errEl.hidden = false;
    fileInput.focus();
    return;
  }
  if (file.size > 150 * 1024 * 1024) {
    errEl.textContent = 'ZIP file exceeds 150 MB upload limit.';
    errEl.hidden = false;
    return;
  }

  submitBtn.disabled = true;
  const prevLabel = submitBtn.textContent;
  submitBtn.textContent = 'Matching photos...';
  try {
    const zipDataBase64 = await readFileAsBase64(file);
    const res = await api('/api/players/import-photos-zip', {
      method: 'POST',
      body: JSON.stringify({ fileName: file.name, zipDataBase64 }),
    });

    const parts = [
      `<strong>Matched ${res.matchedCount} player photo${res.matchedCount === 1 ? '' : 's'}</strong>` +
        (res.unmatchedCount ? ` (${res.unmatchedCount} unmatched)` : '') +
        '.',
    ];
    if (res.matched?.length) {
      parts.push(
        `<div style="margin-top:6px;color:#9cf4b2">Matched:</div><ul>${res.matched
          .slice(0, 30)
          .map((m) => `<li>${esc(m.fileName)} → ${esc(m.playerCode || '')} ${esc(m.name)}</li>`)
          .join('')}${res.matched.length > 30 ? `<li>…and ${res.matched.length - 30} more</li>` : ''}</ul>`
      );
    }
    if (res.unmatched?.length) {
      parts.push(
        `<div style="margin-top:6px;color:#ffd88a">Unmatched / skipped (${res.unmatched.length}):</div><ul>${res.unmatched
          .slice(0, 50)
          .map((u) => `<li><strong>${esc(u.fileName)}</strong>: ${esc(u.reason)}</li>`)
          .join('')}${res.unmatched.length > 50 ? `<li>…and ${res.unmatched.length - 50} more</li>` : ''}</ul>`
      );
    }
    resultEl.innerHTML = parts.join('');
    resultEl.hidden = false;
    if (res.matchedCount > 0) {
      showToast(`Updated photos for ${res.matchedCount} player(s).`, 'success');
      fileInput.value = '';
    }
  } catch (err) {
    errEl.textContent = err.message;
    errEl.hidden = false;
  } finally {
    submitBtn.disabled = false;
    submitBtn.textContent = prevLabel;
  }
});

document.getElementById('playerSearch').addEventListener('input', () => {
  playersPage = 1;
  renderPlayersTable();
});

document.getElementById('playersPrevPageBtn')?.addEventListener('click', () => {
  if (playersPage > 1) {
    playersPage -= 1;
    renderPlayersTable();
  }
});

document.getElementById('playersNextPageBtn')?.addEventListener('click', () => {
  playersPage += 1;
  renderPlayersTable();
});

document.getElementById('requeueUnsoldBtn').addEventListener('click', async () => {
  const unsoldCount = state.players.filter((p) => p.status === 'Unsold').length;
  if (!unsoldCount) {
    showToast('There are no unsold players to re-queue.');
    return;
  }
  const ok = await openConfirm({
    title: 'Re-queue all unsold players?',
    message: `Move ${unsoldCount} unsold player${unsoldCount === 1 ? '' : 's'} back to Pending for an accelerated round?`,
    confirmText: 'Re-queue all',
    danger: false,
  });
  if (!ok) return;
  try {
    const res = await api('/api/players/requeue-unsold', { method: 'POST' });
    showToast(`Moved ${res.count} unsold player(s) back to Pending.`, 'success');
  } catch (err) {
    showToast(err.message, 'error');
  }
});

function setFilteredPlayersSelected(select) {
  const filtered = getFilteredPlayers();
  for (const p of filtered) {
    if (select) selectedPlayerIds.add(p.id);
    else selectedPlayerIds.delete(p.id);
  }
  renderPlayersTable();
}

document.getElementById('selectAllPlayersCheckbox').addEventListener('change', (e) => {
  setFilteredPlayersSelected(Boolean(e.target.checked));
});

document.getElementById('toggleSelectAllPlayersBtn').addEventListener('click', () => {
  const filtered = getFilteredPlayers();
  const allVisibleSelected =
    filtered.length > 0 && filtered.every((p) => selectedPlayerIds.has(p.id));
  setFilteredPlayersSelected(!allVisibleSelected);
});

document.getElementById('requeueSelectedPlayersBtn')?.addEventListener('click', async () => {
  const ids = state.players
    .filter((p) => selectedPlayerIds.has(p.id) && p.status !== 'Pending')
    .map((p) => p.id);
  if (!ids.length) {
    showToast('Select at least one Sold or Unsold player to re-queue.');
    return;
  }
  const soldCount = state.players.filter(
    (p) => selectedPlayerIds.has(p.id) && p.status === 'Sold'
  ).length;
  const ok = await openConfirm({
    title: 'Re-queue selected players?',
    message: `Move ${ids.length} selected player${ids.length === 1 ? '' : 's'} back to Pending?${soldCount ? ' Sold amounts will be refunded to franchise purses.' : ''}`,
    confirmText: `Re-queue (${ids.length})`,
    danger: false,
  });
  if (!ok) return;
  try {
    const res = await api('/api/players/requeue-selected', {
      method: 'POST',
      body: JSON.stringify({ ids }),
    });
    selectedPlayerIds.clear();
    syncPlayerSelectionUI();
    showToast(`Re-queued ${res.count} selected player(s) back to Pending.`, 'success');
  } catch (err) {
    showToast(err.message, 'error');
  }
});

document.getElementById('deleteSelectedPlayersBtn').addEventListener('click', async () => {
  const ids = [...selectedPlayerIds].filter((id) => state.players.some((p) => p.id === id));
  if (!ids.length) {
    showToast('Select at least one player first.');
    return;
  }
  const soldCount = state.players.filter(
    (p) => selectedPlayerIds.has(p.id) && p.status === 'Sold'
  ).length;
  const ok = await openConfirm({
    title: 'Delete selected players?',
    message: `Remove ${ids.length} selected player${ids.length === 1 ? '' : 's'} from the auction database?${soldCount ? ' Sold bids for selected players will be refunded to franchise purses.' : ''}`,
    confirmText: `Delete selected (${ids.length})`,
    danger: true,
  });
  if (!ok) return;
  try {
    const res = await api('/api/players/delete-selected', {
      method: 'POST',
      body: JSON.stringify({ ids }),
    });
    selectedPlayerIds.clear();
    syncPlayerSelectionUI();
    showToast(`Deleted ${res.count} selected player(s).`, 'success');
  } catch (err) {
    showToast(err.message, 'error');
  }
});

document.getElementById('deleteAllPlayersBtn').addEventListener('click', async () => {
  if (!state.players.length) {
    showToast('There are no players to delete.');
    return;
  }
  const soldCount = state.players.filter((p) => p.status === 'Sold').length;
  const ok = await openConfirm({
    title: 'Delete all players?',
    message: `Remove all ${state.players.length} player${state.players.length === 1 ? '' : 's'} from the auction database?${soldCount ? ' All sold bids will be refunded to franchise purses.' : ''}`,
    confirmText: 'Delete all',
    danger: true,
  });
  if (!ok) return;
  try {
    const res = await api('/api/players/delete-all', { method: 'POST' });
    selectedPlayerIds.clear();
    syncPlayerSelectionUI();
    showToast(`Deleted ${res.count} player(s).`, 'success');
  } catch (err) {
    showToast(err.message, 'error');
  }
});

// Delegated Player Table Selection + Actions
document.getElementById('playersTable').addEventListener('change', (e) => {
  const cb = e.target.closest('.player-select-checkbox');
  if (!cb) return;
  const id = cb.dataset.id;
  if (cb.checked) selectedPlayerIds.add(id);
  else selectedPlayerIds.delete(id);
  cb.closest('tr')?.classList.toggle('is-selected', cb.checked);
  syncPlayerSelectionUI();
});
document.getElementById('playersTable').addEventListener('click', async (e) => {
  const btn = e.target.closest('button[data-action]');
  if (!btn) return;
  const id = btn.dataset.id;
  const action = btn.dataset.action;
  const player = state.players.find((x) => x.id === id);
  if (!player) return;

  if (action === 'delete-player') {
    const ok = await openConfirm({
      title: 'Delete player?',
      message: `Remove ${player.name} from the auction database?${player.status === 'Sold' ? ' Their sold bid will be refunded to the franchise purse.' : ''}`,
      confirmText: 'Delete',
      danger: true,
    });
    if (!ok) return;
    try {
      await api(`/api/players/${encodeURIComponent(id)}`, { method: 'DELETE' });
      showToast(`Deleted ${player.name}.`);
    } catch (err) {
      showToast(err.message, 'error');
    }
  } else if (action === 'requeue-player') {
    const ok = await openConfirm({
      title: 'Re-auction player?',
      message: `Move ${player.name} back to Pending?${player.status === 'Sold' ? ` ${money(player.finalBid)} will be refunded to ${teamById(player.teamId)?.name || 'the franchise'}.` : ''}`,
      confirmText: 'Move to Pending',
      danger: false,
    });
    if (!ok) return;
    try {
      await api(`/api/players/${encodeURIComponent(id)}/requeue`, { method: 'POST' });
      showToast(`${player.name} is back in Pending.`, 'success');
    } catch (err) {
      showToast(err.message, 'error');
    }
  } else if (action === 'edit-player') {
    document.getElementById('editPlayerId').value = player.id;
    document.getElementById('editPlayerNo').value = playerCodeOf(player);
    document.getElementById('editPlayerName').value = player.name;
    document.getElementById('editPlayerFatherName').value = player.fatherName || '';
    document.getElementById('editPlayerAge').value = player.age ? String(player.age) : '';
    document.getElementById('editPlayerRole').value = player.role;
    document.getElementById('editPlayerBattingStyle').value = player.battingStyle || '';
    document.getElementById('editPlayerBowlingStyle').value = player.bowlingStyle || '';
    document.getElementById('editPlayerBase').value = String(player.base);
    document.getElementById('editPlayerPhoto').value = '';
    document.getElementById('editPlayerRemovePhoto').checked = false;
    document.getElementById('editPlayerError').hidden = true;
    document.getElementById('editPlayerDialog').showModal();
  }
});

document.getElementById('editPlayerCancelBtn').addEventListener('click', () => {
  document.getElementById('editPlayerDialog').close();
});

document.getElementById('editPlayerForm').addEventListener('submit', async (e) => {
  e.preventDefault();
  const id = document.getElementById('editPlayerId').value;
  const saveBtn = document.getElementById('editPlayerSaveBtn');
  const errEl = document.getElementById('editPlayerError');
  errEl.hidden = true;
  saveBtn.disabled = true;

  try {
    const file = document.getElementById('editPlayerPhoto').files[0];
    const removePhoto = document.getElementById('editPlayerRemovePhoto').checked;
    let photoDataUrl;
    if (!removePhoto && file) {
      if (!file.type.startsWith('image/')) {
        throw new Error('Please select a valid image file.');
      }
      photoDataUrl = await resizePhoto(file);
    }

    const ageRaw = document.getElementById('editPlayerAge').value.trim();
    const playerNoRaw = document.getElementById('editPlayerNo').value.trim();

    await api(`/api/players/${encodeURIComponent(id)}`, {
      method: 'PATCH',
      body: JSON.stringify({
        playerNo: playerNoRaw,
        name: document.getElementById('editPlayerName').value.trim(),
        fatherName: document.getElementById('editPlayerFatherName').value.trim(),
        age: ageRaw === '' ? '' : Number(ageRaw),
        role: document.getElementById('editPlayerRole').value,
        battingStyle: document.getElementById('editPlayerBattingStyle').value,
        bowlingStyle: document.getElementById('editPlayerBowlingStyle').value,
        base: Number(document.getElementById('editPlayerBase').value),
        photoDataUrl,
        removePhoto,
      }),
    });

    document.getElementById('editPlayerDialog').close();
    showToast('Player updated.', 'success');
  } catch (err) {
    errEl.textContent = err.message;
    errEl.hidden = false;
  } finally {
    saveBtn.disabled = false;
  }
});

// Add Team Form & Delegated Team Card Actions
document.getElementById('addTeamForm').addEventListener('submit', async (e) => {
  e.preventDefault();
  const submitBtn = document.getElementById('addTeamSubmit');
  const nameInput = document.getElementById('teamName');
  const purseInput = document.getElementById('teamPurse');
  const name = nameInput.value.trim();
  const purse = Number(purseInput.value);

  if (!name) {
    nameInput.focus();
    showToast('Enter a franchise name.', 'error');
    return;
  }
  if (!Number.isFinite(purse) || purse <= 0) {
    purseInput.focus();
    showToast('Enter a valid starting purse.', 'error');
    return;
  }

  submitBtn.disabled = true;
  try {
    await api('/api/teams', {
      method: 'POST',
      body: JSON.stringify({ name, purse }),
    });
    nameInput.value = '';
    showToast(`Added franchise ${name}.`, 'success');
  } catch (err) {
    showToast(err.message, 'error');
  } finally {
    submitBtn.disabled = false;
  }
});

document.getElementById('teamCards').addEventListener('click', async (e) => {
  const btn = e.target.closest('button[data-action]');
  if (!btn) return;
  const id = btn.dataset.id;
  const action = btn.dataset.action;
  const t = teamById(id);
  if (!t) return;

  if (action === 'delete-team') {
    const ok = await openConfirm({
      title: 'Remove franchise?',
      message: `Remove ${t.name} from the auction?`,
      confirmText: 'Remove',
      danger: true,
    });
    if (!ok) return;
    try {
      await api(`/api/teams/${encodeURIComponent(id)}`, { method: 'DELETE' });
      showToast(`Removed ${t.name}.`);
    } catch (err) {
      showToast(err.message, 'error');
    }
  } else if (action === 'edit-team') {
    document.getElementById('editTeamId').value = t.id;
    document.getElementById('editTeamName').value = t.name;
    document.getElementById('editTeamPurse').value = String(t.purse);
    document.getElementById('editTeamError').hidden = true;
    document.getElementById('editTeamDialog').showModal();
  }
});

document.getElementById('editTeamCancelBtn').addEventListener('click', () => {
  document.getElementById('editTeamDialog').close();
});

document.getElementById('editTeamForm').addEventListener('submit', async (e) => {
  e.preventDefault();
  const id = document.getElementById('editTeamId').value;
  const saveBtn = document.getElementById('editTeamSaveBtn');
  const errEl = document.getElementById('editTeamError');
  errEl.hidden = true;
  saveBtn.disabled = true;

  try {
    await api(`/api/teams/${encodeURIComponent(id)}`, {
      method: 'PATCH',
      body: JSON.stringify({
        name: document.getElementById('editTeamName').value.trim(),
        purse: Number(document.getElementById('editTeamPurse').value),
      }),
    });
    document.getElementById('editTeamDialog').close();
    showToast('Franchise updated.', 'success');
  } catch (err) {
    errEl.textContent = err.message;
    errEl.hidden = false;
  } finally {
    saveBtn.disabled = false;
  }
});

// Admin Account & Spectator Management
function renderAccountsTable() {
  const tbody = document.getElementById('accountsTable');
  if (!tbody) return;
  if (!usersList.length) {
    tbody.innerHTML = '<tr><td colspan="5" class="empty">No client accounts created yet.</td></tr>';
    return;
  }
  const onlineSet = new Set(
    (presenceStats.onlineUsernames || []).map((name) => String(name).toLowerCase())
  );
  const currentUserId = authStatus.user?.id || '';

  tbody.innerHTML = usersList
    .map((u) => {
      const isOnline = onlineSet.has(String(u.username || '').toLowerCase());
      const roleLabel = u.role === 'admin' ? 'ADMIN' : 'STREAM CLIENT';
      const isSelf = currentUserId && u.id === currentUserId;
      const removeBtn = isSelf
        ? '<span class="muted">Active session</span>'
        : `<button type="button" class="danger sm" data-action="delete-user" data-id="${esc(u.id)}" data-username="${esc(u.username)}">Remove</button>`;
      return `
      <tr>
        <td data-label="Username"><strong>${esc(u.username)}</strong></td>
        <td data-label="Role"><span class="pill ${u.role === 'admin' ? 'sold' : ''}">${esc(roleLabel)}</span></td>
        <td data-label="Status"><span class="pill ${isOnline ? 'live-ok' : ''}">${isOnline ? '● Watching live' : 'Offline'}</span></td>
        <td data-label="Created">${esc(u.createdAt || '—')}</td>
        <td data-label="Actions">
          <div class="row" style="gap: 6px">
            <button type="button" class="secondary sm" data-action="reset-password" data-id="${esc(u.id)}" data-username="${esc(u.username)}" data-role="${esc(u.role)}">Reset pw</button>
            ${removeBtn}
          </div>
        </td>
      </tr>
    `;
    })
    .join('');
}

async function loadUsers() {
  if (authStatus.user?.role !== 'admin') return;
  try {
    const res = await api('/api/users');
    usersList = res.users || [];
    if (res.presence) {
      updatePresence(res.presence);
    } else {
      renderPresenceUI();
      renderAccountsTable();
    }
  } catch {
    // Ignore if not admin
  }
}

document.getElementById('createSpectatorForm').addEventListener('submit', async (e) => {
  e.preventDefault();
  const submitBtn = document.getElementById('createSpectatorSubmit');
  const userInput = document.getElementById('newSpectatorUsername');
  const pwInput = document.getElementById('newSpectatorPassword');
  const roleSelect = document.getElementById('newUserRole');
  const username = userInput.value.trim();
  const password = pwInput.value;
  const role = roleSelect?.value || 'spectator';
  const minLen = role === 'admin' ? 8 : 4;

  if (!username || password.length < minLen) {
    showToast(
      `Enter a username (3+ chars) and password (${minLen}+ chars for ${role}).`,
      'error'
    );
    return;
  }

  submitBtn.disabled = true;
  try {
    const res = await api('/api/users', {
      method: 'POST',
      body: JSON.stringify({ username, password, role }),
    });
    usersList = res.users || [];
    if (res.presence) updatePresence(res.presence);
    else {
      renderPresenceUI();
      renderAccountsTable();
    }
    e.currentTarget.reset();
    showToast(`Created ${role} account "${username}".`, 'success');
  } catch (err) {
    showToast(err.message, 'error');
  } finally {
    submitBtn.disabled = false;
  }
});

document.getElementById('accountsTable').addEventListener('click', async (e) => {
  const resetBtn = e.target.closest('button[data-action="reset-password"]');
  if (resetBtn) {
    document.getElementById('resetPasswordUserId').value = resetBtn.dataset.id || '';
    document.getElementById('resetPasswordTargetLabel').textContent = `Account: ${resetBtn.dataset.username || ''} (${resetBtn.dataset.role || 'spectator'})`;
    document.getElementById('resetPasswordInput').value = '';
    document.getElementById('resetPasswordError').hidden = true;
    document.getElementById('resetPasswordDialog').showModal();
    return;
  }

  const btn = e.target.closest('button[data-action="delete-user"]');
  if (!btn) return;
  const id = btn.dataset.id;
  const username = btn.dataset.username;
  const ok = await openConfirm({
    title: 'Remove account?',
    message: `Delete account "${username}"? Any live sessions for this user will be disconnected immediately.`,
    confirmText: 'Remove',
    danger: true,
  });
  if (!ok) return;
  try {
    const res = await api(`/api/users/${encodeURIComponent(id)}`, { method: 'DELETE' });
    usersList = res.users || [];
    if (res.presence) updatePresence(res.presence);
    else {
      renderPresenceUI();
      renderAccountsTable();
    }
    showToast(`Removed account "${username}".`);
  } catch (err) {
    showToast(err.message, 'error');
  }
});

document.getElementById('resetPasswordCancelBtn')?.addEventListener('click', () => {
  document.getElementById('resetPasswordDialog').close();
});

document.getElementById('resetPasswordForm')?.addEventListener('submit', async (e) => {
  e.preventDefault();
  const errEl = document.getElementById('resetPasswordError');
  const saveBtn = document.getElementById('resetPasswordSaveBtn');
  const userId = document.getElementById('resetPasswordUserId').value;
  const password = document.getElementById('resetPasswordInput').value;
  errEl.hidden = true;
  saveBtn.disabled = true;
  try {
    const res = await api(`/api/users/${encodeURIComponent(userId)}/password`, {
      method: 'PATCH',
      body: JSON.stringify({ password }),
    });
    usersList = res.users || [];
    renderAccountsTable();
    document.getElementById('resetPasswordDialog').close();
    showToast('Password reset and existing sessions disconnected.', 'success');
  } catch (err) {
    errEl.textContent = err.message;
    errEl.hidden = false;
  } finally {
    saveBtn.disabled = false;
  }
});

document.getElementById('changeOwnPasswordForm')?.addEventListener('submit', async (e) => {
  e.preventDefault();
  const currentPassword = document.getElementById('currentPasswordInput').value;
  const newPassword = document.getElementById('newOwnPasswordInput').value;
  const confirmPassword = document.getElementById('confirmOwnPasswordInput').value;
  const submitBtn = document.getElementById('changeOwnPasswordBtn');

  if (newPassword !== confirmPassword) {
    showToast('New password and confirmation do not match.', 'error');
    return;
  }
  submitBtn.disabled = true;
  try {
    await api('/api/auth/password', {
      method: 'PATCH',
      body: JSON.stringify({ currentPassword, newPassword }),
    });
    e.currentTarget.reset();
    showToast('Your password was updated.', 'success');
  } catch (err) {
    showToast(err.message, 'error');
  } finally {
    submitBtn.disabled = false;
  }
});

async function loadInitialSessionData() {
  applyAuthUI();
  if (!authStatus.authenticated) return;

  const stateRes = await api('/api/state');
  state = stateRes;
  updatePresence(stateRes.presence, stateRes.connectedClients);
  render();
  if (authStatus.user?.role === 'admin' && !stateRes.presence) {
    showToast(
      'Server restart needed: press Ctrl+C in your terminal and run npm start for live watcher counts & Excel export.',
      'error'
    );
  }
  if (authStatus.user?.role === 'admin') {
    await loadUsers();
  }
  connectWebSocket();
  startLiveSyncLoop();
}

function isFocusableControlVisible(el) {
  return Boolean(
    el &&
      !el.disabled &&
      !el.hidden &&
      !el.closest('[hidden]') &&
      el.offsetParent !== null
  );
}

function getVisibleControls(container, selector = 'button, input[type="checkbox"]') {
  if (!container) return [];
  return Array.from(container.querySelectorAll(selector)).filter(isFocusableControlVisible);
}

function wirePopupMenuArrows(menuId, triggerId) {
  const menu = document.getElementById(menuId);
  const trigger = document.getElementById(triggerId);
  if (!menu || !trigger) return;

  trigger.addEventListener('keydown', (e) => {
    if (e.key !== 'ArrowDown' || e.isComposing) return;
    e.preventDefault();
    if (menu.hidden) trigger.click();
    const items = getVisibleControls(menu, 'button');
    items[0]?.focus();
  });

  menu.addEventListener('keydown', (e) => {
    if (e.isComposing) return;
    const items = getVisibleControls(menu, 'button');
    if (!items.length) return;
    const idx = items.indexOf(document.activeElement);

    if (e.key === 'ArrowDown' || e.key === 'ArrowRight') {
      e.preventDefault();
      items[(idx + 1 + items.length) % items.length].focus();
    } else if (e.key === 'ArrowUp' || e.key === 'ArrowLeft') {
      e.preventDefault();
      items[(idx - 1 + items.length) % items.length].focus();
    } else if (e.key === 'Home') {
      e.preventDefault();
      items[0].focus();
    } else if (e.key === 'End') {
      e.preventDefault();
      items[items.length - 1].focus();
    }
  });
}

function initKeyboardArrowNavigation() {
  wirePopupMenuArrows('settingsMenu', 'settingsBtn');
  wirePopupMenuArrows('resultsMenu', 'resultsMenuBtn');

  document.getElementById('contactUsBtn')?.addEventListener('click', () => {
    document.getElementById('contactUsDialog')?.showModal();
  });
  document.getElementById('contactUsCloseBtn')?.addEventListener('click', () => {
    document.getElementById('contactUsDialog')?.close();
  });

  document.addEventListener('keydown', (e) => {
    if (e.isComposing || e.altKey || e.ctrlKey || e.metaKey) return;
    const target = e.target;
    if (!(target instanceof HTMLElement)) return;

    // Enter toggles focused checkboxes so selection works with Enter as well as Space
    if (target instanceof HTMLInputElement && target.type === 'checkbox') {
      if (e.key === 'Enter') {
        e.preventDefault();
        target.checked = !target.checked;
        target.dispatchEvent(new Event('change', { bubbles: true }));
        return;
      }
    }

    // Do not intercept arrow keys while typing in text/search/number inputs, textareas, or select dropdowns
    const isTextLike =
      target instanceof HTMLTextAreaElement ||
      (target instanceof HTMLInputElement && target.type !== 'checkbox');
    if (isTextLike) return;
    if (target instanceof HTMLSelectElement && (e.key === 'ArrowUp' || e.key === 'ArrowDown')) {
      return;
    }

    // Tabs already have their own ArrowLeft/ArrowRight handler
    if (target.getAttribute('role') === 'tab') return;
    // Open popup menus handle their own vertical arrow navigation
    if (target.closest('#settingsMenu, #resultsMenu')) return;

    if (e.key === 'ArrowRight' || e.key === 'ArrowLeft') {
      const group = target.closest(
        '.bidbuttons, .dialog-actions, .actions, .box-head .row, .results-download-grid, .live-search-matches, tr'
      );
      if (!group) return;
      const controls = getVisibleControls(group, 'button, input[type="checkbox"]');
      const idx = controls.indexOf(target);
      if (idx === -1 || controls.length < 2) return;
      e.preventDefault();
      const next =
        e.key === 'ArrowRight'
          ? controls[(idx + 1) % controls.length]
          : controls[(idx - 1 + controls.length) % controls.length];
      next.focus();
      return;
    }

    if (e.key === 'ArrowDown' || e.key === 'ArrowUp') {
      const row = target.closest('tbody tr');
      const tbody = row?.parentElement;
      if (!row || !tbody) return;
      const rows = Array.from(tbody.querySelectorAll('tr'));
      const rowIdx = rows.indexOf(row);
      const currentRowControls = getVisibleControls(row, 'button, input[type="checkbox"]');
      const colControlIdx = Math.max(0, currentRowControls.indexOf(target));
      const nextRowIdx = rowIdx + (e.key === 'ArrowDown' ? 1 : -1);
      if (nextRowIdx < 0 || nextRowIdx >= rows.length) return;
      const nextControls = getVisibleControls(rows[nextRowIdx], 'button, input[type="checkbox"]');
      if (!nextControls.length) return;
      e.preventDefault();
      nextControls[Math.min(colControlIdx, nextControls.length - 1)].focus();
    }
  });
}

async function renderSavedLoginSessions() {
  const wrap = document.getElementById('loginSavedSessions');
  if (!wrap) return;
  try {
    const res = await fetch('/api/auth/status', { credentials: 'same-origin' }).then((r) =>
      r.json()
    );
    const roles = Array.isArray(res.availableRoles) ? res.availableRoles : [];
    if (!roles.length) {
      wrap.hidden = true;
      wrap.innerHTML = '';
      return;
    }
    wrap.innerHTML = roles
      .map(
        (item) =>
          `<button type="button" class="secondary sm" data-resume-role="${esc(item.role)}">Continue as ${esc(item.role.toUpperCase())} (${esc(item.username)})</button>`
      )
      .join('');
    wrap.hidden = false;
  } catch {
    wrap.hidden = true;
  }
}

document.getElementById('loginSavedSessions')?.addEventListener('click', async (e) => {
  const btn = e.target.closest('button[data-resume-role]');
  if (!btn) return;
  const role = btn.dataset.resumeRole;
  setTabRole(role);
  const authRes = await fetch(`/api/auth/status?role=${encodeURIComponent(role)}`, {
    credentials: 'same-origin',
    headers: { 'X-Auction-Role': role },
  }).then((r) => r.json());
  if (authRes.authenticated) {
    authStatus = { authenticated: true, user: authRes.user };
    spectatorMode =
      authRes.user?.role !== 'admin' ||
      new URLSearchParams(window.location.search).get('view') === 'spectator';
    await loadInitialSessionData();
  }
});

// Boot
async function init() {
  initBackgroundLights();
  initKeyboardArrowNavigation();
  try {
    const viewParam = new URLSearchParams(window.location.search).get('view');
    const desiredRole =
      getTabRole() || (viewParam === 'spectator' ? 'spectator' : '');
    const statusUrl = desiredRole
      ? `/api/auth/status?role=${encodeURIComponent(desiredRole)}`
      : '/api/auth/status';
    const authRes = await fetch(statusUrl, {
      credentials: 'same-origin',
      headers: desiredRole ? { 'X-Auction-Role': desiredRole } : {},
    }).then((r) => r.json());

    if (authRes.authenticated && authRes.user) {
      setTabRole(authRes.user.role);
      if (authRes.user.role !== 'admin' || viewParam === 'spectator') {
        spectatorMode = true;
      }
      authStatus = {
        authenticated: true,
        user: authRes.user,
      };
    } else {
      authStatus = { authenticated: false, user: null };
      await renderSavedLoginSessions();
    }
    await loadInitialSessionData();
  } catch {
    authStatus = { authenticated: false, user: null };
    applyAuthUI();
  }
}

init();
