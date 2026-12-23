module.exports = {
  apps: [
    {
      name: "bardi-recorder",
      script: "supervisor.js",
      cwd: __dirname,
      instances: 1,
      exec_mode: "fork",
      autorestart: true,
      restart_delay: 5000,
      kill_timeout: 180000,
      max_memory_restart: "1500M",
      time: true,
      out_file: "logs/pm2-out.log",
      error_file: "logs/pm2-error.log",
      merge_logs: true,
    },
  ],
};
