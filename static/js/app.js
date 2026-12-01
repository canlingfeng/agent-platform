// app.js —— 前端状态管理 + 事件绑定 + DOM 渲染（零框架，纯原生）
// 核心思想：用一个普通 JS 对象 state 当"数据仓库"，任何数据变化后重新渲染对应 DOM。
// 没有 React 的虚拟 DOM，我们手动增删 DOM 节点——更直白，也更好理解原理。
import * as api from "./api.js";

// —— 全局状态（替代框架的 store）——
const state = {
  sessions: [],     // 会话列表 [{id,title,created_at}]
  currentId: null,  // 当前选中的会话 id
  messages: [],     // 当前会话的消息历史 [{role, content}]
  streaming: false, // 流式进行中标志：true 时禁止再发起 send()
  queue: [],        // 流式期间用户继续发的消息，先进这里排队（FIFO），流结束自动发
  controller: null, // 当前流式的 AbortController，用于"停止"按钮中断 fetch
  usage: null,      // 用量快照 {turn_tokens,used_tokens,limit_tokens,...,capped}，顶栏展示用
  authMode: "login",// 认证面板当前模式：login / register / reset
  authBusy: false,  // 认证请求进行中标志：true 时禁止重复提交（防连点建两个号）
};

// —— 验证码倒计时状态 ——
// 用"到期时间戳"而不是计数器：浏览器切后台会节流 setInterval，
// 用 Date.now() 计算剩余秒数才不会因节流而走偏。
let codeDeadline = 0;        // 发送成功后的到期时间戳（毫秒）；0 表示未在冷却
let codeTimer = null;        // setInterval 句柄，切模式/重置时清掉
const CODE_COOLDOWN = 60;    // 前端展示用的冷却秒数；真正的限频在后端（429 为准）

// 启动验证码倒计时：按钮显示剩余秒数并禁用，到期自动恢复。
function startCodeCountdown(seconds) {
  codeDeadline = Date.now() + seconds * 1000;
  const btn = $("btn-send-code");
  if (codeTimer) clearInterval(codeTimer);
  const tick = () => {
    const left = Math.max(0, Math.ceil((codeDeadline - Date.now()) / 1000));
    if (left === 0) {
      btn.disabled = false;
      btn.textContent = "发送验证码";
      clearInterval(codeTimer);
      codeTimer = null;
      codeDeadline = 0;
    } else {
      btn.disabled = true;
      btn.textContent = `${left}s 后重试`;
    }
  };
  tick();
  codeTimer = setInterval(tick, 1000);
}

// 三态文案：标题 + 副标题，按模式切换
const AUTH_COPY = {
  login:    { title: "密码登录", sub: "请使用账号和密码登录" },
  register: { title: "注册账号", sub: "填写邮箱并获取验证码以完成注册" },
  reset:    { title: "找回密码", sub: "通过邮箱验证码重置密码" },
  bind:     { title: "绑定邮箱", sub: "为账号绑定邮箱，以便后续找回密码" },
};

// 按 data-show 显隐字段：元素的 data-show 是空格分隔的模式列表，
// 命中当前模式就去掉 hidden，否则加上。彻底避开"一个元素带两个互斥类"的 bug。
function applyAuthVisibility(mode) {
  document.querySelectorAll("[data-show]").forEach((el) => {
    const modes = el.dataset.show.split(/\s+/);
    el.hidden = !modes.includes(mode);
  });
  const copy = AUTH_COPY[mode];
  $("auth-title").textContent = copy.title;
  $("auth-subtitle").textContent = copy.sub;
}

// 切换认证模式：按 data-show 显隐字段、改标题副标题、清空提示与倒计时。
function setAuthMode(mode) {
  state.authMode = mode;
  $("auth").setAttribute("data-mode", mode);
  applyAuthVisibility(mode);
  $("auth-msg").textContent = "";
  $("auth-msg").style.color = "#d93025";
  // 切换模式时清掉倒计时（不同场景的码各算各的，别让 register 的冷却影响 reset）
  if (codeTimer) { clearInterval(codeTimer); codeTimer = null; }
  codeDeadline = 0;
  const btn = $("btn-send-code");
  btn.disabled = false;
  btn.textContent = "发送验证码";
}

// 发送验证码：从当前模式取邮箱，scene 由前端模式决定（后端会强校验，防篡改）。
async function sendCode() {
  if (state.authBusy) return;
  const email = $("auth-email").value.trim();
  if (!email) { $("auth-msg").textContent = "请先填写邮箱"; return; }
  state.authBusy = true;
  const btn = $("btn-send-code");
  btn.disabled = true;
  btn.textContent = "发送中…";
  try {
    // 场景由前端模式决定：reset→reset_password，bind→bind，其余→register。
    // 后端会强校验 scene 白名单，前端篡改也过不了。
    const scene = state.authMode === "reset" ? "reset_password"
                : state.authMode === "bind" ? "bind" : "register";
    await api.sendCode(email, scene);
    $("auth-msg").style.color = "#1a73e8";
    $("auth-msg").textContent = "验证码已发送，请查收（5 分钟内有效）";
    startCodeCountdown(CODE_COOLDOWN);
  } catch (e) {
    $("auth-msg").style.color = "#d93025";
    $("auth-msg").textContent = e.message;
    // 429：用后端返回的 retry_after 校正倒计时，不用前端硬编码的 60
    if (e.status === 429 && e.retryAfter) startCodeCountdown(e.retryAfter);
    else { btn.disabled = false; btn.textContent = "发送验证码"; }
  } finally {
    state.authBusy = false;
  }
}

// 请求序号：每次"选中会话"自增 1，用于丢弃过期的异步响应（防乱序渲染）
let reqSeq = 0;
// 小工具：$ 是 document.getElementById 的缩写，按 id 取页面元素
const $ = (id) => document.getElementById(id);

// ==================== 回到最新消息 ====================
// 贴底容差：距底部 <=48px 就视为在底部，规避小数像素误差导致的按钮闪烁。
const BOTTOM_EPSILON = 48;
// 是否跟随最新消息：用户停在底部为 true，主动向上翻历史时置 false。
// 用状态变量而不是每次现算，是因为流式追加会改变 scrollHeight；
// 追加之后再判定会把「用户已翻上去」的状态误判成「离底部很远」。
let stickToBottom = true;

function isAtBottom() {
  const box = $("messages");
  return box.scrollHeight - box.scrollTop - box.clientHeight <= BOTTOM_EPSILON;
}

// 显隐规则：内容能滚动 + 用户不在底部 → 显示；在底部或内容不足一屏 → 隐藏。
function updateJumpButton() {
  const box = $("messages");
  const btn = $("btn-jump-latest");
  if (!box || !btn) return;
  const scrollable = box.scrollHeight - box.clientHeight > BOTTOM_EPSILON;
  btn.hidden = !scrollable || isAtBottom();
}

function scrollToLatest() {
  const box = $("messages");
  // 瞬时跳转：平滑滚动期间会连续触发 scroll 事件，按钮会先显后隐地闪烁。
  box.scrollTop = box.scrollHeight;
  stickToBottom = true;
  updateJumpButton();
}

// ==================== 时间处理 ====================

// 解析后端时间字符串 → 毫秒时间戳。
// 坑：库里存的是 UTC（db.py 连接时 SET time_zone='+00:00'），而 Python 的
// str(datetime) 输出不带时区信息（如 "2026-10-19 02:30:00"），
// JS 的 new Date() 会把这种格式当【本地时区】解析 → 在北京时区差 8 小时。
// 所以：检测到没有时区标记就补 "Z"，强制按 UTC 解析，再交给 JS 转本地时间显示。
function parseUTC(iso) {
  if (!iso) return NaN;
  let s = String(iso).trim().replace(" ", "T");
  if (!/(Z|[+-]\d{2}:?\d{2})$/i.test(s)) s += "Z";
  return new Date(s).getTime();
}

// 相对时间：刚刚 / N 分钟前 / N 小时前 / N 天前；超过 30 天改为显示日期
function relTime(iso) {
  const t = parseUTC(iso);
  if (isNaN(t)) return "";
  const diff = Date.now() - t;
  const MIN = 60e3, HOUR = 60 * MIN, DAY = 24 * HOUR;
  if (diff < MIN) return "刚刚";
  if (diff < HOUR) return Math.floor(diff / MIN) + " 分钟前";
  if (diff < DAY) return Math.floor(diff / HOUR) + " 小时前";
  if (diff < 30 * DAY) return Math.floor(diff / DAY) + " 天前";
  const d = new Date(t);
  const p = (n) => String(n).padStart(2, "0");
  return `${d.getFullYear()}-${p(d.getMonth() + 1)}-${p(d.getDate())}`;
}

// 从 JWT 解出用户名，显示在侧栏底部。
// JWT = header.payload.signature 三段，payload 是 base64url 编码的 JSON，在第二段。
// 注意：这里只【解码展示】，不做验签——真正的校验在服务端 get_current_user。
function whoami() {
  const t = api.getToken();
  if (!t) return "";
  try {
    const seg = t.split(".")[1].replace(/-/g, "+").replace(/_/g, "/");
    const padded = seg + "=".repeat((4 - (seg.length % 4)) % 4);   // base64 要补足 4 的倍数
    const bytes = Uint8Array.from(atob(padded), (c) => c.charCodeAt(0));
    // TextDecoder 按 UTF-8 解码，避免中文用户名被 atob 的 latin1 搞乱
    return JSON.parse(new TextDecoder().decode(bytes)).username || "";
  } catch {
    return "";
  }
}

// ==================== 启动 ====================

// 启动：有 token 进主界面，否则进登录
async function boot() {
  const name = whoami();
  if (name) $("user-name").textContent = name;
  if (api.getToken()) {
    // 先查当前用户状态：未绑定邮箱的老用户强制跳绑定页（刷新也拦得住）
    try {
      const me = await api.getMe();
      if (me.needs_bind_email) {
        showAuth();
        setAuthMode("bind");
        return;
      }
    } catch (e) { console.error("获取用户信息失败", e); }
    showApp();
    // refreshSessions 抛 401（token 失效）时不能中断启动，否则 loadConfig 不执行、界面半残
    try { await refreshSessions(); } catch (e) { console.error("拉会话列表失败", e); }
    loadConfig();          // 拉运行配置（模型/权限），失败不阻塞主流程
    refreshUsage();        // 拉当日 token 用量，渲染到顶栏（失败只打日志）
  } else {
    showAuth();
  }
}

// 认证主入口：按 mode 分派到登录 / 注册 / 找回密码。
// 登录/注册成功后存 token 进主界面；找回密码成功不返回 token，提示重新登录。
async function doAuth(mode) {
  if (state.authBusy) return;          // 防重复提交：连点只处理第一次
  const msg = $("auth-msg");
  msg.style.color = "#d93025";
  msg.textContent = "";

  try {
    if (mode === "login") {
      const account = $("auth-account").value.trim();
      const password = $("auth-pass").value;
      if (!account || !password) { msg.textContent = "请填写账号和密码"; return; }
      state.authBusy = true;
      const data = await api.login(account, password);
      enterApp(data);                  // 存 token + 切界面 + 拉数据
    } else if (mode === "register") {
      const username = $("auth-user").value.trim();
      const password = $("auth-pass").value;
      const email = $("auth-email").value.trim();
      const code = $("auth-code").value.trim();
      if (!username || !password || !email || !code) {
        msg.textContent = "请填写全部字段"; return;
      }
      state.authBusy = true;
      const data = await api.register(username, password, email, code);
      enterApp(data);
    } else if (mode === "reset") {
      const email = $("auth-email").value.trim();
      const code = $("auth-code").value.trim();
      const newPassword = $("auth-newpass").value;
      if (!email || !code || !newPassword) { msg.textContent = "请填写全部字段"; return; }
      state.authBusy = true;
      await api.resetPassword(email, code, newPassword);
      // 改密成功：旧 token 全部失效，不自动登录，切回登录态让用户重新登
      msg.style.color = "#1a73e8";
      msg.textContent = "密码已重置，请重新登录";
      setAuthMode("login");
    } else if (mode === "bind") {
      const email = $("auth-email").value.trim();
      const code = $("auth-code").value.trim();
      if (!email || !code) { msg.textContent = "请填写邮箱和验证码"; return; }
      state.authBusy = true;
      // token 已在本地（登录时存的），bind-email 带 Bearer 调用。
      // 绑定不改 token_version，当前 token 仍有效，直接进主界面。
      await api.bindEmail(email, code);
      enterApp({ access_token: api.getToken(), username: whoami() || "" });
    }
  } catch (e) {
    msg.style.color = "#d93025";
    msg.textContent = e.message;
  } finally {
    state.authBusy = false;
  }
}

// 登录/注册成功后的公共收尾：存 token → 显示用户名 → 切主界面 → 拉会话/配置/用量。
function enterApp(data) {
  api.setToken(data.access_token);     // JWT 存进 localStorage（XSS 取舍见下方注释）
  const name = whoami();
  if (name) $("user-name").textContent = name;
  // 老用户未绑定邮箱：token 已存，但先强制引导绑定（否则无法找回密码）。
  // 绑定成功后再次进入这里时 data.needs_bind_email 缺省为假，正常放行。
  if (data.needs_bind_email === true) {
    showAuth();
    setAuthMode("bind");
    return;
  }
  showApp();
  refreshSessions();
  loadConfig();
  refreshUsage();
  // 安全取舍：token 存 localStorage 便于 SPA 刷新保持登录，但 XSS 可读取。
  // 生产 hardening 方向：改用 HttpOnly + Secure Cookie（JS 读不到，抗 XSS），
  // 需后端配合 Set-Cookie 与 CSRF 防护；当前 SPA 场景接受此取舍。
}

// ==================== 会话列表 ====================

// 拉会话列表并渲染
async function refreshSessions() {
  state.sessions = await api.listSessions();
  renderSessions();
}

// 渲染左侧会话列表（每次数据变都重画一次）
function renderSessions() {
  const box = $("session-list");
  box.innerHTML = "";                          // 先清空，再重建
  $("session-count").textContent = "(" + state.sessions.length + ")";
  for (const s of state.sessions) {
    const li = document.createElement("div");
    li.className = "session-item" + (s.id === state.currentId ? " active" : "");
    li.onclick = () => selectSession(s.id);

    const title = document.createElement("div");
    title.className = "si-title";
    title.textContent = s.title || "(未命名)";

    const time = document.createElement("div");
    time.className = "si-time";
    time.textContent = relTime(s.created_at);  // 相对时间，如 "3 天前"

    const del = document.createElement("button");
    del.className = "si-del";
    del.textContent = "×";
    del.title = "删除会话";
    del.onclick = (e) => { e.stopPropagation(); deleteSessionUI(s.id); };

    li.appendChild(title);
    li.appendChild(time);
    li.appendChild(del);
    box.appendChild(li);
  }
}

// 新建会话
async function newSession() {
  const s = await api.createSession("新会话");
  state.sessions.unshift(s);           // 插到列表最前
  renderSessions();
  selectSession(s.id);
}

// 删除会话：确认 → 调后端软删 → 本地列表移除；删的是当前会话则清空右侧
async function deleteSessionUI(id) {
  if (!confirm("确认删除该会话？删除后列表与历史访问立即消失。")) return;
  try {
    await api.deleteSession(id);
  } catch (e) {
    alert("删除失败：" + e.message);
    return;
  }
  state.sessions = state.sessions.filter((s) => s.id !== id);
  if (state.currentId === id) {
    state.currentId = null;
    state.messages = [];
    $("messages").innerHTML = "";
    $("chat-title").textContent = "新会话";
    $("chat-meta").textContent = "";
    stickToBottom = true;
    toggleEmpty();
    updateJumpButton();
  }
  renderSessions();
}

// 选中会话：更新顶栏标题 → 清空消息区 → 拉历史并逐条渲染
async function selectSession(id) {
  const my = ++reqSeq;                   // 抢占本次序号（单调递增）
  state.currentId = id;
  // 流式中切换会话：abort 旧流（后端 A① 会在 1s 内止血停止生成），
  // 并清空排队消息——它们是针对旧会话的输入，带到新会话发出去就是错账。
  // 旧流的 AbortError 会被 send() 的 catch 吞掉，不会弹错误提示。
  if (state.streaming && state.controller) { state.controller.abort(); state.queue = []; }
    state.currentId = id;
  const cur = state.sessions.find((s) => s.id === id);
  $("chat-title").textContent = cur ? (cur.title || "新会话") : "新会话";
  state.messages = [];
  renderSessions();
  $("messages").innerHTML = "";
  // 切换会话一律回到最新消息：不继承上一个会话「正在翻历史」的滚动状态。
  stickToBottom = true;
  toggleEmpty();
  updateJumpButton();
  refreshSessionStatus(id, my);          // 传入序号，两个请求共用一个守卫
  try {
    const msgs = await api.getMessages(id);
    if (my !== reqSeq) return;           // 期间又点了别的会话 → 丢弃这次响应
    state.messages = msgs;
    for (const m of msgs) {
      addMessage(m.role, m.content);
    }
    scrollToLatest();                    // 历史加载完定位到最新一条
  } catch (e) {
    console.error("加载历史失败", e);
  }
}

// ==================== 图片上传 ====================
// 待发送的图片（base64 data URI）。为什么用 base64：云端模型访问不到本机文件路径，
// 只能把图片数据本身随请求发过去。
let pendingFiles = [];
// 读取链：保证"选完文件立刻点发送"时也等图片全部读完（FileReader 是异步的）
let pendingReads = Promise.resolve();

// 把 File 读成 base64 data URI（包装成 Promise，方便 await）
function readFileAsDataURL(file) {
  return new Promise((resolve, reject) => {
    const reader = new FileReader();
    reader.onload = () => resolve(reader.result);
    reader.onerror = () => reject(reader.error);
    reader.readAsDataURL(file);
  });
}

// 点「+」触发文件选择
function onAttachClick() { $("file-input").click(); }

// 渲染待发送附件缩略图：选完文件后有明确反馈，点缩略图可移除
function renderAttachPreview() {
  const box = $("attach-preview");
  if (!box) return;
  box.innerHTML = "";
  pendingFiles.forEach((src, i) => {
    const img = document.createElement("img");
    img.src = src;
    img.title = "点击移除";
    img.onclick = () => { pendingFiles.splice(i, 1); renderAttachPreview(); };
    box.appendChild(img);
  });
}

// 把单个文件排进读取队列（"选择文件"和"Ctrl+V 粘贴"共用同一条队列）
function queueFile(file) {
  pendingReads = pendingReads
    .then(() => readFileAsDataURL(file))
    .then((b64) => { pendingFiles.push(b64); renderAttachPreview(); });
}

// 选中文件后：串行读取，全部读进 pendingFiles，并实时刷新缩略图
function onFileChange() {
  const input = $("file-input");
  for (const f of Array.from(input.files)) queueFile(f);
  input.value = "";   // 清空，允许下次重复选同一个文件
}

// Ctrl+V 直接粘贴图片：从剪贴板取图片文件，走同一条读取队列
function onPaste(e) {
  const items = (e.clipboardData && e.clipboardData.items) || [];
  let hasImage = false;
  for (const it of items) {
    if (it.kind === "file" && it.type.startsWith("image/")) {
      const f = it.getAsFile();
      if (f) { queueFile(f); hasImage = true; }
    }
  }
  // 粘贴的是图片：阻止浏览器把二进制内容塞进 textarea（会造成乱码）
  if (hasImage) e.preventDefault();
}

// ==================== 发消息 ====================

// 发送消息（流式）：先放用户气泡 + 一条空 AI 气泡，再边收边填
async function send() {
  const input = $("input");
  const text = input.value.trim();
  if (!state.currentId) {
    // 没选中会话 → 自动建一个再发。
    // 修复：原来这里静默 return，用户没点过会话时按回车毫无反应（纯 UX bug）。
    try {
      const s = await api.createSession("新会话");
      state.sessions.unshift(s);
      state.currentId = s.id;
      renderSessions();
      $("chat-title").textContent = s.title || "新会话";
    } catch (e) {
      addMessage("ai", "[错误] 创建会话失败：" + e.message);
      return;
    }
  }
  // 正在流式：不直接丢弃，把当前输入框文字排进队列，流结束自动发
  if (state.streaming) {
    if (text) state.queue.push(text);    // 只排文字消息（图片排队较复杂，先不做）
    input.value = "";
    autoGrow();
    return;
  }
  await pendingReads;                    // 先等图片读完，才能判断"是不是只有附件"
  const hasImages = pendingFiles.length > 0;
  if (!text && !hasImages) return;       // 文字和附件都为空，才不发送
  state.streaming = true;                // 上锁
  state.controller = new AbortController(); // 每轮流式新建一个控制器
  setSendButton(true);                   // 按钮切到"停止"态
  const sid = state.currentId;           // 记下本次会话 id，回调里校验用
  input.value = "";
  autoGrow();                            // 复位输入框高度
  const images = pendingFiles.slice();   // 本次要发送的图片
  pendingFiles = [];                     // 取走后清空，避免下一轮重复发送
  renderAttachPreview();                 // 清空缩略图
  // 只有图没有字时 message 仍需非空：后端 ChatRequest.message 有 min_length=1
  const message = text || "(图片)";
  // 主动发消息属于明确意图：无论此前是否在翻历史，都跳到最新并恢复跟随。
  scrollToLatest();
  addMessage("user", message);
  const aiId = addMessage("ai", "");
  try {
    await api.streamChat(sid, message, (chunk) => {
      const el = $(aiId);
      // 双保险：① 节点可能已被 selectSession 的 innerHTML="" 销毁
      //         ② 流式期间用户可能已切换到别的会话
      if (!el || state.currentId !== sid) return;
      el.textContent += chunk;           // 每来一个片段就追加，实现"逐字显示"
      // 用户向上翻历史时不抢滚动条：只有原本贴底才跟随新内容。
      if (stickToBottom) $("messages").scrollTop = $("messages").scrollHeight;
      updateJumpButton();
    }, images, state.controller.signal, (cmd, token) => {
      // ASK 三态：收到待确认命令 + 一次性 token → 弹确认框
      // token 是服务端签发的确认凭据，必须暂存并在用户表态时原样带回
      showConfirmModal(cmd, sid, token);
    }, (u) => {
      // 用量帧：刷新顶栏「本次 / 今日」，被单次上限截断时在气泡末尾补一行提示
      applyUsage(u, sid, aiId);
    }, (name) => {
      // 工具占位帧：在 AI 气泡上方插一行「⚙ 工具名」，Agent 干活过程可见
      showToolActivity(name, sid, aiId);
    });
  } catch (e) {
    // 防御性错误处理：节点可能已不存在，不能假设出错时现场还完好
    const el = $(aiId);
    if (e.name === "AbortError") {            // 用户点了停止，属预期行为
      if (el) el.textContent += "（已停止）";
      state.queue = [];                       // 停止 = 不再自动发后续排队消息
      return;                                 // finally 仍会执行
    }
    if (el) el.textContent = "[错误] " + e.message;
  } finally {
    state.streaming = false;             // 无论成功失败都要释放锁
    state.controller = null;
    setSendButton(false);                // 按钮恢复"发送"态
    // 队列里还有消息：自动接着发，实现"连续发言不打断"
    if (state.queue.length) {
      const next = state.queue.shift();  // shift = 取队首（FIFO）
      $("input").value = next;
      send();
    }
  }
}

// 停止当前流式：abort 掉 fetch，后端会检测到断开并提前结束
function stopGeneration() {
  if (state.controller) state.controller.abort();
}

// 切换发送/停止按钮外观与行为：isStreaming=true 显示"停止"，否则"发送"
function setSendButton(isStreaming) {
  const btn = $("btn-send");
  if (isStreaming) {
    btn.textContent = "■";          // 方块=停止
    btn.title = "停止生成";
    btn.onclick = stopGeneration;
  } else {
    btn.textContent = "↑";           // 箭头=发送
    btn.title = "发送";
    btn.onclick = send;
  }
}


// ==================== ASK 三态确认框 ====================

// 当前待确认的命令 + 会话 + 一次性凭据（模块级，供"允许 / 拒绝"两个按钮共用）
let confirmState = null;  // { cmd, sid, token }

// 弹出确认框：展示待执行命令，等待用户允许 / 拒绝
function showConfirmModal(cmd, sid, token) {
  confirmState = { cmd, sid, token };
  $("confirm-cmd").textContent = cmd;
  $("confirm-modal").hidden = false;
}

// 关闭确认框并清空待确认状态
function closeConfirmModal() {
  $("confirm-modal").hidden = true;
  confirmState = null;
}

// 用户点击"允许执行 / 拒绝"：调后端 /chat/confirm，把命令输出作为一条 AI 消息追加
// （方案 A：确认结果直接落界面，不回灌 LangGraph，简单且可审计）
async function onAskConfirm(decision) {
  // 防卡死：弹窗可见但状态丢失（如异常时序）也要能关掉，不能让按钮变摆设
  if (!confirmState) { closeConfirmModal(); return; }
  const { cmd, sid, token } = confirmState;
  closeConfirmModal();
  // 先放一条占位 AI 气泡，执行完再填结果（命令执行可能耗时，给即时反馈）
  scrollToLatest();                    // 确认动作是主动意图，回到最新消息
  const aiId = addMessage("ai", "⏳ 正在执行命令…");
  try {
    const data = await api.confirmCommand(sid, cmd, decision, token);
    $(aiId).textContent = `[命令] ${cmd}\n${data.result}`;
  } catch (e) {
    $(aiId).textContent = "[错误] " + e.message;
  }
  if (stickToBottom) $("messages").scrollTop = $("messages").scrollHeight;
  updateJumpButton();
}

// textarea 自动增高：先复位再按内容高度撑开，封顶 160px 后内部滚动
function autoGrow() {
  const el = $("input");
  el.style.height = "auto";
  el.style.height = Math.min(el.scrollHeight, 160) + "px";
}

// 往消息区加一条消息，返回元素 id 供后续更新（流式填充用）
function addMessage(role, content) {
  const id = "m" + Math.random().toString(36).slice(2);  // 随机 id 保证唯一
  const div = document.createElement("div");
  // 历史接口返回的 role 取值是 user/assistant/tool，而流式 send() 用 "ai"；
  // 此处统一映射，保证历史里的 AI 消息也命中 CSS 的 .msg.ai 样式
  const cls = role === "assistant" ? "ai" : role;
  div.className = "msg " + cls;
  div.id = id;
  div.textContent = content;
  $("messages").appendChild(div);
  toggleEmpty();
  // 只有用户原本停在底部才自动跟随；向上翻历史时保持当前位置，不改滚动条。
  if (stickToBottom) $("messages").scrollTop = $("messages").scrollHeight;
  updateJumpButton();
  return id;
}

// 空状态提示：消息区没有子节点时显示引导语
function toggleEmpty() {
  $("empty-hint").style.display = $("messages").children.length ? "none" : "flex";
}

// ==================== 运行配置 / 会话状态 ====================

// 拉运行配置（模型 + 权限规则），渲染输入栏胶囊和浮层内容。
// 失败只降级（胶囊显示"配置不可用"），不阻塞聊天主流程。
async function loadConfig() {
  try {
    const cfg = await api.getConfig();
    $("model-name").textContent = cfg.model || "未知模型";
    $("model-detail").textContent =
      `${cfg.provider} · ${cfg.base_url || "(自定义地址)"}`;

    const modeText = { allow: "全部放行", ask: "非白名单命令需确认", deny: "全部拒绝" };
    $("perm-mode").textContent =
      `模式：${modeText[cfg.permission_mode] || cfg.permission_mode}（execute_command）`;

    const white = $("perm-white");
    white.innerHTML = "";
    for (const cmd of cfg.permission_whitelist || []) {
      const li = document.createElement("li");
      li.textContent = cmd;
      white.appendChild(li);
    }
    if (!(cfg.permission_whitelist || []).length) {
      const li = document.createElement("li");
      li.textContent = "（空）";
      white.appendChild(li);
    }

    const tools = $("model-tools");
    tools.innerHTML = "";
    for (const t of cfg.tools || []) {
      const li = document.createElement("li");
      li.textContent = t;
      tools.appendChild(li);
    }
    if (!(cfg.tools || []).length) {
      const li = document.createElement("li");
      li.textContent = "（无）";
      tools.appendChild(li);
    }

    loadProviders();   // 渲染"切换模型"列表（失败不阻塞配置展示）
  } catch (e) {
    $("model-name").textContent = "配置不可用";
    console.error("加载运行配置失败", e);
  }
}

// ==================== 切换模型 ====================

// 拉可选模型列表，渲染到"切换模型"浮层；当前项高亮，支持图片的加徽标
async function loadProviders() {
  const box = $("model-options");
  if (!box) return;
  try {
    const list = await api.getProviders();
    const curProvider = ($("model-detail").textContent || "").split(" · ")[0];
    box.innerHTML = "";
    for (const p of list) {
      const li = document.createElement("li");
      if (p.key === curProvider) li.classList.add("active");

      const name = document.createElement("span");
      // custom 没有预置模型名，不要在末尾留个空的 " · "
      name.textContent = p.model ? `${p.label} · ${p.model}` : p.label;
      li.appendChild(name);

      // 支持图片的模型加徽标，方便配合图片上传功能选对模型
      if (p.supports_images) {
        const badge = document.createElement("span");
        badge.className = "badge-img";
        badge.textContent = "支持图片";
        li.appendChild(badge);
      }

      // custom 需要手填地址/模型名：点击只是展开表单，不直接切换
      li.onclick = () => (p.custom ? toggleCustomForm() : switchModel(p.key));
      box.appendChild(li);
    }
  } catch (e) {
    console.error("加载模型列表失败", e);
  }
}

// 切换模型：调后端热切换 → 重新拉配置刷新胶囊 → 关闭浮层
async function switchModel(provider) {
  try {
    await api.setModel(provider);
    await loadConfig();
    $("pop-model").hidden = true;
  } catch (e) {
    alert(e.message);   // 失败直接告诉用户原因（未知 provider / 网络等）
  }
}

// 展开/收起"自定义模型"表单
function toggleCustomForm() {
  const form = $("custom-form");
  if (!form) return;
  form.hidden = !form.hidden;
  if (!form.hidden) $("custom-base").focus();
}

// 应用自定义模型：Base URL + 模型名必填，API Key 可选
async function applyCustomModel() {
  const baseUrl = ($("custom-base").value || "").trim();
  const model = ($("custom-model").value || "").trim();
  const apiKey = ($("custom-key").value || "").trim();
  if (!baseUrl || !model) {
    alert("自定义模型需要同时填写 Base URL 和模型名");
    return;
  }
  try {
    await api.setModel("custom", { baseUrl, model, apiKey });
    await loadConfig();
    $("custom-form").hidden = true;
    $("pop-model").hidden = true;
  } catch (e) {
    alert(e.message);
  }
}

// ==================== 知识库（RAG） ====================

// 浮层内的状态提示：成功绿色、失败红色
function setKbMsg(msg, isError) {
  const el = $("kb-msg");
  if (!el) return;
  el.textContent = msg || "";
  el.style.color = isError ? "#b3261e" : "#137333";
}

// 拉取并渲染"我的文档"列表；每项带删除按钮
async function loadKbDocs() {
  const box = $("kb-docs");
  if (!box) return;
  box.innerHTML = "";
  try {
    const docs = await api.listDocuments();
    if (!docs.length) {
      const li = document.createElement("li");
      li.className = "kb-empty";
      li.textContent = "（暂无文档，先在下方入库）";
      box.appendChild(li);
      return;
    }
    for (const d of docs) {
      const li = document.createElement("li");

      const name = document.createElement("span");
      name.className = "kb-name";
      // source 可为空 → 用 doc_id 前 8 位兜底，避免显示空白行
      name.textContent = d.source || ("doc " + String(d.doc_id).slice(0, 8));
      name.title = "doc_id: " + d.doc_id;   // 悬停看完整 id，便于核对

      const del = document.createElement("button");
      del.className = "kb-del";
      del.textContent = "删除";
      del.onclick = () => deleteKbDoc(d.doc_id);

      li.appendChild(name);
      li.appendChild(del);
      box.appendChild(li);
    }
  } catch (e) {
    console.error("加载文档列表失败", e);
    setKbMsg("加载失败：" + e.message, true);
  }
}

// 入库：文本必填、来源可选；成功后清空输入并刷新列表
async function ingestKb() {
  const text = ($("kb-text").value || "").trim();
  const source = ($("kb-source").value || "").trim();
  if (!text) { setKbMsg("请先粘贴要入库的文本", true); return; }
  setKbMsg("入库中…", false);
  try {
    const r = await api.ingestText(text, source);
    setKbMsg("已入库，doc_id：" + r.doc_id, false);
    $("kb-text").value = "";
    $("kb-source").value = "";
    await loadKbDocs();
  } catch (e) {
    setKbMsg("入库失败：" + e.message, true);
  }
}

// 删除：二次确认防误删，成功后刷新列表
async function deleteKbDoc(docId) {
  if (!confirm("确认删除该文档？删除后不可恢复。")) return;
  try {
    const r = await api.deleteDocument(docId);
    setKbMsg("已删除 " + (r.deleted ?? 0) + " 个分块", false);
    await loadKbDocs();
  } catch (e) {
    setKbMsg("删除失败：" + e.message, true);
  }
}

// 上传文件：选完即传（不用再点"入库"），成功后刷新列表
// 注意 input.value 必须清空——否则第二次选同一个文件不会触发 change 事件（浏览器按值判重）
async function uploadKbFile(ev) {
  const input = ev.target;
  const file = input.files && input.files[0];
  if (!file) return;

  const label = $("kb-file-name");
  const btn = $("btn-kb-file");
  label.textContent = file.name;

  if (file.size > 5 * 1024 * 1024) {          // 前端先挡一次，省一次往返；后端仍会独立校验
    setKbMsg("文件超过 5MB 上限", true);
    input.value = "";
    return;
  }

  btn.disabled = true;
  setKbMsg("上传中… " + Math.max(1, Math.round(file.size / 1024)) + " KB", false);
  try {
    const r = await api.uploadDocument(file);
    setKbMsg(`已入库「${r.source}」：${r.chars} 字，doc_id ${r.doc_id}`, false);
    label.textContent = "txt / md / log / csv，≤5MB";
    await loadKbDocs();
  } catch (e) {
    setKbMsg("上传失败：" + e.message, true);
  } finally {
    btn.disabled = false;
    input.value = "";
  }
}

// ==================== token 用量 ====================
// 顶栏展示「本次 N tokens · 今日 X / Y」，数据来源两处：
//   ① 流式期间后端推来的 usage 帧（最准，含本次消耗）
//   ② 页面加载 / 登录后 GET /api/v1/usage（只有当日累计，本次按 0 显示）
// 数字统一走 toLocaleString 千分位，避免长串数字难读。

function formatNum(n) {
  return Number(n || 0).toLocaleString("zh-CN");
}

// 渲染用量徽标。注意 refreshSessionStatus 会重写 meta.textContent，
// 所以这里每次先删掉旧的 .usage 节点再追加，保证幂等（不会越叠越多）。
function renderUsage() {
  const meta = $("chat-meta");
  if (!meta) return;
  const old = meta.querySelector(".usage");
  if (old) old.remove();
  const u = state.usage;
  if (!u) return;
  const span = document.createElement("span");
  span.className = "usage" + (u.capped ? " warn" : "");
  span.textContent =
    `本次 ${formatNum(u.turn_tokens)} tokens · 今日 ${formatNum(u.used_tokens)} / ${formatNum(u.limit_tokens)}`;
  if (u.capped) span.title = "本次请求已达单次 token 上限，生成被提前中止";
  meta.appendChild(span);
}

// 拉一次当日用量（登录成功、页面刷新各调一次；失败不影响主流程）
async function refreshUsage() {
  try {
    state.usage = await api.getUsage();
    renderUsage();
  } catch (e) {
    console.error("拉取用量失败", e);
  }
}

// 处理流式推来的 usage 帧：更新状态 → 重渲染 → 若被截断在气泡末尾补提示
function applyUsage(u, sid, aiId) {
  if (sid !== undefined && state.currentId !== sid) return;  // 已切走会话，不污染当前界面
  state.usage = u;
  renderUsage();
  if (u.capped) {
    const el = $(aiId);
    if (el) el.textContent += "\n\n（已达单次 token 上限，生成已停止）";
  }
}

// 工具执行轻量占位：流式期间每执行一个工具，在 AI 气泡上方插一行「⚙ 工具名」。
// 为什么 insertBefore 而不是 appendChild：AI 气泡已经先在 DOM 里并正在流式追加内容，
// 直接 append 会把工具行排到回复后面，与真实执行时序相反。
// 同一轮流执行多个工具 → 多行，按时间顺序天然排列。占位行不持久：刷新/重进会话
// 后消失（历史里的 tool 结果仍有完整的 .msg.tool 降噪气泡），定位是"过程感知"。
function showToolActivity(name, sid, aiId) {
  const anchor = $(aiId);
  if (!anchor || state.currentId !== sid) return;  // 与 chunk 回调同一套竞态守卫
  const div = document.createElement("div");
  div.className = "tool-activity";
  div.textContent = "⚙ " + name;
  $("messages").insertBefore(div, anchor);
  if (stickToBottom) $("messages").scrollTop = $("messages").scrollHeight;
}

// 拉会话状态：消息条数 + 上下文压缩情况，渲染在顶栏标题旁
// my 是调用方（selectSession）抢占的请求序号，两个请求共用一个守卫，
// 避免 refreshSessionStatus 自己再 ++reqSeq 把上一条请求判成过期
async function refreshSessionStatus(id, my) {
  try {
    const st = await api.getSessionStatus(id);
    if (my !== undefined && my !== reqSeq) return;   // 已有更新的请求，丢弃
    const meta = $("chat-meta");
    meta.textContent = `${st.message_count} 条消息`;
    if (st.compressed) {
      const tag = document.createElement("span");
      tag.className = "tag";
      tag.textContent = `上下文已压缩 · 摘要 ${st.summary_chars} 字`;
      meta.appendChild(tag);
    }
    // meta.textContent 刚被重置，用量徽标要补回来（否则每切一次会话就丢一次）
    renderUsage();
  } catch (e) {
    $("chat-meta").textContent = "";
    console.error("加载会话状态失败", e);
  }
}

// 浮层开关：点同一个胶囊关闭，点另一个则互斥切换
function togglePopover(id) {
  const target = $(id);
  const willShow = target.hidden;
  $("pop-perm").hidden = true;
  $("pop-model").hidden = true;
  $("pop-kb").hidden = true;
  target.hidden = !willShow;
  // 打开知识库浮层时拉一次文档列表（每次打开都刷新，避免显示过期数据）
  if (id === "pop-kb" && willShow) loadKbDocs();
}

// ==================== 界面切换 ====================

// auth 与 app 两个容器互斥显示
function showAuth() {
  setAuthMode("login");              // 默认落在登录态，确保 data-mode 与 CSS 显隐生效
  $("auth").style.display = "block";
  $("app").style.display = "none";
}
function showApp()  { $("auth").style.display = "none";   $("app").style.display = "flex"; }

// 登出：清 token 后刷新页面回到登录态
function logout() { api.clearToken(); location.reload(); }

// ==================== 事件绑定 ====================

// 事件绑定：等 DOM 就绪再绑，避免取不到元素
window.addEventListener("DOMContentLoaded", () => {
  // 认证三态：底部链接切换 + 三个提交按钮 + 发送验证码
  document.querySelectorAll(".auth-link").forEach((link) => {
    link.onclick = () => setAuthMode(link.dataset.goto);
  });
  $("btn-login").onclick = () => doAuth("login");
  $("btn-register").onclick = () => doAuth("register");
  $("btn-reset").onclick = () => doAuth("reset");
  $("btn-bind").onclick = () => doAuth("bind");
  $("btn-bind-logout").onclick = logout;
  $("btn-send-code").onclick = sendCode;
  $("btn-new").onclick = newSession;
  $("btn-send").onclick = send;
  $("btn-logout").onclick = logout;

  // 胶囊点击 → 弹出对应浮层；stopPropagation 防止被下面的全局关闭逻辑立刻关掉
  $("pill-perm").onclick = (e) => { e.stopPropagation(); togglePopover("pop-perm"); };
  $("pill-model").onclick = (e) => { e.stopPropagation(); togglePopover("pop-model"); };
  $("pill-kb").onclick = (e) => { e.stopPropagation(); togglePopover("pop-kb"); };
  $("btn-kb-ingest").onclick = ingestKb;
  $("btn-kb-file").onclick = () => $("kb-file").click();  // 自定义按钮转调隐藏的 file input
  $("kb-file").onchange = uploadKbFile;
  $("btn-attach").onclick = onAttachClick;
  $("file-input").onchange = onFileChange;
  document.addEventListener("paste", onPaste);   // Ctrl+V 粘贴图片到聊天框
  $("btn-custom-ok").onclick = applyCustomModel; // 自定义模型表单的"使用"按钮
  $("btn-confirm-allow").onclick = () => onAskConfirm("allow"); // ASK 弹框：允许执行
  $("btn-confirm-deny").onclick = () => onAskConfirm("deny");   // ASK 弹框：拒绝

  // 消息区滚动：用户手动上翻时停止自动跟随，并按位置显隐「最新消息」按钮。
  // passive:true 只声明不调用 preventDefault，浏览器可优化滚动性能。
  $("messages").addEventListener("scroll", () => {
    stickToBottom = isAtBottom();
    updateJumpButton();
  }, { passive: true });
  $("btn-jump-latest").onclick = scrollToLatest;
  // 窗口尺寸变化会改变 clientHeight，重新判定按钮显隐，避免窄屏下残留或漏显。
  window.addEventListener("resize", updateJumpButton);

  // 点页面其他位置关闭浮层
  document.addEventListener("click", (e) => {
    if (!e.target.closest(".popover") && !e.target.closest(".pill")) {
      $("pop-perm").hidden = true;
      $("pop-model").hidden = true;
      $("pop-kb").hidden = true;
    }
  });

  const input = $("input");
  // Enter 发送，Shift+Enter 换行（preventDefault 阻止 textarea 默认插入换行）
  input.addEventListener("keydown", (e) => {
    if (e.key === "Enter" && !e.shiftKey) {
      e.preventDefault();
      send();
    }
  });
  input.addEventListener("input", autoGrow);   // 打字时自动撑高

  boot();
});
