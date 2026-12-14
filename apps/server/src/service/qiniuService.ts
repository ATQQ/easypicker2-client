import type { Context } from 'flash-wolves'
import type { File } from '@/db/model/file'
import { Inject, InjectCtx, Provide } from 'flash-wolves'
import { batchDeleteFiles, batchFileStatus, deleteObjByKey as deleteQiniuObjByKey, listPrefixAll } from '@/utils/qiniuUtil'
import { isLocalStorageMode } from '@/utils/storageMode'
import { getTipImageKey } from '@/utils/stringUtil'
import BehaviorService from './behaviorService'

export interface OssFilesLookupResult {
  filesMap: Map<string, Qiniu.ItemInfo>
  /** 明确 612 不存在的 key；瞬态错误不会进入此集合 */
  absentKeys: Set<string>
}

@Provide()
export default class QiniuService {
  @InjectCtx()
  private ctx: Context

  @Inject(BehaviorService)
  private behaviorService: BehaviorService

  deleteObjByKey(key: string) {
    deleteQiniuObjByKey(key, this.ctx?.req)
  }

  getTipImageKey(key: string, name: string, uid: number) {
    return getTipImageKey(key, name, uid)
  }

  async deleteFiles(prefix: string): Promise<void> {
    if (isLocalStorageMode()) {
      return
    }
    const files = await listPrefixAll(prefix)
    await this.batchDeleteFiles(files.map(f => f.key))
  }

  async batchDeleteFiles(keys: string[]) {
    await batchDeleteFiles(keys, this.ctx?.req)
  }

  private getOssKey(file: File) {
    const taskKey = file.task_key || file.taskKey
    return `easypicker2/${taskKey}/${file.hash}/${file.name}`
  }

  /** 收集应对齐查询的 OSS key（与 getFilesMap 同一套规则） */
  collectLookupKeys(file: File): string[] {
    if (file.ossDelTime || file.oss_del_time)
      return []
    if (file.storage === 'local')
      return []

    const keys: string[] = []
    const taskKey = file.task_key || file.taskKey
    if (taskKey && file.hash && file.name)
      keys.push(this.getOssKey(file))

    const categoryKey = file.category_key || file.categoryKey
    if (categoryKey && !keys.includes(categoryKey))
      keys.push(categoryKey)

    return keys
  }

  /**
   * 仅对未清理（oss_del_time 为空）的记录按 key batchStat，不再全桶 list
   */
  async getFilesMap(files: File[]): Promise<OssFilesLookupResult> {
    const filesMap = new Map<string, Qiniu.ItemInfo>()
    const absentKeys = new Set<string>()
    if (isLocalStorageMode()) {
      files.forEach((file) => {
        const taskKey = file.task_key || file.taskKey
        if (!taskKey || !file.hash || !file.name)
          return
        const key = `easypicker2/${taskKey}/${file.hash}/${file.name}`
        filesMap.set(key, {
          key,
          hash: file.hash,
          fsize: +file.size || 0,
          mimeType: '',
          putTime: file.date ? new Date(file.date).getTime() * 10000 : 0,
          type: 0,
          status: 0,
          md5: '',
        })
      })
      return { filesMap, absentKeys }
    }

    const startTime = Date.now()
    const keys: string[] = []
    const keySet = new Set<string>()

    for (const file of files) {
      for (const key of this.collectLookupKeys(file)) {
        if (keySet.has(key))
          continue
        keySet.add(key)
        keys.push(key)
      }
    }

    const stats = await batchFileStatus(keys)
    keys.forEach((key, index) => {
      const stat = stats[index]
      if (!stat) {
        return
      }
      // 仅 612 视为确认不存在；其它非 200（限流/5xx 等）不写入 absent，避免误标
      if (+stat.code === 612) {
        absentKeys.add(key)
        return
      }
      if (+stat.code !== 200 || !stat.data)
        return
      filesMap.set(key, {
        key,
        hash: stat.data.hash || '',
        fsize: stat.data.fsize || 0,
        mimeType: stat.data.mimeType || '',
        putTime: stat.data.putTime || 0,
        type: stat.data.type || 0,
        status: 0,
        md5: stat.data.md5 || '',
      })
    })

    const expireTime = Date.now() - startTime
    // 仅在慢调用 (>=1s) 时落库，避免 getFilesMap 被高频调用时刷大量同质日志
    if (expireTime >= 1000) {
      this.behaviorService.add('file', `查询OSS文件信息 - ${expireTime}ms`, {
        time: expireTime,
        ossCount: filesMap.size,
        queryKeys: keys.length,
        absentKeys: absentKeys.size,
      })
    }

    return { filesMap, absentKeys }
  }
}
