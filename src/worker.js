// Worker cho web Xưởng Phụ Trợ (xuongphutrodpm).
// Mọi đường dẫn khác /api/* do file tĩnh trong web/ phục vụ (env.ASSETS).
//
// Đăng nhập quản trị dùng chung cho cả web (người dùng yêu cầu 17/11/2026):
//   POST /api/auth/login {username,password} → cookie phiên (HttpOnly) 7 ngày
//   GET  /api/auth/me → {user} hoặc {user:null}
//   POST /api/auth/logout
//   POST /api/auth/password {current,next,username?} → đổi mật khẩu / tên đăng nhập (lưu KV "account", thay tài khoản ban đầu)
// Tài khoản ban đầu: env.ADMIN_INIT = "user:saltB64:hashB64:iter" (PBKDF2-SHA256) trong wrangler.jsonc.
//
// /api/nhansu: dữ liệu tab Nhân sự. Xem công khai; sửa cần đăng nhập.
//   Nguồn = bản mới hơn (updatedAt) giữa KV "current" và file web/data/nhansu.json.
// KV binding NHANSU (Wrangler tự tạo khi triển khai): current, prev, account, sess:<token>, fail:<ip>, kq:b:<thời điểm> (phiếu kết quả phân tích),
//   users (tài khoản phụ do quản trị viên tạo), log:<thời điểm đảo> (lịch sử tải lên/chỉnh sửa).
//
// Phân quyền (người dùng yêu cầu 25/11/2026):
//   admin = tài khoản KV "account" (thaonp): làm được mọi việc, quản lý tài khoản, xem toàn bộ lịch sử.
//   kq    = tài khoản phụ trong KV "users": chỉ nạp phiếu tab Kết quả phân tích, xem lịch sử của chính mình.
//   GET/POST /api/users, /api/users/update, /api/users/delete (chỉ admin)
//   GET /api/log, GET /api/log/item?k=… (lịch sử; mỗi sự kiện 1 khóa KV, tóm tắt nằm trong metadata)
//   view  = tài khoản phụ "Chỉ xem" (05/12/2026): chỉ xem web.
//
// BẮT BUỘC ĐĂNG NHẬP MỚI XEM WEB (người dùng yêu cầu 05/12/2026): wrangler run_worker_first = true →
//   mọi file (trừ PUBLIC_FILES) chỉ trả khi có phiên đăng nhập; chưa đăng nhập: trang HTML → login.html, file khác → 401.
// Thống kê truy cập: POST /api/track {tab,label} (mọi tài khoản đã đăng nhập) → KV "st:<YYYY-MM>:<user>"
//   {user,name,role,days:{DD:{tab:n,_login:n,_t:[["HH:MM",tab]],_d:{tab:giây}}},labels:{tab:label},last:{tab:iso},lastAt}; GET /api/stats?m=YYYY-MM (chỉ admin).
//   Thời gian xem: trình duyệt đếm giây trang đang hiện + có thao tác (ngừng sau 10 phút không thao tác), gửi kèm lượt kế tiếp hoặc khi rời trang.

const FILE = "/data/nhansu.json";
const TRAIN = ["TC", "DCS", "NH", "GT", "RIVER", "DEMI", "NITO", "RAW", "NH3", "XLNT", "NHR"];
const COOKIE = "xpt_sess";
const SESSION_TTL = 7 * 24 * 3600;

const json = (obj, status = 200, headers = {}) =>
  new Response(JSON.stringify(obj), {
    status,
    headers: { "content-type": "application/json; charset=utf-8", "cache-control": "no-store", ...headers },
  });

const b64 = (buf) => btoa(String.fromCharCode(...new Uint8Array(buf)));
const unb64 = (s) => Uint8Array.from(atob(s), (c) => c.charCodeAt(0));

async function pbkdf2(password, salt, iter) {
  const key = await crypto.subtle.importKey("raw", new TextEncoder().encode(password), "PBKDF2", false, ["deriveBits"]);
  return crypto.subtle.deriveBits({ name: "PBKDF2", hash: "SHA-256", salt, iterations: iter }, key, 256);
}

function sameBytes(a, b) {
  a = new Uint8Array(a); b = new Uint8Array(b);
  let d = a.length ^ b.length;
  for (let i = 0; i < Math.max(a.length, b.length); i++) d |= (a[i] || 0) ^ (b[i] || 0);
  return d === 0;
}

// Một tài khoản quản trị. Ưu tiên KV "account" (đặt trên web, không nằm trong repo);
// chưa có thì dùng KV "auth:<user ban đầu>" (bản cũ) rồi tới ADMIN_INIT trong wrangler.jsonc.
async function getAccount(env) {
  const [u, salt, hash, iter] = String(env.ADMIN_INIT || "").split(":");
  if (env.NHANSU) {
    const a = (await env.NHANSU.get("account", "json")) || (u && (await env.NHANSU.get("auth:" + u, "json")));
    if (a) return a;
  }
  return u ? { user: u, salt, hash, iter: +iter || 100000 } : null;
}

async function checkPassword(env, user, password) {
  const a = await getAccount(env);
  if (!a || a.user !== user || !password) return false;
  const h = await pbkdf2(password, unb64(a.salt), a.iter);
  return sameBytes(h, unb64(a.hash));
}

const ROLES = { kq: "Nạp phiếu Kết quả phân tích", view: "Chỉ xem" };
const PUBLIC_FILES = /^\/(login\.html|dpm-login\.jpg|og\.png|favicon\.ico|robots\.txt)$/;
async function getUsers(env) { return (env.NHANSU && (await env.NHANSU.get("users", "json"))) || {}; }
async function hashPw(pw) {
  const salt = crypto.getRandomValues(new Uint8Array(16));
  return { salt: b64(salt), hash: b64(await pbkdf2(String(pw), salt, 100000)), iter: 100000 };
}
// Kiểm tra đăng nhập cho cả quản trị viên và tài khoản phụ → {user, role, name} hoặc null
async function verifyLogin(env, user, password) {
  if (!password) return null;
  if (await checkPassword(env, user, password)) return { user, role: "admin", name: "Quản trị viên" };
  const u = (await getUsers(env))[user];
  if (!u || u.disabled) return null;
  const h = await pbkdf2(password, unb64(u.salt), u.iter || 100000);
  return sameBytes(h, unb64(u.hash)) ? { user, role: u.role || "kq", name: u.name || user } : null;
}

// Thống kê truy cập theo tháng (giờ Việt Nam), 1 khóa / tài khoản / tháng
// days[DD] = {tab: số lượt, _login: n, _t: [[giờ "HH:MM", tab], …] (≤60/ngày), _d: {tab: số giây xem}}
async function track(env, who, tab, label, dur) {
  if (!env.NHANSU || !who) return;
  const vn = new Date(Date.now() + 7 * 3600 * 1000).toISOString();
  const key = "st:" + vn.slice(0, 7) + ":" + who.user, dd = vn.slice(8, 10);
  const r = (await env.NHANSU.get(key, "json")) || { user: who.user, days: {}, labels: {}, last: {} };
  r.name = who.name; r.role = who.role;
  const d = r.days[dd] || (r.days[dd] = {});
  if (tab) {
    d[tab] = (d[tab] || 0) + 1;
    if (label) r.labels[tab] = String(label).slice(0, 60);
    r.last[tab] = r.lastAt = new Date().toISOString();
  }
  if (dur && typeof dur === "object") { // thời gian xem (giây) mỗi tab, cộng dồn theo ngày
    const D = d._d || (d._d = {});
    Object.keys(dur).slice(0, 20).forEach((k) => {
      const kk = String(k).replace(/[^a-z0-9_-]/gi, "").slice(0, 20), v = Math.round(+dur[k]);
      if (kk && v > 0) D[kk] = (D[kk] || 0) + Math.min(v, 8 * 3600);
    });
  }
  await env.NHANSU.put(key, JSON.stringify(r));
}

// Danh mục các gói phiếu (KV "kq:index"): tránh gọi KV list mỗi lần mở trang (gói Free chỉ 1.000 lượt list/ngày).
// Chưa có danh mục (lần đầu) → list 1 lần rồi lưu lại.
async function batchKeys(env) {
  const idx = await env.NHANSU.get("kq:index", "json");
  if (Array.isArray(idx)) return idx.slice().sort();
  const keys = [];
  let cursor;
  do {
    const l = await env.NHANSU.list({ prefix: "kq:b:", cursor });
    l.keys.forEach((k) => keys.push(k.name));
    cursor = l.list_complete ? null : l.cursor;
  } while (cursor);
  keys.sort();
  await env.NHANSU.put("kq:index", JSON.stringify(keys));
  return keys;
}

// Một lần vào web: days[DD]._v = [["HH:MM" giờ vào, giây online, mã lần vào]] (gửi lại cùng mã → cập nhật, không nhân đôi);
// tabs = số lượt mở từng tab (không ghi giờ/thời gian từng tab — người dùng yêu cầu 05/12/2026).
async function trackVisit(env, who, visit, tabs, labels) {
  if (!env.NHANSU || !who) return;
  const now = Date.now();
  let t = Date.parse(visit.at); if (!(t > now - 14 * 864e5 && t <= now + 6e4)) t = now;
  const vn = new Date(t + 7 * 3600 * 1000).toISOString();
  const key = "st:" + vn.slice(0, 7) + ":" + who.user, dd = vn.slice(8, 10);
  const r = (await env.NHANSU.get(key, "json")) || { user: who.user, days: {}, labels: {}, last: {} };
  r.name = who.name; r.role = who.role;
  const d = r.days[dd] || (r.days[dd] = {});
  const id = String(visit.id || "").replace(/[^a-z0-9]/gi, "").slice(0, 24) || "x" + now.toString(36);
  const dur = Math.max(0, Math.min(Math.round(+visit.dur || 0), 24 * 3600));
  const V = d._v || (d._v = []);
  const ex = V.find((e) => e[2] === id);
  if (ex) ex[1] = Math.max(ex[1] || 0, dur); else if (V.length < 100) V.push([vn.slice(11, 16), dur, id]);
  if (tabs && typeof tabs === "object") Object.keys(tabs).slice(0, 20).forEach((k) => {
    const kk = String(k).replace(/[^a-z0-9_-]/gi, "").slice(0, 20), n = Math.round(+tabs[k]);
    if (kk && kk[0] !== "_" && n > 0) { d[kk] = (d[kk] || 0) + Math.min(n, 100); r.last[kk] = new Date(now).toISOString(); }
  });
  if (labels && typeof labels === "object") Object.keys(labels).slice(0, 20).forEach((k) => { const kk = String(k).replace(/[^a-z0-9_-]/gi, "").slice(0, 20); if (kk) r.labels[kk] = String(labels[k]).slice(0, 60); });
  r.lastAt = new Date(now).toISOString();
  await env.NHANSU.put(key, JSON.stringify(r));
}

// Ghi một gói lượt vào (mỗi lượt có giờ thật lúc mở tab), 1 lượt ghi KV cho mỗi tháng có trong gói.
async function trackBatch(env, who, visits, dur) {
  if (!env.NHANSU || !who) return;
  const now = Date.now(), byMon = {};
  visits.forEach((v) => {
    const tab = String((v && v.tab) || "").replace(/[^a-z0-9_-]/gi, "").slice(0, 20);
    if (!tab) return;
    let t = Date.parse(v.at); if (!(t > now - 14 * 864e5 && t <= now + 6e4)) t = now; // giờ lạ → lấy giờ hiện tại
    const vn = new Date(t + 7 * 3600 * 1000).toISOString();
    (byMon[vn.slice(0, 7)] = byMon[vn.slice(0, 7)] || []).push({ tab, label: v.label, dd: vn.slice(8, 10), hm: vn.slice(11, 16), iso: new Date(t).toISOString() });
  });
  const vnNow = new Date(now + 7 * 3600 * 1000).toISOString();
  if (dur && !byMon[vnNow.slice(0, 7)]) byMon[vnNow.slice(0, 7)] = [];
  for (const mon of Object.keys(byMon)) {
    const key = "st:" + mon + ":" + who.user;
    const r = (await env.NHANSU.get(key, "json")) || { user: who.user, days: {}, labels: {}, last: {} };
    r.name = who.name; r.role = who.role;
    byMon[mon].forEach((e) => {
      const d = r.days[e.dd] || (r.days[e.dd] = {});
      d[e.tab] = (d[e.tab] || 0) + 1;
      const tl = d._t || (d._t = []); if (tl.length < 60) tl.push([e.hm, e.tab]);
      if (e.label) r.labels[e.tab] = String(e.label).slice(0, 60);
      if (!r.last[e.tab] || r.last[e.tab] < e.iso) r.last[e.tab] = e.iso;
      if (!r.lastAt || r.lastAt < e.iso) r.lastAt = e.iso;
    });
    if (dur && mon === vnNow.slice(0, 7)) {
      const d = r.days[vnNow.slice(8, 10)] || (r.days[vnNow.slice(8, 10)] = {}), D = d._d || (d._d = {});
      Object.keys(dur).slice(0, 20).forEach((k) => {
        const kk = String(k).replace(/[^a-z0-9_-]/gi, "").slice(0, 20), v = Math.round(+dur[k]);
        if (kk && v > 0) D[kk] = (D[kk] || 0) + Math.min(v, 12 * 3600);
      });
    }
    await env.NHANSU.put(key, JSON.stringify(r));
  }
}

// Ghi lịch sử: mỗi sự kiện 1 khóa "log:<thời điểm đảo>" để liệt kê mới nhất trước, không phải đọc-sửa-ghi.
// metadata (≤1KB) chứa tóm tắt; value chứa chi tiết (danh sách file).
async function addLog(env, who, act, info = {}, detail = null) {
  if (!env.NHANSU || !who) return;
  const at = new Date().toISOString();
  const key = "log:" + (1e13 - Date.now()).toString(36).padStart(9, "0") + "-" + Math.random().toString(36).slice(2, 6);
  const meta = { at, user: who.user, name: String(who.name || "").slice(0, 60), role: who.role, act,
    n: info.n || 0, up: String(info.up || "").slice(0, 40), note: String(info.note || "").slice(0, 200) };
  await env.NHANSU.put(key, JSON.stringify({ ...meta, ...(detail || {}) }), { metadata: meta });
}

function cookieOf(req, name) {
  const m = (req.headers.get("cookie") || "").match(new RegExp("(?:^|;\\s*)" + name + "=([^;]+)"));
  return m ? m[1] : null;
}

// Phiên đăng nhập hiện tại → {user, role, name} hoặc null.
// Đổi tên quản trị / khóa / xóa tài khoản phụ → phiên cũ hết hiệu lực ngay.
// Bộ nhớ đệm phiên trong isolate 30 giây: mỗi lần mở trang tải ~10 file, không cần đọc KV từng file.
const SCACHE = new Map();
async function sessionInfo(req, env, cached) {
  const t = cookieOf(req, COOKIE);
  if (!t || !env.NHANSU || !/^[A-Za-z0-9_-]{30,}$/.test(t)) return null;
  if (cached) {
    const c = SCACHE.get(t);
    if (c && c.until > Date.now()) return c.v;
    const v = await sessionInfo(req, env, false);
    if (SCACHE.size > 500) SCACHE.clear();
    SCACHE.set(t, { v, until: Date.now() + 30000 });
    return v;
  }
  const s = await env.NHANSU.get("sess:" + t, "json");
  if (!s || s.exp <= Date.now()) return null;
  if (s.role && s.role !== "admin") {
    const u = (await getUsers(env))[s.user];
    return u && !u.disabled ? { user: s.user, role: u.role || "kq", name: u.name || s.user } : null;
  }
  const a = await getAccount(env);
  return a && a.user === s.user ? { user: s.user, role: "admin", name: "Quản trị viên" } : null;
}
// Chỉ quản trị viên (tab Nhân sự, quản lý tài khoản…) → tên đăng nhập hoặc null
async function sessionUser(req, env) {
  const i = await sessionInfo(req, env);
  return i && i.role === "admin" ? i.user : null;
}
const canKq = (i) => !!i && (i.role === "admin" || i.role === "kq");
const newToken = () => b64(crypto.getRandomValues(new Uint8Array(32))).replace(/\+/g, "-").replace(/\//g, "_").replace(/=+$/, "");

// Chặn ghi từ trang web khác (CSRF): yêu cầu thay đổi phải đến từ chính web này.
function sameOrigin(req, url) {
  const o = req.headers.get("origin");
  return !o || o === url.origin;
}

async function readFile(env, req) {
  const r = await env.ASSETS.fetch(new Request(new URL(FILE, req.url)));
  if (!r.ok) return null;
  try { return await r.json(); } catch { return null; }
}

async function current(env, req) {
  const file = await readFile(env, req);
  const kv = env.NHANSU ? await env.NHANSU.get("current", "json") : null;
  if (kv && (!file || String(kv.updatedAt) > String(file.updatedAt || ""))) return { ...kv, source: "web" };
  return { ...(file || { rows: [] }), source: "file" };
}

function cleanRows(rows) {
  if (!Array.isArray(rows) || rows.length > 3000) throw new Error("Dữ liệu không hợp lệ");
  const ids = new Set();
  return rows.map((r) => {
    if (!r || !r.id || !r.name || !r.birth || !r.join) throw new Error("Thiếu Mã NV / Họ tên / Năm sinh / Năm vào");
    const id = String(r.id).trim().slice(0, 20);
    if (ids.has(id)) throw new Error("Trùng Mã NV " + id);
    ids.add(id);
    const s = (v, n = 60) => String(v ?? "").trim().slice(0, n);
    return {
      id, name: s(r.name, 80), birth: +r.birth | 0, gender: r.gender === "Nữ" ? "Nữ" : "Nam",
      retireAge: +r.retireAge || (r.gender === "Nữ" ? 60 : 62), join: +r.join | 0, pos: s(r.pos) || "—",
      grade: s(r.grade, 20), step: s(r.step, 10), coef: +r.coef || 0, raise: +r.raise || +r.join | 0,
      allow: s(r.allow, 60).replace(/[^0-9+]/g, "") || "0",
      trained: Array.isArray(r.trained) ? r.trained.filter((k) => TRAIN.includes(k)) : [],
    };
  });
}

const NEED_KV = { error: "Chưa có kho lưu dữ liệu (KV) trên Cloudflare." };
const NEED_LOGIN = { error: "Cần đăng nhập", login: true };

async function api(req, env, url) {
  const p = url.pathname.replace(/\/+$/, "");
  const m = req.method;
  if (m !== "GET" && !sameOrigin(req, url)) return json({ error: "Không hợp lệ" }, 403);
  const body = async () => { try { return await req.json(); } catch { return {}; } };

  // ---------- đăng nhập ----------
  if (p === "/api/auth/me" && m === "GET") {
    const i = await sessionInfo(req, env);
    return json({ user: i ? i.user : null, role: i ? i.role : null, name: i ? i.name : null, ready: !!env.NHANSU });
  }
  if (p === "/api/auth/login" && m === "POST") {
    if (!env.NHANSU) return json(NEED_KV, 503);
    const ip = req.headers.get("cf-connecting-ip") || "x";
    const fails = +(await env.NHANSU.get("fail:" + ip)) || 0;
    if (fails >= 10) return json({ error: "Sai quá nhiều lần. Thử lại sau 15 phút." }, 429);
    const { username, password } = await body();
    const user = String(username || "").trim().toLowerCase();
    const who = await verifyLogin(env, user, String(password || ""));
    if (!who) {
      await env.NHANSU.put("fail:" + ip, String(fails + 1), { expirationTtl: 900 });
      return json({ error: "Sai tên đăng nhập hoặc mật khẩu (hoặc tài khoản đã bị khóa)" }, 401);
    }
    const token = newToken();
    await env.NHANSU.put("sess:" + token, JSON.stringify({ user, role: who.role, exp: Date.now() + SESSION_TTL * 1000 }), { expirationTtl: SESSION_TTL });
    if (who.role !== "admin") {
      const us = await getUsers(env);
      // tiết kiệm lượt ghi KV: chỉ cập nhật “đăng nhập gần nhất” khi đã cũ hơn 12 giờ
      if (us[user] && (!us[user].lastLogin || Date.now() - Date.parse(us[user].lastLogin) > 12 * 3600 * 1000)) { us[user].lastLogin = new Date().toISOString(); await env.NHANSU.put("users", JSON.stringify(us)); }
    }
    if (who.role !== "admin") await track(env, who, "_login", "Đăng nhập"); // không thống kê quản trị viên (06/12/2026)
    return json(who, 200, {
      "set-cookie": `${COOKIE}=${token}; Path=/; HttpOnly; Secure; SameSite=Lax; Max-Age=${SESSION_TTL}`,
    });
  }
  if (p === "/api/auth/logout" && m === "POST") {
    const t = cookieOf(req, COOKIE);
    if (t && env.NHANSU && /^[A-Za-z0-9_-]{30,}$/.test(t)) await env.NHANSU.delete("sess:" + t);
    return json({ ok: true }, 200, { "set-cookie": `${COOKIE}=; Path=/; HttpOnly; Secure; SameSite=Lax; Max-Age=0` });
  }
  if (p === "/api/auth/password" && m === "POST") {
    const me = await sessionInfo(req, env);
    if (!me) return json(NEED_LOGIN, 401);
    const { current: cur, next, username } = await body();
    if (me.role !== "admin") { // tài khoản phụ: chỉ đổi mật khẩu của chính mình
      if (!(await verifyLogin(env, me.user, String(cur || "")))) return json({ error: "Mật khẩu hiện tại không đúng" }, 400);
      if (String(next || "").length < 8) return json({ error: "Mật khẩu mới cần ít nhất 8 ký tự" }, 400);
      const us = await getUsers(env);
      Object.assign(us[me.user], await hashPw(next));
      await env.NHANSU.put("users", JSON.stringify(us));
      return json({ ok: true, ...me });
    }
    const user = me.user;
    if (!(await checkPassword(env, user, String(cur || "")))) return json({ error: "Mật khẩu hiện tại không đúng" }, 400);
    const newUser = String(username || user).trim().toLowerCase();
    if (!/^[a-z0-9._-]{3,32}$/.test(newUser)) return json({ error: "Tên đăng nhập 3–32 ký tự: chữ không dấu, số, . _ -" }, 400);
    if (newUser !== user && (await getUsers(env))[newUser]) return json({ error: "Tên này đang là một tài khoản phụ" }, 400);
    if (String(next || "").length < 8) return json({ error: "Mật khẩu mới cần ít nhất 8 ký tự" }, 400);
    const salt = crypto.getRandomValues(new Uint8Array(16));
    const hash = await pbkdf2(String(next), salt, 100000);
    await env.NHANSU.put("account", JSON.stringify({ user: newUser, salt: b64(salt), hash: b64(hash), iter: 100000 }));
    if (newUser === user) return json({ ok: true, ...me });
    // đổi tên: cấp phiên mới cho tên mới (phiên tên cũ tự hết hiệu lực)
    const token = newToken();
    await env.NHANSU.put("sess:" + token, JSON.stringify({ user: newUser, role: "admin", exp: Date.now() + SESSION_TTL * 1000 }), { expirationTtl: SESSION_TTL });
    return json({ ok: true, user: newUser, role: "admin", name: "Quản trị viên" }, 200, {
      "set-cookie": `${COOKIE}=${token}; Path=/; HttpOnly; Secure; SameSite=Lax; Max-Age=${SESSION_TTL}`,
    });
  }

  // ---------- thống kê truy cập ----------
  if (p === "/api/track" && m === "POST") {
    const me = await sessionInfo(req, env);
    if (!me) return json(NEED_LOGIN, 401);
    if (me.role === "admin") return json({ ok: true, skipped: "admin" }); // không thống kê quản trị viên (người dùng yêu cầu 06/12/2026)
    const b = await body();
    // Lần vào web (05/12/2026): {visit:{id,at,dur}, tabs:{tab:lượt}, labels:{tab:tên}} — gửi khi đóng web / mỗi 1 giờ
    if (b.visit && typeof b.visit === "object") { await trackVisit(env, me, b.visit, b.tabs, b.labels); return json({ ok: true }); }
    const dur = b.dur && typeof b.dur === "object" && Object.keys(b.dur).length ? b.dur : null;
    // Gói nhiều lượt (trình duyệt gom lại, ~1 giờ gửi 1 lần — người dùng yêu cầu 05/12/2026): {visits:[{tab,label,at}], dur}
    if (Array.isArray(b.visits)) {
      if (!b.visits.length && !dur) return json({ ok: true });
      await trackBatch(env, me, b.visits.slice(0, 300), dur);
      return json({ ok: true });
    }
    const tab = String(b.tab || "").replace(/[^a-z0-9_-]/gi, "").slice(0, 20);
    if (!tab && !dur) return json({ error: "Thiếu tab" }, 400);
    await track(env, me, tab, b.label, dur);
    return json({ ok: true });
  }
  if (p === "/api/stats" && m === "GET") {
    const me = await sessionInfo(req, env);
    if (!me || me.role !== "admin") return json({ error: "Chỉ quản trị viên" }, 403);
    const months = new Set(), names = [];
    let cursor;
    do {
      const l = await env.NHANSU.list({ prefix: "st:", cursor, limit: 1000 });
      l.keys.forEach((k) => { months.add(k.name.slice(3, 10)); names.push(k.name); });
      cursor = l.list_complete ? null : l.cursor;
    } while (cursor);
    const vn = new Date(Date.now() + 7 * 3600 * 1000).toISOString().slice(0, 7);
    const mon = /^\d{4}-\d{2}$/.test(url.searchParams.get("m") || "") ? url.searchParams.get("m") : vn;
    const recs = (await Promise.all(names.filter((n) => n.startsWith("st:" + mon + ":")).slice(0, 200).map((n) => env.NHANSU.get(n, "json")))).filter((r) => r && r.role !== "admin"); // bỏ quản trị viên khỏi thống kê (06/12/2026)
    const us = await getUsers(env);
    const accounts = [].concat(Object.keys(us).sort().map((k) => ({ user: k, name: us[k].name || k, role: us[k].role || "kq", disabled: !!us[k].disabled })));
    months.add(vn);
    return json({ month: mon, months: [...months].sort().reverse(), records: recs, accounts, roles: ROLES });
  }

  // ---------- tài khoản phụ (chỉ quản trị viên) ----------
  if (p.startsWith("/api/users")) {
    if (!env.NHANSU) return json(NEED_KV, 503);
    const me = await sessionInfo(req, env);
    if (!me) return json(NEED_LOGIN, 401);
    if (me.role !== "admin") return json({ error: "Chỉ quản trị viên được quản lý tài khoản" }, 403);
    const us = await getUsers(env);
    const pub = () => Object.keys(us).sort().map((k) => ({ username: k, name: us[k].name || "", role: us[k].role || "kq",
      roleName: ROLES[us[k].role || "kq"], disabled: !!us[k].disabled, createdAt: us[k].createdAt || null, lastLogin: us[k].lastLogin || null }));
    if (p === "/api/users" && m === "GET") return json({ users: pub(), roles: ROLES });
    const b = await body();
    const username = String(b.username || "").trim().toLowerCase();
    const name = String(b.name ?? "").trim().slice(0, 60);
    if (p === "/api/users" && m === "POST") {
      if (!/^[a-z0-9._-]{3,32}$/.test(username)) return json({ error: "Tên đăng nhập 3–32 ký tự: chữ không dấu, số, . _ -" }, 400);
      const a = await getAccount(env);
      if (us[username] || (a && a.user === username)) return json({ error: "Tên đăng nhập đã tồn tại" }, 400);
      if (String(b.password || "").length < 8) return json({ error: "Mật khẩu cần ít nhất 8 ký tự" }, 400);
      if (Object.keys(us).length >= 500) return json({ error: "Tối đa 500 tài khoản" }, 400);
      const role = ROLES[b.role] ? b.role : "view";
      us[username] = { name: name || username, role, ...(await hashPw(b.password)), createdAt: new Date().toISOString(), createdBy: me.user };
      await env.NHANSU.put("users", JSON.stringify(us));
      await addLog(env, me, "user.create", { note: username + (name ? " (" + name + ")" : "") });
      return json({ ok: true, users: pub() });
    }
    // Nhập từ file Excel mẫu (mau-tai-khoan.xlsx): tạo mới / cập nhật / khóa / xóa nhiều tài khoản.
    // Trình duyệt gửi từng nhóm nhỏ (≤5 dòng) vì mỗi mật khẩu cần băm PBKDF2.
    if (p === "/api/users/import" && m === "POST") {
      const rows = Array.isArray(b.rows) ? b.rows.slice(0, 5) : [];
      const a = await getAccount(env);
      const res = [];
      for (const r of rows) {
        const un = String(r.username || "").trim().toLowerCase();
        const nm = String(r.name || "").trim().slice(0, 60);
        const pw = String(r.password || "");
        const out = { username: un, row: r.row };
        if (!/^[a-z0-9._-]{3,32}$/.test(un)) { res.push({ ...out, error: "Tên đăng nhập không hợp lệ (3–32 ký tự, không dấu)" }); continue; }
        if (a && a.user === un) { res.push({ ...out, error: "Trùng tên quản trị viên" }); continue; }
        if (pw && pw.length < 8) { res.push({ ...out, error: "Mật khẩu cần ít nhất 8 ký tự" }); continue; }
        if (r.remove) {
          if (us[un]) { delete us[un]; res.push({ ...out, act: "delete" }); } else res.push({ ...out, act: "skip" });
          continue;
        }
        if (!us[un]) {
          if (!pw) { res.push({ ...out, error: "Tài khoản mới cần mật khẩu" }); continue; }
          if (Object.keys(us).length >= 500) { res.push({ ...out, error: "Tối đa 500 tài khoản" }); continue; }
          us[un] = { name: nm || un, role: ROLES[r.role] ? r.role : "view", ...(await hashPw(pw)), disabled: r.disabled === true,
            createdAt: new Date().toISOString(), createdBy: me.user };
          res.push({ ...out, act: "create" });
          continue;
        }
        const ch = [];
        if (nm && nm !== us[un].name) { us[un].name = nm; ch.push("tên"); }
        if (pw) { Object.assign(us[un], await hashPw(pw)); ch.push("mật khẩu"); }
        if (typeof r.disabled === "boolean" && r.disabled !== !!us[un].disabled) { us[un].disabled = r.disabled; ch.push(r.disabled ? "khóa" : "mở khóa"); }
        if (r.role && ROLES[r.role] && r.role !== (us[un].role || "kq")) { us[un].role = r.role; ch.push("quyền"); }
        res.push({ ...out, act: ch.length ? "update" : "same", changes: ch });
      }
      await env.NHANSU.put("users", JSON.stringify(us));
      const done = res.filter((x) => ["create", "update", "delete"].includes(x.act));
      if (done.length) await addLog(env, me, "user.import", { n: done.length,
        note: done.map((x) => x.username + " (" + ({ create: "tạo", update: x.changes && x.changes.join("+"), delete: "xóa" })[x.act] + ")").join(", ").slice(0, 200) });
      return json({ ok: true, results: res, users: pub() });
    }
    if (!us[username]) return json({ error: "Không tìm thấy tài khoản" }, 404);
    if (p === "/api/users/update" && m === "POST") {
      const ch = [];
      if (b.name !== undefined && name && name !== us[username].name) { us[username].name = name; ch.push("đổi tên hiển thị"); }
      if (b.password) {
        if (String(b.password).length < 8) return json({ error: "Mật khẩu cần ít nhất 8 ký tự" }, 400);
        Object.assign(us[username], await hashPw(b.password)); ch.push("đặt lại mật khẩu");
      }
      if (b.disabled !== undefined && !!b.disabled !== !!us[username].disabled) { us[username].disabled = !!b.disabled; ch.push(b.disabled ? "khóa" : "mở khóa"); }
      if (b.role && ROLES[b.role] && b.role !== (us[username].role || "kq")) { us[username].role = b.role; ch.push("quyền: " + ROLES[b.role]); }
      await env.NHANSU.put("users", JSON.stringify(us));
      if (ch.length) await addLog(env, me, "user.update", { note: username + ": " + ch.join(", ") });
      return json({ ok: true, users: pub() });
    }
    if (p === "/api/users/delete" && m === "POST") {
      delete us[username];
      await env.NHANSU.put("users", JSON.stringify(us));
      await addLog(env, me, "user.delete", { note: username });
      return json({ ok: true, users: pub() });
    }
    return json({ error: "Không tìm thấy" }, 404);
  }

  // ---------- lịch sử ----------
  if (p === "/api/log" && m === "GET") {
    if (!env.NHANSU) return json({ items: [] });
    const me = await sessionInfo(req, env);
    if (!me) return json(NEED_LOGIN, 401);
    const items = [];
    let cursor, pages = 0;
    do {
      const l = await env.NHANSU.list({ prefix: "log:", cursor, limit: 1000 });
      l.keys.forEach((k) => { if (k.metadata && (me.role === "admin" || k.metadata.user === me.user)) items.push({ k: k.name, ...k.metadata }); });
      cursor = l.list_complete ? null : l.cursor;
    } while (cursor && ++pages < 3);
    return json({ items, all: me.role === "admin" });
  }
  if (p === "/api/log/item" && m === "GET") {
    if (!env.NHANSU) return json(NEED_KV, 503);
    const me = await sessionInfo(req, env);
    if (!me) return json(NEED_LOGIN, 401);
    const k = url.searchParams.get("k") || "";
    if (!/^log:[a-z0-9-]{8,30}$/.test(k)) return json({ error: "Không hợp lệ" }, 400);
    const v = await env.NHANSU.get(k, "json");
    if (!v || (me.role !== "admin" && v.user !== me.user)) return json({ error: "Không tìm thấy" }, 404);
    return json(v);
  }

  // ---------- nhân sự ----------
  if (p === "/api/nhansu" && m === "GET") {
    if (!(await sessionInfo(req, env, true))) return json(NEED_LOGIN, 401);
    const d = await current(env, req);
    return json({ ...d, canEdit: !!env.NHANSU });
  }
  if (p === "/api/nhansu" && m === "PUT") {
    if (!env.NHANSU) return json(NEED_KV, 503);
    const me = await sessionInfo(req, env);
    if (!me || me.role !== "admin") return json(NEED_LOGIN, 401);
    const b = await body();
    let rows;
    try { rows = cleanRows(b.rows); } catch (e) { return json({ error: e.message }, 400); }
    const cur = await current(env, req);
    if (b.base && cur.updatedAt && b.base !== cur.updatedAt)
      return json({ error: "Dữ liệu vừa được người khác cập nhật. Trang sẽ tải lại.", conflict: true }, 409);
    const doc = { rows, updatedAt: new Date().toISOString(), note: String(b.note || "").slice(0, 200) };
    if (cur.source === "web") await env.NHANSU.put("prev", JSON.stringify(cur)); // giữ 1 bản trước để cứu
    await env.NHANSU.put("current", JSON.stringify(doc));
    await addLog(env, me, "nhansu.save", { n: rows.length, note: doc.note });
    return json({ ok: true, updatedAt: doc.updatedAt });
  }
  if (p === "/api/nhansu/restore" && m === "POST") {
    if (!env.NHANSU) return json(NEED_KV, 503);
    const me = await sessionInfo(req, env);
    if (!me || me.role !== "admin") return json(NEED_LOGIN, 401);
    await addLog(env, me, "nhansu.restore");
    const cur = await env.NHANSU.get("current");
    if (cur) await env.NHANSU.put("prev", cur);
    await env.NHANSU.delete("current");
    return json({ ok: true });
  }
  // ---------- kết quả phân tích ----------
  // Mỗi lần nạp phiếu (trên web) lưu 1 khóa KV "kq:b:<thời điểm>" = {at, by, reports:{id: phiếu đã đọc}}.
  // GET ghép các khóa thành {"batches":[...]} mà không parse (tiết kiệm CPU); trang tự gộp, khóa sau đè khóa trước.
  if (p === "/api/ketqua" && m === "GET") {
    if (!env.NHANSU) return json({ batches: [] });
    if (!(await sessionInfo(req, env, true))) return json(NEED_LOGIN, 401);
    const keys = await batchKeys(env);
    const vals = await Promise.all(keys.map((k) => env.NHANSU.get(k)));
    const paths = (await env.NHANSU.get("kq:paths")) || "{}";
    const del = (await env.NHANSU.get("kq:del")) || "{}";
    const pdfs = (await env.NHANSU.get("kq:pdfidx")) || "{}";
    const specs = (await env.NHANSU.get("kq:spec")) || "{}";
    const units = (await env.NHANSU.get("kq:unit")) || "null";
    return new Response('{"batches":[' + vals.filter(Boolean).join(",") + '],"paths":' + paths + ',"deleted":' + del + ',"pdfs":' + pdfs + ',"specs":' + specs + ',"units":' + units + "}", {
      headers: { "content-type": "application/json; charset=utf-8", "cache-control": "no-store" },
    });
  }
  if (p === "/api/ketqua" && m === "PUT") {
    if (!env.NHANSU) return json(NEED_KV, 503);
    const me = await sessionInfo(req, env);
    if (!canKq(me)) return json(NEED_LOGIN, 401);
    const user = me.user;
    const text = await req.text();
    if (text.length > 1.5e6) return json({ error: "Gói dữ liệu quá lớn" }, 413);
    let b;
    try { b = JSON.parse(text); } catch { return json({ error: "Dữ liệu không hợp lệ" }, 400); }
    const reps = b && b.reports;
    if (!reps || typeof reps !== "object" || Array.isArray(reps)) return json({ error: "Thiếu danh sách phiếu" }, 400);
    const ids = Object.keys(reps);
    if (!ids.length || ids.length > 500 || ids.some((id) => !/^[A-Za-z0-9_-]{1,40}$/.test(id) || !reps[id] || !Array.isArray(reps[id].rows)))
      return json({ error: "Danh sách phiếu không hợp lệ" }, 400);
    const at = new Date().toISOString();
    const key = "kq:b:" + Date.now().toString(36).padStart(10, "0") + "-" + Math.random().toString(36).slice(2, 8);
    await env.NHANSU.put(key, JSON.stringify({ at, by: user, reports: reps }));
    const idx = await batchKeys(env); if (!idx.includes(key)) { idx.push(key); await env.NHANSU.put("kq:index", JSON.stringify(idx)); }
    // nạp lại phiếu đã xóa → bỏ dấu xóa
    const del = await env.NHANSU.get("kq:del", "json");
    if (del && ids.some((id) => del[id])) { ids.forEach((id) => delete del[id]); await env.NHANSU.put("kq:del", JSON.stringify(del)); }
    const files = ids.map((id) => String(reps[id].file || id).slice(0, 120));
    await addLog(env, me, "kq.upload", { n: ids.length, up: b.up }, { files, batch: key });
    return json({ ok: true, key, n: ids.length, at });
  }
  // ---------- Bản PDF lưu trên web (người dùng yêu cầu 05/12/2026) ----------
  // PUT /api/ketqua/pdf?id=…&name=… (thân = file PDF, ≤10MB; admin hoặc kq) → KV "kq:pdf:<id>" (metadata {file,size,at,by})
  //   + danh mục KV "kq:pdfidx" {id:{file,size,at}} (GET /api/ketqua trả về "pdfs").
  // GET /api/ketqua/pdf?id=… (mọi tài khoản đã đăng nhập) → mở PDF ngay trên trình duyệt.
  // ===== Bảng tin an toàn chỉnh sửa trên web (người dùng yêu cầu 13/12/2026, CHỈ admin) =====
  // KV "bt:xlsx" = file Excel bảng tin nạp lên web (thắng web/data/bangtin.xlsx nếu mới hơn data/bangtin-meta.json),
  // "bt:meta" = {at,by,file,size}; "bt:edit" = {weeks:{"YYYYWW":{...tuần sửa trên web, at, by}}} áp lên dữ liệu Excel nếu mới hơn file.
  if (p === "/api/bangtin/meta" && m === "GET") {
    if (!env.NHANSU) return json({ xlsx: null, edit: null });
    if (!(await sessionInfo(req, env, true))) return json(NEED_LOGIN, 401);
    const [x, e] = await Promise.all([env.NHANSU.get("bt:meta", "json"), env.NHANSU.get("bt:edit", "json")]);
    return json({ xlsx: x || null, edit: e || null });
  }
  if (p === "/api/bangtin/xlsx" && m === "GET") {
    if (!env.NHANSU) return json(NEED_KV, 503);
    if (!(await sessionInfo(req, env, true))) return json(NEED_LOGIN, 401);
    const v = await env.NHANSU.get("bt:xlsx", "arrayBuffer");
    if (!v) return json({ error: "Chưa có file nạp trên web" }, 404);
    return new Response(v, { headers: { "content-type": "application/vnd.openxmlformats-officedocument.spreadsheetml.sheet", "cache-control": "private, no-store" } });
  }
  if (p === "/api/bangtin/xlsx" && m === "PUT") {
    if (!env.NHANSU) return json(NEED_KV, 503);
    const me = await sessionInfo(req, env);
    if (!me || me.role !== "admin") return json({ error: "Chỉ quản trị viên được cập nhật bảng tin" }, 403);
    const buf = await req.arrayBuffer();
    if (buf.byteLength < 100 || buf.byteLength > 20 * 1024 * 1024) return json({ error: "File phải là .xlsx, tối đa 20 MB" }, 400);
    const u8 = new Uint8Array(buf, 0, 4);
    if (u8[0] !== 0x50 || u8[1] !== 0x4b) return json({ error: "File không phải Excel .xlsx" }, 400);
    const file = (url.searchParams.get("name") || "bangtin.xlsx").slice(0, 200);
    const meta = { at: new Date().toISOString(), by: me.user, file, size: buf.byteLength };
    await env.NHANSU.put("bt:xlsx", buf);
    await env.NHANSU.put("bt:meta", JSON.stringify(meta));
    await addLog(env, me, "bt.upload", { n: 1, note: "Nạp file bảng tin: " + file + (url.searchParams.get("weeks") ? " (" + url.searchParams.get("weeks").slice(0, 80) + ")" : "") });
    return json({ ok: true, meta });
  }
  if (p === "/api/bangtin/edit" && m === "PUT") {
    if (!env.NHANSU) return json(NEED_KV, 503);
    const me = await sessionInfo(req, env);
    if (!me || me.role !== "admin") return json({ error: "Chỉ quản trị viên được sửa bảng tin" }, 403);
    let b = {}; try { b = await req.json(); } catch (e) { return json({ error: "Dữ liệu không hợp lệ" }, 400); }
    const doc = (await env.NHANSU.get("bt:edit", "json")) || { weeks: {} };
    const at = new Date().toISOString(); let note = "";
    if (b.week && /^\d{6}$/.test(String(b.key))) {
      const w = b.week, L = (a, f) => (Array.isArray(a) ? a.slice(0, 60).map(f) : []);
      const s = (v, n) => String(v == null ? "" : v).slice(0, n || 3000), n = (v) => Math.max(0, Math.min(1e7, Math.round(+v || 0)));
      doc.weeks[b.key] = { y: n(w.y), w: n(w.w), gp: n(w.gp), gpk: n(w.gpk), dct: n(w.dct), dlq: n(w.dlq), sc: n(w.sc), nm: n(w.nm), at: n(w.at), kpn: n(w.kpn), cho: n(w.cho),
        msg: s(w.msg), deleted: !!w.deleted,
        rules: L(w.rules, (x) => ({ t: s(x.t), src: +x.src || 0 })), issues: L(w.issues, (x) => ({ t: s(x.t), a: s(x.a), src: +x.src || 0 })),
        sols: L(w.sols, (x) => ({ t: s(x.t), src: +x.src || 0 })), praise: L(w.praise, (x) => ({ t: s(x.t), src: +x.src || 0 })), next: L(w.next, (x) => ({ t: s(x.t), src: +x.src || 0 })),
        savedAt: at, by: me.user };
      note = (w.deleted ? "Xóa" : "Sửa") + " Tuần " + doc.weeks[b.key].w + "/" + doc.weeks[b.key].y + " trên web";
    } else if (b.undo && doc.weeks[b.undo]) { note = "Bỏ chỉnh sửa trên web của Tuần " + doc.weeks[b.undo].w + "/" + doc.weeks[b.undo].y; delete doc.weeks[b.undo]; }
    else return json({ error: "Thiếu dữ liệu" }, 400);
    doc.at = at;
    if (JSON.stringify(doc).length > 4e6) return json({ error: "Dữ liệu chỉnh sửa quá lớn" }, 413);
    await env.NHANSU.put("bt:edit", JSON.stringify(doc));
    await addLog(env, me, "bt.edit", { n: 1, note }, { files: (b.changes || []).slice(0, 200).map(String) });
    return json({ ok: true, edit: doc });
  }
  // PUT /api/ketqua/units {items:[{unit,sample}], source} — CHỈ admin (người dùng yêu cầu 06/12/2026): phân loại unit ↔ điểm mẫu
  // nhập từ Excel trên web → KV "kq:unit" (thay toàn bộ; đè web/data/unit.json). Ghi lịch sử kq.unit.
  if (p === "/api/ketqua/units" && m === "PUT") {
    if (!env.NHANSU) return json(NEED_KV, 503);
    const me = await sessionInfo(req, env);
    if (!me || me.role !== "admin") return json({ error: "Chỉ quản trị viên được sửa phân loại unit" }, 403);
    let b = {}; try { b = await req.json(); } catch (e) { return json({ error: "Dữ liệu không hợp lệ" }, 400); }
    const items = (Array.isArray(b.items) ? b.items : []).map((x) => ({ unit: String((x && x.unit) || "").trim().slice(0, 120), sample: String((x && x.sample) || "").trim().slice(0, 200) }))
      .filter((x) => x.unit && x.sample).slice(0, 5000);
    if (!items.length) return json({ error: "File không có dòng nào đủ Unit + Tên mẫu" }, 400);
    const doc = { updatedAt: new Date().toISOString(), by: me.user, source: String(b.source || "").slice(0, 200), items };
    await env.NHANSU.put("kq:unit", JSON.stringify(doc));
    const nu = new Set(items.map((x) => x.unit)).size;
    await addLog(env, me, "kq.unit", { n: items.length, note: "Nhập phân loại unit: " + items.length + " điểm mẫu, " + nu + " unit" + (doc.source ? " (" + doc.source + ")" : "") }, { files: (b.changes || []).slice(0, 400).map(String) });
    return json({ ok: true, units: doc });
  }
  // PUT /api/ketqua/spec {set:{"<điểm mẫu>|<chỉ tiêu>":{min,max,label,comp}}, del:[khóa]} — CHỈ admin (người dùng yêu cầu 05/12/2026):
  // quản trị viên chỉnh giới hạn min/max của từng chỉ tiêu (đè giá trị mong muốn đọc từ phiếu) → KV "kq:spec".
  if (p === "/api/ketqua/spec" && m === "PUT") {
    if (!env.NHANSU) return json(NEED_KV, 503);
    const me = await sessionInfo(req, env);
    if (!me || me.role !== "admin") return json({ error: "Chỉ quản trị viên được chỉnh giới hạn min/max" }, 403);
    let b = {}; try { b = await req.json(); } catch (e) { return json({ error: "Dữ liệu không hợp lệ" }, 400); }
    const cur = (await env.NHANSU.get("kq:spec", "json")) || {};
    const at = new Date().toISOString(), num = (v) => (v === null || v === undefined || v === "" || !isFinite(+v) ? null : +v);
    let nSet = 0, nDel = 0; const names = [];
    for (const [k, v] of Object.entries((b && b.set) || {})) {
      if (typeof k !== "string" || k.length > 300 || !k.includes("|") || !v) continue;
      const min = num(v.min), max = num(v.max);
      if (min === null && max === null) { if (cur[k]) { delete cur[k]; nDel++; } continue; }
      if (min !== null && max !== null && min > max) continue;
      cur[k] = { min, max, label: String(v.label || "").slice(0, 150), comp: String(v.comp || "").slice(0, 100), by: me.user, at };
      nSet++; if (names.length < 400) names.push((v.label || k.split("|")[0]) + " · " + (v.comp || k.split("|")[1]) + ": " + (min ?? "") + " ÷ " + (max ?? ""));
    }
    for (const k of Array.isArray(b && b.del) ? b.del : []) if (cur[k]) { delete cur[k]; nDel++; if (names.length < 400) names.push(String(k) + ": theo phiếu"); }
    if (Object.keys(cur).length > 20000) return json({ error: "Quá nhiều chỉ tiêu" }, 413);
    if (nSet || nDel) {
      await env.NHANSU.put("kq:spec", JSON.stringify(cur));
      await addLog(env, me, "kq.spec", { n: nSet + nDel, note: (b.source === "excel" ? "Nhập từ Excel: " : "") + nSet + " chỉnh" + (nDel ? ", " + nDel + " trả về theo phiếu" : "") }, { files: names });
    }
    return json({ ok: true, set: nSet, del: nDel, specs: cur });
  }
  // POST /api/ketqua/pdf/delete {ids:[…]} (admin hoặc kq): xóa bản PDF lưu trên web của các phiếu đã có file trên OneDrive
  // (người dùng yêu cầu 05/12/2026: trùng thì giữ file OneDrive, xóa bản nạp tay để tiết kiệm dung lượng). Không xóa số liệu phiếu.
  if (p === "/api/ketqua/pdf/delete" && m === "POST") {
    if (!env.NHANSU) return json(NEED_KV, 503);
    if (!canKq(await sessionInfo(req, env))) return json(NEED_LOGIN, 401);
    let body = {}; try { body = await req.json(); } catch (e) {}
    const ids = (Array.isArray(body.ids) ? body.ids : []).map(String).filter((x) => /^[\w.-]{1,200}$/.test(x)).slice(0, 300);
    const pidx = (await env.NHANSU.get("kq:pdfidx", "json")) || {};
    const has = ids.filter((id) => pidx[id]);
    if (has.length) {
      await Promise.all(has.map((id) => env.NHANSU.delete("kq:pdf:" + id)));
      has.forEach((id) => delete pidx[id]);
      await env.NHANSU.put("kq:pdfidx", JSON.stringify(pidx));
    }
    return json({ ok: true, deleted: has });
  }
  if (p === "/api/ketqua/pdf") {
    if (!env.NHANSU) return json(NEED_KV, 503);
    const id = url.searchParams.get("id") || "";
    if (!/^[A-Za-z0-9_-]{1,40}$/.test(id)) return json({ error: "Mã phiếu không hợp lệ" }, 400);
    if (m === "GET") {
      if (!(await sessionInfo(req, env, true))) return json(NEED_LOGIN, 401);
      const r = await env.NHANSU.getWithMetadata("kq:pdf:" + id, "arrayBuffer");
      if (!r || !r.value) return new Response("Chưa có bản PDF lưu trên web cho phiếu này", { status: 404, headers: { "content-type": "text/plain; charset=utf-8" } });
      const name = ((r.metadata && r.metadata.file) || id + ".pdf").replace(/["\\\r\n]/g, "");
      return new Response(r.value, { headers: {
        "content-type": "application/pdf",
        "content-disposition": (url.searchParams.get("dl") ? "attachment" : "inline") + "; filename=\"" + name.replace(/[^\x20-\x7e]/g, "_") + "\"; filename*=UTF-8''" + encodeURIComponent(name),
        "cache-control": "private, max-age=3600",
      } });
    }
    if (m === "PUT") {
      const me = await sessionInfo(req, env);
      if (!canKq(me)) return json(NEED_LOGIN, 401);
      const buf = await req.arrayBuffer();
      if (buf.byteLength > 10 * 1024 * 1024) return json({ error: "File PDF quá lớn (tối đa 10 MB)" }, 413);
      const head = new Uint8Array(buf.slice(0, 5));
      if (String.fromCharCode(...head) !== "%PDF-") return json({ error: "Không phải file PDF" }, 400);
      const file = String(url.searchParams.get("name") || id + ".pdf").slice(0, 150);
      const at = new Date().toISOString();
      await env.NHANSU.put("kq:pdf:" + id, buf, { metadata: { file, size: buf.byteLength, at, by: me.user } });
      const pidx = (await env.NHANSU.get("kq:pdfidx", "json")) || {};
      pidx[id] = { file, size: buf.byteLength, at };
      await env.NHANSU.put("kq:pdfidx", JSON.stringify(pidx));
      return json({ ok: true, id, size: buf.byteLength });
    }
    return json({ error: "Không hỗ trợ" }, 405);
  }
  // Đường dẫn tương đối của từng phiếu trong thư mục "Kết quả phân tích" (để mở file PDF trên OneDrive)
  if (p === "/api/ketqua/paths" && m === "PUT") {
    if (!env.NHANSU) return json(NEED_KV, 503);
    if (!canKq(await sessionInfo(req, env))) return json(NEED_LOGIN, 401);
    const text = await req.text();
    if (text.length > 1.5e6) return json({ error: "Gói dữ liệu quá lớn" }, 413);
    let b; try { b = JSON.parse(text); } catch { return json({ error: "Dữ liệu không hợp lệ" }, 400); }
    const np = b && b.paths;
    if (!np || typeof np !== "object") return json({ error: "Thiếu đường dẫn" }, 400);
    const cur = (await env.NHANSU.get("kq:paths", "json")) || {};
    let n = 0;
    for (const id of Object.keys(np)) {
      const v = String(np[id] || "");
      if (/^[A-Za-z0-9_-]{1,40}$/.test(id) && v.length < 300 && !v.includes("..") && cur[id] !== v) { cur[id] = v; n++; }
    }
    if (n) await env.NHANSU.put("kq:paths", JSON.stringify(cur));
    return json({ ok: true, changed: n });
  }
  // Xóa từng phiếu (chỉ quản trị viên): ghi dấu xóa vào KV "kq:del" {mã: {at, by, file}} — không phải sửa các gói kq:b:
  // (tiết kiệm CPU); trang bỏ các phiếu có dấu xóa mới hơn lần nạp. Nạp lại phiếu đó → dấu xóa bị gỡ.
  if (p === "/api/ketqua/delete" && m === "POST") {
    if (!env.NHANSU) return json(NEED_KV, 503);
    const me = await sessionInfo(req, env);
    if (!me || me.role !== "admin") return json({ error: "Chỉ quản trị viên được xóa phiếu" }, 403);
    const b = await body();
    const items = b && b.items && typeof b.items === "object" ? b.items : {};
    const ids = Object.keys(items).filter((id) => /^[A-Za-z0-9_-]{1,40}$/.test(id)).slice(0, 3000);
    if (!ids.length) return json({ error: "Chưa chọn phiếu" }, 400);
    const del = (await env.NHANSU.get("kq:del", "json")) || {};
    const at = new Date().toISOString();
    const files = ids.map((id) => String(items[id] || id).slice(0, 120));
    ids.forEach((id, i) => { del[id] = { at, by: me.user, file: files[i] }; });
    await env.NHANSU.put("kq:del", JSON.stringify(del));
    // xóa luôn bản PDF lưu trên web (nếu có)
    const pidx = (await env.NHANSU.get("kq:pdfidx", "json")) || {};
    const hasPdf = ids.filter((id) => pidx[id]);
    if (hasPdf.length) { await Promise.all(hasPdf.map((id) => env.NHANSU.delete("kq:pdf:" + id))); hasPdf.forEach((id) => delete pidx[id]); await env.NHANSU.put("kq:pdfidx", JSON.stringify(pidx)); }
    await addLog(env, me, "kq.delete", { n: ids.length, note: String(b.reason || "").slice(0, 200) }, { files });
    return json({ ok: true, n: ids.length, at });
  }
  if (p === "/api/ketqua/reset" && m === "POST") {
    if (!env.NHANSU) return json(NEED_KV, 503);
    const me = await sessionInfo(req, env);
    if (!me || me.role !== "admin") return json(NEED_LOGIN, 401);
    let cursor, n = 0;
    do {
      const l = await env.NHANSU.list({ prefix: "kq:b:", cursor });
      for (const k of l.keys) { await env.NHANSU.delete(k.name); n++; }
      cursor = l.list_complete ? null : l.cursor;
    } while (cursor);
    await env.NHANSU.delete("kq:del");
    await env.NHANSU.delete("kq:index");
    await addLog(env, me, "kq.reset", { n });
    return json({ ok: true, deleted: n });
  }
  return json({ error: "Không tìm thấy" }, 404);
}

export default {
  async fetch(req, env) {
    const url = new URL(req.url);
    if (url.pathname.startsWith("/api/")) {
      try { return await api(req, env, url); }
      catch (e) { return json({ error: "Lỗi máy chủ: " + (e && e.message) }, 500); }
    }
    // Bắt buộc đăng nhập mới xem web
    if (PUBLIC_FILES.test(url.pathname)) return env.ASSETS.fetch(req);
    let me = null;
    try { me = await sessionInfo(req, env, true); } catch (e) {}
    if (me) {
      const r = await env.ASSETS.fetch(req);
      const h = new Headers(r.headers);
      h.set("cache-control", "private, no-cache"); h.append("vary", "Cookie");
      return new Response(r.body, { status: r.status, statusText: r.statusText, headers: h });
    }
    const accept = req.headers.get("accept") || "";
    const isPage = req.method === "GET" && (accept.includes("text/html") || /(\/|\.html?)$/i.test(url.pathname) || !/\.[a-z0-9]{1,5}$/i.test(url.pathname));
    if (isPage) {
      const lp = await env.ASSETS.fetch(new Request(new URL("/login.html", req.url)));
      return new Response(lp.body, { status: 200, headers: { "content-type": "text/html; charset=utf-8", "cache-control": "no-store" } });
    }
    return new Response("Cần đăng nhập", { status: 401, headers: { "cache-control": "no-store" } });
  },
};
