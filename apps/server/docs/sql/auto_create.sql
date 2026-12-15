-- phpMyAdmin SQL Dump
-- version 4.4.15.10
-- https://www.phpmyadmin.net
--
-- Host: localhost
-- Generation Time: 2023-03-03 22:38:29
-- 服务器版本： 5.6.50-log
-- PHP Version: 5.6.40

SET SQL_MODE = "NO_AUTO_VALUE_ON_ZERO";
SET time_zone = "+00:00";


/*!40101 SET @OLD_CHARACTER_SET_CLIENT=@@CHARACTER_SET_CLIENT */;
/*!40101 SET @OLD_CHARACTER_SET_RESULTS=@@CHARACTER_SET_RESULTS */;
/*!40101 SET @OLD_COLLATION_CONNECTION=@@COLLATION_CONNECTION */;
/*!40101 SET NAMES utf8mb4 */;

--
-- Database: `ep-dev`
--

-- --------------------------------------------------------

--
-- 表的结构 `category`
--

CREATE TABLE IF NOT EXISTS `category` (
  `id` int(11) NOT NULL COMMENT '主键自增',
  `name` varchar(256) NOT NULL COMMENT '分类名称',
  `user_id` int(11) NOT NULL COMMENT '所属用户',
  `k` varchar(128) NOT NULL COMMENT '分类唯一标识',
  `submit_nav_task_keys` varchar(2048) DEFAULT NULL COMMENT '提交页可切换任务的k列表JSON'
) ENGINE=InnoDB DEFAULT CHARSET=utf8 COMMENT='任务分类';

-- --------------------------------------------------------

--
-- 表的结构 `files`
--

CREATE TABLE IF NOT EXISTS `files` (
  `id` int(11) NOT NULL,
  `task_key` varchar(256) NOT NULL COMMENT '所属任务',
  `task_name` varchar(256) NOT NULL COMMENT '提交时的任务名称',
  `category_key` varchar(256) NOT NULL COMMENT '所属分类',
  `user_id` int(11) NOT NULL COMMENT '所属用户',
  `name` varchar(1024) NOT NULL COMMENT '文件名',
  `storage` varchar(16) NOT NULL DEFAULT 'qiniu' COMMENT '文件存储位置：qiniu/local',
  `info` json DEFAULT NULL COMMENT '提交填写的信息（表单项 JSON）',
  `hash` varchar(512) NOT NULL COMMENT '文件hash',
  `date` timestamp NOT NULL DEFAULT CURRENT_TIMESTAMP COMMENT '上传日期',
  `size` bigint NOT NULL COMMENT '文件大小',
  `people` varchar(256) DEFAULT NULL COMMENT '人员姓名',
  `origin_name` varchar(1024) DEFAULT '' COMMENT '原文件名',
  `del` tinyint(4) DEFAULT '0' COMMENT '是否删除',
  `oss_del_time` TIMESTAMP NULL DEFAULT NULL COMMENT 'oss资源删除时间',
  `del_time` TIMESTAMP NULL DEFAULT NULL COMMENT '删除时间',
  `last_update_time` TIMESTAMP DEFAULT CURRENT_TIMESTAMP ON UPDATE CURRENT_TIMESTAMP COMMENT '最后更新时间'
) ENGINE=InnoDB DEFAULT CHARSET=utf8 COMMENT='用户提交的问题';

-- --------------------------------------------------------

--
-- 表的结构 `people`
--

CREATE TABLE IF NOT EXISTS `people` (
  `id` int(11) NOT NULL COMMENT '主键',
  `task_key` varchar(128) NOT NULL COMMENT '关联任务id',
  `user_id` int(11) NOT NULL COMMENT '所属用户id',
  `name` varchar(128) DEFAULT NULL COMMENT '人员姓名',
  `status` tinyint(4) NOT NULL DEFAULT '0' COMMENT '是否提交',
  `submit_date` timestamp NOT NULL DEFAULT CURRENT_TIMESTAMP COMMENT '最后提交时间',
  `submit_count` int(11) NOT NULL DEFAULT '0'
) ENGINE=InnoDB DEFAULT CHARSET=utf8 COMMENT='任务关联人员表';

-- --------------------------------------------------------

--
-- 表的结构 `task`
--

CREATE TABLE IF NOT EXISTS `task` (
  `id` int(11) NOT NULL COMMENT '主键',
  `user_id` int(11) NOT NULL COMMENT '所属用户id',
  `category_key` varchar(128) NOT NULL COMMENT '关联分类key',
  `name` varchar(256) NOT NULL COMMENT '任务名称',
  `k` varchar(128) NOT NULL COMMENT '任务唯一标识',
  `del` tinyint(4) DEFAULT '0' COMMENT '是否删除'
) ENGINE=InnoDB DEFAULT CHARSET=utf8 COMMENT='任务表';

-- --------------------------------------------------------

--
-- 表的结构 `task_info`
--

CREATE TABLE IF NOT EXISTS `task_info` (
  `id` int(11) NOT NULL,
  `user_id` int(11) NOT NULL COMMENT '关联user_id',
  `task_key` varchar(256) NOT NULL COMMENT '关联任务的key',
  `template` varchar(1024) DEFAULT NULL COMMENT '模板文件名称',
  `rewrite` tinyint(4) NOT NULL DEFAULT '0' COMMENT '自动重命名',
  `format` varchar(1024) DEFAULT NULL COMMENT '文件名格式',
  `info` json DEFAULT NULL COMMENT '提交必填的内容(表单结构 JSON)',
  `ddl` timestamp NULL DEFAULT NULL COMMENT '截止日期',
  `share_key` varchar(128) NOT NULL COMMENT '任务对外分享短链 key（与 task.k 不同；公开分享页等使用）',
  `limit_people` tinyint(4) NOT NULL DEFAULT '0' COMMENT '是否限制提交人员',
  `tip` text CHARACTER SET utf8mb4 COLLATE utf8mb4_unicode_ci COMMENT '批注信息（含 emoji）',
  `bind_field` varchar(255) DEFAULT '姓名' COMMENT '绑定表单字段',
  `submit_password` varchar(64) DEFAULT NULL COMMENT '提交密码（为空表示未开启）',
  `view_enabled` tinyint(4) NOT NULL DEFAULT '0' COMMENT '是否开启实时查看页（只读分享）',
  `view_config` text CHARACTER SET utf8mb4 COLLATE utf8mb4_unicode_ci DEFAULT NULL COMMENT '查看页配置 JSON：{password,visibleFields,roster:{enabled,columns,nameMask,showUnsubmitted}}'
) ENGINE=InnoDB DEFAULT CHARSET=utf8 COMMENT='任务附加属性';

-- --------------------------------------------------------

--
-- 表的结构 `user`
--

CREATE TABLE IF NOT EXISTS `user` (
  `id` int(11) NOT NULL COMMENT '唯一标识',
  `account` varchar(64) DEFAULT NULL COMMENT '用于登录的账号',
  `phone` varchar(22) DEFAULT NULL COMMENT '手机号',
  `password` varchar(256) NOT NULL COMMENT '密码',
  `power` tinyint(4) NOT NULL DEFAULT '6' COMMENT '账户权限',
  `status` tinyint(4) NOT NULL DEFAULT '0' COMMENT '账户权限',
  `join_time` timestamp NOT NULL DEFAULT CURRENT_TIMESTAMP COMMENT '注册时间',
  `login_time` timestamp NULL DEFAULT NULL COMMENT '最后登录时间',
  `login_count` int(11) NOT NULL DEFAULT '1' COMMENT '登陆次数',
  `open_time` timestamp NULL DEFAULT NULL COMMENT '解封时间',
  `size` INT(11) NOT NULL DEFAULT '2' COMMENT '可支配空间上限GB',
  `wallet` DECIMAL(10,2) NOT NULL DEFAULT '2.00' COMMENT '钱包余额',
  `last_billing_day` bigint(20) DEFAULT NULL COMMENT '已结算至该时间戳(ms)，下次从此开始计费',
  `email` varchar(128) DEFAULT NULL COMMENT '邮箱',
  `email_verified` tinyint(4) NOT NULL DEFAULT '0' COMMENT '邮箱已验证',
  `notify_on_submit` tinyint(4) NOT NULL DEFAULT '0' COMMENT '新提交时邮件通知任务属主'
) ENGINE=InnoDB DEFAULT CHARSET=utf8 COMMENT='用户表';

-- --------------------------------------------------------

--
-- 表的结构 `payment_order`
--

CREATE TABLE IF NOT EXISTS `payment_order` (
  `id` bigint(20) unsigned NOT NULL COMMENT '主键自增',
  `out_trade_no` varchar(64) NOT NULL COMMENT '本地订单号',
  `user_id` int(11) NOT NULL COMMENT '所属用户id',
  `channel` varchar(16) NOT NULL DEFAULT 'alipay' COMMENT '支付渠道',
  `amount` decimal(10,2) NOT NULL COMMENT '订单金额(元)',
  `status` varchar(16) NOT NULL DEFAULT 'pending' COMMENT '订单状态: pending/paid/closed/refunded',
  `trade_no` varchar(64) DEFAULT NULL COMMENT '支付宝交易号',
  `subject` varchar(128) DEFAULT NULL COMMENT '订单标题',
  `raw_notify` text DEFAULT NULL COMMENT '最近一次 notify 原始报文(JSON)',
  `paid_time` timestamp NULL DEFAULT NULL COMMENT '支付成功时间',
  `create_time` timestamp NOT NULL DEFAULT CURRENT_TIMESTAMP COMMENT '创建时间',
  `update_time` timestamp NOT NULL DEFAULT CURRENT_TIMESTAMP ON UPDATE CURRENT_TIMESTAMP COMMENT '更新时间'
) ENGINE=InnoDB DEFAULT CHARSET=utf8mb4 COMMENT='支付订单';

--
-- Indexes for dumped tables
--

--
-- Indexes for table `category`
--
ALTER TABLE `category`
  ADD PRIMARY KEY (`id`);

--
-- Indexes for table `files`
--
ALTER TABLE `files`
  ADD PRIMARY KEY (`id`);

--
-- Indexes for table `people`
--
ALTER TABLE `people`
  ADD PRIMARY KEY (`id`);

--
-- Indexes for table `task`
--
ALTER TABLE `task`
  ADD PRIMARY KEY (`id`);

--
-- Indexes for table `task_info`
--
ALTER TABLE `task_info`
  ADD PRIMARY KEY (`id`);

--
-- Indexes for table `user`
--
ALTER TABLE `user`
  ADD PRIMARY KEY (`id`),
  ADD UNIQUE KEY `user_account_uindex` (`account`),
  ADD UNIQUE KEY `user_phone_uindex` (`phone`),
  ADD UNIQUE KEY `user_email_uindex` (`email`);

--
-- Indexes for table `payment_order`
--
ALTER TABLE `payment_order`
  ADD PRIMARY KEY (`id`),
  ADD UNIQUE KEY `payment_order_out_trade_no_uindex` (`out_trade_no`),
  ADD KEY `payment_order_user_id_idx` (`user_id`);

--
-- AUTO_INCREMENT for dumped tables
--

--
-- AUTO_INCREMENT for table `category`
--
ALTER TABLE `category`
  MODIFY `id` int(11) NOT NULL AUTO_INCREMENT COMMENT '主键自增';
--
-- AUTO_INCREMENT for table `files`
--
ALTER TABLE `files`
  MODIFY `id` int(11) NOT NULL AUTO_INCREMENT;
--
-- AUTO_INCREMENT for table `people`
--
ALTER TABLE `people`
  MODIFY `id` int(11) NOT NULL AUTO_INCREMENT COMMENT '主键';
--
-- AUTO_INCREMENT for table `task`
--
ALTER TABLE `task`
  MODIFY `id` int(11) NOT NULL AUTO_INCREMENT COMMENT '主键';
--
-- AUTO_INCREMENT for table `task_info`
--
ALTER TABLE `task_info`
  MODIFY `id` int(11) NOT NULL AUTO_INCREMENT;
--
-- AUTO_INCREMENT for table `user`
--
ALTER TABLE `user`
  MODIFY `id` int(11) NOT NULL AUTO_INCREMENT COMMENT '唯一标识';
--
-- AUTO_INCREMENT for table `payment_order`
--
ALTER TABLE `payment_order`
  MODIFY `id` bigint(20) unsigned NOT NULL AUTO_INCREMENT COMMENT '主键自增';
/*!40101 SET CHARACTER_SET_CLIENT=@OLD_CHARACTER_SET_CLIENT */;
/*!40101 SET CHARACTER_SET_RESULTS=@OLD_CHARACTER_SET_RESULTS */;
/*!40101 SET COLLATION_CONNECTION=@OLD_COLLATION_CONNECTION */;
