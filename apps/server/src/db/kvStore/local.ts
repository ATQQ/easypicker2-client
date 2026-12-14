import type { Storage } from 'node-persist'
import type { KvStore } from './types'
import { create } from 'node-persist'
import { kvStoreConfig } from '@/config'

let initPromise: Promise<Storage> | null = null

function getStorage() {
  if (!initPromise) {
    const instance = create()
    initPromise = instance.init({
      dir: kvStoreConfig.dir,
      expiredInterval: 2 * 60 * 1000,
      logging: false,
      // 损坏文件跳过，避免 expiredInterval / 读缓存时把整个 Node 进程打崩
      forgiveParseErrors: true,
      // 并发写排队，降低写一半被读到的概率
      writeQueue: true,
      writeQueueIntervalMs: 1000,
      writeQueueWriteOnlyLast: true,
    }).then(() => instance).catch((err) => {
      // init 失败时允许后续重建，避免永久卡在 rejected Promise
      console.warn('[kv:local] init 失败，将在下次访问时重试', err instanceof Error ? err.message : err)
      initPromise = null
      throw err
    })
  }
  return initPromise
}

export const localKvStore: KvStore = {
  async setValue(key: string, value: string, ttlSeconds = -1) {
    try {
      const store = await getStorage()
      if (ttlSeconds === 0) {
        await store.removeItem(key)
        return
      }
      await store.setItem(
        key,
        value,
        ttlSeconds > 0 ? { ttl: ttlSeconds * 1000 } : undefined,
      )
    }
    catch (err) {
      console.warn('[kv:local] setValue 失败', key, err instanceof Error ? err.message : err)
    }
  },

  async getValue(key: string) {
    try {
      const store = await getStorage()
      const value = await store.getItem<string>(key)
      return value === undefined ? null : value
    }
    catch (err) {
      console.warn('[kv:local] getValue 失败', key, err instanceof Error ? err.message : err)
      return null
    }
  },

  async expireKey(key: string) {
    try {
      const store = await getStorage()
      await store.removeItem(key)
    }
    catch (err) {
      console.warn('[kv:local] expireKey 失败', key, err instanceof Error ? err.message : err)
    }
  },
}
