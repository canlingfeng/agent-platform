-- ============================================================
-- agent_platform · 多租户 Agent 服务平台 · 库表初始化
-- 目标版本: MySQL 8.4 LTS
-- 字符集: utf8mb4 (MySQL 的 "utf8" 是 3 字节残废版, 存不了 emoji)
--
-- 【本文件定位】库的"目标态": 全新环境执行它即可得到完整结构。
-- create table if not exists 在表已存在时整条跳过、不会补列, 所以
-- 已有库的升级必须走 migrations/ 下的增量脚本, 不要指望重跑本文件。
-- ============================================================

create database if not exists agent_platform
  default character set utf8mb4
  default collate utf8mb4_0900_ai_ci;

use agent_platform;
set time_zone = '+00:00';

-- ---------- 1. 用户表 ----------
create table if not exists users (
    id             bigint unsigned  not null auto_increment comment '内部主键: 聚簇索引, 顺序插入无页分裂',
    uuid           char(36)         not null                comment '对外 ID (UUIDv4): 防枚举 / 防 IDOR',
    username       varchar(255)     not null                comment '登录名, 唯一; 邮箱/手机号注册时自动生成 u_<8位十六进制>, 不暴露 PII',
    email          varchar(320)     null                    comment '邮箱登录标识: 统一小写存储, 唯一; 邮箱理论上限 64+1+255=320 字符, NULL=未绑定',
    email_verified tinyint unsigned not null default 0      comment '邮箱是否已验证: 0 未验证, 1 已验证; 只有走 OTP 校验才置 1',
    phone          varchar(20)      null                    comment '手机号登录标识: E.164 格式(如 +8613800138000), 唯一; NULL=未绑定',
    phone_verified tinyint unsigned not null default 0      comment '手机号是否已验证: 0 未验证, 1 已验证',
    password_hash  varchar(255)     not null                comment 'bcrypt 哈希串(自带 salt), 绝不明文',
    role           enum('admin', 'user') not null default 'user' comment '用户角色: admin 管理员, user 普通用户',
    token_version  int unsigned     not null default 0      comment 'JWT 版本号: 改密/找回密码/踢下线时 +1, 与载荷 ver 不符即拒绝(无状态 token 的吊销手段)',
    status         tinyint unsigned not null default 1      comment '用户状态: 0 禁用, 1 启用',
    created_at     datetime(3)      not null default current_timestamp(3) comment '创建时间',
    updated_at     datetime(3)      not null default current_timestamp(3)
                   on update current_timestamp(3) comment '更新时间',
    last_login_at  datetime(3)      null                    comment '最后登录时间',
    primary key (id),
    unique key uk_users_uuid (uuid),
    unique key uk_users_username (username),
    -- 唯一索引在 MySQL 中对 NULL 不去重: 多行 email/phone 为 NULL 不冲突,
    -- 这是"可选唯一登录标识"能成立的前提 (SQL Server / Oracle 的 NULL 语义不同, 不可照搬)。
    unique key uk_users_email (email),
    unique key uk_users_phone (phone)
) engine=innodb default charset=utf8mb4 collate=utf8mb4_0900_ai_ci comment='用户表';

-- ---------- 2. 会话表 ----------
create table if not exists sessions (
    id             char(36)        not null                comment '会话 ID (UUIDv4): 同时作为 LangGraph thread_id',
    user_id        bigint unsigned not null                comment '归属用户: 多租户隔离键 (引用 users.id)',
    title          varchar(255)    not null default ''     comment '会话标题',
    summary        text            null                    comment '压缩后的长期记忆',
    created_at     datetime(3)     not null default current_timestamp(3) comment '创建时间',
    updated_at     datetime(3)     not null default current_timestamp(3)
                   on update current_timestamp(3) comment '更新时间',
    deleted_at     datetime(3)     null                    comment '软删除: NULL=未删除',
    primary key (id),
    key idx_sessions_user (user_id, updated_at),
    constraint fk_sessions_user foreign key (user_id) references users (id) on delete cascade
) engine=innodb default charset=utf8mb4 collate=utf8mb4_0900_ai_ci comment='会话表';

-- ---------- 3. 消息表 ----------
-- ⚠️ 【预留未启用】全项目无任何 INSERT INTO messages / FROM messages。
-- 对话历史实际由 LangGraph 的 checkpoints / checkpoint_writes / checkpoint_blobs
-- 三表承载（PyMySQLSaver.setup() 自动建），GET /sessions/{id}/messages 读的是
-- graph.get_state()。本表 DDL 保留是为将来做独立分页/检索时直接接线，
-- 含 seq 序号与 uk_messages_session_seq 唯一键。详见 docs/ARCHIVED.md 第三节。
create table if not exists messages (
    id            bigint unsigned not null auto_increment comment '内部主键',
    session_id    char(36)        not null                comment '所属会话 (引用 sessions.id = thread_id)',
    seq           int unsigned    not null                comment '会话内递增序号: 保证顺序 + 支持分页',
    role          enum('user', 'assistant', 'tool', 'system') not null comment '消息角色: user 用户, assistant 助手, tool 工具, system 系统',
    content       mediumtext      null                    comment '消息正文; MEDIUMTEXT 上限 16MB, TEXT 只有 64KB 会截断',
    tool_name     varchar(255)    null                    comment '工具名: 用于区分不同工具的消息',
    tool_args     json            null                    comment '工具入参; JSON 类型会自动校验格式',
    tool_call_id  varchar(255)    null                    comment '工具调用 ID: 回环时绑定 AIMessage.tool_calls <-> ToolMessage',
    token_count   int unsigned    not null default 0      comment '本条 token 数: 用于压缩判断与计费',
    created_at    datetime(3)     not null default current_timestamp(3) comment '创建时间',
    deleted_at    datetime(3)     null                    comment '软删除: NULL=未删除',
    primary key (id),
    unique key uk_messages_session_seq (session_id, seq),
    constraint fk_messages_session foreign key (session_id) references sessions (id) on delete cascade
) engine=innodb default charset=utf8mb4 collate=utf8mb4_0900_ai_ci comment='消息表';

-- ---------- 4. 审计日志表 ----------
create table if not exists audit_logs (
    id           bigint unsigned not null auto_increment comment '内部主键',
    user_id      bigint unsigned null                    comment '可为空: 未登录 / 系统级调用',
    session_id   char(36)        null                    comment '所属会话 (引用 sessions.id = thread_id)',
    tool         varchar(64)     not null                comment '工具名',
    subject      varchar(512)    null                    comment '裁决对象 (permission._subject 的输出)',
    decision     enum('allow', 'deny', 'ask') not null   comment '裁决结果三态',
    client_ip    varchar(45)     null                    comment 'IPv6 最长 45 字符',
    created_at   datetime(3)     not null default current_timestamp(3) comment '裁决时间',
    primary key (id),
    key idx_audit_user_time (user_id, created_at),
    key idx_audit_decision (decision, created_at),
    constraint fk_audit_user foreign key (user_id) references users (id) on delete set null,
    constraint fk_audit_session foreign key (session_id) references sessions (id) on delete set null
) engine=innodb default charset=utf8mb4 collate=utf8mb4_0900_ai_ci comment='权限裁决审计表';

-- ---------- 5. 配额配置表 ----------
create table if not exists quotas (
    user_id                  bigint unsigned   not null comment '用户 ID, 同时作为主键 (与用户 1:1)',
    daily_token_limit        int unsigned      not null default 200000 comment '每日 token 上限',
    daily_request_limit      int unsigned      not null default 200    comment '每日请求上限',
    qps_limit                smallint unsigned not null default 2      comment '每秒请求上限',
    concurrent_session_limit smallint unsigned not null default 5      comment '同时活跃会话数上限',
    updated_at               datetime(3)       not null default current_timestamp(3)
                             on update current_timestamp(3) comment '更新时间',
    primary key (user_id),
    constraint fk_quotas_user foreign key (user_id) references users (id) on delete cascade
) engine=innodb default charset=utf8mb4 collate=utf8mb4_0900_ai_ci comment='用户配额表';

-- ---------- 6. 每日用量表 ----------
create table if not exists usage_daily (
    id            bigint unsigned not null auto_increment comment '内部主键',
    user_id       bigint unsigned not null                comment '用户 ID',
    usage_date    date            not null                comment 'UTC 日期',
    used_tokens   bigint unsigned not null default 0      comment '当日累计 token',
    used_requests int unsigned    not null default 0      comment '当日累计请求数',
    tool_calls    int unsigned    not null default 0      comment '当日工具调用次数',
    denied_calls  int unsigned    not null default 0      comment '被权限拦截的次数',
    updated_at    datetime(3)     not null default current_timestamp(3)
                  on update current_timestamp(3) comment '更新时间',
    primary key (id),
    unique key uk_usage_user_date (user_id, usage_date),
    constraint fk_usage_user foreign key (user_id) references users (id) on delete cascade
) engine=innodb default charset=utf8mb4 collate=utf8mb4_0900_ai_ci comment='每日用量统计表';

-- ---------- 7. 命令确认挂起表 ----------
-- ASK 三态的安全闸：Agent 产生 NEED_CONFIRM 时 register 登记 (session, user, command) 并
-- 签发一次性 token；/chat/confirm 必须 consume (四元组全匹配, 校验即删除) 才放行执行。
-- 修复点：没有这张表时，任何登录用户可直接 POST decision=allow 绕过确认弹框执行任意命令。
create table if not exists confirm_pending (
    token      char(43)        not null                comment '一次性凭据: secrets.token_urlsafe(32) 固定生成 43 字符, 定长 char 更省主键索引',
    session_id char(36)        not null                comment '所属会话 (引用 sessions.id): 外键类型/符号必须与被引用列一致',
    user_id    bigint unsigned not null                comment '归属用户 (引用 users.id): token 换人/换会话即无效',
    command    text            not null                comment '登记时的命令原文: consume 时全等比对, 防偷换命令',
    created_at datetime(3)     not null default current_timestamp(3) comment '登记时间: 超时(10 分钟)可在 register 时顺手清理作废',
    primary key (token),
    constraint fk_confirm_session foreign key (session_id) references sessions (id) on delete cascade,
    constraint fk_confirm_user foreign key (user_id) references users (id) on delete cascade
) engine=innodb default charset=utf8mb4 collate=utf8mb4_0900_ai_ci comment='ASK 挂起登记表: 一次性 token 防绕过确认';

-- ---------- 8. 验证码表 ----------
-- 邮箱 / 手机号 OTP 注册与找回密码的凭据存储。
-- 安全约束（四条, 缺一条都会让 6 位码形同虚设）:
--   ① 只存 HMAC-SHA256 摘要: 明文码永不入库, 拖库/备份泄露都无法直接复用;
--   ② scene 场景隔离: register 的码不能拿去走 reset_password, 杜绝跨流程提权;
--   ③ attempts 计数: 6 位码只有 10^6 空间, 不限次数即可被爆破, 达上限直接作废;
--   ④ consumed_at 一次性: 校验成功后用单条 UPDATE 原子标记, 防重放。
-- 故意不加外键到 users: 注册场景 target 是"尚不存在的用户", 加外键会让插入失败。
create table if not exists verification_codes (
    id          bigint unsigned     not null auto_increment comment '内部主键: 自增单调, 用作"最新一条"的稳定排序键 (created_at 同毫秒会并列)',
    target      varchar(320)        not null                comment '接收方标识: 小写化邮箱 或 E.164 手机号',
    channel     enum('email', 'sms') not null               comment '通道: email 邮件, sms 短信',
    scene       enum('register', 'reset_password', 'bind') not null comment '场景: 同一 target 的码禁止跨流程复用',
    code_hash   char(64)            not null                comment 'HMAC-SHA256 十六进制摘要, 定长 64 字符: 明文码永不入库',
    attempts    tinyint unsigned    not null default 0      comment '校验失败次数: 达到上限(5)直接作废, 防爆破',
    expires_at  datetime(3)         not null                comment '过期时间 = 签发时间 + 5 分钟',
    consumed_at datetime(3)         null                    comment '消费时间: 非空即已使用(一次性), 校验成功时原子写入',
    ip          varchar(45)         null                    comment '来源 IP: IPv6 最长 45 字符, 用于按 IP 维度限频',
    created_at  datetime(3)         not null default current_timestamp(3) comment '签发时间: 限频窗口(cool down / 每小时条数)靠它统计',
    primary key (id),
    -- 取"某 target 某 scene 最新一条"走这条索引: 等值两列 + 主键倒序, 扫一行即返回
    key idx_vc_lookup (target, scene, id),
    -- 按 IP 统计单位时间签发量: 防换 target 轰炸短信通道
    key idx_vc_ip (ip, created_at),
    -- 定期清理过期码: 没有这条索引时 delete ... where expires_at < ? 会全表扫
    key idx_vc_expire (expires_at)
) engine=innodb default charset=utf8mb4 collate=utf8mb4_0900_ai_ci comment='验证码表: 只存摘要, 一次性消费';
