# Production Deployment Guide — PPL Season 2 Auction Control Room

This guide covers step-by-step production deployment on an Ubuntu VPS (Docker Compose, systemd, or PM2 behind Nginx with HTTPS + WebSockets), plus quick deployment on Render / Railway, and database backup & restore procedures.

> **Important Architecture Note:** This app uses embedded `node:sqlite` (WAL mode) and in-memory WebSocket broadcast rooms. Always run **exactly 1 instance** per persistent storage volume.

---

## 1. Prerequisites & Secrets

Generate strong secrets before deploying:

```bash
openssl rand -hex 32   # Use as SESSION_SECRET (min 32 chars)
```

In `NODE_ENV=production`, the server **refuses to start** unless:
- `SESSION_SECRET` is set and at least 32 characters long
- `ADMIN_PASSWORD` is set (`>= 8` characters, not default)
- `SPECTATOR_PASSWORD` is set (`>= 6` characters, not default)

Copy `.env.example` to `.env` and populate every value cleanly:

```bash
cp .env.example .env
chmod 600 .env
```

---

## 2. Option A — Ubuntu VPS with Docker Compose (Recommended)

### Step 1: Install Docker Engine & Compose plugin
```bash
sudo apt-get update
sudo apt-get install -y ca-certificates curl nginx certbot python3-certbot-nginx ufw
curl -fsSL https://get.docker.com | sudo sh
sudo usermod -aG docker "$USER"
```

### Step 2: Clone and Configure
```bash
sudo mkdir -p /opt/ppl-auction
sudo chown "$USER":"$USER" /opt/ppl-auction
git clone <YOUR_REPO_URL> /opt/ppl-auction
cd /opt/ppl-auction
cp .env.example .env
# Edit .env with strong passwords, SESSION_SECRET, TRUST_PROXY=1, and ALLOWED_ORIGINS=https://auction.yourdomain.com
nano .env
```

### Step 3: Build & Start Container
```bash
docker compose build
docker compose up -d
docker compose ps
curl -fsS http://127.0.0.1:3000/api/health
```

Expected health JSON:
```json
{"ok":true,"uptimeSeconds":5,"schemaVersion":3,"clients":0,"spectators":0}
```

### Step 4: Configure Nginx HTTPS + WebSocket Upgrade + Firewall
```bash
sudo cp deploy/nginx.conf /etc/nginx/sites-available/ppl-auction.conf
sudo sed -i 's/auction.example.com/auction.yourdomain.com/g' /etc/nginx/sites-available/ppl-auction.conf
sudo ln -sf /etc/nginx/sites-available/ppl-auction.conf /etc/nginx/sites-enabled/ppl-auction.conf
sudo rm -f /etc/nginx/sites-enabled/default

# First obtain Let's Encrypt cert cleanly (temporarily use HTTP verification if DNS just pointed):
sudo certbot --nginx -d auction.yourdomain.com

sudo nginx -t
sudo systemctl reload nginx

sudo ufw allow OpenSSH
sudo ufw allow 'Nginx Full'
sudo ufw enable
```

---

## 3. Option B — Ubuntu VPS Direct Node.js 24 (`systemd` or `PM2`)

### Step 1: Install Node.js 24+
```bash
curl -fsSL https://deb.nodesource.com/setup_24.x | sudo -E bash -
sudo apt-get install -y nodejs
node -v   # Confirm v24+ (or v26)
```

### Step 2: Install Dependencies & Prepare Data Dir
```bash
cd /opt/ppl-auction
npm ci --omit=dev
mkdir -p /opt/ppl-auction/data/uploads /opt/ppl-auction/data/backups
```

### Step 3a: Run with `systemd`
```bash
sudo chown -R www-data:www-data /opt/ppl-auction/data
sudo cp deploy/ppl-auction.service /etc/systemd/system/ppl-auction.service
sudo systemctl daemon-reload
sudo systemctl enable --now ppl-auction
sudo systemctl status ppl-auction
```

### Step 3b: Or Run with PM2
```bash
sudo npm install -g pm2
pm2 start ecosystem.config.cjs
pm2 save
pm2 startup
```

---

## 4. Option C — Render or Railway

### Render (`Web Service` using Docker)
1. Push repository to GitHub/GitLab.
2. Create a **New Web Service** -> select **Docker** (`Dockerfile`).
3. Set **Instances = 1** and attach a **Persistent Disk** mounted at `/app/data`.
4. Configure Environment Variables:
   - `NODE_ENV=production`
   - `TRUST_PROXY=1`
   - `DATA_DIR=/app/data`
   - `ALLOWED_ORIGINS=https://<your-service>.onrender.com`
   - `SESSION_SECRET`, `ADMIN_PASSWORD`, `SPECTATOR_PASSWORD`
5. Set Health Check Path to `/api/health`.

### Railway
1. Connect repo (uses `Dockerfile` cleanly).
2. Add a persistent **Volume** mounted at `/app/data`.
3. Add env vars (`NODE_ENV=production`, `TRUST_PROXY=1`, `DATA_DIR=/app/data`, `ALLOWED_ORIGINS=https://<your-app>.up.railway.app`, `SESSION_SECRET`, `ADMIN_PASSWORD`, `SPECTATOR_PASSWORD`).
4. Ensure scaling stays at **1 replica**.

---

## 5. Option D — Azure App Service (Linux, Managed HTTPS & WebSockets)

Because Azure App Service mounts `/home` over Azure Files (SMB), set `SQLITE_JOURNAL_MODE=DELETE` so SQLite runs reliably without WAL shared-memory locking issues across restarts and deploys.

```bash
az group create -n ppl-auction-rg -l centralindia
az appservice plan create -n ppl-auction-plan -g ppl-auction-rg --sku B1 --is-linux
az webapp create -n ppl-season2-auction -g ppl-auction-rg -p ppl-auction-plan --runtime "NODE:24-lts"
az webapp config set -n ppl-season2-auction -g ppl-auction-rg --web-sockets-enabled true --always-on true --startup-file "node server.js"
az webapp config appsettings set -n ppl-season2-auction -g ppl-auction-rg --settings \
  NODE_ENV=production \
  TRUST_PROXY=1 \
  DATA_DIR=/home/data \
  SQLITE_JOURNAL_MODE=DELETE \
  ALLOWED_ORIGINS="https://ppl-season2-auction.azurewebsites.net" \
  SCM_DO_BUILD_DURING_DEPLOYMENT=true \
  SESSION_SECRET="<32+ char secret>" \
  ADMIN_PASSWORD="<strong admin password>" \
  SPECTATOR_PASSWORD="<strong spectator password>"
```

Deploy directly from a clean zip archive or GitHub:
```bash
git archive --format=zip -o /tmp/ppl-deploy.zip HEAD
az webapp deploy -n ppl-season2-auction -g ppl-auction-rg --src-path /tmp/ppl-deploy.zip --type zip
```

---

## 5. Database Backups & Restore Procedure

### Automatic & Manual Backups
- Automatic online snapshots run every `BACKUP_INTERVAL_MS` (default: 30 minutes) via SQLite `VACUUM INTO` into `$DATA_DIR/backups/` (keeping the newest 10 snapshots).
- Admins can also download an immediate consistent `.db` snapshot anytime via **⚙ Settings -> Download DB Backup** (`GET /api/admin/backup`).

### Restore Procedure
1. Stop the running server cleanly so no writes occur during restore:
   ```bash
   # Docker Compose:
   docker compose stop ppl-auction
   # OR systemd:
   sudo systemctl stop ppl-auction
   ```
2. Back up the current database & remove old `-wal`/`-shm` sidecar files:
   ```bash
   cp data/auction.db data/auction.db.before-restore
   rm -f data/auction.db-wal data/auction.db-shm
   ```
3. Copy the snapshot into place (adjust path for Docker volume if using named volume):
   ```bash
   cp data/backups/auction-YYYY-MM-DDTHH-MM-SS-SSSZ.db data/auction.db
   ```
4. Start the server and verify `/api/health`:
   ```bash
   docker compose start ppl-auction
   curl -fsS http://127.0.0.1:3000/api/health
   ```
