import type { Context } from 'flash-wolves'
import type { FindOptionsWhere } from 'typeorm'
import type { Files, User } from '@/db/entity'
import type { DownloadActionData } from '@/db/model/action'
import type { File } from '@/db/model/file'
import type { Log } from '@/db/model/log'
import type { DownloadLogAnalyzeItem } from '@/types'
import fs from 'node:fs'
import path from 'node:path'
import { TextEncoder } from 'node:util'
import dayjs from 'dayjs'
import { Inject, InjectCtx, Provide } from 'flash-wolves'
import { ObjectID, ObjectId } from 'mongodb'
import { In } from 'typeorm'
import { qiniuConfig } from '@/config'
import { publicError } from '@/constants/errorMsg'
import { addDownloadAction, findAction, updateAction } from '@/db/actionDb'
import { CategoryRepository } from '@/db/categoryDb'
import { FileRepository } from '@/db/fileDb'
import { findLog, timeToObjId } from '@/db/logDb'
import { ActionType, DownloadStatus } from '@/db/model/action'
import { BOOLEAN } from '@/db/model/public'
import { USER_POWER } from '@/db/model/user'
import { PeopleRepository } from '@/db/peopleDb'
import { expiredRedisKey, getRedisVal, setRedisValue } from '@/db/redisDb'
import { TaskRepository } from '@/db/taskDb'
import { TaskInfoRepository } from '@/db/taskInfoDb'
import { UserRepository } from '@/db/userDb'
import { getLocalImageMimeType, localObjectAbsPath, signLocalFileAccess } from '@/utils/localFilePath'
import { sendMail } from '@/utils/mail'
import { batchFileStatus, createDownloadUrl, deleteObjByKey, judgeFileIsExist, makeZipWithKeys } from '@/utils/qiniuUtil'
import { isLocalStorageMode } from '@/utils/storageMode'
import { B2GB, formatPrice, formatSize, getUniqueKey, isSameInfo, normalizeFileName, percentageValue, shortLink } from '@/utils/stringUtil'
import { diffMonth } from '@/utils/time-utils'
import LocalUserDB from '@/utils/user-local-db'
import { calculateSize, getQiniuFileUrlExpiredTime } from '@/utils/userUtil'
import BehaviorService from './behaviorService'
import QiniuService from './qiniuService'
import TaskInfoService from './taskInfoService'
import TokenService from './tokenService'

interface FilePageOptions {
  pageIndex?: number
  pageSize?: number
  categoryKey?: string
  taskKey?: string
  keyword?: string
}

type StoredFileLocation
  = | { storage: 'local', relPath: string, size: number }
    | { storage: 'qiniu', key: string, size: number }

type TemplateStoredLocation
  = | { storage: 'local', relPath: string, size: number, mimeType: string }
    | { storage: 'qiniu', key: string, size: number, mimeType: string }

const DOWNLOAD_COUNT_REFRESH_INTERVAL_MS = 1000 * 60 * 10
const DOWNLOAD_COUNT_CACHE_SECONDS = 60 * 60 * 24 * 7
const USER_OVERVIEW_REFRESH_INTERVAL_MS = 1000 * 60 * 10
const USER_OVERVIEW_CACHE_SECONDS = 60 * 60 * 24 * 7
const USER_OVERVIEW_CACHE_VERSION_KEY = 'file:user-overview:version'
const FALLBACK_PREVIEW = 'https://img.cdn.sugarat.top/mdImg/MTY0OTkwMDMxNTY4NA==649900315684'

@Provide()
export default class FileService {
  private refreshingDownloadCountKeys = new Set<string>()

  private refreshingUserOverviewKeys = new Set<string>()

  /** 后台补全 overview 的并发上限，避免列表页对全站用户同时打 Mongo */
  private overviewRefreshRunning = 0

  private overviewRefreshWaiters: Array<() => void> = []

  private static readonly OVERVIEW_REFRESH_CONCURRENCY = 2

  /** 排队上限：超出直接丢弃本次后台刷新，避免积压拖垮事件循环 */
  private static readonly OVERVIEW_REFRESH_QUEUE_MAX = 32

  /** Mongo 连续失败后短暂熔断，避免 ECONNREFUSED 刷爆日志并拖垮进程 */
  private overviewRefreshCircuitOpenUntil = 0

  private static readonly OVERVIEW_REFRESH_CIRCUIT_MS = 60_000

  /** 七牛 batch 超时后，短时间内 overview 后台刷新改用库表用量，避免狂打 rs-*.qbox.me */
  private overviewPreferDbOssUntil = 0

  private static readonly OVERVIEW_PREFER_DB_OSS_MS = 60_000

  private userOverviewCacheVersion = 0

  private userOverviewExpireCounter = new Map<number, number>()

  @InjectCtx()
  private ctx: Context

  @Inject(FileRepository)
  private fileRepository: FileRepository

  @Inject(QiniuService)
  private qiniuService: QiniuService

  @Inject(BehaviorService)
  private behaviorService: BehaviorService

  @Inject(TaskRepository)
  private taskRepository: TaskRepository

  @Inject(UserRepository)
  private userRepository: UserRepository

  @Inject(TokenService)
  private tokenService: TokenService

  @Inject(TaskInfoService)
  private taskInfoService: TaskInfoService

  @Inject(TaskInfoRepository)
  private taskInfoRepository: TaskInfoRepository

  @Inject(PeopleRepository)
  private peopleRepository: PeopleRepository

  @Inject(CategoryRepository)
  private categoryRepository: CategoryRepository

  async selectFilesLimitCount(options: Partial<Files>, count: number) {
    return this.fileRepository.findWithLimitCount(options, count, {
      id: 'DESC',
    })
  }

  /** 批量拉取多任务的最近提交记录，避免 N+1 */
  async selectRecentLogsByTaskKeys(taskKeys: string[], perTaskLimit: number) {
    const rows = await this.fileRepository.findRecentFilesByTaskKeys(
      taskKeys,
      perTaskLimit,
    )
    const map = new Map<string, { name: string, date: Date }[]>()
    for (const row of rows) {
      const list = map.get(row.task_key) ?? []
      list.push({ name: row.name, date: row.date })
      map.set(row.task_key, list)
    }
    return map
  }

  getOssKey(file: File) {
    return `easypicker2/${file.task_key || file.taskKey}/${file.hash}/${
      file.name
    }`
  }

  private getFileStorage(file: Pick<Files, 'storage'>) {
    return file.storage === 'local' ? 'local' : 'qiniu'
  }

  private getLocalRelPath(file: Pick<Files, 'taskKey' | 'hash' | 'name' | 'categoryKey'>) {
    return file.categoryKey?.startsWith('easypicker')
      ? file.categoryKey
      : `easypicker2/${file.taskKey}/${file.hash}/${file.name}`
  }

  private getLocalLocation(file: Files): Extract<StoredFileLocation, { storage: 'local' }> | null {
    const relPath = this.getLocalRelPath(file)
    const abs = localObjectAbsPath(relPath)
    if (!fs.existsSync(abs)) {
      return null
    }
    return {
      storage: 'local',
      relPath,
      size: fs.statSync(abs).size,
    }
  }

  private async getQiniuLocation(file: Files, options: { allowInLocalMode?: boolean } = {}): Promise<StoredFileLocation | null> {
    if (isLocalStorageMode() && !options.allowInLocalMode) {
      return null
    }
    const key = this.getOssKey(file)
    if (file.categoryKey && await judgeFileIsExist(file.categoryKey, { allowInLocalMode: options.allowInLocalMode })) {
      return {
        storage: 'qiniu',
        key: file.categoryKey,
        size: +file.size || 0,
      }
    }
    if (await judgeFileIsExist(key, { allowInLocalMode: options.allowInLocalMode })) {
      return {
        storage: 'qiniu',
        key,
        size: +file.size || 0,
      }
    }
    return null
  }

  private async resolveStoredFile(file: Files, options: { allowQiniuInLocalMode?: boolean } = {}): Promise<StoredFileLocation | null> {
    if (isLocalStorageMode() && !options.allowQiniuInLocalMode) {
      return this.getLocalLocation(file)
    }
    const qiniuOptions = { allowInLocalMode: options.allowQiniuInLocalMode }
    const storage = this.getFileStorage(file)
    if (storage === 'local') {
      return this.getLocalLocation(file) || await this.getQiniuLocation(file, qiniuOptions)
    }
    return await this.getQiniuLocation(file, qiniuOptions) || this.getLocalLocation(file)
  }

  private getLocalTemplateLocation(relPath: string): Extract<TemplateStoredLocation, { storage: 'local' }> | null {
    const abs = localObjectAbsPath(relPath)
    if (!fs.existsSync(abs)) {
      return null
    }
    return {
      storage: 'local',
      relPath,
      size: fs.statSync(abs).size,
      mimeType: 'application/octet-stream',
    }
  }

  private async getQiniuTemplateLocation(
    key: string,
    options: { allowInLocalMode?: boolean } = {},
  ): Promise<Extract<TemplateStoredLocation, { storage: 'qiniu' }> | null> {
    const allowInLocalMode = options.allowInLocalMode === true
    if (!await judgeFileIsExist(key, { allowInLocalMode })) {
      return null
    }
    const [fileInfo] = await batchFileStatus([key], { allowInLocalMode })
    return {
      storage: 'qiniu',
      key,
      size: fileInfo?.data?.fsize || 0,
      mimeType: fileInfo?.data?.mimeType || 'application/octet-stream',
    }
  }

  private async resolveTemplateLocation(relPath: string): Promise<TemplateStoredLocation | null> {
    if (isLocalStorageMode()) {
      return this.getLocalTemplateLocation(relPath)
        || await this.getQiniuTemplateLocation(relPath, { allowInLocalMode: true })
    }
    return await this.getQiniuTemplateLocation(relPath)
      || this.getLocalTemplateLocation(relPath)
  }

  private async deleteStoredObject(file: Files) {
    if (isLocalStorageMode()) {
      const local = this.getLocalLocation(file)
      if (local?.storage === 'local') {
        fs.unlinkSync(localObjectAbsPath(local.relPath))
      }
      return
    }
    const storage = this.getFileStorage(file)
    if (storage === 'local') {
      const local = this.getLocalLocation(file)
      if (local?.storage === 'local') {
        fs.unlinkSync(localObjectAbsPath(local.relPath))
        return
      }
    }

    const qiniu = await this.getQiniuLocation(file)
    if (qiniu?.storage === 'qiniu') {
      deleteObjByKey(qiniu.key)
      return
    }

    const local = this.getLocalLocation(file)
    if (local?.storage === 'local') {
      fs.unlinkSync(localObjectAbsPath(local.relPath))
    }
  }

  private getDownloadCountCacheKey(userId: number, fileId: number) {
    return `file:download-count:${userId}:${fileId}`
  }

  private async getUserOverviewCacheVersion() {
    const value = await getRedisVal(USER_OVERVIEW_CACHE_VERSION_KEY)
    const version = Number(value || this.userOverviewCacheVersion || 0)
    this.userOverviewCacheVersion = Number.isFinite(version) ? version : 0
    return this.userOverviewCacheVersion
  }

  private getUserOverviewCacheKey(userId: number, version = this.userOverviewCacheVersion) {
    // schema 段：统计口径调整后递增（s2：活跃用量/月度统计排除 del=1 记录），用于让线上旧缓存立即失效
    return `file:user-overview:s2:v${version}:${userId}`
  }

  private async setDownloadCountCache(userId: number, fileId: number, count: number) {
    await setRedisValue(
      this.getDownloadCountCacheKey(userId, fileId),
      JSON.stringify({
        count,
        updatedAt: Date.now(),
      }),
      DOWNLOAD_COUNT_CACHE_SECONDS,
    )
  }

  private parseDownloadCountCache(value: string | null) {
    if (!value) {
      return {
        count: 0,
        needRefresh: true,
      }
    }

    try {
      const data = JSON.parse(value)
      const updatedAt = Number(data.updatedAt || 0)
      return {
        count: Number(data.count || 0),
        needRefresh: Date.now() - updatedAt > DOWNLOAD_COUNT_REFRESH_INTERVAL_MS,
      }
    }
    catch {
      const count = Number(value)
      return {
        count: Number.isFinite(count) ? count : 0,
        needRefresh: true,
      }
    }
  }

  async expireDownloadCountCache(userId: number | string, idList: number[] = []) {
    if (!userId || idList.length === 0) {
      return
    }
    await Promise.all(
      idList.map(id => expiredRedisKey(this.getDownloadCountCacheKey(Number(userId), id))),
    )
  }

  private async refreshDownloadCountCache(userId: number, idList: number[]) {
    const ids = [...new Set(idList)].filter(id => Number.isFinite(id))
    const refreshKeys = ids.map(id => this.getDownloadCountCacheKey(userId, id))
    const needRefreshIds = ids.filter((_, idx) => {
      const key = refreshKeys[idx]
      if (this.refreshingDownloadCountKeys.has(key)) {
        return false
      }
      this.refreshingDownloadCountKeys.add(key)
      return true
    })

    if (needRefreshIds.length === 0) {
      return
    }

    try {
      const counts = await this.downloadCountByUser(userId, needRefreshIds)
      await Promise.all(
        needRefreshIds.map((id, idx) => this.setDownloadCountCache(userId, id, counts[idx] || 0)),
      )
    }
    catch (error) {
      console.warn('刷新文件下载次数缓存失败', error)
    }
    finally {
      needRefreshIds.forEach((id) => {
        this.refreshingDownloadCountKeys.delete(this.getDownloadCountCacheKey(userId, id))
      })
    }
  }

  private async getCachedDownloadCount(userId: number, idList: number[]) {
    if (idList.length === 0) {
      return []
    }

    const cachedValues = await Promise.all(
      idList.map(id => getRedisVal(this.getDownloadCountCacheKey(userId, id))),
    )
    const refreshIds: number[] = []
    const counts = cachedValues.map((value, idx) => {
      const cache = this.parseDownloadCountCache(value)
      if (cache.needRefresh) {
        refreshIds.push(idList[idx])
      }
      return cache.count
    })

    // 下载次数允许短暂不实时，分页接口不等待 Mongo 日志统计。
    void this.refreshDownloadCountCache(userId, refreshIds)
    return counts
  }

  async expireUserOverviewCache(userId?: number | string) {
    if (!userId) {
      return
    }
    const numericId = Number(userId)
    // 单调递增的 expire 计数，refreshUserOverviewCache 写回前会校验，
    // 若在计算期间该用户的缓存已被 expire，则放弃写入避免覆盖更新的事实
    this.userOverviewExpireCounter.set(
      numericId,
      (this.userOverviewExpireCounter.get(numericId) || 0) + 1,
    )
    const version = await this.getUserOverviewCacheVersion()
    await expiredRedisKey(this.getUserOverviewCacheKey(numericId, version))
  }

  async expireAllUserOverviewCache() {
    this.userOverviewCacheVersion += 1
    this.refreshingUserOverviewKeys.clear()
    this.userOverviewExpireCounter.clear()
    await setRedisValue(
      USER_OVERVIEW_CACHE_VERSION_KEY,
      String(this.userOverviewCacheVersion),
    )
  }

  private async setUserOverviewCache(userId: number, data: any) {
    await setRedisValue(
      this.getUserOverviewCacheKey(userId),
      JSON.stringify({
        data,
        updatedAt: Date.now(),
      }),
      USER_OVERVIEW_CACHE_SECONDS,
    )
  }

  private parseUserOverviewCache(value: string | null) {
    if (!value) {
      return null
    }
    try {
      const parsed = JSON.parse(value)
      if (!parsed?.data) {
        return null
      }
      const updatedAt = Number(parsed.updatedAt || 0)
      return {
        data: parsed.data,
        needRefresh: Date.now() - updatedAt > USER_OVERVIEW_REFRESH_INTERVAL_MS,
      }
    }
    catch {
      return null
    }
  }

  private isMongoUnavailableError(error: unknown) {
    const name = error instanceof Error ? error.name : ''
    const msg = error instanceof Error ? error.message : String(error || '')
    return name === 'MongoServerSelectionError'
      || name === 'MongoNetworkError'
      || /ECONNREFUSED|MongoServerSelectionError|MongoNetworkError/i.test(msg)
  }

  private isQiniuUnavailableError(error: unknown) {
    const msg = error instanceof Error ? error.message : String(error || '')
    return /Response timeout|ETIMEDOUT|ESOCKETTIMEDOUT|ECONNRESET|ECONNREFUSED|qiniu|qbox\.me|batch stat failed/i.test(msg)
  }

  private async refreshUserOverviewCache(user: User, options?: Parameters<FileService['getUserOverview']>[1]) {
    const key = this.getUserOverviewCacheKey(user.id)
    if (this.refreshingUserOverviewKeys.has(key)) {
      return
    }
    if (Date.now() < this.overviewRefreshCircuitOpenUntil) {
      return
    }
    const pending = this.overviewRefreshRunning + this.overviewRefreshWaiters.length
    if (pending >= FileService.OVERVIEW_REFRESH_QUEUE_MAX) {
      return
    }
    this.refreshingUserOverviewKeys.add(key)
    await this.acquireOverviewRefreshSlot()
    if (Date.now() < this.overviewRefreshCircuitOpenUntil) {
      this.refreshingUserOverviewKeys.delete(key)
      this.releaseOverviewRefreshSlot()
      return
    }
    // 记录刷新启动时刻的 expire 计数与 version，避免与并发 expire 形成竞态导致旧值覆盖新失效
    const startedExpireCounter = this.userOverviewExpireCounter.get(user.id) || 0
    const startedVersion = this.userOverviewCacheVersion
    try {
      const overviewOptions = await this.buildOverviewRefreshOptions(user, options)
      const data = await this.getUserOverview(user, overviewOptions)
      const currentExpireCounter = this.userOverviewExpireCounter.get(user.id) || 0
      if (currentExpireCounter !== startedExpireCounter
        || this.userOverviewCacheVersion !== startedVersion) {
        // 计算期间有 mutation 触发了 expire / 全量失效，本次结果可能基于过时快照，丢弃
        return
      }
      await this.setUserOverviewCache(user.id, data)
    }
    catch (error) {
      if (this.isMongoUnavailableError(error)) {
        this.openOverviewRefreshCircuit(
          error instanceof Error ? error.message : error,
        )
      }
      else if (this.isQiniuUnavailableError(error)) {
        this.openOverviewPreferDbOss(
          error instanceof Error ? error.message : error,
        )
      }
      else {
        console.warn(
          '刷新用户资源概览缓存失败',
          error instanceof Error ? error.message : error,
        )
      }
    }
    finally {
      this.refreshingUserOverviewKeys.delete(key)
      this.releaseOverviewRefreshSlot()
    }
  }

  /** 后台刷新：七牛不可用时用库表用量，避免列表触发的补全狂打 batch */
  private async buildOverviewRefreshOptions(
    user: User,
    options?: Parameters<FileService['getUserOverview']>[1],
  ) {
    if (isLocalStorageMode() || options?.filesMap)
      return options

    const files = options?.files || await this.fileRepository.findMany({
      userId: user.id,
    })
    const preferDb = Date.now() < this.overviewPreferDbOssUntil
    if (preferDb) {
      return {
        ...options,
        files,
        filesMap: this.buildDbFilesMapForBilling(files),
      }
    }

    try {
      const filesMap = await this.loadOssFilesMapAndAlign(files)
      return {
        ...options,
        files,
        filesMap,
      }
    }
    catch (error) {
      if (!this.isQiniuUnavailableError(error))
        throw error
      this.openOverviewPreferDbOss(
        error instanceof Error ? error.message : error,
      )
      return {
        ...options,
        files,
        filesMap: this.buildDbFilesMapForBilling(files),
      }
    }
  }

  private openOverviewPreferDbOss(detail?: unknown) {
    const already = Date.now() < this.overviewPreferDbOssUntil
    this.overviewPreferDbOssUntil = Date.now() + FileService.OVERVIEW_PREFER_DB_OSS_MS
    if (!already) {
      console.warn(
        `七牛 batch 不可用，${FileService.OVERVIEW_PREFER_DB_OSS_MS / 1000}s 内 overview 刷新改用库表用量`,
        detail,
      )
    }
  }

  private openOverviewRefreshCircuit(detail?: unknown) {
    this.overviewRefreshCircuitOpenUntil = Date.now() + FileService.OVERVIEW_REFRESH_CIRCUIT_MS
    console.warn(
      `刷新用户资源概览缓存失败（Mongo 不可用，${FileService.OVERVIEW_REFRESH_CIRCUIT_MS / 1000}s 内不再重试）`,
      detail,
    )
    // 唤醒排队任务，让它们命中熔断后立刻退出，避免长时间挂起
    const pending = this.overviewRefreshWaiters.splice(0)
    for (const wake of pending)
      wake()
  }

  private acquireOverviewRefreshSlot() {
    if (this.overviewRefreshRunning < FileService.OVERVIEW_REFRESH_CONCURRENCY) {
      this.overviewRefreshRunning += 1
      return Promise.resolve()
    }
    return new Promise<void>((resolve) => {
      this.overviewRefreshWaiters.push(() => {
        this.overviewRefreshRunning += 1
        resolve()
      })
    })
  }

  private releaseOverviewRefreshSlot() {
    this.overviewRefreshRunning = Math.max(0, this.overviewRefreshRunning - 1)
    const next = this.overviewRefreshWaiters.shift()
    if (next)
      next()
  }

  async getCachedUserOverview(user: User, options?: Parameters<FileService['getUserOverview']>[1]) {
    await this.getUserOverviewCacheVersion()
    const cached = this.parseUserOverviewCache(
      await getRedisVal(this.getUserOverviewCacheKey(user.id)),
    )
    if (cached) {
      if (cached.needRefresh) {
        void this.refreshUserOverviewCache(user, options)
      }
      return cached.data
    }

    // miss 分支同样需要避免竞态：记录启动时刻 counter/version，写回前校验
    const startedExpireCounter = this.userOverviewExpireCounter.get(user.id) || 0
    const startedVersion = this.userOverviewCacheVersion
    const data = await this.getUserOverview(user, options)
    const currentExpireCounter = this.userOverviewExpireCounter.get(user.id) || 0
    if (currentExpireCounter === startedExpireCounter
      && this.userOverviewCacheVersion === startedVersion) {
      await this.setUserOverviewCache(user.id, data)
    }
    return data
  }

  /**
   * 管理端用户列表专用：只读缓存；未命中用库表轻量估算并异步补全完整计费。
   * 避免列表接口同步 batchStat 七牛 / 扫 Mongo 下载日志。
   */
  async getUserOverviewPreferCache(user: User, files?: Files[]) {
    await this.getUserOverviewCacheVersion()
    const cached = this.parseUserOverviewCache(
      await getRedisVal(this.getUserOverviewCacheKey(user.id)),
    )
    if (cached) {
      if (cached.needRefresh) {
        void this.refreshUserOverviewCache(user, files ? { files } : undefined)
      }
      return cached.data
    }
    void this.refreshUserOverviewCache(user, files ? { files } : undefined)
    return this.buildLightUserOverviewFromFiles(user, files || [])
  }

  /** 仅用 files 表估算用量，不计下载/存储月费用（费用等缓存补齐） */
  buildLightUserOverviewFromFiles(user: User, files: Files[]) {
    const localMode = isLocalStorageMode()
    let ossCount = 0
    let originFileSize = 0
    let AMonthAgoSize = 0
    let AQuarterAgoSize = 0
    let AHalfYearAgoSize = 0
    const fileSize = files.reduce((pre, v) => {
      originFileSize += (+v.size || 0)
      if (v.del || v.ossDelTime) {
        return pre
      }
      const fsize = +v.size || 0
      if (fsize) {
        ossCount += 1
      }
      if (dayjs(v.date).isBefore(dayjs().subtract(1, 'month'))) {
        AMonthAgoSize += fsize
      }
      if (dayjs(v.date).isBefore(dayjs().subtract(3, 'month'))) {
        AQuarterAgoSize += fsize
      }
      if (dayjs(v.date).isBefore(dayjs().subtract(6, 'month'))) {
        AHalfYearAgoSize += fsize
      }
      return pre + fsize
    }, 0)

    const limitSize = calculateSize((user.power === USER_POWER.SUPER
      ? Math.max(1024, user?.size)
      : user?.size) ?? 2)
    const limitUpload = this.limitUploadBySpace(limitSize, fileSize)
    const isAdmin = user.power === USER_POWER.SUPER
    const emptyDownload = { count: 0, size: 0 }
    const price = {
      ossPrice: '0.00',
      compressPrice: '0.00',
      backhaulTrafficPrice: '0.00',
      cdnPrice: '0.00',
      total: '0.00',
    }
    return {
      fileCount: files.length,
      originFileSize,
      ossCount,
      limitSize: isAdmin ? '无限制' : formatSize(limitSize),
      maxSize: limitSize,
      limitUpload: isAdmin ? false : limitUpload,
      limitSpace: limitUpload,
      limitWallet: false,
      percentage: percentageValue(fileSize, limitSize),
      resources: formatSize(fileSize),
      monthAgoSize: formatSize(AMonthAgoSize),
      quarterAgoSize: formatSize(AQuarterAgoSize),
      halfYearSize: formatSize(AHalfYearAgoSize),
      onlineCount: 0,
      usage: fileSize,
      lastLoginTime: +new Date(user.loginTime) || 0,
      oneFile: emptyDownload,
      compressFile: emptyDownload,
      templateFile: emptyDownload,
      downloadCount: 0,
      downloadSize: 0,
      price,
      cost: 0,
      wallet: user.wallet || 0,
      balance: (+user.wallet || 0).toFixed(2),
      // 标记：费用尚未从完整计费路径算出（本机模式费用本就为 0）
      _billingPending: !localMode,
    }
  }

  private normalizeFileForClient(file: Files) {
    return {
      ...file,
      category_key: file.categoryKey,
      origin_name: file.originName,
      task_name: file.taskName,
      task_key: file.taskKey,
      size: +file.size,
    }
  }

  private async getTaskKeysByCategory(userId: number, categoryKey: string) {
    const tasks = await this.taskRepository.findMany({
      userId,
      del: BOOLEAN.FALSE,
      categoryKey,
    })
    return tasks.map(task => task.k)
  }

  private async getAllTaskKeys(userId: number) {
    const tasks = await this.taskRepository.findMany({
      userId,
      del: BOOLEAN.FALSE,
    })
    return tasks.map(task => task.k)
  }

  private async resolveFileQueryOptions(options: FilePageOptions) {
    const { id: userId } = this.ctx.req.userInfo
    const taskKey = options.taskKey && options.taskKey !== 'all'
      ? options.taskKey
      : undefined

    if (taskKey) {
      return {
        userId,
        taskKey,
        keyword: options.keyword?.trim(),
      }
    }

    if (options.categoryKey === 'no-task') {
      return {
        userId,
        excludeTaskKeys: await this.getAllTaskKeys(userId),
        keyword: options.keyword?.trim(),
      }
    }

    if (
      options.categoryKey
      && options.categoryKey !== 'all'
      && options.categoryKey !== 'trash'
    ) {
      return {
        userId,
        taskKeys: await this.getTaskKeysByCategory(userId, options.categoryKey),
        keyword: options.keyword?.trim(),
      }
    }

    if (options.categoryKey === 'trash') {
      return {
        userId,
        taskKeys: [],
        keyword: options.keyword?.trim(),
      }
    }

    return {
      userId,
      keyword: options.keyword?.trim(),
    }
  }

  private async getFilePreviewMap(files: Files[]) {
    if (files.length === 0) {
      return new Map<number, { cover: string, preview: string }>()
    }

    const expiredTime = getQiniuFileUrlExpiredTime(LocalUserDB.getSiteConfig()?.downloadOneExpired || 1)
    const localMode = isLocalStorageMode()
    const previewMap = new Map<number, { cover: string, preview: string }>()
    const qiniuFiles: Files[] = []
    const qiniuKeys: string[] = []

    files.forEach((file) => {
      if (localMode || this.getFileStorage(file) === 'local') {
        const local = this.getLocalLocation(file)
        if (local && getLocalImageMimeType(file.name)) {
          const expires = expiredTime * 1000
          previewMap.set(file.id, {
            cover: this.getLocalImagePreviewUrl(file.id, expires, 'cover'),
            preview: this.getLocalImagePreviewUrl(file.id, expires, 'preview'),
          })
          return
        }
        if (local) {
          previewMap.set(file.id, {
            cover: '',
            preview: FALLBACK_PREVIEW,
          })
          return
        }
        if (localMode) {
          previewMap.set(file.id, {
            cover: '',
            preview: FALLBACK_PREVIEW,
          })
          return
        }
      }

      qiniuFiles.push(file)
      qiniuKeys.push(this.getOssKey(file))
    })

    if (qiniuFiles.length === 0) {
      return previewMap
    }

    const filesStatus = await batchFileStatus(qiniuKeys)

    filesStatus.forEach((status, idx) => {
      const file = qiniuFiles[idx]
      if (status.code === 200 && status.data?.mimeType?.includes('image')) {
        previewMap.set(file.id, {
          cover: createDownloadUrl(
            `${qiniuKeys[idx]}${qiniuConfig.imageCoverStyle}`,
            expiredTime,
          ),
          preview: createDownloadUrl(
            `${qiniuKeys[idx]}${qiniuConfig.imagePreviewStyle}`,
            expiredTime,
          ),
        })
        return
      }
      previewMap.set(file.id, {
        cover: '',
        preview: FALLBACK_PREVIEW,
      })
    })

    return previewMap
  }

  async getImagePreviewByIds(idList: number[], userId: number) {
    if (idList.length === 0) {
      return []
    }
    const files = await this.fileRepository.findMany({
      id: In(idList),
      userId,
      del: BOOLEAN.FALSE,
    })
    const previewMap = await this.getFilePreviewMap(files)
    return idList.map(id => previewMap.get(id) || {
      cover: '',
      preview: FALLBACK_PREVIEW,
    })
  }

  private getRequestOrigin() {
    const { headers } = this.ctx.req
    if (headers.origin) {
      return headers.origin
    }
    if (headers.referer) {
      try {
        return new URL(headers.referer).origin
      }
      catch {}
    }
    return `http://${headers.host}`
  }

  private getLocalImagePreviewUrl(fileId: number, expires: number, type: 'cover' | 'preview') {
    const sign = signLocalFileAccess(fileId, expires, type)
    return `${this.getRequestOrigin()}/api/file/image/local/${fileId}?type=${type}&expires=${expires}&sign=${sign}`
  }

  async getLocalImagePreviewFile(fileId: number) {
    const file = await this.fileRepository.findOne({
      id: fileId,
      del: BOOLEAN.FALSE,
    })
    if (!file) {
      return null
    }
    const location = this.getLocalLocation(file)
    const mimeType = getLocalImageMimeType(file.name)
    if (!location || !mimeType) {
      return null
    }
    const absPath = localObjectAbsPath(location.relPath)
    return {
      absPath,
      mimeType,
      name: file.name,
      size: location.size,
    }
  }

  async getUserFilesPage(options: FilePageOptions) {
    const pageIndex = Math.max(1, Number(options.pageIndex || 1))
    const pageSize = Math.min(100, Math.max(1, Number(options.pageSize || 6)))
    const queryOptions = await this.resolveFileQueryOptions(options)
    const { files, total, totalSize, filterSize } = await this.fileRepository.findPage({
      ...queryOptions,
      pageIndex,
      pageSize,
    })
    const ids = files.map(file => file.id)
    const [downloadCounts, previewMap] = await Promise.all([
      this.getCachedDownloadCount(queryOptions.userId, ids),
      this.getFilePreviewMap(files),
    ])

    return {
      files: files.map((file, idx) => ({
        ...this.normalizeFileForClient(file),
        downloadCount: downloadCounts[idx] || 0,
        ...(previewMap.get(file.id) || {}),
      })),
      pageIndex,
      pageSize,
      total,
      pageCount: Math.ceil(total / pageSize),
      totalSize,
      filterSize,
    }
  }

  async getUserFileIdsByQuery(options: FilePageOptions) {
    const queryOptions = await this.resolveFileQueryOptions(options)
    return this.fileRepository.findIds(queryOptions)
  }

  /**
   * 实际文件用了
   */
  /**
   * 仅当该文件相关 key 全部被七牛明确返回 612 时，回写 oss_del_time。
   * 瞬态失败（非 200/612）不标记，避免误清理。
   */
  private async alignMissingOssDelTime(
    files: Files[],
    filesMap: Map<string, Qiniu.ItemInfo>,
    absentKeys: Set<string>,
    options?: { expireOverviewCache?: boolean },
  ) {
    if (isLocalStorageMode() || !files.length || !absentKeys.size)
      return

    const missingIds: number[] = []
    for (const file of files) {
      if (file.del || file.ossDelTime)
        continue
      if (file.storage === 'local')
        continue
      // 任一路径仍在 OSS：不标记
      const ossKey = this.getOssKey(file)
      if (filesMap.has(ossKey) || (file.categoryKey && filesMap.has(file.categoryKey)))
        continue

      const lookupKeys = this.qiniuService.collectLookupKeys(file)
      if (!lookupKeys.length)
        continue
      // 参与查询的 key 必须全部确认 612，才视为对象已不存在
      if (!lookupKeys.every(key => absentKeys.has(key)))
        continue

      missingIds.push(file.id)
    }

    if (!missingIds.length)
      return

    const now = new Date()
    await this.fileRepository.updateSpecifyFields(
      { id: In(missingIds) },
      { ossDelTime: now },
    )
    const affectedUserIds = new Set<number>()
    for (const file of files) {
      if (!missingIds.includes(file.id))
        continue
      file.ossDelTime = now
      affectedUserIds.add(file.userId)
    }
    // 用量等旁路对齐时失效 overview 缓存；getUserOverview 自身正在重算则不必
    if (options?.expireOverviewCache) {
      await Promise.all([...affectedUserIds].map(id => this.expireUserOverviewCache(id)))
    }
  }

  private async loadOssFilesMapAndAlign(files: Files[]) {
    const { filesMap, absentKeys } = await this.qiniuService.getFilesMap(files)
    await this.alignMissingOssDelTime(files, filesMap, absentKeys)
    return filesMap
  }

  /** 供超管列表等入口：对已查到的 612 key 批量回写 oss_del_time */
  async markAbsentOssFiles(
    files: Files[],
    filesMap: Map<string, Qiniu.ItemInfo>,
    absentKeys: Set<string>,
  ) {
    await this.alignMissingOssDelTime(files, filesMap, absentKeys)
  }

  async getFileUsage(userId: number) {
    // 获取用户实际的文件
    const files = await this.fileRepository.findMany({
      userId,
    })

    if (isLocalStorageMode()) {
      return files.reduce((pre, file) => {
        const local = this.getLocalLocation(file)
        return pre + (local?.size || +file.size || 0)
      }, 0)
    }

    // 获取 OSS（按 key stat，并对确认 612 的对象回写 oss_del_time）
    const { filesMap, absentKeys } = await this.qiniuService.getFilesMap(files)
    await this.alignMissingOssDelTime(files, filesMap, absentKeys, { expireOverviewCache: true })

    return files.reduce((pre, file) => {
      if (file.ossDelTime)
        return pre
      const ossKey = this.getOssKey(file)
      const { categoryKey } = file

      return (
        pre
        + ((filesMap.get(ossKey) || filesMap.get(categoryKey))?.fsize || 0)
      )
    }, 0)
  }

  async downloadOne(fileId: number) {
    const { id: userId, account: logAccount } = this.ctx.req.userInfo
    const file = await this.fileRepository.findOne({
      userId,
      id: fileId,
    })

    if (!file) {
      this.behaviorService.add('file', `下载文件失败 用户:${logAccount} 文件记录不存在`, {
        account: logAccount,
      })
      throw publicError.file.notExist
    }

    const location = await this.resolveStoredFile(file)
    if (!location) {
      this.behaviorService.add('file', `下载文件失败 用户:${logAccount} 文件:${file.name} 已从存储中移除`, {
        account: logAccount,
        name: file.name,
        storage: file.storage,
      })
      throw publicError.file.notExist
    }

    if (location.storage === 'local') {
      const mimeType = 'application/octet-stream'
      const expiredTime = getQiniuFileUrlExpiredTime(LocalUserDB.getSiteConfig()?.downloadOneExpired || 1)
      const result = await addDownloadAction({
        userId,
        type: ActionType.Download,
        thingId: file.id,
      })
      const link = shortLink(result.insertedId, this.ctx.req)
      const data: DownloadActionData = {
        url: link,
        originUrl: '',
        storage: 'local',
        localRelPath: location.relPath,
        status: DownloadStatus.SUCCESS,
        ids: [file.id],
        tip: file.name,
        name: file.name,
        size: location.size || file.size,
        account: logAccount,
        mimeType,
        expiredTime: expiredTime * 1000,
      }
      await updateAction<DownloadActionData>(
        { _id: ObjectID(result.insertedId) },
        { $set: { data } },
      )
      void this.expireUserOverviewCache(userId)
      return { link, mimeType }
    }

    const k = location.key
    const status = await batchFileStatus([k])
    const mimeType = status[0]?.data?.mimeType
    // 新日志记录在重定向链接中

    // 单个文件链接默认 1 分钟有效期，避免频繁重复下载
    const expiredTime = getQiniuFileUrlExpiredTime(LocalUserDB.getSiteConfig()?.downloadOneExpired || 1)
    const originUrl = createDownloadUrl(k, expiredTime)

    const result = await addDownloadAction({
      userId,
      type: ActionType.Download,
      thingId: file.id,
    })

    const link = shortLink(result.insertedId, this.ctx.req)
    const data: DownloadActionData = {
      url: link,
      originUrl,
      status: DownloadStatus.SUCCESS,
      ids: [file.id],
      tip: file.name,
      name: file.name,
      size: file.size,
      account: logAccount,
      mimeType,
      expiredTime: expiredTime * 1000,
    }

    await updateAction<DownloadActionData>(
      { _id: ObjectID(result.insertedId) },
      {
        $set: {
          data,
        },
      },
    )
    void this.expireUserOverviewCache(userId)
    return {
      link,
      mimeType,
    }
  }

  private getArchiveEntryName(file: Files, usedNames: Set<string>) {
    const raw = normalizeFileName(file.name || `${file.id}`) || `${file.id}`
    const dotIndex = raw.lastIndexOf('.')
    const name = dotIndex > 0 ? raw.slice(0, dotIndex) : raw
    const ext = dotIndex > 0 ? raw.slice(dotIndex) : ''
    let entryName = raw
    let idx = 1
    while (usedNames.has(entryName)) {
      entryName = `${name}_${idx}${ext}`
      idx += 1
    }
    usedNames.add(entryName)
    return entryName
  }

  private getCrc32Table() {
    const table: number[] = []
    for (let i = 0; i < 256; i++) {
      let c = i
      for (let k = 0; k < 8; k++) {
        c = c & 1 ? 0xEDB88320 ^ (c >>> 1) : c >>> 1
      }
      table[i] = c >>> 0
    }
    return table
  }

  private crc32(bytes: Uint8Array) {
    const table = this.getCrc32Table()
    let crc = 0xFFFFFFFF
    for (let i = 0; i < bytes.length; i++) {
      crc = table[(crc ^ bytes[i]) & 0xFF] ^ (crc >>> 8)
    }
    return (crc ^ 0xFFFFFFFF) >>> 0
  }

  private writeUint16(view: DataView, offset: number, value: number) {
    view.setUint16(offset, value, true)
  }

  private writeUint32(view: DataView, offset: number, value: number) {
    view.setUint32(offset, value >>> 0, true)
  }

  private concatBytes(chunks: Uint8Array[]) {
    const size = chunks.reduce((sum, chunk) => sum + chunk.length, 0)
    const res = new Uint8Array(size)
    let offset = 0
    chunks.forEach((chunk) => {
      res.set(chunk, offset)
      offset += chunk.length
    })
    return res
  }

  private toByteArray(data: ArrayLike<number>) {
    const bytes = new Uint8Array(data.length)
    for (let i = 0; i < data.length; i++) {
      bytes[i] = data[i]
    }
    return bytes
  }

  private createZipBytes(entries: { name: string, data: Uint8Array }[]) {
    const localParts: Uint8Array[] = []
    const centralParts: Uint8Array[] = []
    const encoder = new TextEncoder()
    let offset = 0

    entries.forEach((entry) => {
      const nameBytes = encoder.encode(entry.name)
      const checksum = this.crc32(entry.data)

      const local = new Uint8Array(30 + nameBytes.length)
      const localView = new DataView(local.buffer)
      this.writeUint32(localView, 0, 0x04034B50)
      this.writeUint16(localView, 4, 20)
      this.writeUint16(localView, 6, 0x0800)
      this.writeUint16(localView, 8, 0)
      this.writeUint32(localView, 10, 0)
      this.writeUint32(localView, 14, checksum)
      this.writeUint32(localView, 18, entry.data.length)
      this.writeUint32(localView, 22, entry.data.length)
      this.writeUint16(localView, 26, nameBytes.length)
      local.set(nameBytes, 30)
      localParts.push(local, entry.data)

      const central = new Uint8Array(46 + nameBytes.length)
      const centralView = new DataView(central.buffer)
      this.writeUint32(centralView, 0, 0x02014B50)
      this.writeUint16(centralView, 4, 20)
      this.writeUint16(centralView, 6, 20)
      this.writeUint16(centralView, 8, 0x0800)
      this.writeUint16(centralView, 10, 0)
      this.writeUint32(centralView, 12, 0)
      this.writeUint32(centralView, 16, checksum)
      this.writeUint32(centralView, 20, entry.data.length)
      this.writeUint32(centralView, 24, entry.data.length)
      this.writeUint16(centralView, 28, nameBytes.length)
      this.writeUint32(centralView, 42, offset)
      central.set(nameBytes, 46)
      centralParts.push(central)

      offset += local.length + entry.data.length
    })

    const centralDir = this.concatBytes(centralParts)
    const end = new Uint8Array(22)
    const endView = new DataView(end.buffer)
    this.writeUint32(endView, 0, 0x06054B50)
    this.writeUint16(endView, 8, entries.length)
    this.writeUint16(endView, 10, entries.length)
    this.writeUint32(endView, 12, centralDir.length)
    this.writeUint32(endView, 16, offset)

    return this.concatBytes([...localParts, centralDir, end])
  }

  private async makeLocalZip(
    files: Files[],
    locations: Extract<StoredFileLocation, { storage: 'local' }>[],
    zipName: string,
  ) {
    const usedNames = new Set<string>()
    const entries = await Promise.all(files.map(async (file, idx) => {
      const location = locations[idx]
      const data = this.toByteArray(fs.readFileSync(localObjectAbsPath(location.relPath)))
      return {
        name: this.getArchiveEntryName(file, usedNames),
        data,
      }
    }))
    const relPath = `easypicker2/temp_package/${Date.now()}/${normalizeFileName(zipName)}.zip`
    const absPath = localObjectAbsPath(relPath)
    fs.mkdirSync(path.dirname(absPath), { recursive: true })
    fs.writeFileSync(absPath, this.createZipBytes(entries))
    return relPath
  }

  private async createLocalBatchDownloadTask(
    userId: number,
    logAccount: string,
    files: Files[],
    locations: Extract<StoredFileLocation, { storage: 'local' }>[],
    filename: string,
  ) {
    const relPath = await this.makeLocalZip(files, locations, filename)
    const size = locations.reduce((sum, location) => sum + (+location.size || 0), 0)
    const result = await addDownloadAction({
      userId,
      type: ActionType.Compress,
    })
    const link = shortLink(result.insertedId, this.ctx.req)
    await updateAction<DownloadActionData>(
      { _id: ObjectID(result.insertedId) },
      {
        $set: {
          data: {
            url: link,
            originUrl: '',
            storage: 'local',
            localRelPath: relPath,
            status: DownloadStatus.SUCCESS,
            ids: files.map(file => file.id),
            tip: `${filename}.zip (${locations.length}个本机文件)`,
            name: `${filename}.zip`,
            size,
            account: logAccount,
            mimeType: 'application/zip',
          },
        },
      },
    )
    void this.expireUserOverviewCache(userId)
    this.behaviorService.add('file', `本机批量下载任务 用户:${logAccount} 文件数量:${locations.length} 压缩文件:${relPath}`, {
      account: logAccount,
      length: locations.length,
      size,
    })
    return {
      storage: 'local' as const,
      count: locations.length,
      k: relPath,
      url: link,
    }
  }

  private async createQiniuBatchDownloadTask(
    userId: number,
    logAccount: string,
    files: Files[],
    locations: Extract<StoredFileLocation, { storage: 'qiniu' }>[],
    filename: string,
  ) {
    const keys = locations.map(location => location.key)
    const size = locations.reduce((sum, location) => sum + (+location.size || 0), 0)
    const value = await makeZipWithKeys(keys, filename, {
      allowInLocalMode: true,
    })
    this.behaviorService.add('file', `OSS批量下载任务 用户:${logAccount} 文件数量:${keys.length} 压缩任务名${value}`, {
      account: logAccount,
      length: keys.length,
      size,
    })
    await addDownloadAction({
      userId,
      type: ActionType.Compress,
      data: {
        status: DownloadStatus.ARCHIVE,
        ids: files.map(file => file.id),
        tip: `${filename}.zip (${keys.length}个OSS文件)`,
        archiveKey: value,
        storage: 'qiniu',
        size,
        account: logAccount,
      },
    })
    void this.expireUserOverviewCache(userId)
    return {
      storage: 'qiniu' as const,
      count: keys.length,
      k: value,
    }
  }

  async batchDownload(ids: number[], zipName: string) {
    const { id: userId, account: logAccount } = this.ctx.req.userInfo
    const files = await this.fileRepository.findMany({
      id: In(ids),
      userId,
    })
    if (files.length === 0) {
      this.behaviorService.add('file', `批量下载文件失败 用户:${logAccount}`, {
        account: logAccount,
      })
      throw publicError.file.notExist
    }
    const resolved = await Promise.all(files.map(file => this.resolveStoredFile(file, {
      allowQiniuInLocalMode: true,
    })))
    const validFiles: Files[] = []
    const locations: StoredFileLocation[] = []
    resolved.forEach((location, idx) => {
      if (location) {
        validFiles.push(files[idx])
        locations.push(location)
      }
    })

    if (locations.length === 0) {
      this.behaviorService.add('file', `批量下载文件失败 用户:${logAccount} 文件均已从存储中移除`, {
        account: logAccount,
      })
      throw publicError.file.notExist
    }

    const filename = normalizeFileName(zipName || `${getUniqueKey()}`)
    const localFiles: Files[] = []
    const localLocations: Extract<StoredFileLocation, { storage: 'local' }>[] = []
    const qiniuFiles: Files[] = []
    const qiniuLocations: Extract<StoredFileLocation, { storage: 'qiniu' }>[] = []
    locations.forEach((location, idx) => {
      if (location.storage === 'local') {
        localFiles.push(validFiles[idx])
        localLocations.push(location)
      }
      else {
        qiniuFiles.push(validFiles[idx])
        qiniuLocations.push(location)
      }
    })

    if (localLocations.length && !qiniuLocations.length) {
      const task = await this.createLocalBatchDownloadTask(userId, logAccount, localFiles, localLocations, filename)
      return {
        k: task.k,
        url: task.url,
      }
    }

    if (qiniuLocations.length && !localLocations.length) {
      const task = await this.createQiniuBatchDownloadTask(userId, logAccount, qiniuFiles, qiniuLocations, filename)
      return {
        k: task.k,
      }
    }

    const qiniuTask = await this.createQiniuBatchDownloadTask(userId, logAccount, qiniuFiles, qiniuLocations, `${filename}_OSS`)
    const localTask = await this.createLocalBatchDownloadTask(userId, logAccount, localFiles, localLocations, `${filename}_本机`)
    return {
      k: [qiniuTask.k, localTask.k].join(','),
      split: true,
      message: `所选文件分布在 OSS 与本机存储，已拆成 ${qiniuTask.count} 个 OSS 文件归档任务和 ${localTask.count} 个本机文件压缩包，请在下载历史中查看。`,
      tasks: [qiniuTask, localTask],
    }
  }

  async downloadTemplate(filename: string, taskKey: string) {
    const k = `easypicker2/${taskKey}_template/${filename}`
    const task = await this.taskRepository.findOne({
      k: taskKey,
      del: BOOLEAN.FALSE,
    })

    if (!task) {
      this.behaviorService.add('file', '下载模板文件 参数错误', {
        data: this.ctx.req.query,
      })
      throw publicError.file.notExist
    }

    const location = await this.resolveTemplateLocation(k)
    if (!location) {
      this.behaviorService.add('file', '下载模板文件 参数错误', {
        data: this.ctx.req.query,
        localRelPath: k,
      })
      throw publicError.file.notExist
    }

    const user = await this.userRepository.findOne({
      id: task.userId,
    })

    // 单个文件链接默认 1 分钟有效期，避免频繁重复下载
    const expiredTime = getQiniuFileUrlExpiredTime(LocalUserDB.getSiteConfig()?.downloadOneExpired || 1)

    const result = await addDownloadAction({
      userId: task.userId,
      type: ActionType.TemplateDownload,
      thingId: taskKey,
    })

    const link = shortLink(result.insertedId, this.ctx.req)
    const data: DownloadActionData = location.storage === 'local'
      ? {
          url: link,
          originUrl: '',
          storage: 'local',
          localRelPath: location.relPath,
          status: DownloadStatus.SUCCESS,
          ids: [],
          tip: filename,
          name: filename,
          size: location.size,
          account: user.account,
          mimeType: location.mimeType,
          expiredTime: expiredTime * 1000,
        }
      : {
          url: link,
          originUrl: createDownloadUrl(location.key, expiredTime, {
            allowInLocalMode: isLocalStorageMode(),
          }),
          storage: 'qiniu',
          status: DownloadStatus.SUCCESS,
          ids: [],
          tip: filename,
          name: filename,
          size: location.size,
          account: user.account,
          mimeType: location.mimeType,
          expiredTime: expiredTime * 1000,
        }

    await updateAction<DownloadActionData>(
      { _id: ObjectID(result.insertedId) },
      {
        $set: {
          data,
        },
      },
    )
    void this.expireUserOverviewCache(task.userId)

    return {
      link,
      mimeType: data.mimeType,
    }
  }

  async downloadCount(idList: number[]) {
    const userId = this.ctx.req.userInfo.id
    const counts = await this.downloadCountByUser(userId, idList)
    await Promise.all(
      idList.map((id, idx) => this.setDownloadCountCache(userId, id, counts[idx] || 0)),
    )
    return counts
  }

  async downloadCountByUser(userId: number, idList: number[]) {
    // 先获取 downloadAction
    // 筛选状态，不包含失败的
    const actions = await findAction({
      'userId': userId,
      'data.status': {
        $in: [DownloadStatus.ARCHIVE, DownloadStatus.SUCCESS, DownloadStatus.EXPIRED],
      },
      'data.ids': {
        $in: idList,
      },
    })

    // 再获取 action 对应的日志条数
    // 有日志就按照日志计算
    // @ts-expect-error mongodb action id is available at runtime
    const actionsIds = actions.map(v => v._id.toHexString())
    const logs = await findLog({
      'type': 'behavior',
      'data.info.data.downloadActionId': { $in: actionsIds },
    })

    const values = idList.map((fileId) => {
      const baseCount = actions
        .filter(v => v.data.ids?.includes(fileId))
        .reduce((pre, action) => {
          // @ts-expect-error mongodb action id is available at runtime
          const logCount = logs.filter(v => v.data?.info?.data?.downloadActionId === action._id.toHexString()).length
          return pre + (logCount || 1)
        }, 0)
      return baseCount
    })
    return values
  }

  async downloadLog(account = '', ops?: {
    startTime?: Date
    endTime?: Date
  }) {
    const { startTime, endTime } = ops || {}
    try {
      return await findLog({
        ...(startTime || endTime) && {
          _id: {
            ...startTime && { $gte: new ObjectId(timeToObjId(startTime)) },
            ...endTime && { $lte: new ObjectId(timeToObjId(endTime)) },
          },
        },
        'type': 'behavior',
        'data.info.msg': { $regex: new RegExp(`^(下载文件成功 用户:${account}|归档下载文件成功 用户:${account}|下载模板文件 用户:${account})`) },
      })
    }
    catch (err) {
      // Mongo 不可用时降级为空日志，避免拖垮 overview / 打崩进程（不改任何库数据）
      console.warn(
        '[downloadLog] Mongo 查询失败，费用下载部分按 0 处理',
        err instanceof Error ? err.message : err,
      )
      return []
    }
  }

  /**
   * 批量扣费专用：一次拉取计费周期内全部下载类 behavior，再按账号分组。
   * 避免对 N 个用户各自做正则全表扫描。
   */
  async prefetchSettleDownloadLogs(startTime: Date) {
    let logs: Log[] = []
    try {
      logs = await findLog({
        'type': 'behavior',
        '_id': { $gte: new ObjectId(timeToObjId(startTime)) },
        'data.info.msg': {
          $regex: /^(下载文件成功 用户:|归档下载文件成功 用户:|下载模板文件 用户:)/,
        },
      })
    }
    catch (err) {
      console.warn(
        '[prefetchSettleDownloadLogs] Mongo 查询失败',
        err instanceof Error ? err.message : err,
      )
      return new Map<string, Log[]>()
    }

    const byAccount = new Map<string, Log[]>()
    const re = /^(?:下载文件成功|归档下载文件成功|下载模板文件) 用户:(.+)$/
    for (const log of logs) {
      const msg = (log.data as any)?.info?.msg
      if (typeof msg !== 'string')
        continue
      const matched = msg.match(re)
      const account = matched?.[1]
      if (!account)
        continue
      const list = byAccount.get(account)
      if (list)
        list.push(log)
      else
        byAccount.set(account, [log])
    }
    return byAccount
  }

  /**
   * 批量扣费用：用库表 size + oss_del_time 构造 filesMap，避免逐用户打七牛。
   * getOSSFileSizeUntilNow 对在线文件本就用 DB size 计月，OSS 只作“是否还在”判断。
   */
  buildDbFilesMapForBilling(files: Files[]) {
    const map = new Map<string, Qiniu.ItemInfo>()
    for (const file of files) {
      if (file.del || file.ossDelTime)
        continue
      const size = +file.size || 0
      if (!size)
        continue
      const item = { fsize: size } as Qiniu.ItemInfo
      map.set(this.getOssKey(file), item)
      if (file.categoryKey)
        map.set(file.categoryKey, item)
    }
    return map
  }

  getOSSFileSizeUntilNow(
    fileList: Files[],
    filesMap: Map<string, Qiniu.ItemInfo>,
    ops?: {
      startTime?: Date
    },
  ) {
    const { startTime } = ops || {}
    const sum = fileList.reduce((pre, file) => {
      const ossKey = this.getOssKey(file)
      const { categoryKey } = file
      const fileSize = +file.size
      const ossSize = (filesMap.get(ossKey) || filesMap.get(categoryKey))?.fsize || 0
      // 文件已经被删除
      if (!ossSize) {
        const { ossDelTime } = file
        // 不存在 删除时间 为存量数据，不计算
        if (!ossDelTime) {
          return pre
        }
        // 删除时间在统计时间之前，不计算
        if (ossDelTime < startTime) {
          return pre
        }
        // 存在 删除时间 说明是删除数据，按实际月数计算
        return pre + diffMonth(ossDelTime, startTime) * fileSize
      }
      // 文件没有被删除，按实际存在时间计算
      return pre + diffMonth(Date.now(), Math.max(+new Date(file.date), +startTime)) * fileSize
    }, 0)
    return Math.round(sum)
  }

  analyzeDownloadLog(logs: Log[]) {
    const oneFile = {
      count: 0,
      size: 0,
    }
    const compressFile = {
      count: 0,
      size: 0,
    }

    const templateFile = {
      count: 0,
      size: 0,
    }

    logs.forEach((v) => {
      const { info } = v.data
      const { msg } = info
      const size = +info.data.size || 0
      if (msg.startsWith('下载文件成功 用户:')) {
        oneFile.count += 1
        oneFile.size += size
      }
      else if (msg.startsWith('归档下载文件成功 用户:')) {
        compressFile.count += 1
        compressFile.size += size
      }
      else if (msg.startsWith('下载模板文件 用户:')) {
        templateFile.count += 1
        templateFile.size += size
      }
    })
    return {
      oneFile,
      compressFile,
      templateFile,
    }
  }

  /**
   * 通过空间判断是否限制上传
   * @param limitSize 可用空间
   * @param fileSize 已用空间
   */
  limitUploadBySpace(limitSize: number, fileSize: number) {
    const { limitSpace } = LocalUserDB.getSiteConfig()
    if (!limitSpace) {
      return false
    }
    // 已用空间为 0 时，无论配额如何都不应判定为超限
    if (!fileSize || fileSize <= 0) {
      return false
    }
    // 配额为 0 视为未配置可用空间，并非真正超限场景
    if (!limitSize || limitSize <= 0) {
      return false
    }
    return limitSize < fileSize
  }

  limitUploadByWallet(balance: number) {
    if (isLocalStorageMode()) {
      return false
    }
    const { limitWallet } = LocalUserDB.getSiteConfig()
    return limitWallet && balance <= 0
  }

  async getFastUploadLimit(user: User) {
    // 命中 overview 缓存：直接复用，保持与管理员/我的空间页口径一致
    await this.getUserOverviewCacheVersion()
    const cached = this.parseUserOverviewCache(
      await getRedisVal(this.getUserOverviewCacheKey(user.id)),
    )
    const isAdmin = user.power === USER_POWER.SUPER
    if (cached?.data) {
      // 命中后到期则后台异步刷新（refreshUserOverviewCache 已带单飞节流）
      if (cached.needRefresh) {
        void this.refreshUserOverviewCache(user)
      }
      const data = cached.data
      return {
        maxSize: data.maxSize,
        usage: data.usage,
        limitUpload: isAdmin ? false : !!data.limitUpload,
        limitSpace: !!data.limitSpace,
        limitWallet: !!data.limitWallet,
        wallet: data.wallet ?? (user.wallet || 0),
      }
    }
    // 未命中：不阻塞访问，直接放行；异步触发该用户的缓存刷新（单飞）
    void this.refreshUserOverviewCache(user)
    const limitSize = calculateSize((user.power === USER_POWER.SUPER
      ? Math.max(1024, user?.size)
      : user?.size) ?? 2)
    return {
      maxSize: limitSize,
      usage: 0,
      limitUpload: false,
      limitSpace: false,
      limitWallet: false,
      wallet: user.wallet || 0,
    }
  }

  calculateQiniuPrice(download: {
    one: DownloadLogAnalyzeItem
    compress: DownloadLogAnalyzeItem
    template: DownloadLogAnalyzeItem
  }, ossSize: number) {
    if (isLocalStorageMode()) {
      return {
        ossPrice: '0.00',
        compressPrice: '0.00',
        backhaulTrafficPrice: '0.00',
        cdnPrice: '0.00',
        total: '0.00',
      }
    }
    const { qiniuBackhaulTrafficPercentage, qiniuCompressPrice, qiniuBackhaulTrafficPrice, qiniuOSSPrice, qiniuCDNPrice } = LocalUserDB.getSiteConfig()
    // 存储费用
    const OSSPrice = B2GB(ossSize) * qiniuOSSPrice
    // 压缩费用
    const compressPrice = B2GB(download.compress.size) * qiniuCompressPrice
    const downloadSize = B2GB(
      download.one.size
      + download.compress.size
      + download.template.size,
    )
    // 回源费用
    const backhaulTrafficPrice = downloadSize * qiniuBackhaulTrafficPercentage * qiniuBackhaulTrafficPrice
    // CDN 费用
    const cdnPrice = downloadSize * qiniuCDNPrice

    return {
      ossPrice: formatPrice(OSSPrice),
      compressPrice: formatPrice(compressPrice),
      backhaulTrafficPrice: formatPrice(backhaulTrafficPrice),
      cdnPrice: formatPrice(cdnPrice),
      total: formatPrice(
        +formatPrice(OSSPrice)
        + +formatPrice(compressPrice)
        + +formatPrice(backhaulTrafficPrice)
        + +formatPrice(cdnPrice),
      ),
    }
  }

  async addFile(file: Files, submitPassword?: string) {
    await this.assertSubmitPassword(file.taskKey, submitPassword)
    file.name = normalizeFileName(file.name)
    file.storage = file.storage === 'local' ? 'local' : 'qiniu'
    file.date = new Date()
    const saved = await this.fileRepository.insert(file)
    // 必须 await：保证客户端拿到响应前缓存已失效，紧接着的 /usage 请求才能拿到最新值
    await this.expireUserOverviewCache(file.userId)
    void this.notifyOwnerOnSubmit(file)
    return saved
  }

  /**
   * 任务若开启了提交密码，则要求 providedPassword 与库中一致；
   * 用于提交、撤回、查询是否已提交三处的兜底校验。
   */
  private async assertSubmitPassword(taskKey: string, providedPassword?: string) {
    if (!taskKey) {
      return
    }
    const info = await this.taskInfoRepository.findOne({ taskKey })
    const required = info?.submitPassword
    if (!required) {
      return
    }
    if (typeof providedPassword !== 'string' || providedPassword !== required) {
      throw publicError.request.errorParams
    }
  }

  private async notifyOwnerOnSubmit(file: Files) {
    try {
      await this.sendFileNotifyMail(file, 'submit')
    }
    catch (e) {
      console.error('[notifyOwnerOnSubmit]', e)
    }
  }

  private async notifyOwnerOnWithdraw(file: Files, peopleName = '') {
    try {
      await this.sendFileNotifyMail(file, 'withdraw', peopleName)
    }
    catch (e) {
      console.error('[notifyOwnerOnWithdraw]', e)
    }
  }

  private escapeHtml(value: unknown) {
    return String(value ?? '')
      .replace(/&/g, '&amp;')
      .replace(/</g, '&lt;')
      .replace(/>/g, '&gt;')
      .replace(/"/g, '&quot;')
      .replace(/'/g, '&#39;')
  }

  private parseSubmitInfo(info: unknown) {
    let value = info
    if (typeof value === 'string') {
      try {
        value = JSON.parse(value)
      }
      catch {
        return []
      }
    }
    if (!Array.isArray(value)) {
      return []
    }
    return value
      .map((item) => {
        if (!item || typeof item !== 'object') {
          return null
        }
        const data = item as Record<string, unknown>
        const label = data.text ?? data.label ?? data.name ?? ''
        const val = data.value ?? ''
        if (!label && !val) {
          return null
        }
        return {
          label: String(label || '-'),
          value: Array.isArray(val) ? val.join('，') : String(val || '-'),
        }
      })
      .filter((item): item is { label: string, value: string } => Boolean(item))
  }

  private buildMailRows(rows: { label: string, value: string }[]) {
    return rows.map(row => `
      <tr>
        <td style="width:120px;padding:10px 12px;border-bottom:1px solid #edf0f5;color:#6b7280;background:#f8fafc;">${this.escapeHtml(row.label)}</td>
        <td style="padding:10px 12px;border-bottom:1px solid #edf0f5;color:#1f2937;word-break:break-all;">${this.escapeHtml(row.value)}</td>
      </tr>
    `).join('')
  }

  private async getFileNotifyContext(file: Files) {
    const task = await this.taskRepository.findOne({
      k: file.taskKey,
      userId: file.userId,
      del: BOOLEAN.FALSE,
    })
    const categoryKey = task?.categoryKey || file.categoryKey
    let categoryName = '默认'
    if (categoryKey && categoryKey !== 'default') {
      const category = await this.categoryRepository.findOne({
        k: categoryKey,
        userId: file.userId,
      })
      categoryName = category?.name || categoryKey
    }
    return {
      taskName: task?.name || file.taskName || '-',
      categoryName,
    }
  }

  private async sendFileNotifyMail(file: Files, type: 'submit' | 'withdraw', peopleName = '') {
    const owner = await this.userRepository.findOne({ id: file.userId })
    if (!owner?.email || Number(owner.notifyOnSubmit) !== 1 || Number(owner.emailVerified) !== 1)
      return

    const site = LocalUserDB.getSiteConfig()
    const appName = site?.appName || 'EasyPicker'
    const isWithdraw = type === 'withdraw'
    const { taskName, categoryName } = await this.getFileNotifyContext(file)
    const submitInfo = this.parseSubmitInfo(file.info)
    const occurredAt = new Date().toLocaleString('zh-CN')
    const title = isWithdraw ? '文件撤回提醒' : '新文件提交'
    const toneColor = isWithdraw ? '#f59e0b' : '#409eff'
    const submitter = peopleName || file.people || '-'
    const sizeText = formatSize(+file.size || 0)
    const rows = [
      { label: '分类', value: categoryName },
      { label: '任务', value: taskName },
      { label: '文件名', value: file.name || '-' },
      { label: '文件大小', value: sizeText },
      { label: '提交人', value: submitter },
      { label: isWithdraw ? '撤回时间' : '提交时间', value: occurredAt },
    ]
    const infoRows = submitInfo.length
      ? this.buildMailRows(submitInfo)
      : '<tr><td colspan="2" style="padding:12px;color:#909399;">无表单信息</td></tr>'
    const text = [
      `${appName} ${title}`,
      `分类：${categoryName}`,
      `任务：${taskName}`,
      `文件：${file.name || '-'}`,
      `大小：${sizeText}`,
      `提交人：${submitter}`,
      `${isWithdraw ? '撤回时间' : '提交时间'}：${occurredAt}`,
      '表单信息：',
      ...(submitInfo.length ? submitInfo.map(item => `${item.label}：${item.value}`) : ['无']),
    ].join('\n')

    await sendMail({
      to: owner.email,
      subject: `${appName} ${title}`,
      text,
      html: `
        <div style="margin:0;padding:24px;background:#f5f7fb;font-family:-apple-system,BlinkMacSystemFont,'Segoe UI',Arial,'PingFang SC','Microsoft YaHei',sans-serif;color:#1f2937;">
          <div style="max-width:680px;margin:0 auto;background:#ffffff;border:1px solid #edf0f5;border-radius:10px;overflow:hidden;box-shadow:0 10px 28px rgba(31,41,55,.08);">
            <div style="padding:22px 24px;background:linear-gradient(135deg, ${toneColor} 0%, #67c23a 120%);color:#fff;">
              <div style="font-size:13px;opacity:.86;">${this.escapeHtml(appName)}</div>
              <h2 style="margin:8px 0 0;font-size:22px;line-height:1.35;">${this.escapeHtml(title)}</h2>
              <p style="margin:8px 0 0;font-size:14px;opacity:.9;">${isWithdraw ? '投稿人撤回了一条文件提交记录。' : '你有一条新的文件提交记录。'}</p>
            </div>
            <div style="padding:22px 24px;">
              <table style="width:100%;border-collapse:collapse;border:1px solid #edf0f5;border-radius:8px;overflow:hidden;font-size:14px;">
                ${this.buildMailRows(rows)}
              </table>
              <h3 style="margin:22px 0 10px;font-size:16px;color:#111827;">提交填写的表单信息</h3>
              <table style="width:100%;border-collapse:collapse;border:1px solid #edf0f5;border-radius:8px;overflow:hidden;font-size:14px;">
                ${infoRows}
              </table>
              <p style="margin:18px 0 0;color:#909399;font-size:12px;line-height:1.6;">此邮件由系统自动发送。你可以在个人设置中关闭提交通知。</p>
            </div>
          </div>
        </div>
      `,
    })
  }

  async getUserFiles() {
    const { id } = this.ctx.req.userInfo
    const files = await this.fileRepository.findMany({
      userId: id,
      del: BOOLEAN.FALSE,
    }, { order: { id: 'DESC' } })
    return files
  }

  async findOneFile(ops: FindOptionsWhere<Files>) {
    return this.fileRepository.findOne({
      del: BOOLEAN.FALSE,
      ...ops,
    })
  }

  async deleteOneFile(file: Files) {
    const { account: logAccount } = this.ctx.req.userInfo
    if (!file) {
      this.behaviorService.add('file', `删除文件失败 用户:${logAccount} 文件记录不存在`, {
        account: logAccount,
        fileId: file.id,
      })
      throw publicError.file.notExist
    }
    const sameRecord = await this.fileRepository.findMany({
      taskKey: file.taskKey,
      hash: file.hash,
      name: file.name,
      del: BOOLEAN.FALSE,
    })

    const isRepeat = sameRecord.length > 1

    // 存在相同文件时，存储上共用一份数据，不能删除OSS资源
    if (!isRepeat) {
      await this.deleteStoredObject(file)
    }
    if (!file.ossDelTime) {
      file.ossDelTime = new Date()
    }
    file.del = BOOLEAN.TRUE
    file.delTime = new Date()
    await this.fileRepository.update(file)
    await this.expireUserOverviewCache(file.userId)
    this.behaviorService.add('file', `删除文件提交记录成功 用户:${logAccount} 文件:${file.name} ${
      isRepeat ? `还存在${sameRecord.length - 1}个重复文件` : '删除OSS资源'
    }`, {
      account: logAccount,
      name: file.name,
      taskKey: file.taskKey,
      hash: file.hash,
    })
  }

  async getUserOverview(user: User, options?: Partial<{
    files: Files[]
    filesMap: Map<string, Qiniu.ItemInfo>
    downloadLog: Log[]
    /** 覆盖全局计费起点，用于批量扣费按旧周期结算 */
    moneyStartDay?: number
  }>) {
    let { files, filesMap, downloadLog } = options || {}
    const localMode = isLocalStorageMode()
    const userBillingStart = Number(user.lastBillingDay)
    const billingStartDay = options?.moneyStartDay
      ?? (Number.isFinite(userBillingStart) && userBillingStart > 0
        ? userBillingStart
        : LocalUserDB.getSiteConfig().moneyStartDay)
    if (!files) {
      files = await this.fileRepository.findMany({
        userId: user.id,
      })
    }
    if (!filesMap && !localMode) {
      filesMap = await this.loadOssFilesMapAndAlign(files)
    }
    filesMap = filesMap || new Map<string, Qiniu.ItemInfo>()
    if (!downloadLog) {
      downloadLog = await this.downloadLog(user.account, {
        startTime: new Date(billingStartDay),
      })
    }
    const fileInfo = files
    let ossCount = 0
    let originFileSize = 0
    let AMonthAgoSize = 0
    let AQuarterAgoSize = 0
    let AHalfYearAgoSize = 0
    const fileSize = fileInfo.reduce((pre, v) => {
      const { date } = v
      originFileSize += (+v.size || 0)
      // 已删除记录（del=1）或已清理 OSS 的文件不计入活跃用量与月度可清理统计，
      // 保持与清理接口（selectFiles 仅查 del=0 且 oss_del_time 为空）口径一致
      if (v.del || v.ossDelTime) {
        return pre
      }
      const ossKey = this.getOssKey(v)
      const local = localMode ? this.getLocalLocation(v) : null
      const fsize = localMode
        ? (local?.size || +v.size || 0)
        : ((filesMap.get(ossKey) || filesMap.get(v.categoryKey))?.fsize || 0)

      if (fsize) {
        ossCount += 1
      }
      if (dayjs(date).isBefore(dayjs().subtract(1, 'month'))) {
        AMonthAgoSize += fsize
      }
      if (dayjs(date).isBefore(dayjs().subtract(3, 'month'))) {
        AQuarterAgoSize += fsize
      }
      if (dayjs(date).isBefore(dayjs().subtract(6, 'month'))) {
        AHalfYearAgoSize += fsize
      }

      return pre + fsize
    }, 0)

    const userTokens = await this.tokenService.getAllTokens(user.account)
    if (!userTokens.length) {
      this.tokenService.checkAllToken(userTokens, user.account)
    }

    const limitSize = calculateSize((user.power === USER_POWER.SUPER
      ? Math.max(1024, user?.size)
      : user?.size) ?? 2)

    // 空间为 0 也不允许上传
    const limitUpload = this.limitUploadBySpace(limitSize, fileSize)
    const percentage
      = percentageValue(fileSize, limitSize)

    const { oneFile, compressFile, templateFile } = this.analyzeDownloadLog(
      downloadLog,
    )

    // TODO：累计费用 = 实时消费 + 已结算费用
    // 实时消费
    const price = localMode
      ? {
          ossPrice: '0.00',
          compressPrice: '0.00',
          backhaulTrafficPrice: '0.00',
          cdnPrice: '0.00',
          total: '0.00',
        }
      : this.calculateQiniuPrice({
          one: oneFile,
          compress: compressFile,
          template: templateFile,
        }, this.getOSSFileSizeUntilNow(fileInfo, filesMap, {
          startTime: new Date(billingStartDay),
        }))

    const balance = +user.wallet - +price.total
    const isAdmin = user.power === USER_POWER.SUPER
    const limitWallet = this.limitUploadByWallet(balance)
    return {
      fileCount: fileInfo.length,
      originFileSize,
      ossCount,
      limitSize:
          user.power === USER_POWER.SUPER ? '无限制' : formatSize(limitSize),
      maxSize: limitSize,
      limitUpload: isAdmin ? false : (limitWallet || limitUpload),
      limitSpace: limitUpload,
      limitWallet,
      percentage,
      resources: formatSize(fileSize),
      monthAgoSize: formatSize(AMonthAgoSize),
      quarterAgoSize: formatSize(AQuarterAgoSize),
      halfYearSize: formatSize(AHalfYearAgoSize),
      onlineCount: userTokens.length,
      // 便于排序
      usage: fileSize,
      lastLoginTime: +new Date(user.loginTime) || 0,
      oneFile,
      compressFile,
      templateFile,
      downloadCount: oneFile.count + compressFile.count + templateFile.count,
      downloadSize: oneFile.size + compressFile.size + templateFile.size,
      price,
      cost: +price.total,
      wallet: user.wallet || 0,
      // 剩余
      balance: balance.toFixed(2),
    }
  }

  async withdrawFile(data) {
    const { taskKey, taskName, filename, hash, peopleName, info, submitPassword } = data
    await this.assertSubmitPassword(taskKey, submitPassword)
    // 通过 taskInfoService 提供的内部方法读取原始 TaskInfo，
    // 绕开公开接口上的密码门控（密码已在上一步 assertSubmitPassword 校验）。
    const taskInfo = await this.taskInfoService.getRawTaskInfoEntity(taskKey)
    const limitPeople = taskInfo?.limitPeople === BOOLEAN.TRUE

    // 内容完全一致的提交记录，不包含限制的名字
    let files = await this.fileRepository.findMany({
      del: BOOLEAN.FALSE,
      taskKey,
      taskName,
      name: filename,
      hash,
    })

    files = files.filter(file => isSameInfo(file.info, info))

    const passFiles = files.filter(file => file.people === peopleName)

    if (!passFiles.length) {
      this.behaviorService.add('file', `撤回文件失败 ${peopleName} 文件:${filename} 信息不匹配`, {
        filename,
        peopleName,
        data,
      })
      throw publicError.file.notExist
    }
    const isDelOss = passFiles.length === files.length
    // 删除提交记录
    // 删除文件
    if (isDelOss) {
      await this.deleteStoredObject(passFiles[0])
    }
    await this.fileRepository.updateSpecifyFields({
      id: In(passFiles.map(file => file.id)),
    }, {
      del: BOOLEAN.TRUE,
      ossDelTime: new Date(),
      delTime: new Date(),
    })
    await this.expireUserOverviewCache(passFiles[0]?.userId)
    this.behaviorService.add('file', `撤回文件成功 文件:${filename} 删除记录:${
      passFiles.length
    } 删除OSS资源:${isDelOss ? '是' : '否'}`, {
      limitPeople,
      isDelOss,
      filesCount: files.length,
      passFilesCount: passFiles.length,
      filename,
      peopleName,
      data,
    })
    void this.notifyOwnerOnWithdraw(passFiles[0], peopleName)

    // 更新人员提交状态
    if (peopleName) {
      const people = await this.peopleRepository.findOne({
        name: peopleName,
        status: 1,
        taskKey,
      })

      if (!people) {
        this.behaviorService.add('file', `姓名:${peopleName} 不存在`, {
          filename,
          peopleName,
          data,
        })
        throw publicError.file.notExist
      }
      people.status = (await this.fileRepository.findMany({
        del: BOOLEAN.FALSE,
        people: peopleName,
        taskKey,
      })).length
        ? 1
        : 0
      people.submitDate = new Date()
      await this.peopleRepository.update(people)
    }
  }

  async batchDelete(ids: number[]) {
    const { id: userId, account: logAccount } = this.ctx.req.userInfo
    const files = await this.fileRepository.findMany({
      del: BOOLEAN.FALSE,
      userId,
      id: In(ids),
    })

    if (files.length === 0) {
      return
    }
    const keys = new Set<string>()

    // TODO：上传时尽力保持每个文件的独立性
    // TODO：O(n²)的复杂度，观察一下实际操作频率优化，会导致接口时间变长
    for (const file of files) {
      const { name, taskKey, hash } = file
      // 文件一模一样的记录避免误删
      const dbCount = await this.fileRepository.count({
        del: BOOLEAN.FALSE,
        taskKey,
        hash,
        name,
      })

      const delCount = files.filter(
        v => v.taskKey === taskKey && v.hash === hash && v.name === name,
      ).length
      if (dbCount <= delCount) {
        const location = await this.resolveStoredFile(file)
        if (location?.storage === 'qiniu') {
          keys.add(location.key)
        }
        else if (location?.storage === 'local') {
          const abs = localObjectAbsPath(location.relPath)
          if (fs.existsSync(abs))
            fs.unlinkSync(abs)
        }
      }
    }

    // 删除OSS上文件
    // TODO: 优化重复代码
    await this.qiniuService.batchDeleteFiles([...keys])
    await this.fileRepository.updateSpecifyFields({
      id: In(files.map(file => file.id)),
    }, {
      del: BOOLEAN.TRUE,
      ossDelTime: new Date(),
      delTime: new Date(),
    })
    await this.expireUserOverviewCache(userId)

    this.behaviorService.add('file', `批量删除文件成功 用户:${logAccount} 文件记录数量:${files.length} OSS资源数量:${keys.size}`, {
      account: logAccount,
      length: files.length,
      ossCount: keys.size,
    })
  }

  // TODO：利用 cookie 优化
  async checkSubmitInfo(data) {
    const { taskKey, info, name = '', submitPassword } = data
    await this.assertSubmitPassword(taskKey, submitPassword)

    let files = await this.fileRepository.findMany({
      del: BOOLEAN.FALSE,
      taskKey,
      people: name,
    })
    files = files.filter(v => isSameInfo(v.info, JSON.stringify(info)))
    ;(async () => {
      const task = await this.taskRepository.findOne({
        k: taskKey,
      })
      if (task) {
        this.behaviorService.add('file', `查询是否提交过文件: ${files.length > 0 ? '是' : '否'} 任务:${
          task.name
        } 数量:${files.length}`, {
          taskKey,
          taskName: task.name,
          info,
          count: files.length,
        })
      }
      else {
        this.behaviorService.add('file', `查询是否提交过文件: 任务 ${taskKey} 不存在`, {
          taskKey,
          taskName: '',
          info,
        })
      }
    })()

    return {
      isSubmit: files.length > 0,
      txt: '',
    }
  }
}
