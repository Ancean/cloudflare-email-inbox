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

test("web UI requires Basic Auth when INBOX_PASSWORD is set", async () => {
  const env = { MAILBOX: new MockKV(), INBOX_PASSWORD: "s3cret" };

  const denied = await worker.fetch(new Request("http://localhost/"), env);
  assert.equal(denied.status, 401);

  const creds = Buffer.from("admin:s3cret").toString("base64");
  const allowed = await worker.fetch(
    new Request("http://localhost/", { headers: { Authorization: `Basic ${creds}` } }),
    env,
  );
  assert.equal(allowed.status, 200);
});
