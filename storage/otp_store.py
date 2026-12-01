"""otp_store.py — 邮箱/手机号验证码的签发与核验（OTP: One-Time Password, 一次性口令）

职责边界:
  issue()           限频三层闸 → 生成 6 位码 → 存 HMAC 摘要 → 返回明文码供外发
  verify()          取最新未消费码 → 比对摘要 → 成功原子消费 / 失败累加 attempts
  cleanup_expired() 清理过期记录

刻意不做的事:
  不发信（core/notifier.py）、不建账号不改密码（storage/user_store.py）、
  不判断账号是否存在（api/auth.py 的业务分支）。

依赖: storage/db.py 的 query / execute；标准库 hmac / hashlib / secrets / os / datetime
"""

import hashlib
import hmac
import os
import secrets
from datetime import datetime, timedelta, timezone
from storage.db import execute, query


class OtpRateLimited(Exception):
    """限频触发。retry_after 单位秒，上层转 429 + Retry-After 响应头。"""
    def __init__(self, retry_after: int):
        super().__init__(f"请求过于频繁，请 {retry_after} 秒后重试")
        self.retry_after = max(int(retry_after), 1)


def _env_int(name: str, default: int) -> int:
    """读整数环境变量：缺失或非法一律回退默认值，不让配置笔误把服务打挂。"""
    raw = os.environ.get(name)
    if raw is None or not raw.strip():
        return default
    try:
        return int(raw)
    except ValueError:
        return default
def _cfg() -> dict:
    """
    每次调用现读环境变量，而不是模块级常量。
    原因：模块级常量在 import 那一刻定型，测试里 monkeypatch.setenv 改不动它，
    只能 reload 模块（副作用不可控）。现读的代价是一次 os.environ 字典查找，可忽略。
    """
    return {
        "ttl": _env_int("AGENT_OTP_TTL_SECONDS", 300),
        "max_attempts": _env_int("AGENT_OTP_MAX_ATTEMPTS", 5),
        "cooldown": _env_int("AGENT_OTP_COOLDOWN_SECONDS", 60),
        "per_target": _env_int("AGENT_OTP_HOURLY_PER_TARGET", 5),
        "per_ip": _env_int("AGENT_OTP_HOURLY_PER_IP", 20),
    }
def _secret() -> bytes:
    """HMAC 密钥：独立于 AGENT_JWT_SECRET，用途分离。
    不在 import 期强校验，而是首次使用时报错 —— 与 storage/db.py 惰性建池同理：
    import 期抛异常会让任何间接 import 本模块的测试在收集阶段就炸。
    """
    raw = os.environ.get("AGENT_OTP_SECRET")
    if not raw:
        raise RuntimeError(
            "缺少环境变量 AGENT_OTP_SECRET。请设置一个足够长的随机串，例如：\n"
            '  python -c "import secrets; print(secrets.token_urlsafe(32))"'
        )
    return raw.encode("utf-8")

def normalize_target(target: str, channel: str) -> str:
    """把用户输入的接收方标识规范化成落库形式。

    邮箱统一小写：大小写不同的同一邮箱必须被视为同一账号，否则可以靠改大小写绕过限频。
    手机号转 E.164：+ 国家码 + 号码，去掉空格与连字符；不带 + 时默认补 +86。
    只做形态校验，不做完整 RFC 5322 校验 —— 用正则"验证邮箱真伪"在原理上做不到，
    唯一可靠的验证手段就是发一封带验证码的邮件。
    """
    value = (target or "").strip()
    if not value:
        raise ValueError("target 不能为空")
    if channel == "email":
        value = value.lower()
        local, sep, domain = value.partition("@")
        if not sep or not local or not domain or "." not in domain or "@" in domain:
            raise ValueError("邮箱格式不正确")
        return value
    elif channel == "sms":
        digits = value.replace(" ", "").replace("-", "")
        if not digits.startswith("+"):
            digits = "+86" + digits
        number = digits[1:]
        if not number.isdigit() or not 8 <= len(number) <= 15:
            raise ValueError("手机号格式不正确")
        return digits

    raise ValueError("channel 只支持 email 或 sms")

def _digest(target: str, scene: str, code: str) -> str:
    """HMAC-SHA256 摘要: target/scene/code 绑进同一报文, 明文码永不入库。"""
    message = f"{target}|{scene}|{code}".encode("utf-8")
    mac = hmac.new(_secret(), message, hashlib.sha256)
    return mac.hexdigest()


def _as_utc(moment: datetime) -> datetime:
    """MySQL DATETIME 不带时区, 驱动返回 naive datetime; 连接 init_command 已把
    会话时区设为 +00:00, 所以库里存的值就是 UTC, 只是驱动不告知 —— 这里补上
    tzinfo, 否则 aware 与 naive 相减直接抛 TypeError。"""
    return moment if moment.tzinfo else moment.replace(tzinfo=timezone.utc)


def issue(target: str, channel: str, scene: str, ip: str | None = None) -> str:
    """签发一枚验证码, 返回明文码(只供外发, 绝不落库)。

    三层限频闸(从便宜到贵), 生成与落库放在所有闸之后 —— 被拦时绝不消耗随机数、
    绝不写行:
      ① 冷却闸: 同 (target, scene) 最近一次签发在 cooldown 秒内 → 拒绝
      ② target 小时闸: 同 (target, scene) 近 1 小时 ≥ per_target 条 → 拒绝
      ③ IP 小时闸: 同 ip 近 1 小时 ≥ per_ip 条 → 拒绝(防换 target 轰炸通道)
    限频键必须用 target 而非 user_id: 注册场景下用户尚不存在, 没有 id 可用;
    且注册码与重置码互不阻塞, 所以每条闸都带 scene 条件。
    """
    normalized = normalize_target(target, channel)
    cfg = _cfg()
    now = datetime.now(timezone.utc)
    hour_ago = now - timedelta(hours=1)

    # 闸 ① 冷却闸: 取同 (target, scene) 最新一条, 与 now 比间隔
    last = query(
        "select created_at from verification_codes "
        "where target=%s and scene=%s order by id desc limit 1",
        (normalized, scene),
    )
    if last:
        elapsed = (now - _as_utc(last[0]["created_at"])).total_seconds()
        if elapsed < cfg["cooldown"]:
            raise OtpRateLimited(int(cfg["cooldown"] - elapsed) + 1)

    # 闸 ② target 小时闸: 一条 SQL 同时拿条数与最早时间
    recent = query(
        "select count(*) as n, min(created_at) as first_at from verification_codes "
        "where target=%s and scene=%s and created_at >= %s",
        (normalized, scene, hour_ago),
    )[0]
    if int(recent["n"]) >= cfg["per_target"]:
        retry = int(3600 - (now - _as_utc(recent["first_at"])).total_seconds()) + 1
        raise OtpRateLimited(retry)

    # 闸 ③ IP 小时闸: ip 为 None(本地测试/内部调用)时整闸跳过
    if ip:
        by_ip = query(
            "select count(*) as n, min(created_at) as first_at from verification_codes "
            "where ip=%s and created_at >= %s",
            (ip, hour_ago),
        )[0]
        if int(by_ip["n"]) >= cfg["per_ip"]:
            retry = int(3600 - (now - _as_utc(by_ip["first_at"])).total_seconds()) + 1
            raise OtpRateLimited(retry)

    # 生成 6 位码: secrets 走 os.urandom(密码学安全), :06d 强制前导零补齐 6 位
    code = f"{secrets.randbelow(1_000_000):06d}"
    execute(
        "insert into verification_codes "
        "(target, channel, scene, code_hash, expires_at, ip) "
        "values (%s, %s, %s, %s, %s, %s)",
        (normalized, channel, scene, _digest(normalized, scene, code),
         now + timedelta(seconds=cfg["ttl"]), ip),
    )
    # 顺手清理: 摊在写路径上, 不必为清理单独起定时任务; 保留 1 天供排障
    cleanup_expired()
    return code


def cleanup_expired(keep_days: int = 1) -> int:
    """删除过期超过 keep_days 天的记录, 返回删除行数。

    保留一段时间而不是即时删: 出问题时能看到"用户确实发过码、几分钟后过期",
    比库里一片空白好定位; 定时任务可传 0 做激进清理。走 idx_vc_expire, 不全表扫。
    """
    cutoff = datetime.now(timezone.utc) - timedelta(days=max(int(keep_days), 0))
    return execute("delete from verification_codes where expires_at < %s", (cutoff,))


def verify(target: str, channel: str, scene: str, code: str) -> bool:
    """校验并一次性消费"""
    normalized = normalize_target(target, channel)
    digest = _digest(normalized, scene, code)
    sql="select id, code_hash, expires_at from verification_codes where target = %s and scene = %s and consumed_at is null order by id desc limit 1"
    rows = query(sql, (normalized, scene))
    if not rows: 
        return False
    row = rows[0]
    now = datetime.now(timezone.utc)
    if _as_utc(row["expires_at"]) < now:
        return False
    # 摘要比对(恒定时间, 防时序攻击)
    if not hmac.compare_digest(row["code_hash"], digest):
        cfg = _cfg()
        # 注意: MySQL 的 UPDATE 赋值从左到右执行, 后面的赋值读到的是前面已更新的值。
        # 所以这里的 attempts 已是 +1 之后的值, 条件直接写 attempts >= max_attempts。
        execute(
            "update verification_codes "
            "set attempts = attempts + 1, "
            "consumed_at = if(attempts >= %s, now(6), consumed_at) "
            "where id = %s and consumed_at is null",
            (cfg["max_attempts"], row["id"]),
        )
        return False
    # 原子消费: 条件写在 where 里, 靠受影响行数判断是否抢到
    affected = execute(
        "update verification_codes"
        " set consumed_at = now(6)"
        " where id = %s and consumed_at is null",
        (row["id"],),
    )
    return affected == 1


