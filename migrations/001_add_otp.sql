-- ============================================================
-- 迁移 001 · 邮箱/手机号 OTP 注册与找回密码（增量升级脚本）
-- 适用对象: 已经执行过旧版 schema.sql 的既有库（agent_platform）
-- 执行次数: 只执行一次。MySQL 8 不支持 `add column if not exists`,
--           重复执行会在第一句报 1060 Duplicate column name, 属预期保护。
-- 回滚方式: 见本文件末尾"回滚"段（先备份再执行）。
-- ============================================================

use agent_platform;
set time_zone = '+00:00';

-- ---------- 1. users 增加登录标识与 JWT 版本号 ----------
-- username 保持 not null 不变: 邮箱/手机号注册时由应用层生成 u_<8位十六进制>,
-- 避免把手机号/邮箱这类 PII 写进 username（username 会出现在会话标题、日志、导出里）。
alter table users
    add column email          varchar(320)     null     comment '邮箱登录标识: 统一小写存储, 唯一; 邮箱理论上限 64+1+255=320 字符, NULL=未绑定',
    add column email_verified tinyint unsigned not null default 0 comment '邮箱是否已验证: 0 未验证, 1 已验证; 只有走 OTP 校验才置 1',
    add column phone          varchar(20)      null     comment '手机号登录标识: E.164 格式(如 +8613800138000), 唯一; NULL=未绑定',
    add column phone_verified tinyint unsigned not null default 0 comment '手机号是否已验证: 0 未验证, 1 已验证',
    add column token_version  int unsigned     not null default 0 comment 'JWT 版本号: 改密/找回密码/踢下线时 +1, 与载荷 ver 不符即拒绝(无状态 token 的吊销手段)';

-- ---------- 2. 唯一索引 ----------
-- MySQL 唯一索引对 NULL 不去重: 多行 email/phone 为 NULL 不冲突,
-- 这是"可选唯一登录标识"能成立的前提。已有数据若存在重复非空值，本句会失败，
-- 必须先清洗重复数据再执行。
alter table users
    add unique key uk_users_email (email),
    add unique key uk_users_phone (phone);

-- ---------- 3. verification_codes 验证码表 ----------
create table if not exists verification_codes (
    id          bigint unsigned      not null auto_increment comment '内部主键: 自增单调, 用作"最新一条"的稳定排序键 (created_at 同毫秒会并列)',
    target      varchar(320)         not null                comment '接收方标识: 小写化邮箱 或 E.164 手机号',
    channel     enum('email', 'sms') not null                comment '通道: email 邮件, sms 短信',
    scene       enum('register', 'reset_password', 'bind') not null comment '场景: 同一 target 的码禁止跨流程复用',
    code_hash   char(64)             not null                comment 'HMAC-SHA256 十六进制摘要, 定长 64 字符: 明文码永不入库',
    attempts    tinyint unsigned     not null default 0      comment '校验失败次数: 达到上限(5)直接作废, 防爆破',
    expires_at  datetime(3)          not null                comment '过期时间 = 签发时间 + 5 分钟',
    consumed_at datetime(3)          null                    comment '消费时间: 非空即已使用(一次性), 校验成功时原子写入',
    ip          varchar(45)          null                    comment '来源 IP: IPv6 最长 45 字符, 用于按 IP 维度限频',
    created_at  datetime(3)          not null default current_timestamp(3) comment '签发时间: 限频窗口靠它统计',
    primary key (id),
    key idx_vc_lookup (target, scene, id),
    key idx_vc_ip (ip, created_at),
    key idx_vc_expire (expires_at)
) engine=innodb default charset=utf8mb4 collate=utf8mb4_0900_ai_ci comment='验证码表: 只存摘要, 一次性消费';

-- ---------- 4. 验收查询 ----------
-- 期望: users 比迁移前多 5 列; 三个唯一键 uk_users_uuid / uk_users_username /
--       uk_users_email / uk_users_phone 全部存在。
show columns from users;
show index from users where key_name in ('uk_users_uuid', 'uk_users_username', 'uk_users_email', 'uk_users_phone');

-- 期望: 11 列, 主键 + 三条索引 (idx_vc_lookup / idx_vc_ip / idx_vc_expire)。
show columns from verification_codes;
show index from verification_codes;

-- ---------- 5. 可选: 把已有账号标记为「已验证」 ----------
-- 存量用户是用户名+密码注册的, 本来就没有邮箱/手机号, 语义上不需要标记。
-- 若你之前手工塞过测试邮箱, 用这句把它们标成已验证, 避免登录后被迫验证:
-- update users set email_verified = 1 where email is not null and email_verified = 0;

-- ---------- 回滚（谨慎, 会丢列与整表） ----------
-- alter table users
--     drop index uk_users_email,
--     drop index uk_users_phone,
--     drop column email,
--     drop column email_verified,
--     drop column phone,
--     drop column phone_verified,
--     drop column token_version;
-- drop table if exists verification_codes;
