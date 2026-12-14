import type { LogType } from '@/db/model/log'
import { createWriteStream, existsSync, mkdirSync } from 'node:fs'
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

function shouldExport() {
  return String(process.env.LOG_ARCHIVE_EXPORT || '') === '1'
}

function getArchiveDir() {
  return process.env.LOG_ARCHIVE_DIR || join(process.cwd(), 'data', 'log-archive')
}

function getBatchSize() {
  return readIntEnv('LOG_ARCHIVE_BATCH_SIZE', 2000)
}

function sleep(ms: number) {
  return new Promise<void>(resolve => setTimeout(resolve, ms))
}

/**
 * 按类型分批归档/删除过期 log。
 * - 默认只删除（减轻 Mongo 全量备份体积）
 * - LOG_ARCHIVE_EXPORT=1 时先写入 gzip jsonl 再删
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

  try {
    for (const type of types) {
      const cutoff = getCutoff(type, retain)
      const cutoffOid = new ObjectId(timeToObjId(cutoff))
      let deleted = 0
      let exported = 0
      let exportFile: string | undefined

      let gzip: ReturnType<typeof createGzip> | null = null
      let fileStream: ReturnType<typeof createWriteStream> | null = null
      let exportDone: Promise<void> | null = null

      if (exportEnabled && !dryRun) {
        const dir = getArchiveDir()
        mkdirSync(dir, { recursive: true })
        const stamp = cutoff.toISOString().slice(0, 10)
        exportFile = join(dir, `${type}-before-${stamp}-${Date.now()}.jsonl.gz`)
        fileStream = createWriteStream(exportFile)
        gzip = createGzip()
        exportDone = pipeline(gzip, fileStream)
      }

      try {
        while (true) {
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

          if (gzip) {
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

          if (dryRun) {
            deleted += batch.length
            // dry-run 最多扫 5 批，避免全表拖太久
            if (deleted >= batchSize * 5)
              break
            continue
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

          // 让出事件循环，降低对线上查询的冲击
          await sleep(50)
        }
      }
      finally {
        if (gzip) {
          gzip.end()
          await exportDone?.catch((err) => {
            console.warn('[log-archive] export pipeline failed:', err?.message || err)
          })
        }
      }

      // dry-run 未真正导出时不保留空文件路径
      if (dryRun)
        exportFile = undefined

      results.push({
        type,
        cutoff: cutoff.toISOString(),
        deleted,
        exported,
        exportFile,
      })
      console.log(
        `[log-archive] ${type} cutoff=${cutoff.toISOString()} deleted=${deleted}${
          exportFile ? ` export=${exportFile}` : ''
        }${dryRun ? ' (dry-run)' : ''}`,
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
  const initialDelayMs = readIntEnv('LOG_ARCHIVE_INITIAL_DELAY_MINUTES', 15) * 60 * 1000

  const tick = () => {
    void archiveOldLogs().catch((err) => {
      console.warn('[log-archive] run failed:', err?.message || err)
    })
  }

  console.log(
    `[log-archive] scheduler on: first run in ${initialDelayMs / 60000}min, every ${intervalMs / 3600000}h`,
  )
  setTimeout(tick, initialDelayMs)
  timer = setInterval(tick, intervalMs)
  // 不阻止进程退出
  timer.unref?.()
}

/** 仅用于测试或脚本：检查归档目录是否可写 */
export function ensureArchiveDir() {
  const dir = getArchiveDir()
  if (!existsSync(dir))
    mkdirSync(dir, { recursive: true })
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
