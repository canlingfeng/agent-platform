"""API 层 Pydantic 模型：请求/响应体校验与序列化。

为什么用 Pydantic：FastAPI 原生基于 Pydantic v2，所有请求体自动校验类型/必填，
错误时返回标准 422；响应模型自动过滤掉不该外泄的字段（如 password_hash）。
"""
from pydantic import BaseModel, Field


class SendCodeRequest(BaseModel):
    """发送验证码请求。scene 用正则白名单，挡住任意场景注入。"""
    email: str = Field(..., min_length=1, description="接收验证码的邮箱")
    scene: str = Field(..., pattern="^(register|reset_password|bind)$",
                       description="场景：register 注册 / reset_password 找回密码 / bind 绑定邮箱")


class RegisterRequest(BaseModel):
    """注册：必须带邮箱验证码。码错误/过期由 otp_store.verify 判定，不在此校验。"""
    username: str = Field(..., min_length=1, description="登录名")
    password: str = Field(..., min_length=1, description="密码（bcrypt 哈希后落库，绝不明文）")
    email: str = Field(..., min_length=1, description="邮箱（已通过验证码验证）")
    code: str = Field(..., min_length=6, max_length=6, description="6 位邮箱验证码")


class ResetPasswordRequest(BaseModel):
    """找回密码：邮箱 + 验证码 + 新密码。"""
    email: str = Field(..., min_length=1, description="邮箱")
    code: str = Field(..., min_length=6, max_length=6, description="6 位邮箱验证码")
    new_password: str = Field(..., min_length=1, description="新密码")


class LoginRequest(BaseModel):
    """登录：account 支持用户名 / 邮箱 / 手机号三种形态（多态登录）。"""
    account: str = Field(..., min_length=1, description="用户名 / 邮箱 / 手机号")
    password: str


class BindEmailRequest(BaseModel):
    """绑定邮箱：登录态下调用，需带邮箱验证码证明邮箱所有权。"""
    email: str = Field(..., min_length=1, description="要绑定的邮箱")
    code: str = Field(..., min_length=6, max_length=6, description="6 位邮箱验证码")


class TokenResponse(BaseModel):
    access_token: str
    token_type: str = "bearer"
    username: str
    # 未绑定邮箱的老用户：前端据此强制引导到绑定页，否则无法找回密码
    needs_bind_email: bool = False


class MeResponse(BaseModel):
    """当前用户状态：前端 boot 时判断是否强制绑定邮箱（刷新场景）。"""
    username: str
    needs_bind_email: bool


class SessionCreateRequest(BaseModel):
    title: str | None = None


class SessionResponse(BaseModel):
    id: str
    title: str
    created_at: str | None = None


class ChatRequest(BaseModel):
    session_id: str = Field(..., description="目标会话 UUID，同时作为 LangGraph thread_id")
    message: str = Field(..., min_length=1, description="用户输入")
    images: list[str] = Field(
        default_factory=list,
        description="多模态图片：base64 data URI 列表，仅当前模型支持图片时才有值",
    )
class UsageInfo(BaseModel):
    """用量快照：既能描述「本次请求」，也能描述「当日累计」。

    字段含义（前端顶栏与限额提示共用这一份结构）：
      turn_tokens      本次请求消耗的 token（流式路径按本轮增量累计）
      used_tokens      今日已累计消耗
      limit_tokens     每日 token 上限
      used_requests    今日已用请求数
      limit_requests   每日请求数上限
      remaining_tokens 今日剩余额度（已做 0 下界钳制）
      capped           True 表示本次请求因触及单次上限被提前中止
    """
    turn_tokens: int = 0
    used_tokens: int = 0
    limit_tokens: int = 0
    used_requests: int = 0
    limit_requests: int = 0
    remaining_tokens: int = 0
    capped: bool = False


class ChatResponse(BaseModel):
    reply: str
    session_id: str
    # 兼容旧客户端：没有用量信息时为 None，前端按需展示
    usage: UsageInfo | None = None

class MessageResponse(BaseModel):
    role: str
    content: str


class ConfigResponse(BaseModel):
    """前端展示用的运行配置。

    安全边界：只暴露 provider/model/base_url 等非敏感信息，
    **绝不包含 api_key**（密钥只存服务端环境变量 / config.json）。
    """
    provider: str
    model: str
    base_url: str
    tools: list[str] = Field(default_factory=list, description="已注册工具名")
    permission_mode: str = Field(..., description="execute_command 遇非白名单命令时的裁决：ask/allow/deny")
    permission_whitelist: list[str] = Field(default_factory=list, description="命令白名单")


class SessionStatusResponse(BaseModel):
    """会话级状态：消息条数 + 上下文压缩情况。

    compressed=True 表示该会话的早期消息已被摘要压缩进 session.summary
    （core/agent.py 的 _compress），上下文不再无限增长。
    """
    id: str
    title: str
    message_count: int
    summary_chars: int
    compressed: bool