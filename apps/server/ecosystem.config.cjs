/**
 * EasyPicker2 服务端 PM2 配置（宝塔 / Kite / 裸机）
 *
 * 用法：
 *   PM2_NAME=ep-prod pm2 start ecosystem.config.cjs
 *   PM2_NAME=ep-prod pm2 startOrReload ecosystem.config.cjs --update-env
 *
 * 会读取同目录 .env / .env.local，避免 --update-env 只带 SERVER_PORT 时冲掉 Mongo/MySQL 等配置。
 */
const fs = require('node:fs')
const path = require('node:path')

function loadEnvFile(fileName) {
  const filePath = path.join(__dirname, fileName)
  if (!fs.existsSync(filePath))
    return
  const content = fs.readFileSync(filePath, 'utf8')
  for (const rawLine of content.split('\n')) {
    const line = rawLine.trim()
    if (!line || line.startsWith('#'))
      continue
    const eq = line.indexOf('=')
    if (eq <= 0)
      continue
    const key = line.slice(0, eq).trim()
    let value = line.slice(eq + 1).trim()
    if (
      (value.startsWith('"') && value.endsWith('"'))
      || (value.startsWith('\'') && value.endsWith('\''))
    ) {
      value = value.slice(1, -1)
    }
    // 已有环境变量（如 postDeploy 注入的 SERVER_PORT）优先，不覆盖
    if (process.env[key] === undefined)
      process.env[key] = value
  }
}

loadEnvFile('.env')
loadEnvFile('.env.local')

const appName = process.env.PM2_NAME || 'ep-server'

/** 写入 PM2 进程 env，防止 startOrReload --update-env 丢库配置 */
const passThroughKeys = [
  'SERVER_PORT',
  'SERVER_HOST',
  'MYSQL_DB_HOST',
  'MYSQL_DB_PORT',
  'MYSQL_DB_NAME',
  'MYSQL_DB_USER',
  'MYSQL_DB_PWD',
  'MONGO_DB_HOST',
  'MONGO_DB_PORT',
  'MONGO_DB_NAME',
  'MONGO_DB_USER',
  'MONGO_DB_PWD',
  'MONGO_DB_NEED_AUTH',
  'REDIS_DB_HOST',
  'REDIS_DB_PORT',
  'REDIS_DB_PASSWORD',
  'REDIS_DB_NEED_AUTH',
  'KV_STORE',
  'KV_STORE_DIR',
  'QINIU_ACCESS_KEY',
  'QINIU_SECRET_KEY',
  'QINIU_BUCKET_NAME',
  'QINIU_BUCKET_DOMAIN',
  'QINIU_BUCKET_ZONE',
  'TOKEN_PREFIX',
  'LOG_ARCHIVE_ENABLED',
  'LOG_ARCHIVE_EXPORT',
  'LOG_ARCHIVE_DIR',
  'LOG_ARCHIVE_BATCH_SIZE',
  'LOG_ARCHIVE_INTERVAL_HOURS',
  'LOG_ARCHIVE_INITIAL_DELAY_MINUTES',
  'LOG_RETAIN_REQUEST_DAYS',
  'LOG_RETAIN_PV_DAYS',
  'LOG_RETAIN_BEHAVIOR_DAYS',
  'LOG_RETAIN_ERROR_DAYS',
]

const env = {
  NODE_ENV: 'production',
  SERVER_PORT: process.env.SERVER_PORT || '3000',
}
for (const key of passThroughKeys) {
  if (process.env[key] !== undefined && process.env[key] !== '')
    env[key] = process.env[key]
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
      merge_logs: true,
      time: true,
    },
  ],
}
