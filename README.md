# PPL Season 2 — Live Cricket Player Auction Control Room

Full-stack real-time Player Auction application built with **Node.js ESM (`v24+` / `v26`)**, **Express 5**, **embedded `node:sqlite` (WAL mode)**, **WebSocket (`ws`)**, and **SheetJS (`xlsx@0.20.3`)**.

## Features

- **Admin Control Room** & **Read-only Spectator View** with isolated same-browser role sessions (`X-Auction-Role` / role-scoped `HttpOnly` cookies) and instant token + WebSocket revocation on user deletion or password reset.
- **Live Bidding Stage**: search players by ID (`PPL001`), name, father name, role, or style; base price open, configurable bid increments, **Undo last bid**, **Reset bid**, **✓ SOLD**, **Undo Sold** (with purse refund confirmation), **✕ UNSOLD**, keyboard arrow + Enter navigation, and auction sound effects.
- **Bulk Roster & Photo Import**: multi-sheet `.xlsx` / `.xls` / `.csv` import with merged header/banner handling, per-row Google Drive photo warning reports, and **Upload Photos (.zip)** matcher (`PPL001.jpg` or exact player name).
- **Bulk Player Operations**: search, pagination, select-all, **Re-queue selected**, **Re-queue all unsold**, **Delete selected**.
- **Exports & Backups**: filterable multi-sheet `.xlsx` Summary + squad export, formula-injection-safe `.csv` export, printable results view, scheduled automatic SQLite snapshots, and one-click Admin **Download DB Backup**.

---

## Local Development Setup

```bash
nvm use        # Pins Node 26 (.nvmrc); requires Node >= 24
npm install
npm start      # Runs on http://localhost:3000
```

Development credentials (used only outside `NODE_ENV=production` unless overridden via `.env`):
- **Admin:** `admin` / `Ppl002venu`
- **Spectator:** `spectator` / `spectator123`

For production deployment steps (Docker Compose, Nginx HTTPS, systemd, PM2, Render/Railway, and backup/restore), see **[DEPLOYMENT.md](./DEPLOYMENT.md)**.

---

## Environment Variables

| Variable | Default (Dev) | Production Requirement | Description |
|----------|---------------|------------------------|-------------|
| `NODE_ENV` | `development` | `production` | Enables strict startup validation |
| `PORT` | `3000` | `3000` (optional) | HTTP & WebSocket server port |
| `HOST` | `0.0.0.0` | `0.0.0.0` | Network bind interface |
| `DATA_DIR` | `./data` | `/app/data` | Root directory for SQLite DB, uploads, and backups |
| `DB_PATH` | `<DATA_DIR>/auction.db` | Optional override | SQLite database file path |
| `UPLOADS_DIR` | `<DATA_DIR>/uploads` | Optional override | Uploaded player photos directory |
| `BACKUPS_DIR` | `<DATA_DIR>/backups` | Optional override | Scheduled SQLite snapshot directory |
| `BACKUP_INTERVAL_MS` | `1800000` (30m) | Optional (`0` disables) | Periodic automatic backup interval |
| `SESSION_SECRET` | Random ephemeral | **Required (>= 32 chars)** | HMAC-SHA256 cookie signing secret |
| `ADMIN_USERNAME` | `admin` | Optional | Initial seeded admin username |
| `ADMIN_PASSWORD` | `Ppl002venu` | **Required (>= 8 chars)** | Initial seeded admin password |
| `SPECTATOR_USERNAME` | `spectator` | Optional | Initial seeded spectator username |
| `SPECTATOR_PASSWORD` | `spectator123` | **Required (>= 6 chars)** | Initial seeded spectator password |
| `ALLOWED_ORIGINS` | `""` | Recommended | Comma-separated public origins for CSRF/WS checks |
| `TRUST_PROXY` | `false` | `1` behind proxy | Express proxy trust setting for HTTPS cookies/IPs |
| `LOG_LEVEL` | `info` | `info` / `warn` | Pino structured JSON log verbosity |

---

## Scripts & Verification

```bash
npm run lint           # ESLint across source, frontend, and tests
npm test               # Unit, API, correctness, concurrency, and security suite
npm run test:coverage  # Enforces >= 80% line coverage across src/ and server.js
npm run test:e2e       # Playwright real-browser desktop (1920x1080) & mobile tests
npm run test:load      # 200 concurrent WebSocket spectators + burst HTTP bid benchmark
npm run audit          # Dependency vulnerability check (0 high/critical issues)
```

---

## Admin Guide

1. **Pre-event Roster & Franchise Setup:**
   - Open **Franchises** tab -> create teams and verify starting purses.
   - Open **Players** tab -> **Upload Excel** (use template if needed). If any Google Drive links fail due to private permissions, inspect the per-row warnings report or click **Upload Photos (.zip)** with files named `PPL001.jpg`, `PPL002.png`, or player names.
2. **Running Live Bidding:**
   - Select the next player from **Search player** (press `ArrowDown` + `Enter`) or dropdown.
   - Click **Bid Base Price** for an opening bid at base, or **Place bid + increment** to advance by the chosen increment.
   - Use **Undo last bid** or **Reset bid** to fix bid mistakes before finalizing.
   - Click **✓ SOLD** to award the player to the active (or directly selected) franchise, **Undo Sold** if you need to reverse an accidental sale, or **✕ UNSOLD** to skip.
3. **Accelerated Round & Exports:**
   - Filter or select Unsold players in **Players** and use **Re-queue selected** or **Re-queue all unsold**.
   - In **Results**, use the `⋮` menu to export **All Data**, **Sold**, **Unsold**, or **Pending** Excel workbooks, CSV, or print reports.
4. **Stream Viewers & Accounts:**
   - Open **Stream Viewers** tab to copy the Spectator link (`/?view=spectator`), create viewer or co-admin accounts, reset passwords, remove viewers (immediately closes their WebSockets), or change your own password.

---

## Live Auction Day Checklist

- [ ] Verify `/api/health` returns `{"ok":true}` over HTTPS cleanly.
- [ ] Confirm `.env` uses strong unique `SESSION_SECRET`, `ADMIN_PASSWORD`, and `SPECTATOR_PASSWORD` (no dev defaults).
- [ ] Download/test a pre-auction backup via **⚙ Settings -> Download DB Backup** before opening doors.
- [ ] Test **Spectator View** link (`/?view=spectator`) on the projector laptop (`1920x1080`) and one phone on venue Wi-Fi.
- [ ] Confirm all franchise purses and player base prices in **Players** / **Franchises** tabs.
- [ ] Keep **⚙ Settings -> Sound: ON/OFF** set appropriately if connected to venue PA audio.
- [ ] Export final **All Data (.xlsx)** + **Download DB Backup** immediately after the last hammer falls.
