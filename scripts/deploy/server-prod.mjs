#!/usr/bin/env zx

import { $ } from 'zx'

// user config
const originName = 'ep2'
const serverName = 'ep-prod'

// not care
const compressPkgName = `${originName}-server.tar.gz`
const user = 'root'
const origin = 'sugarat.top'
const fullOrigin = `${originName}.${origin}`
const baseServerDir = '/www/wwwroot'
const destDir = 'easypicker2-server'
const serverDir = 'apps/server'
const remoteServerDir = `${baseServerDir}/${fullOrigin}/${destDir}`

await $`pnpm server:build`

await $`echo ==🔧 压缩服务端代码 ==`
await $`tar -zvcf ${compressPkgName} -C ${serverDir} dist package.json ecosystem.config.cjs scripts/kite/post-deploy-pm2.sh`

await $`echo ==🚀 上传到服务器 ==`
await $`scp ${compressPkgName} ${user}@${origin}:./`
await $`rm -rf ${compressPkgName}`

await $`echo ==✅ 部署服务端代码 ==`
await $`ssh -p22 ${user}@${origin} "mkdir -p ${remoteServerDir}/scripts/kite"`
await $`ssh -p22 ${user}@${origin} "tar -xf ${compressPkgName} -C ${remoteServerDir}"`

await $`echo ==🏆︎ 安装依赖并 PM2 startOrReload ==`
await $`ssh -p22 ${user}@${origin} "cd ${remoteServerDir} && chmod +x scripts/kite/post-deploy-pm2.sh && PM2_NAME=${serverName} SERVER_PORT=3000 bash scripts/kite/post-deploy-pm2.sh"`
