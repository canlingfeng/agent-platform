"""notifier.py — 验证码外发层（只发信，不生成、不删码）。

职责：把 otp_store.issue() 返回的明文码送到用户邮箱/日志。
安全取舍：发信失败不得回滚删除 verification_codes 里的码 ——
issue() 的三层限频闸依赖库内记录计数，删码等于给攻击者绕过冷却闸。
渠道用注册表分派：新增渠道只需注册函数，不改 send_code。
"""

import logging
import os
import smtplib
from email.message import EmailMessage
logger = logging.getLogger(__name__)


def _log_code(target: str, code: str, scene: str) -> None:
    logger.info("[OTP DEV ONLY] scene=%s target=%s code=%s", scene, target, code)
def _send_email(target, code, scene):
    host = os.environ.get("AGENT_SMTP_HOST")
    port = os.environ.get("AGENT_SMTP_PORT")
    user = os.environ.get("AGENT_SMTP_USER")
    password = os.environ.get("AGENT_SMTP_PASSWORD")
    missing = [k for k, v in (("HOST", host), ("PORT", port),
                          ("USER", user), ("PASSWORD", password)) if not v]
    if missing:
        raise RuntimeError(f"缺少 SMTP 配置: {', '.join(missing)}")
    msg = EmailMessage()
    msg["From"] = user
    msg["To"] = target
    msg["Subject"] = f"验证码（{scene}）"
    msg.set_content(f"您的验证码是 {code}，5 分钟内有效。")
    smtp = smtplib.SMTP_SSL(host, int(port), timeout=10)
    try:
        smtp.login(user, password)
        smtp.send_message(msg)
    finally:
        smtp.quit()
def _send_sms(target: str, code: str, scene: str):
    raise NotImplementedError("短信渠道尚未接入")
    
_SENDERS = {"email": _send_email, "sms": _send_sms, "dev": _log_code}

def send_code(channel: str, target: str, code: str, scene: str) -> None:
    if os.environ.get("AGENT_OTP_DEV_MODE") == "1":
        sender = _SENDERS["dev"]
    else:
        sender = _SENDERS.get(channel)
        if sender is None:
            raise ValueError(f"不支持的验证码渠道: {channel}")
    sender(target, code, scene)

