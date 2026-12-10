# File-Go! 📁

一个基于 **Telegram Bot API** 的分片文件存储与分享仓库：文件切成 16 MiB 的分片存进 Telegram 频道，服务端只做流式中继和元数据权威写入，切片、哈希、并发与校验全部交给浏览器。

运行时拆成两半：**NAS 只跑控制面**（页面/API/本地 SQLite 文件，**不再依赖 D1**），**所有 Telegram 流量只走无状态 Worker 中继**——因为 NAS 连不上 Telegram，只能连 Worker。旧的 Cloudflare Workers + D1 单体版本保留在 `d1-legacy` 分支。

## 🚀 快速开始

需要：一个 Telegram Bot、一个私有频道，以及能访问 Cloudflare 的 NAS（Node ≥ 22.13 或 Docker）。

1. **部署 Worker 中继**：按下方「① Worker 中继」创建 Bot/频道，把 `RELAY_KEY` 设成一串随机值（例如 `openssl rand -hex 32`），`npx wrangler deploy` 后记下 Worker 地址。`BOT_TOKEN`、`CHAT_ID` 可以先不配——装好后在个人中心填，NAS 会随中继请求把它们带给 Worker。
2. **启动 NAS**：`npm start`，或 `docker compose up -d`（默认拉取 GHCR 预构建镜像，详见 `DOCKER.md`）。

   无法直连 GHCR 的 NAS：到 **Releases** 下载 `file-go-latest-amd64.tar.gz`（或 `-arm64`），`docker load -i` 导入后同样 `docker compose up -d`。
3. **打开安装页**：浏览器访问 `http://127.0.0.1:8080`（Docker 映射到宿主机 `8089`），会自动跳到 `/setup`。填 Worker 地址、刚才的 `RELAY_KEY`、管理员密码和站点名（可选填 Bot Token / 所有者 ID / 频道 ID），点「完成安装」。**配置写进数据库**（`settings` 表），不需要先准备 `.env`。
4. **接通 Bot 入口**：到个人中心「Telegram 机器人」卡片补全 Bot Token 和 **Bot 所有者用户 ID**，点「测试连接」验证。公网地址是 **https** 时直接点「注册 Webhook」——Telegram 直连 NAS，不用再改 Worker；否则（http 或没有公网域名）把 NAS 公网地址填进 `wrangler.toml` 的 `NAS_URL`，再 `npx wrangler deploy` 一次，由 Worker 转发 Webhook。
5. 之后所有配置都在网页右上角的 **个人中心**（`/account`）里改：站点名、公开只读、中继地址/密钥、**Telegram 机器人**、管理员密码、数据库备份。

端口、Tunnel、WebDAV 和旧库迁移的细节见下方对应章节。习惯命令行的话，`npm run setup` 仍可用（生成 `.env`），但不再是启动的必需品：数据库里的配置优先级更高。

## ✨ 核心特性

- **16 MiB 分片存储**：每个分片单独作为一条 Telegram 消息保存，文件大小不再受 Bot API 单文件 20 MB 下载上限约束（网页端可上传到 1 TiB）。
- **浏览器分片上传**：`crypto.subtle.digest` 逐片算 SHA-256，3 路并发、指数退避重试；断点续传状态存 IndexedDB，刷新后只补缺失分片。
- **拖拽上传**：文件和文件夹直接拖到页面上，上传到当前目录；文件夹按相对结构自动建目录，同名文件夹合并，同名文件按「保留两者」处理。
- **WebDAV 大文件上传**：挂载后可直接拖入超过 16 MiB 的文件，NAS 边收边切成 16 MiB 分片经中继存入 Telegram，客户端不需要自己分片。
- **逐片进度条**：上传面板按分片画格子（大文件自动折叠到 120 格），完成 / 上传中 / 失败各有颜色，同时显示“N/M 片 · 已传字节 / 总大小 · 实时速度”。
- **下载分段 + 逐片校验**：按 manifest 逐片拉取、校验大小与 SHA-256，通过 File System Access API 流式写盘，整文件不进浏览器内存。
- **Range 直链**：`/file/:id` 支持 `bytes=a-b`、`bytes=a-`、`bytes=-n`，视频可直接拖动进度条。
- **Worker 中继**：NAS 用 `RELAY_URL` + `RELAY_KEY` 把上传、下载、删消息、发消息全部交给 Worker；`BOT_TOKEN` 默认只存在 Worker 的 secret 里，也可以填在个人中心，由 NAS 随每次中继请求用 `X-Bot-Token` 头带给 Worker（不配 secret 也能用）。
- **整段流式下载**：NAS 直连可达，不再有子请求预算；一次响应可把全文件从 Worker 逐片拉通转发，`206` 只用于 Range 与分片缺失截断。
- **元数据零 Telegram 开销**：新建/重命名/移动/复制/删除/恢复只改 SQLite；复制文件只新增 `file_parts` 引用，不重传 Telegram。
- **Bot 直接入库**：Webhook 收到的文件已在 Telegram 上，直接建节点，不下载不重传（受 `getFile` 限制，Bot 入口 20 MB 上限）。
- **回收站**：删除目录时整棵子树共享同一个 `trash_id`；恢复只允许恢复顶层项，自动处理重名。
- **公开分享**：右键任意文件「公开分享」生成 `/i/<token>` 直链，任意类型都能分享，带一年强缓存；文件进回收站链接立即 404，恢复后同一链接自动复活。
- **Windows 式操作**：点击/Ctrl/Shift 选择、右键菜单、F2 重命名、Delete 删除、Enter 打开、地址栏反映目录、浏览器前进后退跟随目录。
- **命名规则**：禁止 `< > : " / \ | ? *`、控制字符、结尾点或空格，以及 `CON`/`PRN`/`AUX`/`NUL`/`COM1-9`/`LPT1-9`；同名按大小写不敏感判定；冲突弹窗支持替换 / 保留两者 / 跳过。
- **定时清理**：NAS 进程内每 5 分钟删待清理的 Telegram 消息（每次 ≤40，经中继批量删除）并回收过期上传会话（每次 ≤20），替代 Worker Cron。
- **网页安装向导**：首次启动自动跳到 `/setup`，填中继地址/密钥、管理员密码、站点名即可；**配置存进 SQLite 的 `settings` 表**，不再依赖 `.env`，换机器时数据库跟着走。
- **个人中心**（`/account`）：改站点名、公开只读、中继地址与密钥、管理员密码，查看容量统计（文件数/占用/回收站/分片数）和备份列表。
- **数据库备份到 Telegram**：`VACUUM INTO` 生成一致性快照 → gzip → 经中继上传成频道文档；支持手动/自动备份（可设间隔与保留份数）、下载 `.sqlite.gz`、一键恢复（解压到 `<DB_PATH>.restore`，重启时换入），站点配置也都在备份里。

## 🧭 为什么这样拆

整个设计围绕一个约束展开：**NAS 连不上 Telegram，只能连 Worker。** 因此 Worker 被压缩成“能访问 Telegram 的出入口”，其余逻辑全部留在 NAS。

| 组件 | 放在哪里 | 原因 |
|---|---|---|
| Telegram Bot Token | 仅 Worker | 访问 Telegram 的唯一凭据，集中一处最易审计和轮换 |
| 文件元数据、目录、回收站、分享令牌 | NAS 的 SQLite | 权威状态只有一份，Worker 可随时替换或扩容而不丢数据 |
| 登录口令哈希、会话签名密钥 | 仅 NAS | 用户身份是 NAS 自己的事，Worker 不需要知道谁在使用 |
| 中继共享 token（`RELAY_KEY`） | 两边 | 只证明“这个请求来自我的 NAS / 我的 Worker”，不承载用户权限 |
| Bot Token / 频道 ID | Worker secret（默认）或 NAS 个人中心 | 个人中心填了就以它为准，随请求头下发，改完即时生效 |

**设计原则**

- **最小权限**：每方只拿到完成职责所必需的凭据——Worker 不知道用户是谁；Telegram 凭据默认只放 Worker，也可以由 NAS 在个人中心保存后按请求下发（`X-Bot-Token`），两种都支持。
- **Worker 无权威状态**：它只做透传，不保存文件信息。`file_path` 缓存（45 分钟，内存 + Cache API）是纯性能优化，丢了只多一次 `getFile`，不影响正确性，因此中继可以放心替换。
- **分片与校验放在浏览器和 NAS**：Worker 不计算也不理解哈希，CPU 与内存压力很小。

**中继鉴权为什么用共享 token**

在简单性和安全性之间取舍：两边配置同一个字符串即可，运维成本低，足以挡住“外人随便调用你的中继”这一主要威胁。两点要记住：

- 它是**双向**的：既校验 NAS → Worker 的调用，也校验 Worker → NAS 的 Webhook 转发；轮换必须两端同时换，Worker 未配置时 `/relay/*` 一律 401（fail-closed）。
- 它**挡不住**中继的固有风险：TLS 在 Worker 终止，中继能看到明文文件内容。这是“NAS 只能连 Worker”换来的代价，不在 token 的防护范围内；敏感数据请自行加密后再上传。

## 🛠️ 技术栈

- **运行时**：NAS 上的 Node ≥ 22.13（`node:sqlite`），直接跑或 Docker 都可以
- **中继**：Cloudflare Worker（无状态、无 D1、无 Cron），唯一能访问 Telegram 的一端；`BOT_TOKEN` 可放 Worker secret，也可由个人中心下发
- **数据库**：本地 SQLite 文件（`node:sqlite`，D1 兼容驱动在 `src/db/driver.js`）
- **存储**：Telegram 私有频道（Bot API，经 Worker 转发）
- **前端**：原生 HTML + CSS + Vanilla JavaScript，无构建步骤
- **旧方案**：Cloudflare Workers + D1，代码保留在 `d1-legacy` 分支

## 📁 项目结构

```text
src/
  relay.js            ★ Worker 中继入口：上传/下载/删消息/发消息/Webhook 转发
  relay-client.js     NAS 侧客户端：带 X-Relay-Key 调中继
  index.js            NAS 路由分发、Webhook 密钥校验、安装状态判断
  config.js           进程级变量（HOST/PORT/DB_PATH/TRUST_PROXY）、中继地址规范化与校验
  settings.js         配置入库：settings 表读写、安装状态、口令/会话密钥生成
  backup.js           VACUUM INTO → gzip → 中继上传；备份列表、下载、恢复、自动备份
  auth.js             会话 Cookie 签名、PBKDF2 口令校验、CSRF 判断
  range.js            Range 解析、分片映射
  telegram.js         Bot API 原语（仅中继 Worker 打包使用）
  path-cache.js       tg_file_id → file_path 缓存（仅中继 Worker，45 分钟）
  cron.js             消费 pending_deletes + 过期上传会话
  utils.js            命名/路径/MIME/JSON 工具
  db/
    driver.js         D1 兼容驱动：node:sqlite，NAS 上用本地文件库
    schema.js         建表、索引、旧库迁移
    ids.js            16 位 base62 ID
    nodes.js          nodes 表：目录列表、路径解析、重命名/移动/复制/回收站/分享令牌
    parts.js          file_parts 表 + pending_deletes 队列
    naming.js         冲突检测与「保留两者」命名
    idem.js           Telegram update_id 去重
    throttle.js       登录失败限速
    settings.js       settings 表读写（配置与 meta 安装标记）
  routes/
    common.js         请求体解析、冲突策略、no-store
    setup.js          /setup 安装页与安装接口（含中继连通性测试）
    account.js        /account 个人中心：站点/中继/改密码/备份/恢复/重启
    list.js           /api/list、/api/tree
    items.js          /api/mkdir、rename、move、copy、delete、restore
    trash.js          /api/trash
    batch.js          /api/batch（单次最多 8 项）
    upload.js         /api/upload/init、part、complete、abort、status
    file.js           /api/files/:id/manifest、/file/:id Range 下载
    share.js          /api/share（创建/取消/查询）、/i/:token 公开下载
    webhook.js        Telegram Bot 入库
  webdav.js           /dav：Basic 认证 + PROPFIND/PUT/MOVE 等最小实现
  page/               单页前端，由服务端吐出一个内联脚本
    index.js          拼接 HTML 与各模块
    style.js          CSS
    naming.js         与服务端一致的命名规则
    ui.js             toast / modal / prompt / 冲突弹窗 / 目录选择器 / 上传进度
    listing.js        列表渲染、排序、框选
    trash.js          回收站视图
    selection.js      键盘选择
    upload.js         切片、哈希、并发、IndexedDB 续传
    download.js       manifest、逐片校验、流式写盘
    contextmenu.js    自定义右键菜单
    app.js            路由、状态、API 封装与入口
    icons.js          文件夹/文件 SVG 图标
    util.js           页面共用的 sleep / SHA-256
    shell.js          安装页/个人中心共用的 HTML 外壳与样式
    setup.js          安装向导页面
    account.js        个人中心页面
    login.js          登录页
test/                 断言脚本，node 直接跑，不依赖测试框架
  run.mjs             自动发现并逐个运行 *.test.mjs
  helpers/            node:sqlite 驱动、假 Telegram/中继、断言计数
  fixtures/           命名规则共享向量
  *.test.mjs          共 991 条断言
scripts/
  setup.mjs           可选的命令行配置向导（生成 .env；网页 `/setup` 是推荐方式）
  dev-harness.mjs     假 Telegram + 内存库：NAS 8791、中继 8792
  check-inline.mjs    编译页面内联脚本，兜住语法/转义错误
  hash-password.mjs   生成 PASSWORD_HASH / SESSION_SECRET（输出已带单引号）
  import-legacy.mjs   把旧 D1 导出的 SQL 导入 NAS 的 SQLite
server.mjs            NAS 入口：Node HTTP → 应用 fetch，带反代头、定时清理与备份、启动时换入恢复库
.env.example          可选的进程级变量模板（HOST/PORT/DB_PATH/TRUST_PROXY 等）
Dockerfile            容器镜像（node:22-alpine，删除 npm/corepack/yarn 瘦身），数据卷挂 /data
docker-compose.yml    一条命令起服务（默认拉取 GHCR 预构建镜像）
DOCKER.md             Docker 部署完整文档（环境变量、启动、备份、FAQ）
.dockerignore         构建镜像时排除 .env、data、node_modules 等
```

## 🧪 本地开发与测试

```bash
npm start         # NAS 入口：跑在 http://127.0.0.1:8080，首次访问会跳到 /setup 安装
npm test          # 自动运行 test/*.test.mjs：命名 / 图标 / 登录 / Range / 数据层 / 驱动 / 中继 / 上传 / 下载 / 元数据 / 分享 / WebDAV / Webhook / Cron / 安装与备份 / 健康检查
npm run check     # 编译页面内联脚本
npm run setup     # 可选：命令行生成 .env（网页安装页是推荐方式）
npm run harness   # 本地夹具：NAS http://127.0.0.1:8791 + 中继 http://127.0.0.1:8792，假 Telegram + 内存库
npm run dev       # wrangler dev（只起中继 Worker，需要 .dev.vars 提供 BOT_TOKEN / CHAT_ID / RELAY_KEY）
npm run deploy    # 部署中继 Worker 到 Cloudflare
```

测试里的中继是**真实代码进程内运行**：`http://relay.test` 的 fetch 被拦截后交给 `src/relay.js`，下面再接假 Telegram，所以每次 `npm test` 都完整走一遍 NAS → 中继 → Telegram 链。

NAS 入口在进程内每 5 分钟跑一次清理，Worker 中继无 Cron、无 D1，`wrangler.toml` 里也没有触发器。

## 🤖 Telegram Bot 收件

- 把文件发给 Bot 或转发给 Bot 即入库；文件**留在你与 Bot 的私聊**里，服务端只写元数据，不下载、不转发、不重传。
- 只接受 Bot 所有者：个人中心填 `BOT_OWNER_ID`（Telegram 数字用户 ID，可向 `@userinfobot` 查询）。其他用户会收到「未授权」，不会回显仓库信息。未填所有者时退回旧版 `TELEGRAM_ALLOWED_USERS` 白名单；两者都为空则拒绝所有人。
- 按消息 `date` 换算成北京时间（Asia/Shanghai），归档到 `/Telegram/YYYY-MM-DD/`，目录不存在会自动创建。
- 支持类型：document、video、audio、photo、voice、animation、video_note；photo 取同组最大尺寸。
- 单文件上限 `BOT_MAX_FILE_SIZE` 默认 20 MiB（受 Bot API getFile 下载上限约束），超限会提示改用网页端分片上传。
- 文件名优先级：caption（像文件名时）→ 原文件名 → `<类型>_<HHmmss>.<扩展名>`；同名自动改成 `(1)`，不覆盖。
- 按 `file_unique_id` 去重：重复发送活跃文件会回复「已存在：<路径>」；已删除的再发视为新文件。
- 成功回复只包含路径、大小和文件 ID，不返回公开链接。
- Bot 入口把私聊 `chat_id` 写进 `file_parts`，与网页/WebDAV 的频道分片共存；下载时按分片自己的 `chat_id` 寻址。

## 🔐 登录与权限

- **安装向导会生成 `PASSWORD_HASH` 与 `SESSION_SECRET` 并写进数据库**，装好即为“需要登录”的私有站点。没有这两项时站点会停在 `/setup`，走完向导即可。
- **启用登录后默认是私有站点**：首页、`/api/list`、`/api/tree`、`/file/:id` 都要登录才能看，未登录访问首页会 302 跳到 `/login?next=…`。
- **想要公开文件列表**：在个人中心打开「公开只读」（即 `PUBLIC_READ=1`），回到“读公开、只保护写”的模式，列表和预览任何人可访问。
- **回收站只有登录可见**：启用登录后，未登录访问 `/api/trash` 返回 401，页面上的回收站按钮也只对登录用户显示。
- **写必须登录**：新建/改名/移动/复制/删除/恢复/上传都要求会话，并带 `X-File-Go-Csrf: 1` 头；缺会话 401，缺头 403。未登录的访客操作时只弹出提示，不会被强制带到登录页。
- 会话是 HMAC 签名的 Cookie（`fg_session`，HttpOnly、SameSite=Lax、https 下带 Secure），默认 168 小时，可用 `SESSION_TTL_HOURS` 调整。签名密钥混入了口令哈希，**改密码会让所有旧会话立即失效**。
- 口令用 PBKDF2-SHA256（10 万次迭代，写在哈希串里），只在登录时算一次，走 `crypto.subtle` 原生实现，不阻塞事件循环。
- 连续失败 5 次开始限速：15 分钟窗口内每次再失败，封禁时长 30s 起翻倍、上限 15 分钟，返回 429 + `Retry-After`；记录存在 `auth_throttle`，定时清理一天前的行。

```bash
# 口令在个人中心「修改密码」里改（会换发会话，其它设备立即失效）。
# 不想要网页版时，也可命令行生成后写进 .env（数据库里的配置优先）：
node scripts/hash-password.mjs "你的密码"   # 同时生成 PASSWORD_HASH 与 SESSION_SECRET
# NAS：写进 .env 或直接更新 settings 表；中继 Worker 不参与登录
```

## 🌐 公开分享

右键任意文件 →「公开分享」，会生成 `https://<域名>/i/<16 位 token>` 并自动复制；再右键可「取消公开链接」。

- 不限于图片，任意类型都能分享；`/i/<token>` 的下载、Range、`?part=`、`?download=` 与 `/file/:id` 完全一致，所以视频能直接拖动进度条。
- 分享响应带 `Cache-Control: public, max-age=31536000, immutable`，token 一旦分发就不要指望能收回缓存副本。
- 文件进回收站期间链接返回 404；**恢复后同一 token 自动复活**，不必重新分享。
- 取消分享只清 `share_token`，文件本身不动；重新分享会生成新 token（旧链接永久失效）。
- 分享是写操作：启用登录后必须登录 + `X-File-Go-Csrf: 1`；但 `/i/<token>` 本身不需要登录，读锁定也不会拦它。

## 🗂️ WebDAV（/dav）

挂载点固定为 `https://<域名>/dav`，用 Basic 认证。**默认不启用**：同时设置 `WEBDAV_USER` 与 `WEBDAV_PASS` 后才会工作（写进 `.env` 或数据库 `settings` 表都可以）；两项都留空时 `/dav` 返回 503，只设一项启动时会告警且仍然 503。

```bash
# Windows 资源管理器 / macOS Finder 都能直接加这个地址
\\<域名>@SSL\dav            # Windows 里也可以“映射网络驱动器”
https://<域名>/dav         # macOS Finder：前往 → 连接服务器

# 命令行（用户名/口令换成你设置的值）
curl -u <WEBDAV_USER>:<WEBDAV_PASS> -X PROPFIND -H 'Depth: 1' https://<域名>/dav/
curl -u <WEBDAV_USER>:<WEBDAV_PASS> -T note.txt https://<域名>/dav/docs/note.txt
curl -u <WEBDAV_USER>:<WEBDAV_PASS> https://<域名>/dav/docs/note.txt
```

- 支持 `OPTIONS / PROPFIND / PROPPATCH / GET / HEAD / PUT / MKCOL / DELETE / MOVE / COPY / LOCK / UNLOCK`，Finder、Windows 资源管理器、rclone 这类客户端都能挂载、改文件、拖拽。
- **PUT 单文件上限 1 TiB**：NAS 边收边切成 16 MiB 分片，逐个经中继转发 Telegram，服务端最多只占一个分片的内存；超过一个分片的 PUT 需要客户端带 `Content-Length`（Finder / Windows / rclone 默认都会带），没带时只接受 ≤16 MiB 的文件。
- 覆盖同名文件 = 旧节点进回收站 + 新节点上线，和网页端行为一致；新文件传完之前旧文件始终可用。
- `LOCK/UNLOCK` 只回最小可用响应，**不持久化锁**：适合单用户改文件，不适合多人协作编辑。
- 读写都走 `nodes` 表，所以 WebDAV 与网页端看到的是同一份目录树；WebDAV 上传的文件同样能右键「公开分享」。
- WebDAV 的 Basic 口令独立于网页登录（`PASSWORD_HASH`）；**务必只在 HTTPS 下使用**，Basic 认证是明文口令。
- **Windows 只接受 HTTPS 挂载**：WebClient 服务默认拒绝 `http://` 地址，直连 `http://<NAS>:8089/dav` 会失败；请走 Cloudflare Tunnel 或带证书的反代。不建议改注册表放开 HTTP。

## 🚀 部署（Worker 中继 + NAS）

适合「NAS 连不上 Telegram、但能连 Cloudflare」的网络环境。分两段部署，先中继后 NAS，最后把 NAS 地址填回中继。

### ① Worker 中继（唯一持有 `BOT_TOKEN` 的一端）

1. 在 BotFather 创建 Bot，拿到 `BOT_TOKEN`；建一个私有频道并把 Bot 设为管理员，拿到 `CHAT_ID`（`-100` 开头）。
2. 设置 Worker secret（密钥只存这里，不进 `wrangler.toml`）：

```bash
npx wrangler secret put RELAY_KEY        # 必填：生成一串随机值，如 openssl rand -hex 32
npx wrangler secret put BOT_TOKEN        # 可选：留空则改在 NAS 的个人中心填
npx wrangler secret put WEBHOOK_SECRET   # 可选：直连模式也在个人中心填并自动注册
```

`RELAY_KEY` 生成后自己存好（密码管理器 / NAS 的 `.env`）：`wrangler secret` **不能读回**，丢了只能重设，并同步改 NAS。轮换时两边一起换，否则 NAS 的请求和 Worker 的 Webhook 转发都会 401。

3. 编辑 `wrangler.toml`：`[vars]` 里填 `CHAT_ID`（如果不在个人中心填），`NAS_URL` 先留空（选直连模式就一直留空），然后 `npx wrangler deploy`，记下 Worker 域名。
4. Webhook 有两种绑定方式，装好后在个人中心点按钮即可：

   - **直连（推荐，需要 https 公网地址）**：个人中心填「公网地址」与「Webhook 密钥」，点「注册 Webhook」，Telegram 直接打 NAS，`NAS_URL` 不用管；
   - **中继（没有 https 时用）**：setWebhook 指向 **Worker 域名**，Worker 再转发到 `NAS_URL/webhook`（附加 `X-Relay-Key`）。手工注册：

```text
https://api.telegram.org/bot<BOT_TOKEN>/setWebhook?url=https://<worker 域名>/webhook&secret_token=<WEBHOOK_SECRET>
```

消息流：Telegram → `/webhook`（校验 `secret_token` 或 `X-Relay-Key`）→ NAS；中继模式下由 Worker 转发到 `NAS_URL/webhook`。Worker 同时提供 `/relay/upload`、`/relay/file/:fileId`、`/relay/delete`、`/relay/text`、`/relay/ping`，以及给个人中心用的 `/relay/bot/me`、`/relay/bot/chat`、`/relay/bot/webhook`，全部要求 `X-Relay-Key` 且与 `RELAY_KEY` 一致；Bot 管理类接口会优先使用请求头里的 `X-Bot-Token` / `X-Chat-Id`。

### ② NAS 控制面

1. 启动，二选一：

```bash
npm start                          # 直接跑（Node ≥ 22.13；默认只听 127.0.0.1:8080，要给局域网访问加 HOST=0.0.0.0）
docker compose up -d --build       # 或容器，数据在 ./data 卷；宿主机 8089 → 容器 8080（默认拉取远端镜像，去掉 --build）
```

2. 浏览器打开站点，会自动跳到 **`/setup` 安装页**，填好必填项（Bot 配置可选）后点「完成安装」：

- **Worker 中继地址**：上面记下的 `https://<worker 域名>`（页面上的「测试连接」会真的去 ping 中继）；
- **中继密钥**：与 `wrangler secret` 里的 `RELAY_KEY` **完全一致**，至少 16 个字符；
- **管理员密码**（≥ 6 位）与可选站点名、公开只读开关；
- **可选**：Bot Token、Bot 所有者用户 ID、频道 ID、公网地址——填了 Bot Token 就必须填所有者 ID，安装时才会顺带注册 Webhook（公网地址是 https 时走直连）。

提交后配置写进数据库 `settings` 表，并直接登录首页。此后 `/setup` 自动关闭，改动都去 **个人中心**。

> 仍然可以用 `.env`（`npm run setup` 或手写）做首次配置：`RELAY_URL` + `RELAY_KEY` 同时存在时会被视为“已安装”，首次启动自动写进数据库。数据库里的值优先，想临时改端口/路径这类进程级变量时才需要 `.env`。

NAS 上的 Telegram 凭据有两种放法：**推荐**在个人中心填（存进 `settings` 表，NAS 每次请求用 `X-Bot-Token` / `X-Chat-Id` 带给 Worker）；也可以继续只放 Worker secret，NAS 保持无凭据。两种都行，个人中心填了就以它为准。Bot 入库还需要 `BOT_OWNER_ID`（数字用户 ID）；`TELEGRAM_ALLOWED_USERS` 仅作为未设置所有者时的旧版回退，两者都为空会拒绝所有人。

启动时的配置自检现在只**告警**（首次安装必须能进安装页）：

- `RELAY_URL` 不是合法 http(s) 地址，或 `RELAY_KEY` 太短；
- `PASSWORD_HASH` 格式不合法（常见原因是 compose 把 `$` 吃掉了，写进 `.env` 时加单引号）；
- `WEBDAV_USER` / `WEBDAV_PASS` 只设了一个（WebDAV 不启用）。

中继探测 `GET /relay/ping` 连不上、401（密钥不一致）、非 2xx 也只打印诊断并继续启动，请求时会重试。看日志：`docker compose logs -f file-go`。

3. 选择对外访问方式（三选一）：

| 方式 | 地址 | 要点 |
|---|---|---|
| 局域网直连 | `http://<NAS IP>:8089` | 最简单；无 HTTPS，登录 Cookie 不带 Secure，WebDAV/Windows 挂载不可用 |
| Cloudflare Tunnel | `https://file.example.com` | 服务类型选 **HTTP**，地址填 `http://localhost:8089`（compose；`npm start` 默认 8080）。选 HTTPS 且源站是明文 HTTP 会 **502** |
| Nginx / Caddy 反代 | `https://file.example.com` | 透传 `Host` 与 `X-Forwarded-Proto`（登录 Cookie 的 `Secure` 靠它判断） |

4. （中继模式才需要）把这个公网地址填回 `wrangler.toml` 的 `NAS_URL`，`npx wrangler deploy` 再部署一次——Worker 转发的 Webhook 才能到 NAS（`NAS_URL` 必须是 Worker 能访问的地址，末尾带不带 `/` 都行）。公网地址是 https 的话，更简单：在个人中心把它填进「公网地址」，点「注册 Webhook」走直连模式，Worker 不用再部署。

5. 健康检查：

```bash
curl http://127.0.0.1:8089/healthz        # 不需要登录；DB 可用返回 200，否则 503
curl -H "X-Relay-Key: $RELAY_KEY" https://<worker 域名>/relay/ping   # 中继鉴权与连通性
```

数据只有一个文件：`data/filego.sqlite`（容器内是 `/data` 卷），站点配置（`settings` 表）也在里面，**拷走它等于连配置一起搬迁**。`data/backups/` 只是生成快照时的临时目录，随时可以删。

### 💾 数据库备份与恢复

个人中心 →「数据库备份」：

- **立即备份**：`VACUUM INTO` 出一致性快照（WAL 下并发读安全）→ gzip → 经中继上传成 Telegram 频道文档，记录写在 `backups` 表；备份里包含目录树、分片引用和全部站点配置。
- **自动备份**：打开开关并设间隔（默认 24 小时）与保留份数（默认 7）；NAS 进程内每 5 分钟检查一次，到点才真正备份，超出的旧备份连同频道消息一起删掉。
- **下载**：列表里点「下载」拿到 `.sqlite.gz`，可以自己再存一份到别处。
- **恢复**：点「恢复」→ 服务端把备份取回来解压成 `data/filego.sqlite.restore` → 提示重启。**重启进程**（`docker compose restart` 或 `npm start` 重启）时，`server.mjs` 会先校验文件头，再把旧库改名为 `.before-restore`、把恢复库换到位；坏文件会被忽略并保留原库。
- 恢复不会动 Telegram 里已有的分片消息：备份里的 `file_parts` 引用的还是那些消息，文件照常能下载。故障时可以用较旧的元数据救回目录结构。

> 手动恢复也可以：停服务 → 把备份解压成 `data/filego.sqlite` → 启动。运行中直接覆盖文件会被 WAL 和打开的句柄写坏，所以网页端只做“暂存 + 重启换入”。

### ☁️ 旧方案：Cloudflare Workers + D1

旧代码完整保留在 `d1-legacy` 分支：`wrangler.toml` 里填 D1 的 `database_id` 与 `CHAT_ID`，`npx wrangler secret put BOT_TOKEN`（可选 `WEBHOOK_SECRET`），然后 `npx wrangler deploy`。该分支首次请求会自动建表并迁移旧库；已有数据搬到 NAS 用下面「旧库迁移」的导出/导入流程。

> 注意：Dashboard 里加的“变量”每次部署都会被 `[vars]` 覆盖，密钥一律用 `wrangler secret put` 或 Dashboard 的 Secrets 区。

> 部署相关：页面脚本是运行时用 `Function.toString()` 拼出来的，构建配置会直接影响页面。
> `wrangler.toml` 里的 `keep_names = false` 与 `src/page/index.js` 里内置的 `__name` 兜底都别删——
> esbuild 的 keepNames 会往函数体注入 `__name(...)`，缺了兜底浏览器就报
> `Uncaught ReferenceError: __name is not defined`，整页白屏。`npm run check` 会用 keepNames
> 打包一次并校验这个引用，`npm test` 不覆盖它。

## 🔁 旧库迁移（从 Cloudflare D1 到 NAS SQLite）

旧的 D1 单体现在只存在于 `d1-legacy` 分支。换到 NAS 后按下面步骤搬一次数据：

```bash
# 1. 在 d1-legacy 分支导出整库 SQL 文本
git switch d1-legacy
npx wrangler d1 export <数据库名> --remote --output legacy.sql
git switch main

# 2. 停服务后导入；目标库必须不存在（默认 data/filego.sqlite）
docker compose stop file-go
node scripts/import-legacy.mjs legacy.sql      # 或 npm run import:legacy -- legacy.sql
docker compose start file-go
```

脚本直接执行 SQL 转储，再跑一遍 `initSchema` 补齐结构，最后打印目录/文件数量。几点注意：

- **导入前先停 NAS 服务**，脚本会拒绝覆盖已有数据库；导入失败会自动删掉新建的库和 `-wal`/`-shm`，可以重试。
- 只迁移**未删除**的数据；旧回收站（`is_deleted = 1`）保留在转储里但不导入，网页里看不到。
- 每个旧文件变成单分片节点：`chunk_size = size`、`chunk_count = 1`，并写入一条 `file_parts`（`message_id`、`sha256` 为 `NULL`）；旧文件 id 若符合 10–16 位字母数字则原样保留，旧链接继续可用。
- 迁移标记写在 `meta` 表（`legacy_migrated_v1`），重复执行不会再迁移一遍。
- **导入成功后删掉 `legacy.sql`**：它包含全部目录与文件元数据，和数据库本身同等敏感；导出遗留的 `*.empty` 也一并删除。`legacy.sql` / `legacy-*.sql` / `*.empty` 已加入 `.gitignore`，不要提交。
- 旧 Worker 的 `SESSION_SECRET` 已无用（登录在 NAS 上），确认迁移完成后可删：`npx wrangler secret delete SESSION_SECRET`。

## ⚠️ 注意事项

- **20 MB 硬限制只针对 Bot 入口**：网页上传走分片，不受此限；但 Bot 收到的文件受 `getFile` 20 MB 限制，超过会回复提示改用网页端。
- **直链下载不再截断**：NAS 上整段响应会把文件逐片从 Worker 拉通转发，`206` 只出现在 Range 请求或分片缺失时；视频拖动进度条仍然只取所需小段。
- **中继密钥两端必须一致**：Worker 未设 `RELAY_KEY` 时 `/relay/*` 一律 401（fail-closed），NAS 的 `RELAY_KEY` 不一致则上传/下载/删除全部失败；`wrangler secret` 读不回旧值，轮换时两边一起换，启动日志里的 `/relay/ping` 401 就是两边不一致的信号。
- **Worker 报 546 / 750 先看 `npx wrangler tail`**：`546` 多是 Worker 资源超限，`750` 多是 Webhook 转发失败；常见根因是 `NAS_URL` 没填、地址写错，或 NAS 暂时不可达导致 Telegram 反复重投。改完 `NAS_URL` 记得重新 `npx wrangler deploy`。
- **隧道上传受 Cloudflare 大小限制**：免费套餐单请求体上限约 100 MB。网页上传每片 16 MiB，WebDAV 由 NAS 自行切片、单次到 Worker 的请求最多 16 MiB，正常使用不会触发；如果绕过网页端和 WebDAV 手工发大请求，需要自己分片。
- **不做整文件哈希**：`crypto.subtle.digest` 不支持流式哈希，逐片校验已能发现传输错误。
- **`node:sqlite` 的实验警告已屏蔽**：`npm start` 与 Dockerfile 都带 `--disable-warning=ExperimentalWarning`，只影响这条提示，不影响数据库行为。
- **目录同名不支持替换**：目录冲突只提供「保留两者 / 跳过」。
- **回收站只恢复顶层项**：删除目录后整棵子树共享 `trash_id`，恢复目录会一起恢复；子项不能单独恢复。
- **孤儿分片清理不保证 100%**：`deleteMessage` 受 Bot 权限与消息时效限制，删不掉的消息仍会从待删队列移除，接受少量残留。
- **批量操作上限 8 项**：前端自动分批，避免单个请求长时间占用连接。
- **备份**：元数据都在 `data/filego.sqlite` 一个文件里（WAL 模式；运行中直接拷贝请连同 `-wal`/`-shm`，或停服务）。推荐用个人中心的「立即备份」——快照经中继存进 Telegram，顺手还能换机器。
