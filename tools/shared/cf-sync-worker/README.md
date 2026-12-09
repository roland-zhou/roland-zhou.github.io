# Cloudflare Worker + D1 云同步服务

为 `MyList`、`MyMind`、`ai问记 (aiwenji)`、`mini-ob` 等个人静态网页工具提供低延迟、强一致的云端同步后端（基于 Cloudflare Workers + D1 轻量 SQLite + 可选 R2 图片对象存储），免费额度即可满足个人长期使用（Worker 10 万次/天，D1 500 万读 + 10 万写/天，R2 10 GB 免费存储）。

> **已有同步服务无需重复部署**：`worker.js` 通过 `/api/sync/:appId` 动态支持任意有效 `appId`（如 `mylist`、`mymind`、`aiwenji`），同域名下各工具会自动共用浏览器中已保存的 Worker 地址和 `SYNC_TOKEN`。

MyList 支持在 iOS 主屏幕 App 中接收任务到期通知。Worker 每分钟读取 D1 中的 MyList 任务，按同步文档的时区检查带具体时间的未完成任务，例如 `交报告 11.25 14:30`。Worker 按设备和到期时间去重，并在最近十分钟内重试 Apple 明确返回的临时错误。

---

## 方式一：Cloudflare 网页控制台部署

1. **创建 D1 数据库**
   - 登录 [Cloudflare Dashboard](https://dash.cloudflare.com/) → 左侧 **Storage & Databases → D1 SQL Database** → **Create**。
   - 名称填 `roland-tools-sync` → 创建完成（无需手动建表，`worker.js` 会在首次请求时自动初始化）。

2. **创建 Worker**
   - 左侧 **Compute (Workers) → Workers & Pages → Create → Start with Hello World!**。
   - 命名（如 `roland-tools-sync`）→ **Deploy** → 点击 **Edit code**。
   - 在本目录运行 `npx wrangler deploy --dry-run --outdir /tmp/mylist-worker` 生成单文件 bundle。
   - 用生成的 `/tmp/mylist-worker/worker.js` 全文替换默认代码 → **Deploy**。

3. **绑定 D1 与访问密钥**
   - 进入该 Worker 的 **Settings → Bindings → Add** → 选择 **D1 database**：
     - Variable name: `DB`（必须为大写 `DB`）
     - D1 database: 选择刚创建的 `roland-tools-sync`
   - 在 **Settings → Variables and Secrets → Add**：
     - Type 选 **Secret**
     - Variable name: `SYNC_TOKEN`
     - Value: 填一串你自定义的强随机密钥（如用终端 `openssl rand -base64 32` 生成）
   - （可选）添加普通变量 `ALLOWED_ORIGIN`，设为你的站点域名（如 `https://rolandzhou.xyz`）以收紧 CORS。

4. **在网页端连接**
   - 复制 Worker 地址（如 `https://roland-tools-sync.<你的子域>.workers.dev`）。
   - 打开 **MyList** 或 **MyMind** → 点击云同步图标 → 填入 Worker 地址和 `SYNC_TOKEN` → 点击 **测试并连接**。
   - 手机等其他设备可直接用「复制配对链接」一键关联。

---

## 方式二：Wrangler CLI 部署

```bash
cd tools/shared/cf-sync-worker

# 1. 创建 D1 数据库（把输出的 database_id 填入 wrangler.toml）
npx wrangler d1 create roland-tools-sync

# 2. 初始化表结构（可选，Worker 冷启动也会自动建表）
npx wrangler d1 execute roland-tools-sync --remote --file=./schema.sql

# 3. 设置访问密钥
npx wrangler secret put SYNC_TOKEN

# 4. 部署 Worker
npx wrangler deploy
```

---

## 开启 MyList 到期通知

1. 生成一组 VAPID 密钥：

   ```bash
   npx --yes web-push generate-vapid-keys
   ```

2. 在现有同步 Worker 的 **Settings → Variables and Secrets** 添加普通变量 `VAPID_PUBLIC_KEY` 和 `VAPID_SUBJECT`（例如 `mailto:你的邮箱`），并以 **Secret** 添加 `VAPID_PRIVATE_KEY`。用 Wrangler 部署时，可在 `[vars]` 配置普通变量，并用 `npx wrangler secret put VAPID_PRIVATE_KEY` 设置私钥。
3. 网页控制台部署时，通过 **Settings → Trigger Events** 添加 Cron 表达式 `* * * * *`。Wrangler 部署会从 `wrangler.toml` 应用该表达式。
4. 在 iOS 16.4 或更新版本中，将 MyList 添加到主屏幕并从图标打开。连接云同步后，在 MyList 的「云同步设置 → 到期通知」开启此设备的通知并允许系统权限。每台设备分别操作。

只有同时开启同步和通知的设备才会进入发送名单。在 MyList 或同一安装环境的同步设置中断开连接时，需联网让 Worker 确认注销订阅。Apple 已接受的推送无法撤回，Worker 会请求 Apple 不为离线设备排队。

## API 概览

所有 `/api/*` 请求需携带 `Authorization: Bearer <SYNC_TOKEN>`：

- `GET /api/health`：验证密钥与 D1 连通性，返回已同步的应用摘要。
- `GET /api/sync/:appId`：拉取应用数据（支持 `If-None-Match` 条件请求返回 `304 Not Modified`）。
- `PUT /api/sync/:appId`：基于 `expectedVersion` 的原子乐观锁写入；若远端版本已变化则返回 `409 Conflict`，客户端自动拉取并执行字段级合并后重试。
- `GET /api/push/mylist`：获取 VAPID 公钥。
- `PUT /api/push/mylist/:clientId`：启用此设备的 Apple Web Push 订阅（需要已有 MyList 同步文档）。
- `DELETE /api/push/mylist/:clientId`：注销此设备的订阅。
- `GET /api/ob/status`：查询 `mini-ob` 远端同步序列号、Vault/笔记数与图片存储模式（`r2` 或 `d1`）。
- `GET /api/ob/changes?since=<seq>`：按单调递增 `server_seq` 增量拉取 `mini-ob` 的 Vault 和 Markdown 笔记变更。
- `POST /api/ob/push`：批量推送本地修改的 Vault 与笔记；单篇笔记按 `expectedVersion` 乐观锁写入，冲突时返回远端最新版本供客户端做三路合并或生成冲突副本。
- `HEAD / GET / PUT /api/ob/images/:sha256`：按内容哈希（SHA-256）去重存取图片；绑定 R2 存储桶 `OB_IMAGES` 时直存 R2（单图 10 MB），未绑定时自动回退至 D1 `ob_images` 表（单图 1.3 MB）。

---

## 为 `mini-ob` 可选绑定 R2 图片存储

不绑定 R2 也能直接使用 `mini-ob`（图片自动存入 D1 `ob_images`，单图上限 1.3 MB，前端默认开启自动压缩）。如果图片较多或需要存大图（最高 10 MB）：

1. 在 Cloudflare Dashboard → **R2 Object Storage** 创建存储桶（如 `roland-mini-ob-images`）。
2. 在 Worker 的 **Settings → Bindings → Add → R2 bucket** 中添加绑定：
   - Variable name: `OB_IMAGES`
   - R2 bucket: 选择刚创建的存储桶
3. 重新部署本目录最新 `worker.js`（旧图片若在 D1 中，读取时会自动兼容回退）。
