import { test } from "node:test";
import assert from "node:assert/strict";
import worker from "../src/index.js";

// Minimal in-memory KV mock implementing the subset of the KV API we use.
class MockKV {
  constructor() {
    this.store = new Map();
  }
  async put(key, value) {
    this.store.set(key, String(value));
  }
  async get(key, type) {
    const value = this.store.get(key);
    if (value === undefined) return null;
    return type === "json" ? JSON.parse(value) : value;
  }
  async delete(key) {
    this.store.delete(key);
  }
  async list({ prefix = "", limit = 1000 } = {}) {
    const names = [...this.store.keys()]
      .filter((k) => k.startsWith(prefix))
      .sort()
      .slice(0, limit);
    return { keys: names.map((name) => ({ name })), list_complete: true };
  }
}

function fakeMessage(rawText, { from = "alice@example.com", to = "hello@example.com", subject = "Hello <script>alert(1)</script>" } = {}) {
  const encoder = new TextEncoder();
  const bytes = encoder.encode(rawText);
  return {
    from,
    to,
    rawSize: bytes.byteLength,
    headers: new Headers({
      subject,
      "message-id": "<test-1@example.com>",
      date: "Mon, 29 Dec 2026 00:00:00 +0000",
    }),
    raw: new Response(bytes).body,
    async forward() {},
  };
}

const RAW_EMAIL = [
  "From: Alice <alice@example.com>",
  "To: hello@example.com",
  "Subject: Hello <script>alert(1)</script>",
  "Message-ID: <test-1@example.com>",
  "Content-Type: text/plain; charset=utf-8",
  "",
  "This is the body.",
  "Second line.",
].join("\r\n");

function getSetCookie(res) {
  if (typeof res.headers.getSetCookie === "function") {
    return res.headers.getSetCookie();
  }
  const single = res.headers.get("set-cookie");
  return single ? [single] : [];
}

function sessionValueFrom(setCookie) {
  const m = setCookie.match(/inbox_session=([^;]+)/);
  return m ? m[1] : null;
}

test("email() parses and stores a message, fetch() lists and renders it safely", async () => {
  const env = { MAILBOX: new MockKV(), FORWARD_TO: "" };

  await worker.email(fakeMessage(RAW_EMAIL), env, { waitUntil() {} });

  // JSON list endpoint
  const listRes = await worker.fetch(new Request("http://localhost/api/emails"), env);
  assert.equal(listRes.status, 200);
  const listJson = await listRes.json();
  assert.equal(listJson.count, 1);
  assert.equal(listJson.emails[0].from.includes("alice@example.com"), true);
  assert.match(listJson.emails[0].preview, /This is the body/);

  const id = listJson.emails[0].id;

  // Detail page renders the body and escapes the malicious subject.
  const detailRes = await worker.fetch(new Request(`http://localhost/mail/${id}`), env);
  assert.equal(detailRes.status, 200);
  const detailHtml = await detailRes.text();
  assert.match(detailHtml, /This is the body/);
  assert.match(detailHtml, /&lt;script&gt;/);
  assert.doesNotMatch(detailHtml, /<script>alert\(1\)<\/script>/);

  // Search
  const searchRes = await worker.fetch(new Request("http://localhost/?q=body"), env);
  const searchHtml = await searchRes.text();
  assert.match(searchHtml, /This is the body/);

  // Delete via API
  const deleteRes = await worker.fetch(
    new Request(`http://localhost/api/emails/${id}`, { method: "DELETE" }),
    env,
  );
  assert.equal(deleteRes.status, 200);
  const afterRes = await worker.fetch(new Request("http://localhost/api/emails"), env);
  assert.equal((await afterRes.json()).count, 0);
});

test("without INBOX_PASSWORD the inbox stays public", async () => {
  const env = { MAILBOX: new MockKV() };

  const res = await worker.fetch(new Request("http://localhost/"), env);
  assert.equal(res.status, 200);

  // /login bounces straight back to the inbox when no password is configured.
  const login = await worker.fetch(new Request("http://localhost/login"), env);
  assert.equal(login.status, 303);
  assert.equal(new URL(login.headers.get("location"), "http://localhost").pathname, "/");
});

test("unauthenticated web pages redirect to /login, /api/* returns 401", async () => {
  const env = { MAILBOX: new MockKV(), INBOX_PASSWORD: "s3cret" };

  const root = await worker.fetch(new Request("http://localhost/"), env);
  assert.equal(root.status, 303);
  const loginUrl = new URL(root.headers.get("location"), "http://localhost");
  assert.equal(loginUrl.pathname, "/login");
  // "/" is the default next, so it is not echoed back.
  assert.equal(loginUrl.searchParams.get("next"), null);

  const mail = await worker.fetch(new Request("http://localhost/mail/abc"), env);
  assert.equal(mail.status, 303);
  const mailLoginUrl = new URL(mail.headers.get("location"), "http://localhost");
  assert.equal(mailLoginUrl.pathname, "/login");
  assert.equal(mailLoginUrl.searchParams.get("next"), "/mail/abc");

  const api = await worker.fetch(new Request("http://localhost/api/emails"), env);
  assert.equal(api.status, 401);
  assert.match(api.headers.get("www-authenticate") || "", /Basic/);

  // Health check stays public.
  const health = await worker.fetch(new Request("http://localhost/health"), env);
  assert.equal(health.status, 200);
});

test("login page renders, wrong password errors, correct password sets HttpOnly cookie", async () => {
  const env = { MAILBOX: new MockKV(), INBOX_PASSWORD: "s3cret" };

  const loginPage = await worker.fetch(new Request("http://localhost/login"), env);
  assert.equal(loginPage.status, 200);
  const loginHtml = await loginPage.text();
  assert.match(loginHtml, /<input[^>]*type="password"/);
  assert.match(loginHtml, /name="password"/);
  assert.match(loginHtml, /登录/);

  const post = (body) =>
    worker.fetch(
      new Request("http://localhost/login", {
        method: "POST",
        headers: { "Content-Type": "application/x-www-form-urlencoded" },
        body,
      }),
      env,
    );

  // Wrong password: redirect back with an error flag and no cookie.
  const bad = await post("password=wrong&next=%2F");
  assert.equal(bad.status, 303);
  const badLocation = new URL(bad.headers.get("location"), "http://localhost");
  assert.equal(badLocation.pathname, "/login");
  assert.equal(badLocation.searchParams.get("error"), "1");
  assert.equal(getSetCookie(bad).length, 0);

  const badPage = await worker.fetch(new Request("http://localhost/login?error=1"), env);
  assert.equal(badPage.status, 200);
  assert.match(await badPage.text(), /密码错误/);

  // Correct password: redirect to the inbox and set a signed HttpOnly cookie.
  const good = await post("password=s3cret&next=%2F");
  assert.equal(good.status, 303);
  assert.equal(new URL(good.headers.get("location"), "http://localhost").pathname, "/");
  const [setCookie] = getSetCookie(good);
  assert.ok(setCookie);
  assert.match(setCookie, /inbox_session=/);
  assert.match(setCookie, /HttpOnly/);
  assert.match(setCookie, /Path=\//);
  assert.match(setCookie, /SameSite=Lax/);
  assert.doesNotMatch(setCookie, /s3cret/);

  const value = sessionValueFrom(setCookie);
  assert.ok(value);

  // The session cookie unlocks the web UI and the API.
  const authed = await worker.fetch(
    new Request("http://localhost/", { headers: { Cookie: `inbox_session=${value}` } }),
    env,
  );
  assert.equal(authed.status, 200);
  assert.match(await authed.text(), /退出登录/);

  const authedApi = await worker.fetch(
    new Request("http://localhost/api/emails", { headers: { Cookie: `inbox_session=${value}` } }),
    env,
  );
  assert.equal(authedApi.status, 200);

  // Already signed in: /login bounces back to the inbox.
  const already = await worker.fetch(
    new Request("http://localhost/login", { headers: { Cookie: `inbox_session=${value}` } }),
    env,
  );
  assert.equal(already.status, 303);
  assert.equal(new URL(already.headers.get("location"), "http://localhost").pathname, "/");

  // Forged cookies are rejected.
  const forged = await worker.fetch(
    new Request("http://localhost/", {
      headers: { Cookie: `inbox_session=${Date.now() + 86400000}.${"0".repeat(64)}` },
    }),
    env,
  );
  assert.equal(forged.status, 303);
  assert.equal(new URL(forged.headers.get("location"), "http://localhost").pathname, "/login");
});

test("logout clears the session cookie", async () => {
  const env = { MAILBOX: new MockKV(), INBOX_PASSWORD: "s3cret" };

  const good = await worker.fetch(
    new Request("http://localhost/login", {
      method: "POST",
      headers: { "Content-Type": "application/x-www-form-urlencoded" },
      body: "password=s3cret",
    }),
    env,
  );
  const session = sessionValueFrom(getSetCookie(good)[0]);
  assert.ok(session);

  const logout = await worker.fetch(new Request("http://localhost/logout", { method: "POST" }), env);
  assert.equal(logout.status, 303);
  assert.equal(new URL(logout.headers.get("location"), "http://localhost").pathname, "/login");
  const [clear] = getSetCookie(logout);
  assert.match(clear, /inbox_session=;/);
  assert.match(clear, /Max-Age=0/);
  assert.equal(clear.includes(session), false);
});

test("HTTP Basic Auth still works when INBOX_PASSWORD is set", async () => {
  const env = { MAILBOX: new MockKV(), INBOX_PASSWORD: "s3cret" };

  const creds = Buffer.from("admin:s3cret").toString("base64");
  const allowed = await worker.fetch(
    new Request("http://localhost/", { headers: { Authorization: `Basic ${creds}` } }),
    env,
  );
  assert.equal(allowed.status, 200);

  const api = await worker.fetch(
    new Request("http://localhost/api/emails", { headers: { Authorization: `Basic ${creds}` } }),
    env,
  );
  assert.equal(api.status, 200);
});
