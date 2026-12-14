/**
 * EasyPicker2 服务端 PM2 配置（宝塔 / Kite / 裸机）
 *
 * 用法：
 *   PM2_NAME=ep-prod pm2 start ecosystem.config.cjs
 *   PM2_NAME=ep-prod pm2 startOrReload ecosystem.config.cjs --update-env
 *
 * 可选环境变量：
 *   PM2_NAME              进程名，默认 ep-server
 *   SERVER_PORT           监听端口，默认 3000（生产固定）；可用环境变量覆盖
 *   EP_MAX_MEMORY_RESTART 内存超限重启阈值，默认 1G
 *   EP_RESTART_DELAY      崩溃重启间隔 ms，默认 3000
 *   EP_MAX_RESTARTS       短时间内最大重启次数，默认 10
 */
const path = require('node:path')

const appName = process.env.PM2_NAME || 'ep-server'
const env = {
  NODE_ENV: 'production',
  SERVER_PORT: process.env.SERVER_PORT || '3000',
}

module.exports = {
  apps: [
    {
      name: appName,
      script: path.join(__dirname, 'dist/index.js'),
      cwd: __dirname,
      exec_mode: 'fork',
      instances: 1,
      autorestart: true,
      watch: false,
      restart_delay: Number(process.env.EP_RESTART_DELAY) || 3000,
      max_restarts: Number(process.env.EP_MAX_RESTARTS) || 10,
      min_uptime: '10s',
      max_memory_restart: process.env.EP_MAX_MEMORY_RESTART || '1G',
      env,
      // 日志交给 PM2 默认 ~/.pm2/logs，也可用 pm2 logs <name>
      merge_logs: true,
      time: true,
    },
  ],
}
