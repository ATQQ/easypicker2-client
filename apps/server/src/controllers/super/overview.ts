import type {
  FWRequest,
} from 'flash-wolves'
import type { FilterQuery } from 'mongodb'
import type {
  Log,
  LogBehaviorData,
  LogErrorData,
  LogRequestData,
  LogType,
  PvData,
} from '@/db/model/log'
import {
  Delete,
  Get,
  Post,
  ReqBody,
  ReqParams,
  ReqQuery,
  RouterController,
} from 'flash-wolves'
import { ObjectId } from 'mongodb'
import { addAction, findAction, updateAction } from '@/db/actionDb'
import { getFileOverviewCount, getOssOverviewCount } from '@/db/fileDb'
import {
  addBehavior,
  findLog,
  findLogCount,
  findLogCountWithTimeRange,
  findLogDistinctCount,
  findLogReserve,
  findLogWithPageOffset,
  findMonitorMetricLogs,
  findRequestBusinessStatusLogs,
  findRequestBusinessStatusMetricLogs,
  findRequestMetricLogs,
  findRequestStatusLogs,
  findRequestStatusMetricLogs,
  timeToObjId,
} from '@/db/logDb'
import { ActionType } from '@/db/model/action'
import { USER_POWER } from '@/db/model/user'
import { getUserOverviewCount } from '@/db/userDb'
import SuperService from '@/service/super'
import { batchDeleteFiles, getFileKeys } from '@/utils/qiniuUtil'
import { isLocalStorageMode } from '@/utils/storageMode'
import { escapeRegexForMongo, formatSize } from '@/utils/stringUtil'
import LocalUserDB from '@/utils/user-local-db'

const power = {
  userPower: USER_POWER.SUPER,
  needLogin: true,
}

const tempTxtFileReg = /\d+-\d+.txt$/
@RouterController('super/overview')
export default class OverviewController {
  private cacheLogs: Log[] = []

  private filterLog(logs: Log[]) {
    return logs.map((log) => {
      const { type, data, id } = log
      const date = new ObjectId(id).getTimestamp()
      if (type === 'request') {
        const d = data as LogRequestData

        return {
          id,
          date,
          type,
          ip: d.ip,
          msg: `${d.method} ${d.url} ${`${d.duration || 0}ms`}`,
        }
      }
      if (type === 'behavior') {
        const d = data as LogBehaviorData

        return {
          id,
          date,
          type,
          msg:
            (d?.info?.msg || '未知')
            // 特殊展示提交的文件大小
            + ((d.info?.data?.size && ` ${formatSize(d.info?.data?.size)}`)
              || ''),
          ip: d?.req?.ip || '未知',
        }
      }

      if (type === 'pv') {
        const d = data as PvData

        return {
          id,
          date,
          type,
          ip: d.ip,
          msg: `${d.path}`,
        }
      }
      const d = data as LogErrorData

      // 默认是错误
      return {
        id,
        date,
        type,
        ip: d?.req?.ip || '未知',
        msg: d?.msg || '未知',
      }
    })
  }

  private isExpiredCompressSource(putTime: number) {
    const { downloadCompressExpired } = LocalUserDB.getSiteConfig()
    return Date.now() - putTime > 1000 * 60 * (downloadCompressExpired || 60)
  }

  private getPercentile(sorted: number[], percentile: number) {
    if (sorted.length === 0) {
      return 0
    }
    const idx = Math.min(
      sorted.length - 1,
      Math.max(0, Math.ceil(sorted.length * percentile) - 1),
    )
    return sorted[idx]
  }

  private getMetricBucketMs(start: Date, end: Date) {
    const range = end.getTime() - start.getTime()
    if (range <= 1000 * 60 * 60 * 12) {
      return 1000 * 60 * 30
    }
    if (range <= 1000 * 60 * 60 * 24 * 2) {
      return 1000 * 60 * 60
    }
    if (range <= 1000 * 60 * 60 * 24 * 14) {
      return 1000 * 60 * 60 * 6
    }
    return 1000 * 60 * 60 * 24
  }

  private getRequestMetricsSeries(
    logs: Awaited<ReturnType<typeof findRequestMetricLogs>>,
    start: Date,
    end: Date,
  ) {
    const bucketMs = this.getMetricBucketMs(start, end)
    const buckets = new Map<number, number[]>()
    const first = Math.floor(start.getTime() / bucketMs) * bucketMs
    const last = Math.floor(end.getTime() / bucketMs) * bucketMs

    for (let time = first; time <= last; time += bucketMs) {
      buckets.set(time, [])
    }

    for (const log of logs) {
      const time = Math.floor(log.date.getTime() / bucketMs) * bucketMs
      buckets.get(time)?.push(log.duration)
    }

    return {
      bucketMs,
      series: [...buckets.entries()].map(([time, durations]) => {
        const sorted = durations.sort((a, b) => a - b)
        const sum = sorted.reduce((acc, cur) => acc + cur, 0)
        return {
          time,
          count: sorted.length,
          tp9999: this.getPercentile(sorted, 0.9999),
          tp999: this.getPercentile(sorted, 0.999),
          tp99: this.getPercentile(sorted, 0.99),
          tp95: this.getPercentile(sorted, 0.95),
          avg: sorted.length ? Math.round(sum / sorted.length) : 0,
        }
      }),
    }
  }

  private getRequestMetricsGroups(
    logs: Awaited<ReturnType<typeof findRequestMetricLogs>>,
    start: Date,
    end: Date,
  ) {
    const groups = new Map<string, Awaited<ReturnType<typeof findRequestMetricLogs>>>()
    for (const log of logs) {
      const key = `${log.method} ${log.path}`
      const group = groups.get(key) || []
      group.push(log)
      groups.set(key, group)
    }

    return [...groups.entries()]
      .sort((a, b) => b[1].length - a[1].length)
      .slice(0, 12)
      .map(([key, list]) => {
        const [method, ...path] = key.split(' ')
        return {
          key,
          label: key,
          method,
          path: path.join(' '),
          total: list.length,
          series: this.getRequestMetricsSeries(list, start, end).series,
        }
      })
  }

  private getRequestPathOptions(logs: Awaited<ReturnType<typeof findRequestMetricLogs>>) {
    const map = new Map<string, {
      path: string
      count: number
    }>()
    for (const log of logs) {
      const key = log.path
      const item = map.get(key) || {
        path: log.path,
        count: 0,
      }
      item.count += 1
      map.set(key, item)
    }
    return [...map.entries()]
      .sort((a, b) => b[1].count - a[1].count)
      .map(([key, item]) => ({
        label: `${key} (${item.count})`,
        value: item.path,
        method: '',
        count: item.count,
      }))
  }

  private getRequestStatusMetrics(logs: Awaited<ReturnType<typeof findRequestStatusMetricLogs>>) {
    const statusMap = new Map<number, {
      code: number
      count: number
    }>()
    for (const log of logs) {
      const code = Number(log.statusCode || 0)
      const item = statusMap.get(code) || {
        code,
        count: 0,
      }
      item.count += 1
      statusMap.set(code, item)
    }
    const total = logs.length
    const non200Total = logs.filter((log) => {
      const code = Number(log.statusCode || 0)
      return code > 0 && code !== 200
    }).length

    return {
      total,
      non200Total,
      codes: [...statusMap.values()]
        .sort((a, b) => {
          if (a.code === 200)
            return -1
          if (b.code === 200)
            return 1
          return b.count - a.count || a.code - b.code
        })
        .map(item => ({
          ...item,
          label: item.code ? String(item.code) : '未知',
          percent: total ? Number(((item.count / total) * 100).toFixed(2)) : 0,
        })),
    }
  }

  private getRequestBusinessStatusMetrics(
    logs: Awaited<ReturnType<typeof findRequestBusinessStatusMetricLogs>>,
  ) {
    const statusMap = new Map<string, {
      code: string
      count: number
    }>()
    for (const log of logs) {
      if (log.businessCode === undefined) {
        continue
      }
      const code = String(log.businessCode)
      const item = statusMap.get(code) || {
        code,
        count: 0,
      }
      item.count += 1
      statusMap.set(code, item)
    }
    const total = [...statusMap.values()].reduce((sum, item) => sum + item.count, 0)
    const nonZeroTotal = [...statusMap.values()]
      .filter(item => item.code !== '0')
      .reduce((sum, item) => sum + item.count, 0)

    return {
      total,
      nonZeroTotal,
      codes: [...statusMap.values()]
        .sort((a, b) => {
          if (a.code === '0')
            return -1
          if (b.code === '0')
            return 1
          return b.count - a.count || a.code.localeCompare(b.code, 'zh-Hans-CN', { numeric: true })
        })
        .map(item => ({
          ...item,
          label: item.code,
          percent: total ? Number(((item.count / total) * 100).toFixed(2)) : 0,
        })),
    }
  }

  private getCountMetricSeries(
    logs: Awaited<ReturnType<typeof findMonitorMetricLogs>>,
    start: Date,
    end: Date,
    type: 'error' | 'pv',
  ) {
    const bucketMs = this.getMetricBucketMs(start, end)
    const buckets = new Map<number, Awaited<ReturnType<typeof findMonitorMetricLogs>>>()
    const first = Math.floor(start.getTime() / bucketMs) * bucketMs
    const last = Math.floor(end.getTime() / bucketMs) * bucketMs

    for (let time = first; time <= last; time += bucketMs) {
      buckets.set(time, [])
    }

    for (const log of logs) {
      if (log.type !== type) {
        continue
      }
      const time = Math.floor(log.date.getTime() / bucketMs) * bucketMs
      buckets.get(time)?.push(log)
    }

    return {
      bucketMs,
      series: [...buckets.entries()].map(([time, list]) => ({
        time,
        count: list.length,
        uv: new Set(list.map(item => item.ip).filter(Boolean)).size,
      })),
    }
  }

  private getTopMonitorItems(
    logs: Awaited<ReturnType<typeof findMonitorMetricLogs>>,
    type: 'error' | 'pv',
  ) {
    const map = new Map<string, {
      path: string
      msg: string
      count: number
    }>()

    for (const log of logs) {
      if (log.type !== type) {
        continue
      }
      const key = type === 'error'
        ? `${log.path}__${log.msg || '未知错误'}`
        : log.path
      const item = map.get(key) || {
        path: log.path,
        msg: log.msg || '',
        count: 0,
      }
      item.count += 1
      map.set(key, item)
    }

    return [...map.values()]
      .sort((a, b) => b.count - a.count)
      .slice(0, 10)
  }

  /**
   * 查询某条日志的详细信息
   * TODO:针对不同类型过滤
   */
  @Get('log/:id', power)
  async getLogDetail(@ReqParams('id') id: string) {
    const [log] = await findLog({ id })
    delete log.data.userId
    return log.data
  }

  /** 实际汇总（慢：Mongo 日志/PV/UV + 归档 list）；由缓存层调用 */
  private async computeDataOverview() {
    const now = new Date()
    const nowDate = new Date(
      `${now.getFullYear()}-${now.getMonth() + 1}-${now.getDate()} GMT+8`,
    )
    const ossStorage = isLocalStorageMode() ? 'local' : 'qiniu'
    const [
      userCount,
      fileCount,
      logCount,
      logRecent,
      pvCount,
      todayPvCount,
      uv,
      todayUv,
      ossCount,
      compressData,
      tempTxtFilesData,
    ] = await Promise.all([
      getUserOverviewCount(nowDate),
      getFileOverviewCount(nowDate),
      findLogCount({}),
      findLogCountWithTimeRange({}, nowDate),
      findLogCount({ type: 'pv' }),
      findLogCountWithTimeRange({ type: 'pv' }, nowDate),
      findLogDistinctCount('data.ip', { type: 'pv' }),
      findLogDistinctCount('data.ip', { type: 'pv' }, nowDate),
      getOssOverviewCount(ossStorage),
      // 归档 list 失败时不影响记录/OSS 等库表指标，且失败结果不会写入缓存
      isLocalStorageMode()
        ? Promise.resolve([])
        : SuperService.getCachedFileKeys('easypicker2/temp_package').catch(() => []),
      isLocalStorageMode()
        ? Promise.resolve([])
        : SuperService.getCachedFileKeys('1')
            .then(v => v.filter(item => tempTxtFileReg.test(item.key)))
            .catch(() => []),
    ])
    const tempFiles = compressData.concat(tempTxtFilesData)
    const expiredFiles = tempFiles.filter(item =>
      this.isExpiredCompressSource(item.putTime / 10000),
    )

    return {
      user: {
        sum: userCount.sum,
        recent: userCount.recent,
      },
      file: {
        server: {
          sum: fileCount.sum,
          recent: fileCount.recent,
          size: formatSize(fileCount.size),
        },
        oss: {
          sum: ossCount.sum,
          size: formatSize(ossCount.size),
        },
      },
      log: {
        sum: logCount,
        recent: logRecent,
      },
      pv: {
        today: {
          sum: todayPvCount,
          uv: todayUv,
        },
        all: {
          sum: pvCount,
          uv,
        },
      },
      compress: {
        all: {
          sum: tempFiles.length,
          size: formatSize(tempFiles.reduce((sum, item) => sum + item.fsize, 0)),
        },
        expired: {
          sum: expiredFiles.length,
          size: formatSize(expiredFiles.reduce((sum, item) => sum + item.fsize, 0)),
        },
      },
    }
  }

  @Get('count', power)
  async getDataOverview() {
    // 命中缓存秒回；软过期后台单飞刷新；未命中时并发请求共享同一次计算
    return SuperService.getOverviewCountCached(() => this.computeDataOverview())
  }

  @Post('request-metrics', power)
  async getRequestMetrics(
    @ReqBody('startTime') startTime?: number,
    @ReqBody('endTime') endTime?: number,
    @ReqBody('method') method = '',
    @ReqBody('path') path = '',
  ) {
    const end = endTime ? new Date(endTime) : new Date()
    const start = startTime
      ? new Date(startTime)
      : new Date(end.getTime() - 1000 * 60 * 60 * 12)
    const pathOptionLogsPromise = path
      ? findRequestMetricLogs(start, end, {
          method: method || undefined,
        })
      : undefined
    const logs = await findRequestMetricLogs(start, end, {
      method: method || undefined,
      path: path ? path.trim() : undefined,
      minDuration: path ? 0 : undefined,
    })
    const { bucketMs, series } = this.getRequestMetricsSeries(logs, start, end)
    const endpointGroups = this.getRequestMetricsGroups(logs, start, end)
    const groups = [
      {
        key: 'all',
        label: '全部接口',
        method: '',
        path: '',
        total: logs.length,
        series,
      },
      ...(path ? [] : endpointGroups),
    ]
    const pathOptionLogs = pathOptionLogsPromise
      ? await pathOptionLogsPromise
      : logs
    return {
      startTime: start.getTime(),
      endTime: end.getTime(),
      bucketMs,
      total: logs.length,
      series,
      groups,
      paths: this.getRequestPathOptions(pathOptionLogs),
    }
  }

  @Post('monitor-metrics', power)
  async getMonitorMetrics(
    @ReqBody('startTime') startTime?: number,
    @ReqBody('endTime') endTime?: number,
  ) {
    const end = endTime ? new Date(endTime) : new Date()
    const start = startTime
      ? new Date(startTime)
      : new Date(end.getTime() - 1000 * 60 * 60 * 12)
    const logs = await findMonitorMetricLogs(start, end)
    const pvLogs = logs.filter(log => log.type === 'pv')
    const errorLogs = logs.filter(log => log.type === 'error')
    const pvMetric = this.getCountMetricSeries(logs, start, end, 'pv')
    const errorMetric = this.getCountMetricSeries(logs, start, end, 'error')

    return {
      startTime: start.getTime(),
      endTime: end.getTime(),
      bucketMs: pvMetric.bucketMs,
      pv: {
        total: pvLogs.length,
        uv: new Set(pvLogs.map(log => log.ip).filter(Boolean)).size,
        series: pvMetric.series,
        top: this.getTopMonitorItems(logs, 'pv'),
      },
      error: {
        total: errorLogs.length,
        affectedIp: new Set(errorLogs.map(log => log.ip).filter(Boolean)).size,
        series: errorMetric.series,
        top: this.getTopMonitorItems(logs, 'error'),
      },
    }
  }

  @Post('request-status-metrics', power)
  async getRequestStatusSummary(
    @ReqBody('startTime') startTime?: number,
    @ReqBody('endTime') endTime?: number,
    @ReqBody('method') method = '',
    @ReqBody('path') path = '',
  ) {
    const end = endTime ? new Date(endTime) : new Date()
    const start = startTime
      ? new Date(startTime)
      : new Date(end.getTime() - 1000 * 60 * 60 * 12)
    const logs = await findRequestStatusMetricLogs(start, end, {
      method: method || undefined,
      path: path ? path.trim() : undefined,
    })
    return {
      startTime: start.getTime(),
      endTime: end.getTime(),
      ...this.getRequestStatusMetrics(logs),
    }
  }

  @Post('request-status-logs', power)
  async getRequestStatusLogs(
    @ReqBody('startTime') startTime?: number,
    @ReqBody('endTime') endTime?: number,
    @ReqBody('method') method = '',
    @ReqBody('path') path = '',
    @ReqBody('statusCode') statusCode?: number,
    @ReqBody('non200Only') non200Only = true,
    @ReqBody('pageSize') pageSize = 10,
    @ReqBody('pageIndex') pageIndex = 1,
  ) {
    const end = endTime ? new Date(endTime) : new Date()
    const start = startTime
      ? new Date(startTime)
      : new Date(end.getTime() - 1000 * 60 * 60 * 12)
    const normalizedStatusCode = statusCode === undefined || statusCode === null
      ? Number.NaN
      : Number(statusCode)
    return findRequestStatusLogs(start, end, {
      method: method || undefined,
      path: path ? path.trim() : undefined,
      statusCode: Number.isFinite(normalizedStatusCode) ? normalizedStatusCode : undefined,
      non200Only,
      pageSize,
      pageIndex,
    })
  }

  @Post('request-business-status-metrics', power)
  async getRequestBusinessStatusSummary(
    @ReqBody('startTime') startTime?: number,
    @ReqBody('endTime') endTime?: number,
    @ReqBody('method') method = '',
    @ReqBody('path') path = '',
  ) {
    const end = endTime ? new Date(endTime) : new Date()
    const start = startTime
      ? new Date(startTime)
      : new Date(end.getTime() - 1000 * 60 * 60 * 12)
    const logs = await findRequestBusinessStatusMetricLogs(start, end, {
      method: method || undefined,
      path: path ? path.trim() : undefined,
    })
    return {
      startTime: start.getTime(),
      endTime: end.getTime(),
      ...this.getRequestBusinessStatusMetrics(logs),
    }
  }

  @Post('request-business-status-logs', power)
  async getRequestBusinessStatusLogs(
    @ReqBody('startTime') startTime?: number,
    @ReqBody('endTime') endTime?: number,
    @ReqBody('method') method = '',
    @ReqBody('path') path = '',
    @ReqBody('businessCode') businessCode?: string | number,
    @ReqBody('nonZeroOnly') nonZeroOnly = true,
    @ReqBody('pageSize') pageSize = 10,
    @ReqBody('pageIndex') pageIndex = 1,
  ) {
    const end = endTime ? new Date(endTime) : new Date()
    const start = startTime
      ? new Date(startTime)
      : new Date(end.getTime() - 1000 * 60 * 60 * 12)
    return findRequestBusinessStatusLogs(start, end, {
      method: method || undefined,
      path: path ? path.trim() : undefined,
      businessCode: businessCode === '' || businessCode === undefined || businessCode === null
        ? undefined
        : businessCode,
      nonZeroOnly,
      pageSize,
      pageIndex,
    })
  }

  @Delete('compress', power)
  async clearExpiredCompress(req: FWRequest) {
    if (isLocalStorageMode()) {
      addBehavior(req, {
        module: 'super',
        msg: '本机存储模式跳过七牛云归档清理',
      })
      return
    }
    // 清理过期压缩文件（完整翻页列举 + 可 await 的批量删除）
    const compressData = await getFileKeys('easypicker2/temp_package')
    const expired = compressData
      .filter(item => this.isExpiredCompressSource(item.putTime / 10000))
      .map(v => v.key)
    if (expired.length)
      await batchDeleteFiles(expired, req)

    // 清理txt临时文件
    const txtFiles = (await getFileKeys('1')).filter(v =>
      tempTxtFileReg.test(v.key),
    )
    const expiredTxt = txtFiles
      .filter(item => this.isExpiredCompressSource(item.putTime / 10000))
      .map(v => v.key)
    if (expiredTxt.length)
      await batchDeleteFiles(expiredTxt, req)
    await SuperService.expireDefaultOssListCaches()
    addBehavior(req, {
      module: 'super',
      msg: `清理无用文件 ${expired.length + expiredTxt.length}个`,
      data: {
        keys: expired.concat(expiredTxt),
      },
    })
  }

  /**
   * 一次性全查
   */
  @Get('log', power)
  async getAllLog() {
    let logs = []
    if (this.cacheLogs) {
      logs = this.cacheLogs
      findLogReserve({}).then((data) => {
        this.cacheLogs = data
      })
    }
    else {
      logs = await findLogReserve({})
      this.cacheLogs = logs
    }
    const result = this.filterLog(logs)

    return {
      logs: result,
    }
  }

  /**
   * 分页查询
   */
  @Post('log', power)
  async getPartLog(
    @ReqBody('type') type: LogType,
    @ReqBody('pageSize') size = 6,
    @ReqBody('pageIndex') index = 1,
    /** 关键词：仅匹配文案/路径/method/url 等，不匹配 IP */
    @ReqBody('search') search = '',
    /** 单独按 IP 筛选（与 search 可同时使用） */
    @ReqBody('ipSearch') ipSearch = '',
    /** 起始时间(ms)，限制扫描范围避免全表扫描 */
    @ReqBody('startTime') startTime?: number,
    /** 结束时间(ms) */
    @ReqBody('endTime') endTime?: number,
  ) {
    const term = typeof search === 'string' ? search.trim() : ''
    const ipTerm = typeof ipSearch === 'string' ? ipSearch.trim() : ''
    const hasKeyword = Boolean(term || ipTerm)

    const clauses: FilterQuery<Log>[] = []

    if (term) {
      const rx = escapeRegexForMongo(term)
      const match = { $regex: rx, $options: 'i' as const }
      switch (type) {
        case 'behavior':
          clauses.push({ 'data.info.msg': match })
          break
        case 'request':
          clauses.push({
            $or: [
              { 'data.method': match },
              { 'data.url': match },
            ],
          })
          break
        case 'pv':
          clauses.push({ 'data.path': match })
          break
        case 'error':
          clauses.push({ 'data.msg': match })
          break
        default:
          break
      }
    }

    if (ipTerm) {
      const rx = escapeRegexForMongo(ipTerm)
      const ipMatch = { $regex: rx, $options: 'i' as const }
      switch (type) {
        case 'behavior':
          clauses.push({ 'data.req.ip': ipMatch })
          break
        case 'request':
          clauses.push({ 'data.ip': ipMatch })
          break
        case 'pv':
          clauses.push({ 'data.ip': ipMatch })
          break
        case 'error':
          clauses.push({ 'data.req.ip': ipMatch })
          break
        default:
          break
      }
    }

    // 时间范围：关键词/IP 搜索时强制限定范围避免全表扫描；
    // 未传时，搜索默认最近 7 天，非搜索默认最近 30 天
    const now = Date.now()
    const defaultRangeMs = hasKeyword
      ? 1000 * 60 * 60 * 24 * 7
      : 1000 * 60 * 60 * 24 * 30
    const endMs = Number.isFinite(endTime) && endTime ? Number(endTime) : now
    const startMs = Number.isFinite(startTime) && startTime
      ? Number(startTime)
      : endMs - defaultRangeMs

    if (endMs > startMs) {
      clauses.push({
        _id: {
          $gt: new ObjectId(timeToObjId(new Date(startMs))),
          $lt: new ObjectId(timeToObjId(new Date(endMs))),
        },
      })
    }

    const query: FilterQuery<Log>
      = clauses.length > 0
        ? { $and: [{ type }, ...clauses] }
        : { type }

    // 防止慢查询拖垮连接池：搜索分支强制 maxTimeMS，避免连接超时
    const queryMaxTimeMS = hasKeyword ? 8000 : 15000

    const logCount = await findLogCount(query, queryMaxTimeMS)
    const logs = await findLogWithPageOffset(
      (index - 1) * size,
      size,
      query,
      queryMaxTimeMS,
    )
    return {
      logs: this.filterLog(logs),
      sum: logCount,
      startTime: startMs,
      endTime: endMs,
    }
  }

  @Post('route/disabled', power)
  async changeDisabledRoute(
    @ReqBody('route') route: string,
    @ReqBody('status') status: boolean,
  ) {
    const actions = await findAction({
      type: ActionType.DisabledRoute,
    })
    const action = actions.find(v => v.data.route === route)
    if (!action) {
      await addAction({
        type: ActionType.DisabledRoute,
        data: {
          route,
          status,
        },
      })
      return
    }
    await updateAction(
      {
        id: action.id,
      },
      {
        $set: {
          data: {
            route,
            status,
          },
        },
      },
    )
  }

  @Get('route/disabled')
  async checkDisabledRoute(@ReqQuery('route') route: string) {
    const actions = await findAction<{
      route: string
      status: boolean
    }>({
      type: ActionType.DisabledRoute,
    })
    const action = actions.find(v => v.data.route === route)
    return {
      status: action?.data?.status || false,
    }
  }
}
