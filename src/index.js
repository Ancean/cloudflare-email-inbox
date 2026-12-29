import PostalMime from "postal-mime";

/**
 * Cloudflare Email Worker inbox
 * --------------------------------
 * - email():  receives mail routed from Cloudflare Email Routing,
 *             parses it (postal-mime), stores it in KV.
 * - fetch():  serves a small protected web inbox (list / detail / search / delete).
 *
 * Required binding:
 * - MAILBOX (KV namespace)
 *
 * Optional environment variables:
 * - FORWARD_TO     verified destination address to also forward a copy to
 * - INBOX_PASSWORD if set, the web UI requires login: users sign in on /login
 *                  with this password and receive an HttpOnly session cookie
 *                  (HMAC-signed, 7-day expiry). HTTP Basic Auth with any
 *                  username and this password is still accepted. Set with:
 *                  npx wrangler secret put INBOX_PASSWORD
 */

const KEY_PREFIX = "mail:";
const LIST_LIMIT = 100;
const SCAN_LIMIT = 1000; // KV list scan cap for this starter project

export default {
  async email(message, env, ctx) {
    // message.raw is a one-time stream: buffer it once, then parse the buffer.
    const raw = await new Response(message.raw).arrayBuffer();

    let parsed = null;
    let parseError = null;
    try {
      parsed = await PostalMime.parse(raw);
    } catch (err) {
      parseError = String(err?.message || err);
      console.error("Failed to parse incoming email:", err);
    }

    const id = `${Date.now()}-${crypto.randomUUID()}`;
    const html = parsed?.html || "";
    const text = parsed?.text || (html ? htmlToText(html) : "");

    const record = {
      id,
      receivedAt: new Date().toISOString(),
      envelopeFrom: message.from || null,
      envelopeTo: message.to || null,
      from: parsed?.from || null,
      to: parsed?.to || [],
      cc: parsed?.cc || [],
      subject:
        parsed?.subject ||
        safeHeader(message, "subject") ||
        "(无主题)",
      text,
      html,
      messageId:
        parsed?.messageId || safeHeader(message, "message-id") || null,
      date: parsed?.date || safeHeader(message, "date") || null,
      headers: normalizeHeaders(parsed?.headers) || headersToObject(message.headers),
      attachments: (parsed?.attachments || []).map((a) => ({
        filename: a.filename || "unnamed",
        mimeType: a.mimeType || a.contentType || "application/octet-stream",
        size: byteLength(a.content),
        disposition: a.disposition || null,
        contentId: a.contentId || null,
      })),
      rawSize: message.rawSize ?? raw.byteLength,
      parseError,
    };

    try {
      await env.MAILBOX.put(KEY_PREFIX + id, JSON.stringify(record));
    } catch (err) {
      console.error("Failed to store email in KV:", err);
      throw err;
    }

    console.log(
      JSON.stringify({
        event: "email_received",
        id,
        from: record.envelopeFrom,
        to: record.envelopeTo,
        subject: record.subject,
        rawSize: record.rawSize,
      }),
    );

    // Optional: also forward a copy to a verified address.
    if (env.FORWARD_TO && typeof message.forward === "function") {
      try {
        await message.forward(env.FORWARD_TO);
      } catch (err) {
        console.error("Forwarding failed (mail is still stored in KV):", err);
      }
    }
  },

  async fetch(request, env) {
    const url = new URL(request.url);

    try {
      if (url.pathname === "/health") {
        return json({ ok: true, service: "cloudflare-email-inbox" });
      }

      if (!env.MAILBOX) {
        return json(
          { error: "MAILBOX KV binding is not configured. See README." },
          500,
        );
      }

      // Public auth endpoints.
      if (url.pathname === "/login") {
        if (request.method === "GET") {
          if (await isAuthorized(request, env)) {
            return Response.redirect(
              new URL(safeNext(url.searchParams.get("next")), url.origin),
              303,
            );
          }
          return htmlResponse(renderLogin(url));
        }
        if (request.method === "POST") {
          return await handleLogin(request, env, url);
        }
        return htmlResponse(renderNotFound("方法不允许。"), 405);
      }

      if (url.pathname === "/logout") {
        if (request.method === "GET" || request.method === "POST") {
          return clearSession(url, env);
        }
        return htmlResponse(renderNotFound("方法不允许。"), 405);
      }

      if (!(await isAuthorized(request, env))) {
        if (url.pathname.startsWith("/api/")) return unauthorized();
        return redirectToLogin(url);
      }

      const showLogout = Boolean(env.INBOX_PASSWORD);

      if (request.method === "GET" && url.pathname === "/") {
        return htmlResponse(await renderList(env, url, showLogout));
      }

      if (request.method === "GET" && url.pathname === "/api/emails") {
        const records = await listRecords(env, url);
        return json({
          count: records.length,
          emails: records.map(toSummary),
        });
      }

      const apiMatch = url.pathname.match(/^\/api\/emails\/(.+)$/);
      if (apiMatch && request.method === "GET") {
        const record = await getRecord(env, safeDecode(apiMatch[1]));
        if (!record) return json({ error: "Not found" }, 404);
        return json(record);
      }
      if (apiMatch && request.method === "DELETE") {
        const id = safeDecode(apiMatch[1]);
        await env.MAILBOX.delete(KEY_PREFIX + id);
        return json({ ok: true, deleted: id });
      }

      const mailMatch = url.pathname.match(/^\/mail\/(.+)$/);
      if (mailMatch && request.method === "GET") {
        const record = await getRecord(env, safeDecode(mailMatch[1]));
        if (!record) return htmlResponse(renderNotFound(), 404);
        return htmlResponse(renderDetail(record, showLogout));
      }
      if (mailMatch && request.method === "POST") {
        // Form-friendly delete from the UI.
        const id = safeDecode(mailMatch[1]);
        await env.MAILBOX.delete(KEY_PREFIX + id);
        return Response.redirect(new URL("/", url.origin), 303);
      }

      return htmlResponse(renderNotFound(), 404);
    } catch (err) {
      console.error("Request failed:", err);
      if (url.pathname.startsWith("/api/")) {
        return json({ error: "Internal server error" }, 500);
      }
      return htmlResponse(renderNotFound("服务器内部错误，请查看 Worker 日志。"), 500);
    }
  },
};

/* ---------------------------------- storage --------------------------------- */

async function listKeys(env) {
  const keys = [];
  let cursor;
  do {
    const page = await env.MAILBOX.list({
      prefix: KEY_PREFIX,
      limit: SCAN_LIMIT,
      ...(cursor ? { cursor } : {}),
    });
    keys.push(...page.keys.map((k) => k.name));
    cursor = page.list_complete ? undefined : page.cursor;
  } while (cursor && keys.length < SCAN_LIMIT);
  return keys;
}

async function listRecords(env, url) {
  const q = (url.searchParams.get("q") || "").trim().toLowerCase();
  // Keys are prefixed with a millisecond timestamp, so reverse order = newest first.
  const keyNames = (await listKeys(env)).reverse();
  const candidates = keyNames.slice(0, q ? SCAN_LIMIT : LIST_LIMIT);

  const records = (
    await Promise.all(
      candidates.map(async (name) => {
        try {
          return await env.MAILBOX.get(name, "json");
        } catch {
          return null;
        }
      }),
    )
  ).filter(Boolean);

  const filtered = q
    ? records.filter((r) =>
        [r.subject, addressText(r.from), recipientsText(r.to), recipientsText(r.cc), r.text]
          .join("\n")
          .toLowerCase()
          .includes(q),
      )
    : records;

  return filtered.slice(0, LIST_LIMIT);
}

async function getRecord(env, id) {
  if (!id || id.includes("/") || id.includes("\\")) return null;
  return env.MAILBOX.get(KEY_PREFIX + id, "json");
}

function toSummary(r) {
  return {
    id: r.id,
    receivedAt: r.receivedAt,
    from: addressText(r.from) || r.envelopeFrom || "",
    to: recipientsText(r.to) || r.envelopeTo || "",
    subject: r.subject || "(无主题)",
    preview: (r.text || "").replace(/\s+/g, " ").trim().slice(0, 240),
    attachments: r.attachments?.length || 0,
    rawSize: r.rawSize ?? null,
  };
}

/* ----------------------------------- views ---------------------------------- */

async function renderList(env, url, showLogout = false) {
  const q = (url.searchParams.get("q") || "").trim();
  const records = await listRecords(env, url);

  const items = records
    .map((r) => {
      const href = "/mail/" + encodeURIComponent(r.id);
      const preview = (r.text || "").replace(/\s+/g, " ").trim().slice(0, 240);
      const att =
        r.attachments?.length > 0
          ? `<span class="badge">附件 ${r.attachments.length}</span>`
          : "";
      return `<article class="card">
        <div class="card-head">
          <a class="subject" href="${escapeAttr(href)}">${escapeHtml(r.subject || "(无主题)")}</a>
          ${att}
        </div>
        <div class="meta">
          <span>发件人：${escapeHtml(addressText(r.from) || r.envelopeFrom || "-")}</span>
          <span>${escapeHtml(formatDate(r.receivedAt))}</span>
        </div>
        <p class="preview">${escapeHtml(preview)}</p>
        <div class="actions">
          <a href="${escapeAttr(href)}">查看全文</a>
          <form method="post" action="${escapeAttr(href)}" class="inline-form">
            <button type="submit" class="danger">删除</button>
          </form>
        </div>
      </article>`;
    })
    .join("");

  const empty = `<div class="empty">
      <h2>收件箱是空的</h2>
      <p>配置好 Email Routing 后，发送一封测试邮件到该地址，邮件就会出现在这里。</p>
    </div>`;

  return page("收件箱", `
    <h1>收件箱 <span class="count">${records.length}</span></h1>
    <form method="get" action="/" class="search">
      <input type="search" name="q" value="${escapeAttr(q)}" placeholder="搜索主题、发件人或正文…" />
      <button type="submit">搜索</button>
      ${q ? `<a href="/">清除搜索</a>` : ""}
    </form>
    ${records.length ? `<section class="list">${items}</section>` : empty}
  `, { logout: showLogout });
}

function renderDetail(r, showLogout = false) {
  const attachments = (r.attachments || []).length
    ? `<h2>附件</h2><ul class="attachments">${r.attachments
        .map(
          (a) =>
            `<li>${escapeHtml(a.filename)} <span class="muted">(${escapeHtml(a.mimeType)}, ${formatBytes(a.size)})</span></li>`,
        )
        .join("")}</ul>
       <p class="muted">当前版本只保存附件信息，不保存附件内容；如需下载附件，请升级到 R2 存储方案（见 README）。</p>`
    : "";

  const headers = Object.entries(r.headers || {})
    .map(([k, v]) => `<tr><th>${escapeHtml(k)}</th><td>${escapeHtml(v)}</td></tr>`)
    .join("");

  const bodyText = r.text || (r.html ? htmlToText(r.html) : "") || "(这封邮件没有可显示的文本正文)";
  const parseWarning = r.parseError
    ? `<div class="warning">邮件解析出现问题：${escapeHtml(r.parseError)}。以下为尽力恢复的内容。</div>`
    : "";

  return page(escapeHtml(r.subject || "(无主题)"), `
    <p><a href="/">← 返回收件箱</a></p>
    <h1 class="detail-subject">${escapeHtml(r.subject || "(无主题)")}</h1>
    ${parseWarning}
    <table class="meta-table">
      <tr><th>发件人</th><td>${escapeHtml(addressText(r.from) || r.envelopeFrom || "-")}</td></tr>
      <tr><th>收件人</th><td>${escapeHtml(recipientsText(r.to) || r.envelopeTo || "-")}</td></tr>
      ${r.cc?.length ? `<tr><th>抄送</th><td>${escapeHtml(recipientsText(r.cc))}</td></tr>` : ""}
      <tr><th>日期</th><td>${escapeHtml(r.date || formatDate(r.receivedAt))}</td></tr>
      <tr><th>接收时间</th><td>${escapeHtml(formatDate(r.receivedAt))}</td></tr>
      ${r.messageId ? `<tr><th>Message-ID</th><td>${escapeHtml(r.messageId)}</td></tr>` : ""}
    </table>
    ${attachments}
    <h2>正文</h2>
    <pre class="body">${escapeHtml(bodyText)}</pre>
    <form method="post" action="/mail/${escapeAttr(encodeURIComponent(r.id))}" class="delete-form">
      <button type="submit" class="danger">删除这封邮件</button>
    </form>
    ${headers ? `<details><summary>原始邮件头</summary><table class="meta-table">${headers}</table></details>` : ""}
  `, { logout: showLogout });
}

function renderNotFound(message = "页面不存在。") {
  return page("未找到", `<h1>未找到</h1><p>${escapeHtml(message)}</p><p><a href="/">返回收件箱</a></p>`);
}

function page(title, bodyHtml, { logout = false } = {}) {
  const topbar = logout
    ? `<div class="topbar"><form method="post" action="/logout"><button type="submit" class="logout">退出登录</button></form></div>`
    : "";
  return `<!doctype html>
<html lang="zh-CN">
<head>
<meta charset="utf-8" />
<meta name="viewport" content="width=device-width, initial-scale=1" />
<title>${escapeHtml(title)} · 邮箱收件箱</title>
<style>
  :root { color-scheme: light; }
  * { box-sizing: border-box; }
  body { margin: 0; font-family: system-ui, -apple-system, "Segoe UI", "PingFang SC", "Microsoft YaHei", sans-serif; background: #f6f7f9; color: #1f2430; }
  main { max-width: 960px; margin: 0 auto; padding: 24px 16px 64px; }
  h1 { font-size: 28px; margin: 8px 0 16px; }
  h2 { font-size: 18px; margin: 28px 0 10px; }
  a { color: #2563eb; }
  .count { font-size: 14px; background: #e0e7ff; color: #3730a3; border-radius: 999px; padding: 2px 10px; vertical-align: middle; }
  .search { display: flex; gap: 8px; align-items: center; margin-bottom: 20px; flex-wrap: wrap; }
  .search input { flex: 1; min-width: 220px; padding: 10px 12px; border: 1px solid #cbd5e1; border-radius: 8px; font-size: 15px; }
  button { padding: 9px 16px; border: 0; border-radius: 8px; background: #2563eb; color: #fff; cursor: pointer; font-size: 14px; }
  button.danger { background: #fff; color: #dc2626; border: 1px solid #fecaca; }
  .list { display: grid; gap: 12px; }
  .card { background: #fff; border: 1px solid #e5e7eb; border-radius: 12px; padding: 16px 18px; }
  .card-head { display: flex; justify-content: space-between; gap: 12px; align-items: baseline; }
  .subject { font-size: 17px; font-weight: 600; text-decoration: none; color: #111827; word-break: break-word; }
  .subject:hover { color: #2563eb; }
  .badge { font-size: 12px; background: #fef3c7; color: #92400e; border-radius: 999px; padding: 2px 8px; white-space: nowrap; }
  .meta { display: flex; justify-content: space-between; gap: 12px; color: #64748b; font-size: 13px; margin: 8px 0; flex-wrap: wrap; }
  .preview { color: #475569; margin: 6px 0 12px; line-height: 1.6; word-break: break-word; }
  .actions { display: flex; justify-content: space-between; align-items: center; }
  .inline-form { margin: 0; }
  .empty, .warning { background: #fff; border: 1px solid #e5e7eb; border-radius: 12px; padding: 24px; text-align: center; color: #475569; }
  .warning { background: #fffbeb; border-color: #fde68a; color: #92400e; text-align: left; margin-bottom: 16px; }
  .detail-subject { word-break: break-word; }
  .meta-table { width: 100%; border-collapse: collapse; background: #fff; border: 1px solid #e5e7eb; border-radius: 12px; overflow: hidden; }
  .meta-table th, .meta-table td { text-align: left; padding: 10px 14px; border-bottom: 1px solid #eef2f7; font-size: 14px; vertical-align: top; word-break: break-word; }
  .meta-table th { width: 120px; color: #64748b; font-weight: 600; background: #f8fafc; }
  pre.body { background: #fff; border: 1px solid #e5e7eb; border-radius: 12px; padding: 18px; white-space: pre-wrap; word-break: break-word; font: inherit; line-height: 1.7; }
  .muted { color: #64748b; font-size: 13px; }
  .attachments li { margin: 6px 0; word-break: break-all; }
  .delete-form { margin: 20px 0; }
  details { margin-top: 24px; }
  summary { cursor: pointer; color: #2563eb; }
  details .meta-table { margin-top: 12px; }
  .topbar { display: flex; justify-content: flex-end; margin-bottom: 12px; }
  .logout { background: #fff; color: #475569; border: 1px solid #cbd5e1; }
  .login-box { max-width: 380px; margin: 56px auto; background: #fff; border: 1px solid #e5e7eb; border-radius: 12px; padding: 28px; }
  .login-box h1 { font-size: 22px; margin: 0 0 8px; }
  .login-box .muted { margin: 0; }
  .login-form { display: flex; flex-direction: column; gap: 10px; margin-top: 20px; }
  .login-form label { font-size: 14px; color: #475569; }
  .login-form input { padding: 10px 12px; border: 1px solid #cbd5e1; border-radius: 8px; font-size: 15px; }
  .login-form button { width: 100%; }
  .login-box .warning { margin-top: 16px; }
</style>
</head>
<body>
<main>
${topbar}
${bodyHtml}
</main>
</body>
</html>`;
}

/* ----------------------------------- auth ----------------------------------- */

const SESSION_COOKIE = "inbox_session";
const SESSION_TTL_SECONDS = 7 * 24 * 60 * 60; // 7 days

async function isAuthorized(request, env) {
  if (!env.INBOX_PASSWORD) return true;
  if (basicAuthMatches(request, env.INBOX_PASSWORD)) return true;
  return await sessionCookieValid(request, env.INBOX_PASSWORD);
}

function basicAuthMatches(request, password) {
  const header = request.headers.get("authorization") || "";
  if (!header.startsWith("Basic ")) return false;
  let decoded;
  try {
    decoded = atob(header.slice(6).trim());
  } catch {
    return false;
  }
  const idx = decoded.indexOf(":");
  if (idx < 0) return false;
  return safeEqual(decoded.slice(idx + 1), password);
}

async function sessionCookieValid(request, password) {
  const value = readCookie(request, SESSION_COOKIE);
  if (!value) return false;
  const dot = value.lastIndexOf(".");
  if (dot <= 0) return false;
  const expiry = value.slice(0, dot);
  const sig = value.slice(dot + 1);
  const expiryMs = Number(expiry);
  if (!Number.isFinite(expiryMs) || expiryMs <= Date.now()) return false;
  return safeEqual(sig, await signSession(password, expiryMs));
}

function readCookie(request, name) {
  const header = request.headers.get("cookie");
  if (!header) return null;
  const match = header.match(new RegExp(`(?:^|;\\s*)${name}=([^;]*)`));
  return match ? match[1] : null;
}

async function signSession(password, expiryMs) {
  const key = await crypto.subtle.importKey(
    "raw",
    new TextEncoder().encode(password),
    { name: "HMAC", hash: "SHA-256" },
    false,
    ["sign"],
  );
  const sig = await crypto.subtle.sign(
    "HMAC",
    key,
    new TextEncoder().encode(String(expiryMs)),
  );
  return [...new Uint8Array(sig)].map((b) => b.toString(16).padStart(2, "0")).join("");
}

async function handleLogin(request, env, url) {
  if (!env.INBOX_PASSWORD) {
    return Response.redirect(new URL("/", url.origin), 303);
  }
  let password = "";
  let next = "/";
  try {
    const form = await request.formData();
    password = String(form.get("password") ?? "");
    next = safeNext(form.get("next"));
  } catch {
    password = "";
  }
  if (!safeEqual(password, env.INBOX_PASSWORD)) {
    const loginUrl = new URL("/login", url.origin);
    loginUrl.searchParams.set("error", "1");
    if (next !== "/") loginUrl.searchParams.set("next", next);
    return Response.redirect(loginUrl, 303);
  }
  const expiresMs = Date.now() + SESSION_TTL_SECONDS * 1000;
  const cookie = `${expiresMs}.${await signSession(env.INBOX_PASSWORD, expiresMs)}`;
  return new Response(null, {
    status: 303,
    headers: {
      Location: new URL(next, url.origin).toString(),
      "Set-Cookie": buildSessionCookie(cookie, SESSION_TTL_SECONDS, url.protocol === "https:"),
    },
  });
}

function clearSession(url, env) {
  const target = env.INBOX_PASSWORD ? "/login" : "/";
  return new Response(null, {
    status: 303,
    headers: {
      Location: new URL(target, url.origin).toString(),
      "Set-Cookie": buildSessionCookie("", 0, url.protocol === "https:"),
    },
  });
}

function buildSessionCookie(value, maxAge, secure) {
  return `${SESSION_COOKIE}=${value}; Path=/; HttpOnly; SameSite=Lax; Max-Age=${maxAge}${secure ? "; Secure" : ""}`;
}

function redirectToLogin(url) {
  const loginUrl = new URL("/login", url.origin);
  const next = url.pathname + url.search;
  if (next && next !== "/") loginUrl.searchParams.set("next", next);
  return Response.redirect(loginUrl, 303);
}

function renderLogin(url) {
  const error = url.searchParams.get("error");
  const next = safeNext(url.searchParams.get("next"));
  const errorHtml = error
    ? `<div class="warning" role="alert">密码错误，请重新输入。</div>`
    : "";
  return page("登录", `
    <div class="login-box">
      <h1>登录收件箱</h1>
      <p class="muted">请输入收件箱密码继续。</p>
      ${errorHtml}
      <form method="post" action="/login" class="login-form">
        <input type="hidden" name="next" value="${escapeAttr(next)}" />
        <label for="password">密码</label>
        <input type="password" id="password" name="password" autocomplete="current-password" required autofocus />
        <button type="submit">登录</button>
      </form>
    </div>
  `);
}

function safeNext(value) {
  const s = typeof value === "string" ? value.trim() : "";
  if (!s.startsWith("/") || s.startsWith("//") || s.startsWith("/\\")) return "/";
  if (s === "/login") return "/";
  return s;
}

function safeEqual(a, b) {
  if (typeof a !== "string" || typeof b !== "string" || a.length !== b.length) {
    return false;
  }
  let diff = 0;
  for (let i = 0; i < a.length; i++) diff |= a.charCodeAt(i) ^ b.charCodeAt(i);
  return diff === 0;
}

function unauthorized() {
  return new Response("Authentication required", {
    status: 401,
    headers: {
      "WWW-Authenticate": 'Basic realm="Inbox", charset="UTF-8"',
      "Content-Type": "text/plain; charset=utf-8",
    },
  });
}

/* ---------------------------------- helpers --------------------------------- */

function json(data, status = 200) {
  return new Response(JSON.stringify(data), {
    status,
    headers: {
      "Content-Type": "application/json; charset=utf-8",
      "Cache-Control": "no-store",
    },
  });
}

function htmlResponse(html, status = 200) {
  return new Response(html, {
    status,
    headers: {
      "Content-Type": "text/html; charset=utf-8",
      "Cache-Control": "no-store",
      "X-Content-Type-Options": "nosniff",
      "Referrer-Policy": "no-referrer",
      // Inline CSS only, no scripts: rendered mail text can never execute.
      "Content-Security-Policy": "default-src 'none'; style-src 'unsafe-inline'; form-action 'self'; base-uri 'none'",
    },
  });
}

function safeHeader(message, name) {
  try {
    return message.headers?.get?.(name) || null;
  } catch {
    return null;
  }
}

function headersToObject(headers) {
  const out = {};
  if (!headers) return out;
  headers.forEach((value, key) => {
    out[key] = value;
  });
  return out;
}

function normalizeHeaders(headers) {
  if (!headers) return null;
  const out = {};
  if (Array.isArray(headers)) {
    for (const h of headers) {
      const key = h.key || h.name;
      if (key) out[key] = h.value ?? "";
    }
    return out;
  }
  if (typeof headers === "object") {
    for (const [k, v] of Object.entries(headers)) out[k] = String(v);
    return out;
  }
  return null;
}

function byteLength(content) {
  if (!content) return 0;
  if (content instanceof ArrayBuffer) return content.byteLength;
  if (ArrayBuffer.isView(content)) return content.byteLength;
  if (typeof content === "string") return new TextEncoder().encode(content).byteLength;
  if (typeof content.byteLength === "number") return content.byteLength;
  if (typeof content.size === "number") return content.size;
  return 0;
}

function addressText(addr) {
  if (!addr) return "";
  if (typeof addr === "string") return addr;
  if (addr.text) return addr.text;
  if (addr.name && addr.address) return `${addr.name} <${addr.address}>`;
  return addr.address || addr.name || "";
}

function recipientsText(list) {
  if (!list) return "";
  const arr = Array.isArray(list) ? list : [list];
  return arr.map(addressText).filter(Boolean).join(", ");
}

function formatDate(value) {
  if (!value) return "-";
  const d = new Date(value);
  if (Number.isNaN(d.getTime())) return String(value);
  return d.toISOString().replace("T", " ").replace(/\.\d+Z$/, "Z");
}

function formatBytes(n) {
  if (!n) return "0 B";
  const units = ["B", "KB", "MB", "GB"];
  let v = n;
  let i = 0;
  while (v >= 1024 && i < units.length - 1) {
    v /= 1024;
    i++;
  }
  return `${v >= 10 || i === 0 ? Math.round(v) : v.toFixed(1)} ${units[i]}`;
}

function htmlToText(html) {
  return html
    .replace(/<(script|style)[\s\S]*?<\/\1>/gi, "")
    .replace(/<br\s*\/?>/gi, "\n")
    .replace(/<\/(p|div|li|tr|h[1-6])>/gi, "\n")
    .replace(/<[^>]+>/g, "")
    .replace(/&nbsp;/gi, " ")
    .replace(/&lt;/gi, "<")
    .replace(/&gt;/gi, ">")
    .replace(/&quot;/gi, '"')
    .replace(/&#39;|&apos;/gi, "'")
    .replace(/&amp;/gi, "&")
    .replace(/\n{3,}/g, "\n\n")
    .trim();
}

function escapeHtml(value) {
  return String(value ?? "").replace(/[&<>"']/g, (c) =>
    ({ "&": "&amp;", "<": "&lt;", ">": "&gt;", '"': "&quot;", "'": "&#39;" })[c],
  );
}

function escapeAttr(value) {
  return escapeHtml(value);
}

function safeDecode(s) {
  try {
    return decodeURIComponent(s);
  } catch {
    return s;
  }
}
