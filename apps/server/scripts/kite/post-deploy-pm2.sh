#!/usr/bin/env bash
set -euo pipefail

# Kite / 手工 postDeploy：安装依赖并用 ecosystem 做 startOrReload。
# 环境变量（可由 kite.config.*.json 的 env 注入）：
#   PM2_NAME=ep-prod
#   SERVER_PORT=3001   # 可选；不设则不覆盖已有进程端口

PM2_NAME="${PM2_NAME:-ep-server}"
SERVER_PORT="${SERVER_PORT:-3000}"

SCRIPT_DIR="$(cd "$(dirname "${BASH_SOURCE[0]}")" && pwd)"
SERVER_ROOT="$(cd "${SCRIPT_DIR}/../.." && pwd)"
cd "${SERVER_ROOT}"

ECOSYSTEM="${SERVER_ROOT}/ecosystem.config.cjs"
if [[ ! -f "${ECOSYSTEM}" ]]; then
  echo "❌ 缺少 ${ECOSYSTEM}" >&2
  exit 1
fi

echo "== 安装生产依赖 =="
pnpm install --prod

export PM2_NAME
export SERVER_PORT
export NODE_ENV=production
echo "== PM2: ${PM2_NAME}  SERVER_PORT=${SERVER_PORT} =="

echo "== startOrReload ecosystem =="
# 首次等价 start；已存在则按同名进程 reload，并 --update-env 刷新环境变量
pm2 startOrReload "${ECOSYSTEM}" --update-env

echo "== pm2 save =="
pm2 save

echo "✅ 部署完成：pm2 show ${PM2_NAME}"
pm2 show "${PM2_NAME}" || true
