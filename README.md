# PPL Season 2 | Full-Stack Player Auction Control Room

A real-time, full-stack player auction application built with **Node.js**, **Express**, **WebSockets (`ws`)**, and **SQLite (`node:sqlite`)**.

## Features

- **Role-Based Accounts (Admin & Audience Spectator):**
  - **Admin (`admin` / `Ppl002venu`)**: Full Control Room access (player registration with extended profiles, franchise setup, live bidding, sold/unsold actions, CSV export, and audience spectator account management).
  - **Spectator (`spectator` / `spectator123`)**: Read-only live audience view showing only the active player on stage (with live `SOLD` stamp animation below the player card) and sold-out team rosters, with zero editing/bidding actions. Admins can also create additional spectator accounts under the **Accounts** tab.
- **Real-Time Multi-Device Sync (WebSockets):** Every bid, sale, player registration, and team update broadcasts instantaneously to all signed-in devices.
- **Persistent SQLite Database:** Atomic transactional state (`teams`, `players`, `auction_state`, `bid_history`, `users`) stored in `data/auction.db` with WAL mode.
- **Live Bidding Controls:** Base-price opening bid, configurable increments (`₹100`–`₹1,000`), **Undo last bid**, **Reset bid**, **Sold / Unsold**, live bid history feed, and purse-overdraft protection.
- **Player Profiles & Full CRUD:** Captures player name, father name, age, role, batting style, bowling style, base price (`−`/`+` steppers), and validated photo uploads (`JPEG`/`PNG`/`WebP` stored in `data/uploads/`).

## Quick Start

```bash
npm install
npm start
```

Open `http://localhost:3000` in your browser and sign in:
- **Admin:** `admin` / `Ppl002venu`
- **Spectator (Audience):** `spectator` / `spectator123` (or create extra spectator logins in the **Accounts** tab)

## Environment Variables

| Variable | Default | Description |
| --- | --- | --- |
| `PORT` | `3000` | HTTP & WebSocket server port |
| `ADMIN_USERNAME` | `admin` | Default seeded admin username |
| `ADMIN_PASSWORD` | `Ppl002venu` | Default seeded admin password |
| `SPECTATOR_USERNAME` | `spectator` | Default seeded spectator username |
| `SPECTATOR_PASSWORD` | `spectator123` | Default seeded spectator password |
| `SESSION_SECRET` | random per boot | HMAC secret for session cookies |
| `DB_PATH` | `./data/auction.db` | SQLite database file path |
| `UPLOADS_DIR` | `./data/uploads` | Uploaded player photos directory |

## Running Tests

```bash
npm test
```
