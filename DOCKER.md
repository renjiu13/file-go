# File-Go! Docker 部署指南

本文档说明如何在 Docker 环境中部署和配置 File-Go! NAS 服务。

## 📋 前置条件

- Docker Engine ≥ 20.10 且已安装 Docker Compose（V2；`.env` 现在可选，需要 ≥ 2.24，旧版本先 `touch .env` 即可）
- 一个 Telegram Bot Token 和私有频道（用于存储分片）
- Cloudflare Worker 中继已部署（NAS 不直连 Telegram，所有 Bot 流量都经 Worker）
- 宿主机 Node ≥ 22.13 只在用可选脚本（`npm run setup`、`hash-password.mjs`）时才需要

---

## 一、整体架构

```
浏览器 ←→ NAS 容器 (8080) ←→ Worker 中继 ←→ Telegram Bot API
                ↕
          SQLite 数据文件 (/data/filego.sqlite)
```

NAS 容器持有文件元数据、用户登录会话、SQLite 数据库，**不持有任何 Telegram 凭据**。所有 Telegram 上传/下载/删消息请求都通过 `RELAY_URL` 转发给 Worker 中继。

---

## 二、首次安装（网页向导）

**推荐方式：什么都不用准备，直接启动，然后在浏览器里装。**

1. `docker compose up -d`（`.env` 可以不存在；Compose < 2.24 不支持可选的 `env_file`，先 `touch .env` 建个空文件）。
2. 浏览器打开 `http://<NAS IP>:8089`，会自动跳到 `/setup` 安装页。
3. 填写：
   - **Worker 中继地址**（`RELAY_URL`），点「测试连接」确认真的能 ping 通中继；
   - **中继密钥**（`RELAY_KEY`），必须和 Worker 上 `wrangler secret put RELAY_KEY` 的值完全一致，≥ 16 字符；
   - **管理员密码**（≥ 6 位），可选站点名与「公开只读」；
   - **可选**：Bot Token、频道 ID、公网地址——填了安装时直接注册 Webhook。
4. 点「完成安装」：配置写进数据库 `settings` 表，并直接登录首页。`/setup` 从此自动关闭，改动去右上角 **个人中心**（`/account`）。

安装状态记在数据库 `meta` 表（`installed=1`）。没装好之前，除了 `/setup` 和它的两个接口，其它 `/api/*` 与 `/webhook` 都返回 `403`，页面统一 302 到 `/setup`。

### 可选：继续用 `.env`

自动化部署（Ansible、GitOps）里不想点网页，也可以继续写 `.env`：**同时**提供 `RELAY_URL` 和 `RELAY_KEY` 时，首次启动会被视为已安装并写进数据库。注意数据库里的配置**优先于** `.env`——装好之后改 `.env` 不会生效，要么去个人中心改，要么清掉 `settings` 表对应行。

**文件加载顺序**：`docker-compose.yml` 通过 `env_file`（`required: false`）注入 → 容器内 `server.mjs` 还会 `process.loadEnvFile('.env')` 兜底（兼容直接 `docker run`）→ 启动时 `applySettings` 用数据库里的值覆盖环境变量。

**文件名不可改**（默认 `.env`）：compose 的 `env_file` 写死了这个名字；要改用 `ENV_FILE` 变量。`docker run` 不用 `--env-file` 也能启动，直接进安装页。

### 生成 `.env`（可选，需要宿主机有 Node ≥ 22.13）

```bash
npm run setup
```

交互式向导会询问 Worker 中继地址、`RELAY_KEY`（留空自动生成）、登录密码和可选的 WebDAV 账号，写出可直接被 `docker compose` 使用的 `.env`。生成的 `PASSWORD_HASH` 默认已带单引号，避免 compose 把 `$` 当变量。

手动方式：

```bash
cp .env.example .env
node scripts/hash-password.mjs "你的密码"
# 把输出粘贴到 .env 的 PASSWORD_HASH / SESSION_SECRET
```

---

## 三、配置项详解

配置分两类：**站点配置在数据库里**（网页改，跟着备份走），**进程级参数只能靠环境变量**（改了要重启）。

### 站点配置（`/setup` 与个人中心，存在 `settings` 表）

| 配置项 | 默认 | 说明 |
|---|---|---|
| `RELAY_URL` | 空（未安装） | Worker 中继地址，安装时必填 |
| `RELAY_KEY` | 空（未安装） | 与 Worker 的 `wrangler secret` 一致，安装时必填，≥16 字符 |
| `PASSWORD_HASH` | 空 | 安装时自动生成（PBKDF2-SHA256，10 万次迭代）；个人中心「修改密码」可改 |
| `SESSION_SECRET` | 空 | 安装时自动生成；改密码会换发会话，其它设备立即失效 |
| `SITE_NAME` | `File-Go!` | 页面标题与首页标题，≤ 40 字 |
| `PUBLIC_READ` | `0` | 设 `1` 恢复“读公开、只保护写” |
| `TELEGRAM_ALLOWED_USERS` | 空（允许所有人） | Bot 入库白名单，逗号/空格分隔 |
| `WEBDAV_USER` / `WEBDAV_PASS` | 空（不启用） | 需同时在 `.env` 或 `settings` 表里设置；网页暂时没有表单 |
| `BACKUP_AUTO` | `0` | 自动备份开关 |
| `BACKUP_KEEP` | `7` | 保留份数，多出的连同频道消息删除 |
| `BACKUP_INTERVAL_HOURS` | `24` | 自动备份最小间隔 |
| `SESSION_TTL_HOURS` | `168` | 会话有效期（小时） |

### 进程级参数（只能写 `.env`）

| 变量 | 默认 | 说明 |
|---|---|---|
| `HOST` | `127.0.0.1` | 容器内固定 `0.0.0.0`（compose 覆盖） |
| `PORT` | `8080` | 容器内固定 `8080` |
| `DB_PATH` | `data/filego.sqlite`（容器 `/data/filego.sqlite`） | SQLite 路径 |
| `TRUST_PROXY` | `0` | 放在 Nginx/Caddy/Tunnel 后面时设 `1`，信任 `X-Forwarded-*` 头 |
| `ENV_FILE` | `.env` | 配置文件换了名字/路径时指定 |

> ⚠️ 如果**手写** `PASSWORD_HASH` 进 `.env`：它含 `$`，必须用单引号包住，否则 Docker Compose 会把 `$100000`、`$salt` 当成变量替换，哈希被截断、登录永远失败。用安装页或 `npm run setup` 不需要操心这一点。

### Telegram 凭据放哪

| 凭据 | 推荐位置 | 说明 |
|---|---|---|
| `BOT_TOKEN` | NAS 个人中心（`settings` 表），或 Worker secrets（`wrangler secret put BOT_TOKEN`） | 个人中心填了就以它为准，NAS 随请求用 `X-Bot-Token` 头下发 |
| `CHAT_ID` | NAS 个人中心，或 `wrangler.toml` `[vars]` | 存储频道 ID，NAS 随请求用 `X-Chat-Id` 头下发 |
| `WEBHOOK_SECRET` | NAS 个人中心，或 Worker secrets（可选） | 直连模式下 Telegram 的 secret_token，可点按钮自动注册 |
| `NAS_URL` | `wrangler.toml` `[vars]` | **仅中继模式**需要：Worker 转发 Webhook 时用的 NAS 公网地址 |

**怎么选**：NAS 有 https 公网地址就填进个人中心「公网地址」→ 点「注册 Webhook」走直连，`NAS_URL` 不用配；没有 https 才用中继模式。凭据只放 Worker secret 也仍然可用，个人中心留空即可。

---

## 四、启动服务

### 快速启动（推荐）

```bash
# 1. 启动（默认直接拉取 GHCR 预构建镜像，无需本地构建；不需要 .env）
docker compose up -d

# 2. 查看日志
docker compose logs -f file-go

# 3. 浏览器访问（首次会自动跳到 /setup 安装页）
# http://127.0.0.1:8089/setup
```

安装页里填 Worker 中继地址、中继密钥、管理员密码即可，配置写进数据库，之后在「个人中心」维护。

compose 默认映射 `8089`（宿主机）→ `8080`（容器）。想改成其他端口，修改 `docker-compose.yml` 的 `ports` 行。

> 💡 **GHCR 镜像默认是私有的**。首次由 Actions 推送后，去 GitHub 仓库页面 → Packages → `file-go` → Package settings → Change visibility 改成 Public，才能免登录直接拉取；保持私有则需要在部署机执行一次 `docker login ghcr.io`（用户名 + GitHub PAT，需 `read:packages` 权限）。

### 本地构建启动

修改过源码、或想自己构建时：

```bash
docker compose up -d --build
```

或者编辑 `docker-compose.yml`：注释掉 `image:` 行、放开 `build: .` 行。

### 直接用 `docker run`

```bash
docker run -d \
  --name file-go \
  -p 8089:8080 \
  -v "$(pwd)/data:/data" \
  --env-file .env \
  --restart on-failure:5 \
  file-go:latest
```

### 离线导入（Releases 压缩包）

NAS 不能直连 GHCR（没配 `docker login`、网络受限）时，用 GitHub Releases 里现成的镜像压缩包，整个过程不联网。

1. 打开仓库 **Releases** 页面，按架构下载：

   | 文件 | 适用机器 |
   |---|---|
   | `file-go-latest-amd64.tar.gz` | x86_64：群晖 DS918+/DS923+、威联通 TS-x64、绝大多数迷你主机 |
   | `file-go-latest-arm64.tar.gz` | ARM64：树莓派、部分群晖/威联通 ARM 机型、Apple Silicon |

   打版本标签构建的 Release 文件名带版本号，例如 `file-go-1.2.3-amd64.tar.gz`。

2. 用 SMB / File Station 把压缩包传到 NAS，在命令行导入：

```bash
# 校验（可选，SHA256SUMS.txt 一起下载）
sha256sum -c SHA256SUMS.txt

# 导入：.tar.gz 会被 docker 自动解压，不需要先 gunzip
docker load -i file-go-latest-amd64.tar.gz
```

3. 导入后的镜像名就是 compose 里用的 `ghcr.io/renjiu13/file-go:latest`，直接启动：

```bash
docker compose up -d
```

> 导入的镜像与 GHCR 上同一 digest 完全一致；本地已有该 tag 时 compose 不会再去联网拉取。确认：`docker images | grep file-go`。
>
> 滚动 `latest` Release 每次推送 main 都会被覆盖更新；要固定版本就下载带版本号的 Release。

---

## 五、数据持久化

### SQLite 数据库

```yaml
volumes:
  - ./data:/data
```

数据库文件路径：`./data/filego.sqlite`（相对于 `docker-compose.yml`）。**站点配置（`settings` 表）和备份记录也在这个文件里**，所以它既是数据也是配置。

- **备份**：个人中心 →「数据库备份」→「立即备份」，快照压缩后存进 Telegram 频道；也可以直接复制 `data/` 目录（运行中拷贝请连同 `-wal`/`-shm`，或先停容器）
- **迁移**：把整个 `data/` 目录（或从 Telegram 下载的 `.sqlite.gz`）带到新机器，重启容器即可，配置不用重填
- **恢复**：个人中心 →「恢复」→ 服务端暂存 `<DB>.restore` 并提示重启 → `docker compose restart`，启动时自动校验换入，坏文件会被忽略并保留原库
- **升级**：`docker compose pull && docker compose up -d`，容器会重启并自动跑 `initSchema`（幂等，不会损坏已有数据）

### 日志

```yaml
logging:
  driver: "json-file"
  options:
    max-size: "10m"
    max-file: "3"
```

最多保留 3 个 × 10 MB 的日志文件。查看日志：

```bash
docker compose logs --tail=100 file-go
```

---

## 六、容器内部细节

### 非 root 运行

Dockerfile 创建了 `filego:filego` 用户，`docker-entrypoint.sh` 会在启动时把数据目录 `chown` 给该用户，然后用 `su-exec` 降级运行。容器内的进程不是 root 权限。

```dockerfile
RUN apk add --no-cache su-exec && \
    addgroup -S filego && adduser -S filego -G filego
```

### 健康检查

```yaml
healthcheck:
  test: ["CMD", "node", "-e", "fetch('http://127.0.0.1:8080/healthz').then(r=>process.exit(r.ok?0:1)).catch(()=>process.exit(1))"]
  interval: 30s
  timeout: 5s
  start_period: 15s
  retries: 3
```

容器启动 15 秒后开始检测，每 30 秒一次，连续 3 次失败标记为 unhealthy。

### 镜像体积

**为什么镜像会有这么大？**

应用本身只有 ~340 KB（`src/` + `server.mjs`），镜像体积几乎全部来自 `node:22-alpine` 基础镜像。它的构成：

| 内容 | 大小（约） | 能否删除 |
|---|---|---|
| Node.js 运行时（node 二进制 + 内置模块，含 `node:sqlite`） | ~55 MB | ❌ 运行必需 |
| Alpine Linux 基础系统 | ~8 MB | ❌ |
| npm | ~25 MB | ✅ **已删**（项目零 npm 运行时依赖） |
| corepack | ~7 MB | ✅ **已删** |
| yarn | ~10 MB | ✅ **已删**（含依赖约 40-60 MB） |
| 应用 + su-exec | <1 MB | — |

Dockerfile 里有一段 `RUN rm -rf ...`，把 node 官方镜像自带的 npm/corepack/yarn 全部删掉——容器直接跑 `node server.mjs`，完全不需要包管理器。删完后镜像从 **~180 MB 减到 ~120 MB**（未压缩），拉取（压缩传输）约 40 MB。

这是保持 Alpine + 官方 Node 22 前提下的体积下限；Node 运行时本身没有更小的官方变体，再往下只能换非官方裁剪版 Node（不建议，可能丢 `node:sqlite`）。

**另一个优化**：GitHub Actions 工作流构建多架构镜像（`linux/amd64` + `linux/arm64`），NAS 常见的 ARM 机器也能直接拉取。

**Releases 附件**：工作流还会把两个架构的镜像 `docker save | gzip` 后挂到 Releases，单个 `tar.gz` 约 40 MB，正好等于一次拉取的传输量，适合完全离线的 NAS 手动导入（见「四、启动服务 → 离线导入」）。

---

## 七、反向代理

### Cloudflare Tunnel

```bash
cloudflared tunnel --url http://127.0.0.1:8089
```

在 `.env` 里加上 `TRUST_PROXY=1`。

### Nginx 示例

```nginx
server {
    listen 443 ssl http2;
    server_name file.example.com;

    ssl_certificate     /path/to/cert.pem;
    ssl_certificate_key /path/to/key.pem;

    location / {
        proxy_pass http://127.0.0.1:8089;
        proxy_set_header Host $host;
        proxy_set_header X-Real-IP $remote_addr;
        proxy_set_header X-Forwarded-For $proxy_add_x_forwarded_for;
        proxy_set_header X-Forwarded-Proto $scheme;
    }
}
```

`.env` 设 `TRUST_PROXY=1`。

### Caddy 示例

```
file.example.com {
    reverse_proxy 127.0.0.1:8089
}
```

同样设 `TRUST_PROXY=1`。

---

## 八、完整部署流程（从零到上线）

```bash
# ① 克隆项目
git clone https://github.com/你的用户名/file-go.git
cd file-go

# ② 部署 Worker 中继（在另一个目录）
#    - 至少设置 RELAY_KEY（wrangler secret）；BOT_TOKEN/CHAT_ID 可留空
#    - npx wrangler deploy，记下 Worker 地址

# ③ 启动 NAS 容器（不需要 .env）
docker compose up -d

# ④ 浏览器打开安装页
#    http://<NAS>:8089/setup
#    填 Worker 地址 + 同一个 RELAY_KEY + 管理员密码，点「完成安装」

# ⑤ 验证
curl http://127.0.0.1:8089/healthz
# 应返回 ok

# ⑥ 接通 Bot：个人中心「Telegram 机器人」填 Token / 频道 ID，点「测试连接」
#    - 有 https 公网地址：填「公网地址」后点「注册 Webhook」（直连，无需改 Worker）
#    - 没有 https：回填 wrangler.toml 的 NAS_URL 后重新 deploy，走中继转发

# ⑦ 可选：个人中心开启自动备份
```

中继密钥在两端必须一致：Worker 侧用 `wrangler secret put RELAY_KEY`，NAS 侧在安装页填写（安装页的「测试连接」会立刻验证，不一致会直接提示）。

---

## 九、常见问题

### Q: 打开站点只看到安装页 / 接口一律 403

这是**没装完**的正常表现。容器启动不需要任何环境变量，打开 `http://<NAS>:8089` 会自动跳到 `/setup`；进去填 Worker 地址、中继密钥、管理员密码即可。装好之前 `/api/*` 与 `/webhook` 都返回 `403 {error:"尚未安装"}`。

如果安装页提交后还停在原地，看日志里的 `[安装]` 行，多半是 `RELAY_URL` 不是 http(s) 地址或密钥短于 16 位。

### Q: 安装页「测试连接」报密钥不一致 / 不是中继

- `HTTP 401/403`：`RELAY_KEY` 和 Worker 的 `wrangler secret put RELAY_KEY` 值不一样（大小写、首尾空格都算）。
- `HTTP 404`：地址写错，或 Worker 还是不带 `/api/settings` 的旧版本，重新 `wrangler deploy`。
- 网络错误：NAS 能不能访问公网、Cloudflare 域名是否拼错。

也可以在 Worker 目录核对：`npx wrangler secret list`。

### Q: 登录失败，提示"密码错误"

先确认用的是安装页/个人中心设置的那个密码（不是 `.env` 里的）。数据库配置优先于 `.env`，所以改 `.env` 的 `PASSWORD_HASH` 不会生效。

### Q: 如何重置登录密码

1. 能登录：个人中心 →「修改密码」，需要当前密码，改完其它设备会话立即失效。
2. 忘了密码：把 `meta` 表的 `installed` 清掉，重新进安装页设一遍（中继地址和密钥会重新填一次，文件数据不受影响）：

```bash
docker compose stop file-go
docker compose run --rm --entrypoint sh file-go -c \
  "node --input-type=module -e \"import {DatabaseSync} from 'node:sqlite';const db=new DatabaseSync('/data/filego.sqlite');db.prepare(\\\"DELETE FROM meta WHERE key='installed'\\\").run();\""
docker compose start file-go
# 再打开 http://<NAS>:8089/setup
```

### Q: 备份/恢复在哪

个人中心 →「数据库备份」。备份会压缩后存进 Telegram 频道；恢复是「先暂存，再 `docker compose restart` 换入」。细节见上面第三章表格与 README 的「数据库备份与恢复」。

### Q: 数据目录权限问题

`docker-entrypoint.sh` 会在启动时自动 `chown -R filego:filego` 数据目录。如果绑定挂载的宿主机目录有特殊权限，可以：

```bash
sudo chown -R 1000:1000 ./data
```

（`1000:1000` 是 Alpine 里 `filego` 用户的默认 UID/GID）

### Q: 如何更新镜像

```bash
docker compose pull        # 拉最新镜像
docker compose up -d       # 重新创建容器
docker compose logs -f     # 确认启动正常
```

如果有自定义修改需要重新构建：

```bash
docker compose up -d --build
```

### Q: WebDAV 没有响应

- 确认 `WEBDAV_USER` 和 `WEBDAV_PASS` **同时**设置（写在 `.env` 或数据库 `settings` 表都可以）
- 只设其中一项时服务会启动但 WebDAV 返回 503（启动日志会有警告）
- 测试：`curl -u filego:密码 http://127.0.0.1:8089/dav/ -X PROPFIND`

### Q: Bot 转发文件没有入库

- 检查 `wrangler.toml` 的 `NAS_URL` 是否填了 NAS 的公网地址
- 检查 Worker 的 `RELAY_KEY` secret 是否与安装页填的一致
- 检查 `TELEGRAM_ALLOWED_USERS` 是否限制了 user ID（留空=允许所有，或个人中心里改）
- Worker 日志：`npx wrangler tail`

---

## 十、文件清单

| 文件 | 用途 |
|---|---|
| `Dockerfile` | 构建镜像：node:22-alpine，非 root 运行 |
| `docker-entrypoint.sh` | 启动脚本：数据目录权限 + su-exec 降级 |
| `docker-compose.yml` | 一键启动：端口映射、数据卷、env_file（可选）、健康检查、日志限制 |
| `.dockerignore` | 构建排除：`.env`、`data/`、`node_modules/`、`.git/`、`test/` |
| `.env.example` | 可选的配置模板（进程级参数说明） |
| `.env` | 可选；不写也能启动，安装向导会把配置写进数据库 |
