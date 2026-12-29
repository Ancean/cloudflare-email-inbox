# Cloudflare Email Worker 收件箱

把发到你域名邮箱的邮件路由到 Cloudflare Worker，自动解析并存入 KV，再用一个网页显示出来——一个极简版的个人收件箱。

功能：

- 接收邮件：`email()` 处理器解析发件人、主题、正文、邮件头、附件信息
- 网页收件箱：列表、全文查看、关键词搜索、删除
- JSON API：给程序化调用留了口子
- 可选密码保护：设置 `INBOX_PASSWORD` 后网页需要登录
- 可选转发：同时把邮件转发一份到你已验证的邮箱

## 部署步骤

### 0. 前提

- 一个 Cloudflare 账户
- 一个 DNS 托管在 Cloudflare 的域名（例如 `example.com`）
- 本地装好 Node.js 22+（当前版 Wrangler 要求 Node ≥ 22.19，低版本 Node 请先升级，否则 `wrangler` 会拒绝运行并提示升级）

### 1. 创建 KV 命名空间

```bash
npm install
npx wrangler login
npx wrangler kv namespace create MAILBOX
npx wrangler kv namespace create MAILBOX --preview
```

把输出的 `id` 和 `preview_id` 填入 `wrangler.jsonc` 中对应的位置（替换 `REPLACE_WITH_KV_ID` 等占位符）。

### 2.（可选）设置网页密码

```bash
npx wrangler secret put INBOX_PASSWORD
```

设置后，打开收件箱网页会要求输入密码（用户名随便填，如 `admin`，密码填你设的）。**强烈建议设置**，否则任何人都能看到你的邮件。或者在第 5 步用 Cloudflare Access 保护，二选一即可，不要裸奔。

### 3. 部署 Worker

```bash
npm run deploy
```

部署成功后会得到一个 `https://cloudflare-email-inbox.<你的子域>.workers.dev` 网址。

### 4. 开启 Email Routing 并绑定地址

1. 进入 Cloudflare 控制台 → 打开你的域名 → **Email**（电子邮件）→ **Email Routing**，按引导启用（会自动添加所需的 MX / TXT 记录）。
2. 进入 **Routing Rules**（路由规则）→ **Create rule**（不同界面版本措辞略有差异）。
3. 选择 **Custom address**，填一个地址，例如 `hello@example.com`（也可以启用 catch-all）。
4. 动作选择 **Send to a Worker**，选中部署好的 `cloudflare-email-inbox`，保存。

之后给这个地址发邮件，内容会自动出现在收件箱网页里。

### 5.（可选）绑定自己的子域名看收件箱

例如想用 `inbox.example.com` 打开收件箱：

- 在 `wrangler.jsonc` 里取消 `routes` 那几行的注释，把 `inbox.example.com` 改成你的子域名，重新 `npm run deploy`；或
- 在控制台 Worker 设置 → **Domains & Routes** 里手动添加。

若使用自有子域名，建议同时在 Cloudflare Access 里为该域名建一个应用并限制登录邮箱，效果比 Basic Auth 更友好。

### 6.（可选）同时转发到 Gmail 等邮箱

在 `wrangler.jsonc` 的 `vars.FORWARD_TO` 填一个**已在 Cloudflare 中验证过**的邮箱地址（如你的 Gmail），邮件会一边存入收件箱、一边转发过去；留空则不转发。改完重新部署生效。

## 本地开发与测试

```bash
npm run dev        # 启动本地 Worker（KV 使用本地模拟）
npm test           # 运行单元测试（收信解析 / 页面渲染 / XSS 转义 / 登录）
```

> 说明：`wrangler.jsonc` 中的 `compatibility_date` 设为 2026-12-01，需要较新的 Wrangler（≥4.177）支持；若你的 Wrangler 报 "newest date supported" 错误，说明版本太旧，运行 `npm install` 用项目锁定的版本（需 Node ≥22），或把日期改低到报错信息里提示的上限。

本地用一条 curl 模拟投递邮件（需带 `Message-ID` 头，且 Wrangler 需为支持本地邮件端点的版本）：

```bash
curl --request POST 'http://localhost:8787/cdn-cgi/local/email' \
  --url-query 'from=alice@example.com' \
  --url-query 'to=hello@example.com' \
  --data-raw 'From: Alice <alice@example.com>
To: hello@example.com
Subject: Test Email
Message-ID: <test-1@example.com>
Content-Type: text/plain; charset=utf-8

Hello from local test.'
```

然后打开 `http://localhost:8787` 就能看到这封邮件。

## 接口一览

| 方法 | 路径 | 说明 |
| ---- | ---- | ---- |
| GET | `/` | 收件箱网页（支持 `?q=关键词` 搜索） |
| GET | `/mail/<id>` | 查看邮件全文 |
| POST | `/mail/<id>` | 删除邮件（页面表单用） |
| GET | `/api/emails` | JSON 列表（字段：id、from、to、subject、preview…） |
| GET | `/api/emails/<id>` | JSON 全文（含 text / html / headers / attachments 信息） |
| DELETE | `/api/emails/<id>` | 删除邮件 |
| GET | `/health` | 健康检查（无需登录） |

## 项目结构

```
cloudflare-email-inbox/
├── src/
│   └── index.js          # Worker 全部逻辑（收信 + 网页 + API）
├── test/
│   └── worker.test.js    # 单元测试
├── wrangler.jsonc        # Worker / KV 配置
├── package.json
└── README.md
```

## 已知限制与升级方向

这个版本主打简单，面向个人小流量使用：

- **存储用 KV**：KV 是最终一致性的，列表按时间戳排序只能取最新部分记录（扫描上限 1000 条），且刚收到的邮件可能有几秒延迟才出现在列表里。邮件量大了请换成 D1 或 Durable Object SQLite。
- **附件只存信息不存内容**：列表里能看到附件名、类型和大小，但不能下载。需要下载时，把附件存入 R2 并在记录里存 key，是自然的升级路径。
- **正文只显示纯文本**：HTML 正文会被转成纯文本显示，避免邮件里的脚本和钓鱼内容在你的收件箱里执行；完整 HTML 留在 API 的 `html` 字段里。
- **单封邮件上限 25 MiB**：这是 Cloudflare 入站邮件的限制。

## 安全提醒

- 收件箱网页默认**不要**裸露公网：要么设 `INBOX_PASSWORD`，要么用 Cloudflare Access 保护。
- 页面对所有邮件内容做了 HTML 转义并设置了严格 CSP，邮件里的脚本不会执行。
- 不要把收件地址公开撒到论坛等地方，这个邮箱没有垃圾邮件过滤，公开后很快会被刷爆（KV 里很快堆满广告）。
