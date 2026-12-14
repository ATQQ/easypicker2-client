/**
 * 手动触发 Mongo log 归档/清理（需在 apps/server 目录、已 build 或可用 dist）
 *
 * 默认：先导出到 data/log-archive/*.jsonl.gz，再从 Mongo 删除。
 *
 * 用法：
 *   node scripts/archive-mongo-logs.mjs
 *   node scripts/archive-mongo-logs.mjs --dry-run
 *   LOG_ARCHIVE_DIR=/www/backup/ep-log-archive node scripts/archive-mongo-logs.mjs
 *   LOG_ARCHIVE_EXPORT=0 node scripts/archive-mongo-logs.mjs   # 不推荐：直接删
 *   LOG_RETAIN_REQUEST_DAYS=60 node scripts/archive-mongo-logs.mjs
 */
import { createRequire } from 'node:module'
import path from 'node:path'
import { fileURLToPath } from 'node:url'

const require = createRequire(import.meta.url)
const root = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..')

// 加载 .env（与 ecosystem 同逻辑的极简版）
for (const name of ['.env', '.env.local']) {
  try {
    const fs = require('node:fs')
    const file = path.join(root, name)
    if (!fs.existsSync(file))
      continue
    for (const raw of fs.readFileSync(file, 'utf8').split('\n')) {
      const line = raw.trim()
      if (!line || line.startsWith('#'))
        continue
      const eq = line.indexOf('=')
      if (eq <= 0)
        continue
      const key = line.slice(0, eq).trim()
      let value = line.slice(eq + 1).trim()
      if ((value.startsWith('"') && value.endsWith('"')) || (value.startsWith('\'') && value.endsWith('\'')))
        value = value.slice(1, -1)
      if (process.env[key] === undefined)
        process.env[key] = value
    }
  }
  catch {}
}

const dryRun = process.argv.includes('--dry-run')

async function main() {
  // tsup 产出 CJS bundle
  const distEntry = path.join(root, 'dist/jobs/logArchive.js')
  let mod
  try {
    mod = require(distEntry)
  }
  catch {
    console.error('找不到 dist/jobs/logArchive.js，请先在 apps/server 执行 pnpm build')
    process.exit(1)
  }

  const { archiveOldLogs, getLogArchiveStatus } = mod
  console.log('[status]', getLogArchiveStatus())
  const results = await archiveOldLogs({ dryRun })
  console.log('[done]', JSON.stringify(results, null, 2))
  process.exit(0)
}

main().catch((err) => {
  console.error(err)
  process.exit(1)
})
