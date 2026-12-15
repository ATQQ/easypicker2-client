# @sugarat/easypicker2-server

## 2.10.1

### Patch Changes

- fix: 按用户记录 last_billing_day，批量扣费失败不再因站点计费起点推进而丢窗口
- fix: 七牛 batch 超时放宽，overview 刷新失败时回退库表聚合
- fix: Mongo 复用连接池并放宽查询超时，不可用时降级且不拖垮进程
- fix: 本地 KV 损坏文件不再拖垮进程；日志归档默认先导出再删除
- feat: 增加 Mongo 日志定时归档清理
- perf: 优化批量扣费预取与管理用户列表缓存/库表轻量估算
- refactor: 用 oss_del_time 对齐七牛查询并缓存管理概览
- chore: 用 PM2 ecosystem 规范部署；server:deploy 打包 docs 以支持启动时 schema 对齐

## 2.10.0

### Minor Changes

- feat: 新增任务分享查看页接口与 viewConfig 配置（密码认证、字段/文件脱敏、名单展示）
- feat: 新增支付宝钱包充值（支付订单、中转平台签名、回调入账）
- feat: 支付渠道支持与支付流程重构

## 2.9.2

### Patch Changes

- feat: 清理用户云空间文件接口返回清理数量与总大小，补充详细操作日志
- feat: 清理 OSS 文件后自动失效相关 Redis 列表缓存
- feat: 批量扣费支持按旧计费起点结算用户用量
- fix: 用户概览缓存键升级 schema，活跃用量排除已删除记录

## 2.9.1

### Patch Changes

- feat: 支持设置任务密码（含提交密码门控的边界处理）
- feat: 新增 task/grouped 聚合接口，修复 no-task 虚拟分类 404
- feat: 管理后台日志查询支持时间范围筛选
- feat: 记录批量扣费明细
- refactor: 重构批量扣费逻辑，改为异步后台执行
- refactor: 调整全局账户配置项与接口权限
- fix: 兼容任务批注图片和模板文件跨存储模式访问
- fix: 本机模式批注图片上传后立即回填预览地址
- fix: 名单手动添加改为接口批量入库，补齐模板文件和批注图片本机上传链路

## 2.9.0

### Minor Changes

- feat: 提交页支持同分类任务切换问题
- feat: 支持邮箱登录与邮箱绑定
- feat: 支持文件提交消息推送
- feat: 任务列表优化
- feat: 支持本地模式
- feat: 邮箱相关通知
- feat: 支持设置通告
- feat: 提交页显示最近文件上传记录

## 2.8.4

### Patch Changes

- fix: 据兼容脏数据兼容,text2json

## 2.8.3

### Patch Changes

- fix: 七牛云配置报错，未配置数据库时登录报错，自动导表优化

## 2.8.2

### Patch Changes

- fix: 批注不支持 emoji，截止日期展示异常，绑定表单项优化，表单编辑优化

## 2.8.1

### Patch Changes

- fix: 表单数据解析失败

## 2.8.0

### Minor Changes

- feat: 重构管理员面板和任务编辑页面
