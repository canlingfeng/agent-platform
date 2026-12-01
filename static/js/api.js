// api.js —— 前端与后端通信层（所有 HTTP 细节集中在这里）
// 为什么独立成一层：app.js 只管界面和状态，不碰 fetch；关注点分离（separation of concerns）。
// 前后端同源（都由 FastAPI 提供），所以 fetch 用相对路径 "/api/..."，不需要跨域（CORS 与此无关）。

const TOKEN_KEY = "agent_token";

// —— token 管理：用 Web Storage API 的 localStorage 持久化，刷新页面不丢 ——
// localStorage 是浏览器提供的键值存储，字符串读写，关页面仍在。
export function getToken() { return localStorage.getItem(TOKEN_KEY); }
export function setToken(t) { localStorage.setItem(TOKEN_KEY, t); }
export function clearToken() { localStorage.removeItem(TOKEN_KEY); }

// 统一构造请求头：有 token 就带 Authorization（JWT 无状态鉴权的客户端落地方式）
function authHeaders() {
  const h = { "Content-Type": "application/json" };
  const t = getToken();
  if (t) h["Authorization"] = "Bearer " + t;
  return h;
}

// 统一错误文案提取：后端错误体是 {"detail": "字符串"} 或
// {"detail": {"error":"...", "message":"人话", "retry_after":N}}
// 前端优先显示 message，让 429/400 的具体原因能直接呈现给用户。
async function authErrorMessage(r, fallback) {
  let msg = fallback + " " + r.status;
  let retryAfter = null;
  try {
    const body = await r.json();
    const d = body.detail;
    if (typeof d === "string") msg = d;
    else if (d && typeof d === "object") {
      if (d.message) msg = d.message;
      if (d.retry_after != null) retryAfter = d.retry_after;
    }
  } catch { /* 非 JSON 错误体，保留默认文案 */ }
  const err = new Error(msg);
  err.status = r.status;
  err.retryAfter = retryAfter;   // 429 时附带，供 app.js 校正倒计时
  return err;
}

// 发送验证码：POST /api/v1/auth/send-code → { ok:true }
// scene 必须是 register 或 reset_password（后端 Pydantic 正则白名单校验）。
export async function sendCode(email, scene) {
  const r = await fetch("/api/v1/auth/send-code", {
    method: "POST",
    headers: { "Content-Type": "application/json" },
    body: JSON.stringify({ email, scene }),
  });
  if (!r.ok) throw await authErrorMessage(r, "发送验证码失败");
  return r.json();
}

// 注册（邮箱验证码）：POST /api/v1/auth/register → token
export async function register(username, password, email, code) {
  const r = await fetch("/api/v1/auth/register", {
    method: "POST",
    headers: { "Content-Type": "application/json" },
    body: JSON.stringify({ username, password, email, code }),
  });
  if (!r.ok) throw await authErrorMessage(r, "注册失败");
  return r.json();
}

// 找回密码：POST /api/v1/auth/reset-password → { ok:true }
// 成功不返回 token：改密触发 token_version+1 吊销全部旧 token，强制重新登录。
export async function resetPassword(email, code, newPassword) {
  const r = await fetch("/api/v1/auth/reset-password", {
    method: "POST",
    headers: { "Content-Type": "application/json" },
    body: JSON.stringify({ email, code, new_password: newPassword }),
  });
  if (!r.ok) throw await authErrorMessage(r, "重置密码失败");
  return r.json();
}

// 登录：POST /api/v1/auth/login → token。account 支持用户名/邮箱/手机号。
export async function login(account, password) {
  const r = await fetch("/api/v1/auth/login", {
    method: "POST",
    headers: { "Content-Type": "application/json" },
    body: JSON.stringify({ account, password }),
  });
  if (!r.ok) throw await authErrorMessage(r, "登录失败");
  return r.json();
}

// 绑定邮箱：POST /api/v1/auth/bind-email（Bearer）。身份由 token 证明。
export async function bindEmail(email, code) {
  const r = await fetch("/api/v1/auth/bind-email", {
    method: "POST",
    headers: authHeaders(),
    body: JSON.stringify({ email, code }),
  });
  if (!r.ok) throw await authErrorMessage(r, "绑定邮箱失败");
  return r.json();
}

// 当前用户状态：GET /api/v1/auth/me（Bearer）→ { username, needs_bind_email }
// boot 时调用，判断刷新后是否仍需强制绑定邮箱。
export async function getMe() {
  const r = await fetch("/api/v1/auth/me", { headers: authHeaders() });
  if (r.status === 401) { clearToken(); throw new Error("登录已失效"); }
  if (!r.ok) throw new Error("获取用户信息失败 " + r.status);
  return r.json();
}

// 会话列表：GET /api/v1/sessions（Bearer）。401 说明 token 失效，清掉重登。
export async function listSessions() {
  const r = await fetch("/api/v1/sessions", { headers: authHeaders() });
  if (r.status === 401) { clearToken(); throw new Error("登录已失效"); }
  if (!r.ok) throw new Error("获取会话失败 " + r.status);
  return r.json();   // [{ id, title, created_at }]
}

// 新建会话：POST /api/v1/sessions → { id, title, created_at }
export async function createSession(title) {
  const r = await fetch("/api/v1/sessions", {
    method: "POST",
    headers: authHeaders(),
    body: JSON.stringify({ title: title || "新会话" }),
  });
  if (r.status === 401) { clearToken(); throw new Error("登录已失效"); }
  if (!r.ok) throw new Error("创建会话失败 " + r.status);
  return r.json();
}

// 历史消息：GET /api/v1/sessions/{id}/messages → [{ role, content }]
export async function getMessages(sessionId) {
  const r = await fetch(`/api/v1/sessions/${sessionId}/messages`, { headers: authHeaders() });
  if (r.status === 401) { clearToken(); throw new Error("登录已失效"); }
  if (!r.ok) throw new Error("拉取历史失败 " + r.status);
  return r.json();   // [{ role, content }]
}

// 会话状态：GET /api/v1/sessions/{id}/status
// → { id, title, message_count, summary_chars, compressed }
// compressed=true 表示早期消息已被摘要压缩进 session.summary
export async function getSessionStatus(sessionId) {
  const r = await fetch(`/api/v1/sessions/${sessionId}/status`, { headers: authHeaders() });
  if (r.status === 401) { clearToken(); throw new Error("登录已失效"); }
  if (!r.ok) throw new Error("拉取会话状态失败 " + r.status);
  return r.json();
}

// 运行配置：GET /api/v1/config
// → { provider, model, base_url, tools, permission_mode, permission_whitelist }
// 注意：后端【绝不返回 api_key】，这里只拿展示用的脱敏信息
export async function getConfig() {
  const r = await fetch("/api/v1/config", { headers: authHeaders() });
  if (r.status === 401) { clearToken(); throw new Error("登录已失效"); }
  if (!r.ok) throw new Error("拉取运行配置失败 " + r.status);
  return r.json();
}

// 可选模型列表：GET /api/v1/providers
// → [{ key, label, model, supports_images }]
export async function getProviders() {
  const r = await fetch("/api/v1/providers", { headers: authHeaders() });
  if (r.status === 401) { clearToken(); throw new Error("登录已失效"); }
  if (!r.ok) throw new Error("拉取模型列表失败 " + r.status);
  return r.json();
}

// 今日用量：GET /api/v1/usage
// → { used_tokens, limit_tokens, used_requests, limit_requests, remaining_tokens }
// 只读、不消耗配额；user_id 由服务端从 JWT 取，前端不传（防横向越权）
export async function getUsage() {
  const r = await fetch("/api/v1/usage", { headers: authHeaders() });
  if (r.status === 401) { clearToken(); throw new Error("登录已失效"); }
  if (!r.ok) throw new Error("拉取用量失败 " + r.status);
  return r.json();
}

// 切换模型：POST /api/v1/config → 新的运行配置
// opts 仅 provider="custom" 时需要：{ baseUrl, model, apiKey }
// 后端会热重建 LLM 并写回 config.json（重启后仍生效）
export async function setModel(provider, opts = {}) {
  const body = { provider };
  if (opts.baseUrl) body.base_url = opts.baseUrl;
  if (opts.model) body.model = opts.model;
  if (opts.apiKey) body.api_key = opts.apiKey;
  const r = await fetch("/api/v1/config", {
    method: "POST",
    headers: authHeaders(),
    body: JSON.stringify(body),
  });
  if (r.status === 401) { clearToken(); throw new Error("登录已失效"); }
  if (!r.ok) {
    // 后端错误体：{"detail": {"error": "...", "message": "..."}}，优先取人话 message
    let msg = "切换模型失败 " + r.status;
    try {
      const body = await r.json();
      const d = body.detail;
      if (d && typeof d === "object" && d.message) msg = d.message;
      else if (typeof d === "string") msg = d;
    } catch { /* 非 JSON 错误体，保留默认文案 */ }
    throw new Error(msg);
  }
  return r.json();
}
// 非流式对话（兜底用）：POST /api/v1/chat → { reply, session_id }
export async function chatSync(sessionId, message) {
  const r = await fetch("/api/v1/chat", {
    method: "POST",
    headers: authHeaders(),
    body: JSON.stringify({ session_id: sessionId, message }),
  });
  if (!r.ok) throw new Error("对话失败 " + r.status);
  return r.json();
}

// 流式对话：POST /api/v1/chat/stream，用 Fetch Streams 消费 SSE（重点！）
// onChunk 是回调：每收到一个增量片段就调用一次，app.js 拿它去更新界面。
// onAsk 是回调：收到 ASK 挂起信号（payload.ask）时调用，参数为待确认命令，app.js 弹确认框。
//   不入参也要给默认值 null —— 老调用方不需要 ASK 时传不传都不影响。
// onUsage 是回调：收到用量帧（payload.usage）时调用，参数含本次 token、今日累计与上限。
//   同样给默认值 null，保持向后兼容（旧调用方不传也能正常跑）。
// onTool 是回调：收到工具占位帧（payload.tool）时调用，参数为工具名。
//   协议兼容性：老后端不发这个帧，分支永远不会命中；老前端不认识就忽略——天然兼容。
export async function streamChat(sessionId, message, onChunk, images = [], signal = null, onAsk = null, onUsage = null, onTool = null) {
  const res = await fetch("/api/v1/chat/stream", {
    method: "POST",
    headers: authHeaders(),
    body: JSON.stringify({ session_id: sessionId, message, images }),
    signal,                                 // 中断信号：由 app.js 传入 AbortController.signal，为 null 时等同不传
  });
  if (!res.ok) {
    // 后端的模型能力闸门返回 {"detail": {"error":"model_unsupported","message":"..."}}。
    // 这里把 message 提出来直接抛给界面，避免用户只看到"流式对话失败 400"这种模糊提示。
    let msg = "流式对话失败 " + res.status;
    try {
      const body = await res.json();
      const d = body.detail;
      if (d && typeof d === "object" && d.message) msg = d.message;
      else if (typeof d === "string") msg = d;
    } catch { /* 非 JSON 错误体，保留默认文案 */ }
    throw new Error(msg);
  }

  const reader = res.body.getReader();        // ① ReadableStream 读取器：逐块读字节
  const decoder = new TextDecoder("utf-8");    // ② 字节(Uint8Array)→字符串，UTF-8 中文不乱码
  let buf = "";                               // ③ 缓冲区：网络分块可能切断一帧，需拼接
  while (true) {
    const { value, done } = await reader.read(); // ④ 每次 read() 返回一块字节 {value, done}
    if (done) break;
    buf += decoder.decode(value, { stream: true }); // ⑤ 解码并拼进缓冲（stream:true 表示还有后续）
    let idx;
    while ((idx = buf.indexOf("\n\n")) >= 0) {      // ⑥ SSE 一帧以空行(\n\n)结束
      const frame = buf.slice(0, idx).trim();
      buf = buf.slice(idx + 2);
      if (!frame.startsWith("data:")) continue;       // ⑦ 只处理 data: 帧
      const raw = frame.slice(5).trim();              // ⑧ 去掉 "data: " 前缀（"data:" 是5字符）
      let payload;
      try { payload = JSON.parse(raw); }              // ⑨ 后端把内容 JSON 编码成单行，原文空行不再切断帧
      catch { continue; }                             //   解析失败（极少见）跳过，避免渲染半个碎片
      if (payload.done) return;                       // ⑩ 结束标记（{"done":true}），收工
      if (payload.usage) {                            // ⑪ 用量帧：本次 token / 今日累计 / 上限
        if (onUsage) onUsage(payload.usage);
        continue;                                     //    用量帧不含正文，继续读下一帧
      }
      if (payload.tool !== undefined) {               // ⑫ 工具占位帧：轻量显示"执行了什么"
        if (onTool) onTool(payload.tool);
        continue;                                     //    不含正文，继续读下一帧
      }
      if (payload.ask !== undefined) {                // ⑬ ASK 挂起信号：把待确认命令交给上层弹框
        if (onAsk) onAsk(payload.ask,payload.token);
        return;                                       //    确认框接管后续，本轮流结束
      }
      if (typeof payload.t === "string") onChunk(payload.t);  // ⑭ 增量片段交给上层渲染
    }
  }
}

// ASK 三态确认：POST /api/v1/chat/confirm → { result }
// decision 为 "allow" 时后端才会真正执行命令；其它值（含 "deny"）后端返回"用户拒绝执行命令"。
// token：NEED_CONFIRM 挂起时服务端签发的一次性凭据（ask 帧下发），必须原样带回——
// 后端按 (token, session, user, command) 四元组核销，缺了/错了/用过都 403。
// 返回 { result }，app.js 把命令输出作为一条 AI 消息追加（方案 A：简单、可审计）。
export async function confirmCommand(sessionId, command, decision, token) {
  const r = await fetch("/api/v1/chat/confirm", {
    method: "POST",
    headers: authHeaders(),
    body: JSON.stringify({ session_id: sessionId, command, decision, token }),
  });
  if (!r.ok) {
    // 后端 403（命令被 DENY）/ 404（会话越权）/ 其它：把 message 提出来抛给界面
    let msg = "确认执行失败 " + r.status;
    try {
      const body = await r.json();
      const d = body.detail;
      if (d && typeof d === "object" && d.message) msg = d.message;
      else if (typeof d === "string") msg = d;
    } catch { /* 非 JSON 错误体，保留默认文案 */ }
    throw new Error(msg);
  }
  return r.json();   // { result: "..." }
}

// ==================== 知识库（RAG） ====================

// 提取后端错误体里的人类可读文案：{"detail": "..."} 或 {"detail": {"message": "..."}}
async function errorMessage(r, fallback) {
  let msg = fallback + " " + r.status;
  try {
    const body = await r.json();
    const d = body.detail;
    if (typeof d === "string") msg = d;
    else if (d && typeof d === "object" && d.message) msg = d.message;
  } catch { /* 非 JSON 错误体，保留默认文案 */ }
  return msg;
}

// 知识库入库：POST /api/v1/rag/ingest → { doc_id }
// 后端会切块 → embedding → 写入当前用户的独立 collection（rag_user_{id}）
export async function ingestText(text, source = "") {
  const r = await fetch("/api/v1/rag/ingest", {
    method: "POST",
    headers: authHeaders(),
    body: JSON.stringify({ text, source }),
  });
  if (r.status === 401) { clearToken(); throw new Error("登录已失效"); }
  if (!r.ok) throw new Error(await errorMessage(r, "入库失败"));
  return r.json();
}

// 我的文档列表：GET /api/v1/rag/documents → [{ doc_id, source }]
export async function listDocuments() {
  const r = await fetch("/api/v1/rag/documents", { headers: authHeaders() });
  if (r.status === 401) { clearToken(); throw new Error("登录已失效"); }
  if (!r.ok) throw new Error(await errorMessage(r, "拉取文档列表失败"));
  return r.json();
}

// 删除文档：DELETE /api/v1/rag/documents/{doc_id} → { deleted }
// doc_id 是 32 位十六进制，encodeURIComponent 防止特殊字符破坏 URL
export async function deleteDocument(docId) {
  const r = await fetch(`/api/v1/rag/documents/${encodeURIComponent(docId)}`, {
    method: "DELETE",
    headers: authHeaders(),
  });
  if (r.status === 401) { clearToken(); throw new Error("登录已失效"); }
  if (!r.ok) throw new Error(await errorMessage(r, "删除失败"));
  return r.json();
}

// 上传文本文件入库：POST /api/v1/rag/upload（multipart/form-data）
// 关键：不能用 authHeaders()——它会带 Content-Type: application/json，把 multipart 顶掉。
// 上传必须让浏览器自己生成 Content-Type（含 boundary 分隔符），所以只带 Authorization。
export async function uploadDocument(file) {
  const form = new FormData();       // FormData = 浏览器原生 multipart 构造器
  form.append("file", file);         // 字段名必须是 file，与后端 File(...) 的参数名一致
  const h = {};
  const t = getToken();
  if (t) h["Authorization"] = "Bearer " + t;
  const r = await fetch("/api/v1/rag/upload", { method: "POST", headers: h, body: form });
  if (r.status === 401) { clearToken(); throw new Error("登录已失效"); }
  if (!r.ok) throw new Error(await errorMessage(r, "上传失败"));
  return r.json();   // { doc_id, source, chars }
}

// 删除会话（软删除）：DELETE /api/v1/sessions/{id} → { deleted: true }
export async function deleteSession(sessionId) {
  const r = await fetch(`/api/v1/sessions/${encodeURIComponent(sessionId)}`, {
    method: "DELETE",
    headers: authHeaders(),
  });
  if (r.status === 401) { clearToken(); throw new Error("登录已失效"); }
  if (!r.ok) throw new Error(await errorMessage(r, "删除会话失败"));
  return r.json();
}
