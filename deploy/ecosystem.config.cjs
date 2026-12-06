// PM2 process file. The path goes through the `current` symlink, so a reload after
// deploy.sh switches the symlink starts the new release.
//
// The API runs as ONE process (fork mode): it schedules cron jobs (reminders,
// WhatsApp OTP cleanup), and running it in cluster mode would run every job twice.
module.exports = {
  apps: [
    {
      name: 'sanad-api',
      cwd: '/opt/sanad/current',
      script: 'dist/main.js',
      node_args: '--disable-proto=throw',
      exec_mode: 'fork',
      instances: 1,
      env: { NODE_ENV: 'production' },
      max_memory_restart: '700M',
      kill_timeout: 10000,
      time: true,
    },
  ],
};
