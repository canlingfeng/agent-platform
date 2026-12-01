"""鉴权路由：发送验证码 / 注册 / 找回密码 / 登录。

注册与登录都不需要 token（否则没法登录）。登录成功后返回 JWT，
后续请求在 Header 带 `Authorization: Bearer <token>`。

安全边界（生产）：
  - 发码限频由 otp_store 的三层闸负责，429 带 Retry-After 响应头；
  - 注册/登录/找回密码失败一律不泄露"账号是否存在"（防枚举）；
  - 验证码明文只在服务端内存中流转，任何响应体都不含 code。
"""
from fastapi import APIRouter, HTTPException, Request, status

from api.deps import create_access_token
from api.schemas import (
    LoginRequest,
    RegisterRequest,
    ResetPasswordRequest,
    SendCodeRequest,
    TokenResponse,
)
from core import notifier
from storage import otp_store, user_store

router = APIRouter(prefix="/api/v1/auth", tags=["auth"])


@router.post("/send-code")
def send_code(req: SendCodeRequest, request: Request):
    """发验证码：限频闸 → 生成 → 外发。成功只回 ok，绝不回明文码。

    IP 取 request.client.host（反代后是代理 IP，生产需配 X-Forwarded-For
    可信代理中间件，否则所有用户共用一个 IP 闸）。
    """
    ip = request.client.host if request.client else None
    try:
        code = otp_store.issue(req.email, "email", req.scene, ip=ip)
    except otp_store.OtpRateLimited as e:
        # 429 + Retry-After：前端据此校正倒计时，不以本地计时为准
        raise HTTPException(
            status_code=status.HTTP_429_TOO_MANY_REQUESTS,
            detail={"error": "rate_limited", "message": str(e),
                    "retry_after": e.retry_after},
            headers={"Retry-After": str(e.retry_after)},
        )
    except ValueError as e:
        # 邮箱格式错误：normalize_target 抛 ValueError
        raise HTTPException(
            status_code=status.HTTP_400_BAD_REQUEST,
            detail={"error": "invalid_target", "message": str(e)},
        )

    # 发信失败不删库里的码（见 notifier docstring 的安全取舍）：
    # 让异常冒泡成 500 并记日志，管理员能发现配置问题，用户重试会撞冷却闸——
    # 这比"删码让用户无限重发"更安全。
    notifier.send_code("email", req.email, code, req.scene)
    return {"ok": True}


@router.post("/register", response_model=TokenResponse)
def register(req: RegisterRequest):
    """注册：先核验验证码，再建号。码错/过期 → 400；身份冲突 → 409。"""
    # verify 内部会 normalize_target 并一次性消费码，大小写变体同样能对上
    if not otp_store.verify(req.email, "email", "register", req.code):
        raise HTTPException(
            status_code=status.HTTP_400_BAD_REQUEST,
            detail={"error": "invalid_code", "message": "验证码错误或已过期"},
        )
    try:
        user = user_store.create_with_identity(
            req.username, req.password, email=req.email, phone=None
        )
    except ValueError as e:
        # 缺身份兜底（理论上到不了，email 已传）
        raise HTTPException(
            status_code=status.HTTP_400_BAD_REQUEST,
            detail={"error": "invalid_identity", "message": str(e)},
        )
    if user is None:
        # 统一 409，不区分是用户名/邮箱冲突（防枚举）
        raise HTTPException(
            status_code=status.HTTP_409_CONFLICT,
            detail={"error": "conflict", "message": "注册失败，请更换用户名或邮箱"},
        )
    token = create_access_token(user)
    return TokenResponse(access_token=token, username=user["username"])


@router.post("/reset-password")
def reset_password(req: ResetPasswordRequest):
    """找回密码：核验验证码 → 改密 → token_version+1 吊销全部旧 token。"""
    if not otp_store.verify(req.email, "email", "reset_password", req.code):
        raise HTTPException(
            status_code=status.HTTP_400_BAD_REQUEST,
            detail={"error": "invalid_code", "message": "验证码错误或已过期"},
        )
    # verify 通过但账号不存在：仍回 400 而非 404，避免泄露"该邮箱是否注册"
    user = user_store.find_by_account(req.email)
    if user is None:
        raise HTTPException(
            status_code=status.HTTP_400_BAD_REQUEST,
            detail={"error": "invalid_code", "message": "验证码错误或已过期"},
        )
    ok = user_store.update_password(user["id"], req.new_password)
    if not ok:
        raise HTTPException(
            status_code=status.HTTP_400_BAD_REQUEST,
            detail={"error": "update_failed", "message": "密码更新失败"},
        )
    # 不返回 token：改密后强制用户重新登录（旧 token 已被吊销）
    return {"ok": True}


@router.post("/login", response_model=TokenResponse)
def login(req: LoginRequest):
    """登录：account 支持用户名/邮箱/手机号。失败一律 401，不泄露账号是否存在。"""
    # authenticate_account 内部对"查不到用户"也走一次 bcrypt 空校验，
    # 让响应时间与"用户存在但密码错"一致，防时序侧信道探测账号是否存在。
    user = user_store.authenticate_account(req.account, req.password)
    if user is None:
        raise HTTPException(
            status_code=status.HTTP_401_UNAUTHORIZED,
            detail="账号或密码错误",
        )
    token = create_access_token(user)
    return TokenResponse(access_token=token, username=user["username"])
