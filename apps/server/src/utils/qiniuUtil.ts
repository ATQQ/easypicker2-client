/* eslint-disable eqeqeq */
/* eslint-disable node/handle-callback-err */
import type { FWRequest } from 'flash-wolves'
import qiniu from 'qiniu'
import { qiniuConfig } from '@/config'
import { addBehavior, addErrorLog } from '@/db/logDb'
import { isLocalStorageMode } from '@/utils/storageMode'
import { getKeyInfo } from './stringUtil'
import LocalUserDB from './user-local-db'
// [node-sdk文档地址](https://developer.qiniu.com/kodo/1289/nodejs#server-upload)
let privateBucketDomain = qiniuConfig.bucketDomain

const bucketZoneMap = {
  huadong: qiniu.zone.Zone_z0,
  huadong2: qiniu.zone.Zone_cn_east_2,
  huabei: qiniu.zone.Zone_z1,
  huanan: qiniu.zone.Zone_z2,
  beimei: qiniu.zone.Zone_na0,
  SoutheastAsia: qiniu.zone.Zone_as0,
}
let bucketZone = bucketZoneMap[qiniuConfig.bucketZone] || qiniu.zone.Zone_z2

// 12小时过期
const getDeadline = () => Math.floor(Date.now() / 1000) + 3600 * 12

let bucket = qiniuConfig.bucketName
let mac = new qiniu.auth.digest.Mac(qiniuConfig.accessKey, qiniuConfig.secretKey)
const { urlsafeBase64Encode } = qiniu.util

export async function refreshQinNiuConfig() {
  const cfg = LocalUserDB.getUserConfigByType('qiniu')
  Object.assign(qiniuConfig, cfg)
  privateBucketDomain = qiniuConfig.bucketDomain
  bucketZone = bucketZoneMap[qiniuConfig.bucketZone] || qiniu.zone.Zone_z2
  bucket = qiniuConfig.bucketName
  mac = new qiniu.auth.digest.Mac(qiniuConfig.accessKey, qiniuConfig.secretKey)
}
/**
 * 获取OSS上文件的下载链接（默认12h有效）
 * @param key 文件的key
 * @param expiredTime
 */
interface QiniuStorageModeOptions {
  allowInLocalMode?: boolean
}

const QINIU_BATCH_LIMIT = 1000

function createQiniuConfig() {
  return new qiniu.conf.Config({ zone: bucketZone })
}

/** urllib 默认 5s，batchStat 大分片容易 Response timeout；业务侧统一放宽 */
const QINIU_HTTP_TIMEOUT_MS = 30_000

function createBucketManager() {
  const bucketManager = new qiniu.rs.BucketManager(mac, createQiniuConfig()) as qiniu.rs.BucketManager & {
    _httpClient?: { timeout?: number }
  }
  // BucketManager 内部 HttpClient 未透传 timeout，需补上（urllib 默认仅 5s）
  if (bucketManager._httpClient)
    bucketManager._httpClient.timeout = QINIU_HTTP_TIMEOUT_MS
  return bucketManager
}

/** listPrefix / put 回调里 err 可能是 Error、字符串或可序列化对象 */
function qiniuSdkErrMessage(err: unknown, body?: unknown): string | undefined {
  if (body && typeof body === 'object' && body !== null && 'error' in body && (body as { error?: unknown }).error != null) {
    return String((body as { error?: unknown }).error)
  }
  if (err == null)
    return undefined
  if (typeof err === 'string')
    return err
  if (err instanceof Error)
    return err.message || String(err)
  return String(err)
}

function toQiniuError(err: unknown, body?: unknown, fallback = 'qiniu request failed') {
  const message = qiniuSdkErrMessage(err, body) || fallback
  return err instanceof Error ? err : new Error(message)
}

function isHttpSuccessFamily(statusCode?: number) {
  return statusCode != null && Number.parseInt(`${statusCode / 100}`, 10) === 2
}

export function createDownloadUrl(key: string, expiredTime = getDeadline(), options: QiniuStorageModeOptions = {}): string {
  if (isLocalStorageMode() && !options.allowInLocalMode) {
    return ''
  }
  // 鉴权的内容，请求的时候生成，避免过期
  const bucketManager = createBucketManager()

  const paths = key.split('/')
  const url = bucketManager.privateDownloadUrl(privateBucketDomain,
    // 对最后的文件名做encode，避免文件下载失败
    paths.map((v, idx) => idx === paths.length - 1 ? encodeURIComponent(v) : v).join('/'), expiredTime)
  return url
}

export function getUploadToken(options: QiniuStorageModeOptions = {}): string {
  if (isLocalStorageMode() && !options.allowInLocalMode) {
    return ''
  }
  const putPolicy = new qiniu.rs.PutPolicy({
    scope: bucket,
    // returnBody: '{"key":"$(key)","hash":"$(etag)","fsize":$(fsize),"bucket":"$(bucket)","name":"$(x:name)"}'
    returnBody: '{"key":"$(key)","hash":"$(etag)","fsize":$(fsize)}',
  })
  return putPolicy.uploadToken(mac)
}

/**
 * 按 prefix 全量列举（marker 翻页），失败上抛，禁止静默返回空数组
 */
export function listPrefixAll(prefix: string, options: QiniuStorageModeOptions = {}): Promise<Qiniu.ItemInfo[]> {
  if (isLocalStorageMode() && !options.allowInLocalMode) {
    return Promise.resolve([])
  }
  const bucketManager = createBucketManager()
  const data: Qiniu.ItemInfo[] = []
  let marker = ''

  return new Promise((resolve, reject) => {
    const analyze = () => {
      const ops: { limit: number, prefix: string, marker?: string } = {
        limit: 1000,
        prefix,
      }
      if (marker)
        ops.marker = marker

      bucketManager.listPrefix(bucket, ops, (err, respBody, respInfo) => {
        if (err) {
          reject(toQiniuError(err, respBody, `listPrefix failed: ${prefix}`))
          return
        }
        if (respInfo && !isHttpSuccessFamily(respInfo.statusCode)) {
          reject(toQiniuError(null, respBody, `listPrefix status ${respInfo.statusCode}: ${prefix}`))
          return
        }
        data.push(...(respBody?.items || []))
        if (respBody?.marker) {
          marker = respBody.marker
          analyze()
          return
        }
        resolve(data)
      })
    }
    analyze()
  })
}

export async function deleteFiles(prefix: string): Promise<void> {
  if (isLocalStorageMode()) {
    return
  }
  const files = await listPrefixAll(prefix)
  await batchDeleteFiles(files.map(f => f.key))
}

export async function batchDeleteFiles(keys: string[], req?: FWRequest, options: QiniuStorageModeOptions = {}): Promise<void> {
  if (isLocalStorageMode() && !options.allowInLocalMode) {
    return
  }
  if (!keys.length)
    return

  const bucketManager = createBucketManager()
  for (let i = 0; i < keys.length; i += QINIU_BATCH_LIMIT) {
    const chunk = keys.slice(i, i + QINIU_BATCH_LIMIT)
    const delOptions = chunk.map(k => qiniu.rs.deleteOp(bucket, k))
    await new Promise<void>((resolve, reject) => {
      bucketManager.batch(delOptions, (err, respBody, respInfo) => {
        if (err) {
          console.log(err)
          if (req)
            addErrorLog(req, `批量删除异常: ${err.message}`, err.stack)
          reject(toQiniuError(err, respBody, 'batch delete failed'))
          return
        }
        // 200 is success, 298 is part success
        if (isHttpSuccessFamily(respInfo?.statusCode)) {
          respBody?.forEach((item) => {
            if ((+item.code) !== 200 && req) {
              addErrorLog(req, `${item.code}\t${item.data?.error}`, item)
            }
          })
          resolve()
          return
        }
        console.log(respInfo?.statusCode)
        console.log(respBody)
        if (req)
          addErrorLog(req, `批量删除异常: ${respInfo?.statusCode}`, respBody)
        reject(toQiniuError(null, respBody, `batch delete status ${respInfo?.statusCode}`))
      })
    })
  }
}

export function deleteObjByKey(key: string, req?: FWRequest, options: QiniuStorageModeOptions = {}): void {
  if (isLocalStorageMode() && !options.allowInLocalMode) {
    return
  }
  const bucketManager = createBucketManager()
  bucketManager.delete(bucket, key, (err) => {
    if (err) {
      console.log('------删除失败 start-------')
      console.log(key)
      console.log(err)
      console.log('------删除失败 end-------')
      if (req) {
        addErrorLog(req, `删除失败:${key}${err?.message}`, err?.stack)
      }
    }
  })
}

export function judgeFileIsExist(key: string, options: QiniuStorageModeOptions = {}): Promise<boolean> {
  if (isLocalStorageMode() && !options.allowInLocalMode) {
    return Promise.resolve(false)
  }
  return new Promise((res) => {
    const bucketManager = createBucketManager()
    bucketManager.stat(bucket, key, (err, respBody, respInfo) => {
      if (respInfo?.statusCode) {
        res(respInfo.statusCode !== 612)
      }
      else {
        res(false)
      }
    })
  })
}

function mergeRequest<T extends (...args: unknown[]) => Promise<unknown>>(
  callback: T,
  delay = 1000,
): T {
  const pMap = new Map<string, Promise<unknown>>()
  const cb = (...args: Parameters<T>) => {
    const key = JSON.stringify(args)
    let p = pMap.get(key)
    if (!p) {
      p = callback(...args)
      pMap.set(key, p)
      setTimeout(() => {
        pMap.delete(key)
      }, delay)
    }
    return p
  }
  return cb as T
}

// 同 prefix 短时合并请求，避免并发重复 list
export const getOSSFiles = mergeRequest((prefix: string, options: QiniuStorageModeOptions = {}): Promise<Qiniu.ItemInfo[]> => {
  return listPrefixAll(prefix, options)
})

export function getFileKeys(prefix: string, options: QiniuStorageModeOptions = {}): Promise<Qiniu.ItemInfo[]> {
  return listPrefixAll(prefix, options)
}

export function makeZipWithKeys(keys: string[], zipName: string, options: QiniuStorageModeOptions = {}): Promise<string> {
  if (isLocalStorageMode() && !options.allowInLocalMode) {
    return Promise.reject(new Error('local storage mode does not support qiniu archive'))
  }
  return new Promise((res, rej) => {
    const names = []
    const content = keys.map((key) => {
      // 拼接原始url
      // 链接加密并进行Base64编码，别名去除前缀目录。
      const keyInfo = getKeyInfo(key)
      const { name, ext } = keyInfo
      let { base } = keyInfo

      // 判断别名是否存在,存在则后缀+数字自增
      let i = 1
      while (names.includes(base)) {
        base = `${name}_${i}${ext}`
        i += 1
      }
      // 处理特殊情况
      const specialCharsReplaceMap = [['•', '·']]
      specialCharsReplaceMap.forEach(([pre, post]) => {
        base = base.replace(new RegExp(pre, 'g'), post)
      })
      names.push(base)
      const safeUrl = `/url/${urlsafeBase64Encode(createDownloadUrl(key, undefined, { allowInLocalMode: options.allowInLocalMode }))}/alias/${urlsafeBase64Encode(base)}`
      return safeUrl
    }).join('\n')
    const config = createQiniuConfig()
    const formUploader = new qiniu.form_up.FormUploader(config)
    const putExtra = new qiniu.form_up.PutExtra()
    const inputKey = `${Date.now()}-${~~(Math.random() * 1000)}.txt`
    // 择机删除不然越来越多
    // 上传文本内容触发归档任务
    formUploader.put(getUploadToken({ allowInLocalMode: options.allowInLocalMode }), inputKey, content, putExtra, (respErr, respBody, respInfo) => {
      if (respErr) {
        rej(toQiniuError(respErr, respBody, 'upload mkzip input failed'))
        return
      }
      if (respInfo.statusCode == 200) {
        const { key } = respBody
        // 执行压缩
        const zipKey = urlsafeBase64Encode(`${bucket}:` + 'easypicker2/' + `temp_package/${Date.now()}/${zipName}.zip`)

        const fops = `mkzip/4/encoding/${urlsafeBase64Encode('gbk')}|saveas/${zipKey}`
        const operManager = new qiniu.fop.OperationManager(mac, config)
        const pipeline = '' // 使用公共队列
        // 强制覆盖已有同名文件
        const pfopOptions = { force: false }
        operManager.pfop(bucket, key, [fops], pipeline, pfopOptions, (err, pfopBody, pfopInfo) => {
          if (err) {
            rej(toQiniuError(err, pfopBody, 'pfop failed'))
            return
          }
          if (pfopInfo.statusCode == 200) {
            // 可直接通过statusUrl查询处理状态
            const statusUrl = `http://api.qiniu.com/status/get/prefop?id=${pfopBody.persistentId}`
            console.log(statusUrl)
            // 这里只返回任务id，转由客户端发请求查询
            res(pfopBody.persistentId)
            return
          }
          console.log(pfopInfo.statusCode)
          console.log(pfopBody)
          rej(toQiniuError(null, pfopBody, `pfop status ${pfopInfo.statusCode}`))
        })
        return
      }
      console.log(respInfo.statusCode)
      console.log(respBody)
      rej(toQiniuError(null, respBody, `upload mkzip input status ${respInfo.statusCode}`))
    })
  })
}

export function checkFopTaskStatus(persistentId: string, options: QiniuStorageModeOptions = {}): Promise<{ code: number, key?: string, desc?: string, error?: string }> {
  if (isLocalStorageMode() && !options.allowInLocalMode) {
    return Promise.resolve({
      code: 3,
      error: 'local storage mode does not support qiniu archive',
    })
  }
  const operManager = new qiniu.fop.OperationManager(null, createQiniuConfig())
  return new Promise((res, rej) => {
    operManager.prefop(persistentId, (err, respBody, respInfo) => {
      if (err) {
        console.log(err)
        rej(toQiniuError(err, respBody, 'prefop failed'))
        return
      }
      if (respInfo.statusCode == 200) {
        // 结构 ![图片](http://img.cdn.sugarat.top/mdImg/MTYxMjg0MTQyODQ1Mg==612841428452)
        const item = respBody.items[0]
        const { code, key, desc, error } = item
        res({ code, key, desc, error })
        return
      }
      console.log(respInfo.statusCode)
      console.log(respBody)
      rej(toQiniuError(null, respBody, `prefop status ${respInfo.statusCode}`))
    })
  })
}
interface FileStat {
  code: number
  data: {
    md5?: string
    error?: string
    hash?: string
    mimeType?: string
    putTime?: number
    type?: number
    fsize?: number
  }
}
/**
 * 批量查询文件状态（按 1000 分片）
 */
export async function batchFileStatus(keys: string[], options: QiniuStorageModeOptions = {}): Promise<FileStat[]> {
  if (isLocalStorageMode() && !options.allowInLocalMode) {
    return keys.map(() => ({
      code: 612,
      data: {
        error: 'local storage mode',
      },
    }))
  }
  if (keys.length === 0) {
    return []
  }

  const bucketManager = createBucketManager()
  const results: FileStat[] = []
  for (let i = 0; i < keys.length; i += QINIU_BATCH_LIMIT) {
    const chunk = keys.slice(i, i + QINIU_BATCH_LIMIT)
    const statOperations = chunk.map(k => qiniu.rs.statOp(bucket, k))
    const chunkResult = await new Promise<FileStat[]>((resolve, reject) => {
      bucketManager.batch(statOperations, (err, respBody, respInfo) => {
        if (err) {
          reject(toQiniuError(err, respBody, 'batch stat failed'))
          return
        }
        // 200 is success, 298 is part success
        if (isHttpSuccessFamily(respInfo?.statusCode)) {
          resolve(respBody || [])
          return
        }
        console.log(respInfo?.statusCode)
        console.log(respBody)
        reject(toQiniuError(null, respBody, `batch stat status ${respInfo?.statusCode}`))
      })
    })
    results.push(...chunkResult)
  }
  return results
}

export function getQiniuStatus() {
  return new Promise<ServiceStatus>((resolve) => {
    if (isLocalStorageMode()) {
      resolve({
        type: 'qiniu',
        status: false,
        errMsg: '当前为本机存储模式，未启用七牛云',
      })
      return
    }
    if (!qiniuConfig.bucketDomain.startsWith('http')) {
      resolve({
        type: 'qiniu',
        status: false,
        errMsg: '域名配置错误，必须包含协议 http:// 或 https://',
      })
      return
    }
    const config = createQiniuConfig()
    const bucketManager = new qiniu.rs.BucketManager(mac, config)
    bucketManager.listPrefix(bucket, {
      prefix: 'easypicker2/',
      limit: 1,
    }, (listErr, respBody) => {
      const errMsg = qiniuSdkErrMessage(listErr, respBody)
      if (errMsg) {
        resolve({
          type: 'qiniu',
          status: false,
          errMsg,
        })
        return
      }

      // 必须在 listPrefix 通过后再启动 put 探测，并立刻挂上 then/catch。
      // 否则 put 先于 catch 注册完成会触发 UnhandledPromiseRejection（如密钥错误返回 bad token）。
      const checkRegion = new Promise<void>((res, rej) => {
        const formUploader = new qiniu.form_up.FormUploader(config)
        const putExtra = new qiniu.form_up.PutExtra()
        const key = `${Date.now()}-${~~(Math.random() * 1000)}.txt`
        formUploader.put(getUploadToken(), key, 'status test', putExtra, (respErr, putBody, _respInfo) => {
          const putErr = respErr || putBody?.error
          if (putErr) {
            rej(putErr)
            return
          }
          deleteObjByKey(key)
          res()
        })
      })

      checkRegion
        .then(() => {
          resolve({
            type: 'qiniu',
            status: true,
          })
        })
        .catch((e) => {
          const raw = qiniuSdkErrMessage(e) || '上传探测失败'
          resolve({
            type: 'qiniu',
            status: false,
            errMsg: `${raw}。请核对 AccessKey、SecretKey、存储区域（bucketZone）、存储空间名及绑定域名是否与七牛控制台一致。`,
          })
        })
    })
  })
}

export function mvOssFile(oldKey: string, newKey: string, req?: FWRequest) {
  if (isLocalStorageMode()) {
    return Promise.resolve(false)
  }
  const bucketManager = createBucketManager()
  const srcBucket = qiniuConfig.bucketName
  const destBucket = qiniuConfig.bucketName
  // 强制覆盖已有同名文件
  const options = {
    force: false,
  }
  return new Promise((resolve, reject) => {
    bucketManager.move(srcBucket, oldKey, destBucket, newKey, options, (
      err,
      respBody,
      respInfo,
    ) => {
      if (err) {
        console.log(err)
        if (req) {
          // 日志埋点
          addBehavior(req, {
            module: 'file',
            msg: `资源重命名失败：${srcBucket}:${oldKey} -> ${destBucket}:${newKey}`,
            data: {
              oldKey,
              newKey,
              err,
            },
          })
        }
        reject(err)
      }
      else {
        resolve(true)
        // 200 is success
        if (req) {
          // 日志埋点
          // TODO:埋点优化
          addBehavior(req, {
            module: 'file',
            msg: `OSS资源重命名成功：${srcBucket}:${oldKey} -> ${destBucket}:${newKey}`,
            data: {
              oldKey,
              newKey,
              respBody,
              respInfo,
            },
          })
        }
      }
    })
  })
}
