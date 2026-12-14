import type {
  Db,
  FilterQuery,
  InsertOneWriteOpResult,
  MongoClientOptions,
  UpdateQuery,
  UpdateWriteOpResult,
  WithId,
} from 'mongodb'
import {
  MongoClient,
} from 'mongodb'
import { mongodbConfig } from '@/config'
import LocalUserDB from '@/utils/user-local-db'

const { host, port, user, password, database, auth } = mongodbConfig

let url = auth
  ? `mongodb://${user}:${password}@${host}:${port}/${database}`
  : `mongodb://${host}:${port}/${database}?wtimeoutMS=2000`
let currentDatabase = database

/** 业务查询共用连接池，避免每次 find 都建连打满 Mongo */
const baseConnectOptions: MongoClientOptions = {
  useUnifiedTopology: true,
  useNewUrlParser: true,
  connectTimeoutMS: 10000,
  serverSelectionTimeoutMS: 10000,
  // 日志正则/归档等可能超过 5s；过短会刷 connection timed out
  socketTimeoutMS: 60000,
  // driver 3.x
  poolSize: 8,
}

const statusConnectOptions: MongoClientOptions = {
  useUnifiedTopology: true,
  useNewUrlParser: true,
  connectTimeoutMS: 2000,
  serverSelectionTimeoutMS: 2000,
  socketTimeoutMS: 2000,
  poolSize: 1,
}

interface Res {
  db: MongoClient
  Db: Db
}

let sharedClient: MongoClient | null = null
let sharedClientConnecting: Promise<MongoClient> | null = null

function closeSharedClient() {
  const client = sharedClient
  sharedClient = null
  sharedClientConnecting = null
  if (client) {
    try {
      client.close()
    }
    catch {}
  }
}

export function refreshMongoDb() {
  const cfg = LocalUserDB.getUserConfigByType('mongo')
  const { host, port, user, password, database, auth } = cfg || {}
  // 配置不完整时保留现有连接串，避免被空 env 刷成 localhost
  if (!host || !database || !port || Number.isNaN(+port)) {
    console.warn('[mongodb] skip refreshMongoDb: incomplete mongo config in LocalUserDB')
    return
  }
  const nextUrl = auth
    ? `mongodb://${user}:${password}@${host}:${port}/${database}`
    : `mongodb://${host}:${port}/${database}?wtimeoutMS=2000`
  currentDatabase = database
  if (nextUrl !== url) {
    url = nextUrl
    closeSharedClient()
  }
  else {
    url = nextUrl
  }
}

function getSharedClient(): Promise<MongoClient> {
  if (sharedClient)
    return Promise.resolve(sharedClient)
  if (sharedClientConnecting)
    return sharedClientConnecting

  sharedClientConnecting = MongoClient.connect(url, baseConnectOptions)
    .then((client) => {
      sharedClient = client
      sharedClientConnecting = null
      return client
    })
    .catch((err) => {
      sharedClientConnecting = null
      throw err
    })

  return sharedClientConnecting
}

export function getDBConnection(options: MongoClientOptions = baseConnectOptions): Promise<Res> {
  // 健康检查用短超时独立连接，不占用业务池
  if (options !== baseConnectOptions) {
    return new Promise((res, rej) => {
      MongoClient.connect(url, options)
        .then((db) => {
          res({
            db,
            Db: db.db(currentDatabase),
          })
        })
        .catch(rej)
    })
  }

  return getSharedClient().then(db => ({
    db,
    Db: db.db(currentDatabase),
  }))
}

export function getMongoDBStatus() {
  return new Promise<ServiceStatus>((res) => {
    let client: MongoClient
    getDBConnection(statusConnectOptions)
      .then(async (r) => {
        client = r.db
        await r.Db.command({ ping: 1 })
        res({
          type: 'mongodb',
          status: true,
        })
      })
      .catch((err) => {
        res({
          errMsg: err?.message || 'MongoDB 连接超时',
          type: 'mongodb',
          status: false,
        })
      })
      .finally(() => client?.close())
  })
}

type Callback<T> = (
  db: Db,
  resolve: (value: T | PromiseLike<T>) => void,
  reject: (reason?: any) => void,
) => void

const warnThrottle = new Map<string, number>()

function warnMongoError(action: string, error: any) {
  const msg = error?.message || String(error || '')
  const key = `${action}:${msg.slice(0, 80)}`
  const now = Date.now()
  const last = warnThrottle.get(key) || 0
  if (now - last < 30_000)
    return
  warnThrottle.set(key, now)
  console.warn(`[mongodb] ${action} failed:`, msg)
}

export function query<T>(callback: Callback<T>): Promise<T> {
  return new Promise<T>((resolve, reject) => {
    let finished = false
    const resolveOnce = (value: T | PromiseLike<T>) => {
      if (finished)
        return
      finished = true
      resolve(value)
    }
    const rejectOnce = (reason?: any) => {
      if (finished)
        return
      finished = true
      reject(reason)
    }
    getDBConnection()
      .then(({ Db }) => {
        try {
          // 共用连接池：查询结束后不 close client
          callback(Db, resolveOnce, rejectOnce)
        }
        catch (error) {
          rejectOnce(error)
        }
      })
      .catch(rejectOnce)
  })
}

export const mongoDbQuery = query
export function updateCollection<T>(
  collection: string,
  query: FilterQuery<T>,
  data: UpdateQuery<T>,
  many = false,
) {
  return mongoDbQuery<UpdateWriteOpResult>((db, resolve, reject) => {
    if (many) {
      db.collection<T>(collection).updateMany(query, data).then(resolve).catch(reject)
      return
    }
    db.collection<T>(collection).updateOne(query, data).then(resolve).catch(reject)
  }).catch((err) => {
    warnMongoError(`update ${collection}`, err)
    return null as any
  })
}

export function insertCollection<T>(
  collection: string,
  data: T[] | T,
  many = false,
) {
  return mongoDbQuery<InsertOneWriteOpResult<WithId<T>>>((db, resolve, reject) => {
    if (many && Array.isArray(data)) {
      db.collection<T>(collection)
        .insertMany(data as any)
        .then(resolve as any)
        .catch(reject)
      return
    }
    db.collection<T>(collection)
      .insertOne(data as any)
      .then(resolve)
      .catch(reject)
  }).catch((err) => {
    warnMongoError(`insert ${collection}`, err)
    return null
  })
}
export function findCollection<T>(
  collection: string,
  query: FilterQuery<T>,
): Promise<T[]> {
  return mongoDbQuery<T[]>((db, resolve, reject) => {
    db.collection<T>(collection).find(query).toArray().then(resolve).catch(reject)
  }).catch((err) => {
    warnMongoError(`find ${collection}`, err)
    return [] as T[]
  })
}

export function findCollectionCount<T>(
  collection: string,
  query: FilterQuery<T>,
): Promise<number> {
  return mongoDbQuery<number>((db, resolve, reject) => {
    db.collection<T>(collection).countDocuments(query).then(resolve).catch(reject)
  }).catch((err) => {
    warnMongoError(`count ${collection}`, err)
    return 0
  })
}
