import { expiredRedisKey, getRedisVal, getRedisValueJSON, setRedisValue } from '@/db/redisDb'
import { getFileKeys, getOSSFiles } from '@/utils/qiniuUtil'
import { isLocalStorageMode } from '@/utils/storageMode'
import LocalUserDB from '@/utils/user-local-db'

/** 归档/临时对象 list 缓存：数小时，避免失败空结果长期污染 */
const OSS_LIST_CACHE_SECONDS = 60 * 60 * 6
/** 管理概览 count 整包缓存（含日志/PV/UV），落库 TTL（兜底，正常靠软过期刷新） */
const OVERVIEW_COUNT_CACHE_SECONDS = 60 * 60 * 24
/** 软过期：超过后仍先返回缓存，再单飞后台重算 */
const OVERVIEW_COUNT_REFRESH_INTERVAL_MS = 1000 * 60 * 1

class SuperService {
  private overviewCountRefreshPromise: Promise<unknown> | null = null

  private getSystemUser() {
    return LocalUserDB.getUserConfigByType('server').USER || 'local'
  }

  private ossFilesCacheKey(prefix: string) {
    return `${this.getSystemUser()}-oss-files-${prefix}`
  }

  private fileKeysCacheKey(prefix: string) {
    return `${this.getSystemUser()}-file-keys-${prefix}`
  }

  private overviewCountCacheKey() {
    return `${this.getSystemUser()}-super-overview-count`
  }

  async expireOssFilesCache(prefix: string) {
    if (isLocalStorageMode() || !prefix) {
      return
    }
    await expiredRedisKey(this.ossFilesCacheKey(prefix))
  }

  async expireFileKeysCache(prefix: string) {
    if (isLocalStorageMode() || !prefix) {
      return
    }
    await expiredRedisKey(this.fileKeysCacheKey(prefix))
  }

  async expireOverviewCountCache() {
    await expiredRedisKey(this.overviewCountCacheKey())
  }

  /** 清理七牛对象后失效常用列表缓存 */
  async expireDefaultOssListCaches() {
    await this.expireOssFilesCache('easypicker2/')
    await this.expireFileKeysCache('easypicker2/temp_package')
    await this.expireFileKeysCache('1')
    await this.expireOverviewCountCache()
  }

  /**
   * 管理概览 count：命中直接返回；软过期后台单飞刷新；未命中等待一次计算（并发共享同一 Promise）
   */
  async getOverviewCountCached<T>(fetcher: () => Promise<T>): Promise<T> {
    const cacheKey = this.overviewCountCacheKey()
    const raw = await getRedisVal(cacheKey)
    if (raw) {
      try {
        const parsed = JSON.parse(raw) as { data?: T, updatedAt?: number }
        if (parsed?.data !== undefined) {
          const updatedAt = Number(parsed.updatedAt || 0)
          if (Date.now() - updatedAt > OVERVIEW_COUNT_REFRESH_INTERVAL_MS) {
            void this.refreshOverviewCount(fetcher)
          }
          return parsed.data
        }
      }
      catch (err) {
        console.warn('[overview-count] 缓存解析失败，将重建', err instanceof Error ? err.message : err)
        await expiredRedisKey(cacheKey)
      }
    }
    return this.refreshOverviewCount(fetcher)
  }

  private refreshOverviewCount<T>(fetcher: () => Promise<T>): Promise<T> {
    if (this.overviewCountRefreshPromise) {
      return this.overviewCountRefreshPromise as Promise<T>
    }
    const cacheKey = this.overviewCountCacheKey()
    this.overviewCountRefreshPromise = (async () => {
      try {
        const data = await fetcher()
        await setRedisValue(
          cacheKey,
          JSON.stringify({ data, updatedAt: Date.now() }),
          OVERVIEW_COUNT_CACHE_SECONDS,
        )
        return data
      }
      finally {
        this.overviewCountRefreshPromise = null
      }
    })()
    return this.overviewCountRefreshPromise as Promise<T>
  }

  /**
   * 带缓存的 prefix 列表：命中直接返回；未命中拉取后写入。
   * 拉取失败上抛，不把空数组当成功结果缓存。
   */
  private async getCachedOssList(
    cacheKey: string,
    fetcher: () => Promise<Qiniu.ItemInfo[]>,
  ) {
    const cached = await getRedisValueJSON<Qiniu.ItemInfo[] | null>(cacheKey, null)
    // null = 未命中；[] 是合法的「桶内确实为空」缓存
    if (cached !== null) {
      return cached
    }
    const files = await fetcher()
    await setRedisValue(cacheKey, JSON.stringify(files), OSS_LIST_CACHE_SECONDS)
    return files
  }

  async getOssFiles() {
    if (isLocalStorageMode()) {
      return []
    }
    const cacheKey = this.ossFilesCacheKey('easypicker2/')
    return this.getCachedOssList(cacheKey, () => getOSSFiles('easypicker2/'))
  }

  async getOssFilesByPrefix(prefix: string) {
    if (!prefix) {
      return []
    }
    if (isLocalStorageMode()) {
      return []
    }
    const cacheKey = this.ossFilesCacheKey(prefix)
    return this.getCachedOssList(cacheKey, () => getOSSFiles(prefix))
  }

  async getCachedFileKeys(prefix: string) {
    if (isLocalStorageMode()) {
      return []
    }
    const cacheKey = this.fileKeysCacheKey(prefix)
    return this.getCachedOssList(cacheKey, () => getFileKeys(prefix))
  }
}

export default new SuperService()
