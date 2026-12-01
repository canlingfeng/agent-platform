"""
user_store.py — 多租户用户体系（注册 / 登录 / 配额 / 会话持久化）
依赖：db.py（query / execute / transaction）、bcrypt、uuid
设计要点：
  - 密码 bcrypt 哈希（绝不明文）
  - 对外 ID 用 uuid4（防枚举 / IDOR）
  - 注册 = users + quotas 同一事务（原子）
  - 每日用量 ON DUPLICATE KEY UPDATE 幂等累加
  - 会话归属 user_id（多租户隔离），读会话必须同时绑 id + user_id（防越权）
"""
import uuid
import bcrypt
from datetime import datetime, timezone
from pymysql.err import IntegrityError
from storage.db import query, execute, transaction

def hash_password(password: str) -> str:
    """哈希密码"""
    salt = bcrypt.gensalt()
    hashed = bcrypt.hashpw(password.encode("utf-8"), salt)
    return hashed.decode("utf-8")

def verify_password(password: str, hashed: str) -> bool:
    return bcrypt.checkpw(password.encode("utf-8"), hashed.encode("utf-8"))

def register(username: str, password: str) -> dict | None:
    """注册。返回新用户 dict；用户名冲突或并发抢注冲突返回 None（上层 auth.py 转 409）。

    并发安全：先 SELECT 做快速预判（减少冲突窗口），真正落库包在事务里，
    捕 IntegrityError（uk_users_username 唯一键冲突）——两个并发同名注册，
    SELECT 都查不到，但只有一个 INSERT 能成功，另一个撞唯一键被回滚，
    这里捕获后返回 None，上层统一回 409，不会出现 500。
    """
    if query("select * from users where username=%s", (username,)):
        return None
    pw_hash = hash_password(password)
    user_uuid = str(uuid.uuid4())
    try:
        with transaction() as cur:
            cur.execute(
                "INSERT INTO users (uuid, username, password_hash, role, status) "
                "VALUES (%s, %s, %s, 'user', 1)",
                (user_uuid, username, pw_hash),
            )
            user_id = cur.lastrowid
            cur.execute(
                "INSERT INTO quotas (user_id) VALUES (%s)", (user_id,)
            )
    except IntegrityError:
        return None
    return get_user_by_uuid(user_uuid)

def authenticate(username: str, password: str) -> dict | None:
    rows = query("SELECT * FROM users WHERE username=%s", (username,))
    if not rows:
        return None
    user = rows[0]
    if not verify_password(password, user["password_hash"]):
        return None
    # 禁用用户（status=0）一律拒绝登录，密码正确也不放行
    if user.get("status") != 1:
        return None
    execute("UPDATE users SET last_login_at=%s WHERE id=%s",
            (datetime.now(timezone.utc), user["id"]))
    return get_user_by_uuid(user["uuid"])


def authenticate_account(account: str, password: str) -> dict | None:
    """多态登录认证：account 可为用户名 / 邮箱 / 手机号。

    返回安全字段 dict（含 token_version 供 JWT 签发），失败一律 None。

    时序防护：查不到用户时也执行一次 bcrypt 校验（用一个固定的假哈希），
    让"账号不存在"与"密码错误"两条路径耗时接近，防攻击者用响应时间差
    枚举账号是否存在（timing attack，时序侧信道）。
    """
    # 假哈希对应一个随机密码，永远校验失败，只用于消耗等量的 bcrypt 计算
    dummy_hash = "$2b$12$C6UzMDM.H6dfI/f/IKcEe.6ugbs8wcuZ9lv2.ZJEqMk.xiMQhJHi"
    value = (account or "").strip()
    if not value:
        verify_password(password, dummy_hash)
        return None
    probe = value.lower()
    rows = query(
        "SELECT id, uuid, username, password_hash, status, token_version "
        "FROM users WHERE username=%s or email=%s or phone=%s",
        (value, probe, probe),
    )
    user = rows[0] if rows else None
    hashed = user["password_hash"] if user else dummy_hash
    ok = verify_password(password, hashed)
    if user is None or not ok or user.get("status") != 1:
        return None
    execute("UPDATE users SET last_login_at=%s WHERE id=%s",
            (datetime.now(timezone.utc), user["id"]))
    return get_user_by_uuid(user["uuid"])


def get_user_by_uuid(user_uuid: str) -> dict | None:
    # 带 email/email_verified：登录响应据此判断是否需要引导绑定邮箱（needs_bind）
    rows = query("SELECT id, uuid, username, email, email_verified, role, status, "
                 "token_version, created_at FROM users WHERE uuid=%s", (user_uuid,))
    return rows[0] if rows else None


def get_user_by_id(user_id: int) -> dict | None:
    """按内部主键 id 取用户（JWT 解析出 sub=user_id 后用）。只返回安全字段。"""
    rows = query("SELECT id, uuid, username, email, email_verified, role, status, "
                 "token_version, created_at FROM users WHERE id=%s", (user_id,))
    return rows[0] if rows else None


def check_quota(user_id: int) -> bool:
    today = datetime.now(timezone.utc).date()
    q = query("SELECT * FROM quotas WHERE user_id=%s", (user_id,))
    if not q:
        return False
    usage = query("SELECT * FROM usage_daily WHERE user_id=%s AND usage_date=%s",
                  (user_id, today))
    used = usage[0] if usage else {"used_tokens": 0, "used_requests": 0}
    return (used["used_tokens"] < q[0]["daily_token_limit"]
            and used["used_requests"] < q[0]["daily_request_limit"])


def record_usage(user_id: int, tokens: int = 0, requests: int = 1,
                 tool_calls: int = 0, denied_calls: int = 0) -> None:
    today = datetime.now(timezone.utc).date()
    execute(
        "INSERT INTO usage_daily "
        "(user_id, usage_date, used_tokens, used_requests, tool_calls, denied_calls) "
        "VALUES (%s, %s, %s, %s, %s, %s) AS new "
        "ON DUPLICATE KEY UPDATE "
        "used_tokens = usage_daily.used_tokens + new.used_tokens, "
        "used_requests = usage_daily.used_requests + new.used_requests, "
        "tool_calls = usage_daily.tool_calls + new.tool_calls, "
        "denied_calls = usage_daily.denied_calls + new.denied_calls",
        (user_id, today, tokens, requests, tool_calls, denied_calls),
    )

def consume_quota(user_id: int, requests: int = 1, tokens: int = 0) -> bool:
    """原子地校验+扣减当日配额：够则扣返回 True，不够则回滚返回 False。
    替换原先 check_quota()(读) 与 record_usage()(写) 分离导致的 TOCTOU 竞态：
    原来"读配额 →（中间隔一次 LLM 调用）→ 写用量"两步不在同一事务，并发请求
    可双双过闸；这里用 SELECT ... FOR UPDATE 悲观锁把"查+扣"锁进同一事务。
    """
    class _OverQuota(Exception):
        pass
    today = datetime.now(timezone.utc).date()
    try:
        with transaction() as cur:
            # ① 悲观锁：锁住本用户今日的用量行，防止并发请求同时读到旧值双双过闸
            cur.execute(
                "SELECT used_tokens, used_requests FROM usage_daily "
                "WHERE user_id=%s AND usage_date=%s FOR UPDATE",
                (user_id, today),
            )
            row = cur.fetchone()
            if row is None:
                # 今日首请求：先占位建行（0,0），让 FOR UPDATE 有行可锁
                cur.execute(
                    "INSERT INTO usage_daily (user_id, usage_date, used_tokens, used_requests) "
                    "VALUES (%s, %s, 0, 0)",
                    (user_id, today),
                )
                row = {"used_tokens": 0, "used_requests": 0}
            # ② 读配额（同一连接，无需再加锁）：配额行与用量行是 1:1，不会被并发改
            cur.execute(
                "SELECT daily_token_limit, daily_request_limit FROM quotas WHERE user_id=%s",
                (user_id,),
            )
            q = cur.fetchone()
            if not q:
                return False
            # ③ 判定超支：剩余额度不够就抛异常 → transaction() 的 except 回滚（锁释放）
            if (row["used_tokens"] + tokens > q["daily_token_limit"]
                    or row["used_requests"] + requests > q["daily_request_limit"]):
                raise _OverQuota
            # ④ 扣减：同一行 ON DUPLICATE KEY UPDATE 原子累加（行已存在，走 UPDATE 分支）
            cur.execute(
                "INSERT INTO usage_daily "
                "(user_id, usage_date, used_tokens, used_requests) "
                "VALUES (%s, %s, %s, %s) AS new "
                "ON DUPLICATE KEY UPDATE "
                "used_tokens = usage_daily.used_tokens + new.used_tokens, "
                "used_requests = usage_daily.used_requests + new.used_requests",
                (user_id, today, tokens, requests),
            )
            return True
    except _OverQuota:
        return False
def get_usage_today(user_id: int) -> dict:
    """查询本用户「今日」用量与配额上限（单请求限额 + 前端展示共用同一入口）。

    设计要点：
      - quotas 当左表、usage_daily 当右表：今日可能一次请求都还没有（无用量行），
        左连接保证即使没有用量记录也能拿到配额上限，而不是返回空列表。
      - COALESCE 把 NULL 折成 0，调用方拿到的一定是整数，不需要再判空。
      - UTC 日期与 consume_quota / record_usage 完全一致，避免跨时区导致
        「今天的额度被算到明天」。
      - 返回结构恒定：该用户没有配额行（数据异常）时返回全 0，
        让上层 fail-closed（剩余 0 直接拒绝），而不是抛异常把 500 暴露给前端。
    """
    today=datetime.now(timezone.utc).date()
    rows=query(
    "SELECT q.daily_token_limit AS limit_tokens, "
    "       q.daily_request_limit AS limit_requests, "
    "       COALESCE(u.used_tokens, 0) AS used_tokens, "
    "       COALESCE(u.used_requests, 0) AS used_requests "
    "FROM quotas q "
    "LEFT JOIN usage_daily u "
    "       ON u.user_id = q.user_id AND u.usage_date = %s "
    "WHERE q.user_id = %s",
    (today, user_id),
    )
    if not rows:
        return {"used_tokens": 0, "used_requests": 0,
                "limit_tokens": 0, "limit_requests": 0, "remaining_tokens": 0}
    r=rows[0]
    used_tokens=int(r["used_tokens"])
    limit_tokens = int(r["limit_tokens"])
    return {
        "used_tokens": used_tokens,
        "used_requests": int(r["used_requests"]),
        "limit_tokens": limit_tokens,
        "limit_requests": int(r["limit_requests"]),
        # 无符号下界：用量若因历史脏数据超过上限，也不能把负数传给前端
        "remaining_tokens": max(limit_tokens - used_tokens, 0),
    }
def create_session(user_id: int, title: str = "") -> str:
    session_id = str(uuid.uuid4())
    execute("INSERT INTO sessions (id, user_id, title) VALUES (%s, %s, %s)",
            (session_id, user_id, title))
    return session_id


def list_sessions(user_id: int) -> list[dict]:
    return query(
        "SELECT id, title, created_at, updated_at FROM sessions "
        "WHERE user_id=%s AND deleted_at IS NULL ORDER BY updated_at DESC",
        (user_id,),
    )



def get_session_for_user(session_uuid: str, user_id: int) -> dict | None:
    rows = query(
        "SELECT id, user_id, title, summary, created_at FROM sessions "
        "WHERE id=%s AND user_id=%s AND deleted_at IS NULL",
        (session_uuid, user_id),
    )
    return rows[0] if rows else None

def update_session_summary(session_id: str, summary: str) -> None:
    """回写压缩摘要到 sessions.summary（长期记忆的持久化）"""
    execute("UPDATE sessions SET summary=%s WHERE id=%s", (summary, session_id))


def touch_session(session_id: str, user_id: int) -> None:
    """刷新会话的 updated_at，让"最近活跃"的会话排到列表前面。

    背景：消息实际写进 LangGraph 的 checkpointer，sessions 表不会被碰，
    而 list_sessions 按 updated_at DESC 排序（并建了 idx_sessions_user 索引），
    不主动更新的话列表顺序会停留在创建顺序，索引也形同虚设。

    必须同时带 user_id——只按 session_id 更新等于放弃租户隔离，
    调用方传错 id 就能改到别人的会话。
    """
    execute(
        "UPDATE sessions SET updated_at=CURRENT_TIMESTAMP(3) WHERE id=%s AND user_id=%s",
        (session_id, user_id),
    )


def delete_session(session_id: str, user_id: int) -> bool:
    """软删除会话：deleted_at 置时间戳，列表与所有访问路径立即消失。

    为什么软删：list_sessions / get_session_for_user 都过滤 deleted_at IS NULL，
    置了时间戳即等效"消失"，但数据留库可审计（与 audit_logs 留存思路一致）。
    必须同时带 user_id——与 touch_session 同理，只按 session_id 删等于放弃租户隔离。
    返回是否真的删了一行（False = 不存在 / 已删 / 不是你的）。
    """
    affected = execute(
        "UPDATE sessions SET deleted_at=CURRENT_TIMESTAMP(3) "
        "WHERE id=%s AND user_id=%s AND deleted_at IS NULL",
        (session_id, user_id),
    )
    return affected > 0

def find_by_account(account: str) -> dict|None :
    """ 按 username / email / phone 三者之一查用户（登录多态入口）。
    返回安全字段（不含 password_hash）；查不到返回 None。
    手机号要求调用方传入已归一化的 E.164 形式（+国家码号码），
    归一化统一在 otp_store.normalize_target 完成，本层只认结果。
    """
    value=(account or "").strip()
    if not value:
        return None
    probe=value.lower()
    rows = query(
        "select id, uuid, username, email, phone, role, status, token_version, created_at "
        "from users where username = %s or email = %s or phone = %s",
        (value, probe, probe),
    )
    return rows[0] if rows else None


def create_with_identity(username: str, password: str, email: str | None = None,
                         phone: str | None = None) -> dict | None:
    """带身份创建用户（邮箱/手机号注册主路径）。

    契约：调用前必须已完成 OTP 验证（otp_store.verify 返回 True），
    因此这里直接把 email_verified / phone_verified 置 1。
    直接调用本函数而跳过验证 = 越权注册。

    返回新用户安全字段 dict；username/email/phone 任一冲突返回 None（上层转 409）。
    email 归一化为小写，空白与 None 一律折成 NULL（避免空串占用唯一索引）。
    """
    email=(email or "").strip().lower() or None
    phone=(phone or "").strip() or None
    if not email and not phone:
        raise ValueError("必须提供邮箱或手机号")
    if query(
        "select id from users where username=%s or email=%s or phone=%s",
        (username, email, phone),
    ):
        return None
    pw_hash = hash_password(password)
    user_uuid = str(uuid.uuid4())
    try:
        with transaction() as cur:
            cur.execute(
                "INSERT INTO users "
                "(uuid, username, password_hash, email, email_verified, "
                " phone, phone_verified, role, status) "
                "VALUES (%s, %s, %s, %s, %s, %s, %s, 'user', 1)",
                (user_uuid, username, pw_hash, email,
                 1 if email else 0, phone, 1 if phone else 0),
            )
            user_id = cur.lastrowid
            cur.execute("INSERT INTO quotas (user_id) VALUES (%s)", (user_id,))
    except IntegrityError:
        return None
    return get_user_by_uuid(user_uuid)

def update_password(user_id:int,new_password:str)->bool:
    """改密：同一原子操作 +1 token_version，吊销该用户全部已签发 JWT。

    契约：收明文，本函数负责哈希，保证落库必是 bcrypt 串。
    JWT 无状态、服务端不查库即认，改密意味旧凭据环境可能不安全，
    故必须同时递增版本号——校验侧比对 payload["ver"] 与 users.token_version，
    不一致即 401，一次更新实现全端登出。
    返回 False 表示 user_id 不存在。
    """
    pw_hash=hash_password(new_password)
    affected = execute(
        "UPDATE users SET password_hash = %s, token_version = token_version + 1 "
        "WHERE id = %s",
        (pw_hash, user_id),
    )
    return affected>0


def bind_email(user_id: int, email: str) -> str:
    """给已登录用户绑定邮箱（绑定前验证码已证明该邮箱可用）。

    返回："ok" 成功 / "already" 该用户已有邮箱 / "conflict" 邮箱被他人占用。
    用条件 UPDATE（email IS NULL）做原子再校验，防并发重复绑定覆盖老邮箱：
    即使两个请求同时进来，只有第一个能把 NULL 改成值，第二个 affected=0。
    唯一键冲突（uk_users_email）由 IntegrityError 兜底，避免"先查后写"竞态。
    """
    normalized = (email or "").strip().lower()
    if not normalized:
        raise ValueError("邮箱不能为空")
    try:
        affected = execute(
            "UPDATE users SET email = %s, email_verified = 1 "
            "WHERE id = %s AND email IS NULL",
            (normalized, user_id),
        )
    except IntegrityError:
        return "conflict"
    return "ok" if affected == 1 else "already"


if __name__ == "__main__":
    uname = f"smoke_{uuid.uuid4().hex[:8]}"
    u = register(uname, "Passw0rd!")
    print("register ->", u)
    a = authenticate(uname, "Passw0rd!")
    print("authenticate ->", a is not None)
    print("check_quota ->", check_quota(a["id"]))
    record_usage(a["id"], tokens=123, requests=1)
    sid = create_session(a["id"], title="测试会话")
    print("list_sessions ->", list_sessions(a["id"]))
    print("get_session_for_user ->", get_session_for_user(sid, a["id"]) is not None)

