module.exports = {
  apps: [
    {
      name: 'ppl-auction',
      script: 'server.js',
      instances: 1, // Single instance required for SQLite WAL + in-memory WebSocket state
      exec_mode: 'fork',
      autorestart: true,
      watch: false,
      max_memory_restart: '512M',
      kill_timeout: 5000,
      env: {
        NODE_ENV: 'production',
        HOST: '127.0.0.1',
        PORT: 3000,
      },
    },
  ],
};
