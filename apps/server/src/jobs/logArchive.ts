import type { LogType } from '@/db/model/log'
import { createWriteStream, existsSync, mkdirSync, writeFileSync } from 'node:fs'
import { join } from 'node:path'
import { pipeline } from 'node:stream/promises'
import { createGzip } from 'node:zlib'
import { ObjectId } from 'mongodb'
import { timeToObjId } from '@/db/logDb'
import { mongoDbQuery, refreshMongoDb } from '@/lib/dbConnect/mongodb'
import LocalUserDB from '@/utils/user-local-db'

export interface LogRetainDays {
  request: number
  pv: number
  behavior: number
  error: number
}

export interface LogArchiveResult {
  type: LogType
  cutoff: string
  deleted: number
  exported: number
  exportFile?: string
}

const DEFAULT_RETAIN: LogRetainDays = {
  // 请求日志量最大、对计费无用
  request: 90,
  pv: 180,
  // 覆盖费用统计窗口；还会与 moneyStartDay 取更晚的保留起点
  behavior: 400,
  error: 365,
}

let running = false
let timer: NodeJS.Timeout | null = null

function readIntEnv(key: string, fallback: number) {
  const raw = process.env[key]
  if (raw === undefined || raw === '')
    return fallback
  const n = Number(raw)
  return Number.isFinite(n) && n > 0 ? Math.floor(n) : fallback
}

export function getLogRetainDays(): LogRetainDays {
  return {
    request: readIntEnv('LOG_RETAIN_REQUEST_DAYS', DEFAULT_RETAIN.request),
    pv: readIntEnv('LOG_RETAIN_PV_DAYS', DEFAULT_RETAIN.pv),
    behavior: readIntEnv('LOG_RETAIN_BEHAVIOR_DAYS', DEFAULT_RETAIN.behavior),
    error: readIntEnv('LOG_RETAIN_ERROR_DAYS', DEFAULT_RETAIN.error),
  }
}

function daysAgo(days: number) {
  return new Date(Date.now() - days * 86400000)
}

function getBehaviorCutoff(retainDays: number) {
  const byRetain = daysAgo(retainDays)
  const moneyStart = LocalUserDB.getSiteConfig()?.moneyStartDay
  const moneyStartDate = moneyStart ? new Date(moneyStart) : null
  if (!moneyStartDate || Number.isNaN(+moneyStartDate))
    return byRetain
  // 保留起点取较晚者：既满足保留天数，又不早于计费开始日（计费前 behavior 可删）
  return +moneyStartDate > +byRetain ? moneyStartDate : byRetain
}

function getCutoff(type: LogType, retain: LogRetainDays) {
  if (type === 'behavior')
    return getBehaviorCutoff(retain.behavior)
  if (type === 'pv')
    return daysAgo(retain.pv)
  if (type === 'error')
    return daysAgo(retain.error)
  return daysAgo(retain.request)
}

/** 默认先导出再删；仅 LOG_ARCHIVE_EXPORT=0 时跳过导出（不推荐） */
function shouldExport() {
  return String(process.env.LOG_ARCHIVE_EXPORT ?? '1') !== '0'
}

/**
 * 归档目录（可用 LOG_ARCHIVE_DIR 覆盖）：
 * 1. 若存在宝塔备份盘 `/www/backup/database/mongodb`，用
 *    `/www/backup/database/mongodb/ep-log-archive`（避免发版覆盖站点目录）
 * 2. 否则用 `<cwd>/data/log-archive`
 */
export function getArchiveDir() {
  if (process.env.LOG_ARCHIVE_DIR)
    return process.env.LOG_ARCHIVE_DIR
  const baotaMongoBackup = '/www/backup/database/mongodb'
  if (existsSync(baotaMongoBackup))
    return join(baotaMongoBackup, 'ep-log-archive')
  return join(process.cwd(), 'data', 'log-archive')
}

function getBatchSize() {
  return readIntEnv('LOG_ARCHIVE_BATCH_SIZE', 2000)
}

function sleep(ms: number) {
  return new Promise<void>(resolve => setTimeout(resolve, ms))
}

function ensureArchiveReadme(dir: string) {
  const readme = join(dir, 'README.txt')
  if (existsSync(readme))
    return
  writeFileSync(
    readme,
    [
      'EasyPicker Mongo log 归档目录',
      '',
      '文件格式：{type}-before-{cutoffDate}-{timestamp}.jsonl.gz',
      '每行一条 JSON：{_id,type,id,data}',
      '',
      '恢复示例（先解压再按需导入）：',
      '  gunzip -c request-before-2026-09-15-xxx.jsonl.gz | head',
      '  # 需要整库回到归档前可用宝塔 Mongo 备份；',
      '  # 单条/批量回灌可用自定义脚本读 jsonl 后 insertMany 到 ep-prod.log',
      '',
      '注意：此目录不会随 Mongo 全量备份自动带走，请自行纳入磁盘备份策略。',
      '',
    ].join('\n'),
    'utf8',
  )
}

/**
 * 按类型分批归档过期 log：默认先写入 gzip jsonl，成功后再从 Mongo 删除。
 * 导出失败则该批不删，避免用户无感知丢数据。
 */
export async function archiveOldLogs(options?: {
  types?: LogType[]
  dryRun?: boolean
}): Promise<LogArchiveResult[]> {
  if (running) {
    console.warn('[log-archive] already running, skip')
    return []
  }
  running = true
  try {
    await LocalUserDB.initUserConfig()
    refreshMongoDb()
  }
  catch (err: any) {
    console.warn('[log-archive] config init soft-fail:', err?.message || err)
  }
  const retain = getLogRetainDays()
  const types = options?.types || (['request', 'pv', 'behavior', 'error'] as LogType[])
  const dryRun = options?.dryRun === true
  const exportEnabled = shouldExport()
  const batchSize = getBatchSize()
  const results: LogArchiveResult[] = []
  const archiveDir = getArchiveDir()

  if (exportEnabled && !dryRun) {
    mkdirSync(archiveDir, { recursive: true })
    ensureArchiveReadme(archiveDir)
  }

  try {
    for (const type of types) {
      const cutoff = getCutoff(type, retain)
      const cutoffOid = new ObjectId(timeToObjId(cutoff))
      let deleted = 0
      let exported = 0
      let exportFile: string | undefined
      let aborted = false

      let gzip: ReturnType<typeof createGzip> | null = null
      let exportDone: Promise<void> | null = null

      if (exportEnabled && !dryRun) {
        const stamp = cutoff.toISOString().slice(0, 10)
        exportFile = join(archiveDir, `${type}-before-${stamp}-${Date.now()}.jsonl.gz`)
        const fileStream = createWriteStream(exportFile)
        gzip = createGzip()
        exportDone = pipeline(gzip, fileStream)
      }
      else if (!exportEnabled && !dryRun) {
        console.warn(
          `[log-archive] ${type}: LOG_ARCHIVE_EXPORT=0，将直接删除且不落盘（不推荐）`,
        )
      }

      try {
        while (!aborted) {
          const batch = await mongoDbQuery<Array<{ _id: ObjectId, type?: string, id?: string, data?: any }>>((db, resolve, reject) => {
            db.collection('log')
              .find({ type, _id: { $lt: cutoffOid } })
              .project({ _id: 1, type: 1, id: 1, data: 1 })
              .sort({ _id: 1 })
              .limit(batchSize)
              .toArray()
              .then(rows => resolve(rows as any))
              .catch(reject)
          }).catch((err) => {
            console.warn('[log-archive] find batch failed:', err?.message || err)
            return []
          })

          if (!batch.length)
            break

          if (dryRun) {
            deleted += batch.length
            exported += batch.length
            if (deleted >= batchSize * 5)
              break
            continue
          }

          // 有导出时：先写盘，写失败则本批及后续都不删
          if (gzip) {
            try {
              for (const doc of batch) {
                const line = `${JSON.stringify({
                  _id: String(doc._id),
                  type: doc.type,
                  id: doc.id,
                  data: doc.data,
                })}\n`
                if (!gzip.write(line)) {
                  await new Promise<void>(r => gzip!.once('drain', () => r()))
                }
              }
              exported += batch.length
            }
            catch (err: any) {
              console.warn(
                `[log-archive] ${type} 导出失败，停止删除以免丢数据:`,
                err?.message || err,
              )
              aborted = true
              break
            }
          }

          const ids = batch.map(v => v._id)
          const removed = await mongoDbQuery<number>((db, resolve, reject) => {
            db.collection('log')
              .deleteMany({ _id: { $in: ids } })
              .then(r => resolve(r.deletedCount || 0))
              .catch(reject)
          }).catch((err) => {
            console.warn('[log-archive] delete batch failed:', err?.message || err)
            return 0
          })

          deleted += removed
          if (removed === 0)
            break

          await sleep(50)
        }
      }
      finally {
        if (gzip) {
          gzip.end()
          try {
            await exportDone
          }
          catch (err: any) {
            console.warn(
              `[log-archive] ${type} 归档文件收尾失败（已导出的批次若已删除，文件中仍应有对应行）:`,
              err?.message || err,
            )
          }
        }
      }

      if (dryRun)
        exportFile = undefined

      // 空归档文件无意义
      if (exportFile && exported === 0) {
        try {
          const { unlinkSync } = await import('node:fs')
          unlinkSync(exportFile)
        }
        catch {}
        exportFile = undefined
      }

      results.push({
        type,
        cutoff: cutoff.toISOString(),
        deleted,
        exported,
        exportFile,
      })
      console.log(
        `[log-archive] ${type} cutoff=${cutoff.toISOString()} exported=${exported} deleted=${deleted}${
          exportFile ? ` file=${exportFile}` : ''
        }${dryRun ? ' (dry-run)' : ''
        }${aborted ? ' (aborted-after-export-error)' : ''}`,
      )
    }
  }
  finally {
    running = false
  }

  return results
}

export function startLogArchiveScheduler() {
  if (String(process.env.LOG_ARCHIVE_ENABLED || '1') === '0') {
    console.log('[log-archive] disabled by LOG_ARCHIVE_ENABLED=0')
    return
  }
  if (timer)
    return

  const intervalMs = readIntEnv('LOG_ARCHIVE_INTERVAL_HOURS', 24) * 3600 * 1000
  // 默认推迟 60 分钟，避开发版后流量高峰与冷启动打满 Mongo
  const initialDelayMs = readIntEnv('LOG_ARCHIVE_INITIAL_DELAY_MINUTES', 60) * 60 * 1000
  const dir = getArchiveDir()

  const tick = () => {
    void archiveOldLogs().catch((err) => {
      console.warn('[log-archive] run failed:', err?.message || err)
    })
  }

  console.log(
    `[log-archive] scheduler on: export=${shouldExport() ? 'yes' : 'no'} dir=${dir}; `
    + `first run in ${initialDelayMs / 60000}min, every ${intervalMs / 3600000}h`,
  )
  setTimeout(tick, initialDelayMs)
  timer = setInterval(tick, intervalMs)
  timer.unref?.()
}

export function ensureArchiveDir() {
  const dir = getArchiveDir()
  if (!existsSync(dir))
    mkdirSync(dir, { recursive: true })
  ensureArchiveReadme(dir)
  return dir
}

export function getLogArchiveStatus() {
  return {
    enabled: String(process.env.LOG_ARCHIVE_ENABLED || '1') !== '0',
    export: shouldExport(),
    dir: getArchiveDir(),
    retain: getLogRetainDays(),
    running,
    scheduler: Boolean(timer),
  }
}
