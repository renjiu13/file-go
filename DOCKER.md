# File-Go! Docker 部署指南

本文档说明如何在 Docker 环境中部署和配置 File-Go! NAS 服务。

## 📋 前置条件

- Docker Engine ≥ 20.10 且已安装 Docker Compose（V2）
- 一个 Telegram Bot Token 和私有频道（用于存储分片）
- Cloudflare Worker 中继已部署（NAS 不直连 Telegram，所有 Bot 流量都经 Worker）
- 宿主机的 Node 版本 ≥ 22.13 才能运行 `setup` 脚本和 `hash-password.mjs`

---

## 一、整体架构

```
浏览器 ←→ NAS 容器 (8080) ←→ Worker 中继 ←→ Telegram Bot API
                ↕
          SQLite 数据文件 (/data/filego.sqlite)
```

NAS 容器持有文件元数据、用户登录会话、SQLite 数据库，**不持有任何 Telegram 凭据**。所有 Telegram 上传/下载/删消息请求都通过 `RELAY_URL` 转发给 Worker 中继。

---

## 二、配置文件存放位置与文件名

### 1. `.env` 文件（NAS 侧唯一配置）

**文件名**：必须叫 `.env`，放在 `docker-compose.yml` 同一目录下（即项目根目录）。

**加载机制**：
- `docker-compose.yml` 通过 `env_file: - .env` 把文件内容注入容器的环境变量
- 容器内的 `server.mjs` 还会通过 `process.loadEnvFile('.env')` 二次确认加载（兼容直接 `docker run`）
- 如果 `.env` 不存在，服务会用当前进程已有的环境变量启动，但很可能缺少必填项

**文件名不可改**：compose 的 `env_file` 和 Dockerfile 默认的 `.env` 加载都写死了这个名称。如果要用其他名字，必须同时修改 compose 和入口脚本。

### 2. 生成 `.env`

**推荐方式**（需要宿主机有 Node ≥ 22.13）：

```bash
npm run setup
```

交互式向导会依次询问：
- Worker 中继地址（`RELAY_URL`）
- 中继密钥（`RELAY_KEY`，留空自动生成）
- 登录密码（自动生成 `PASSWORD_HASH` + `SESSION_SECRET`）
- WebDAV 用户名/密码（可选）

生成的 `.env` 可直接被 `docker compose` 使用。

**手动方式**：

```bash
cp .env.example .env
# 编辑 .env，然后：
node scripts/hash-password.mjs "你的密码"
# 把输出粘贴到 .env 的 PASSWORD_HASH / SESSION_SECRET
```

---

## 三、环境变量详解

所有变量在 `.env` 中以 `KEY=VALUE` 形式存放。**不需要**在 `docker-compose.yml` 里重复声明 `environment:` 块——`env_file` 会全部注入。

### 必填项

| 变量 | 说明 | 示例 |
|---|---|---|
| `RELAY_URL` | Worker 中继的 HTTPS 地址 | `https://my-relay.workers.dev` |
| `RELAY_KEY` | 与 Worker 上 `wrangler secret put RELAY_KEY` 设置的值完全一致 | 64 位 hex 字符串 |

### 登录（两项同时填才启用，同时留空则完全开放）

| 变量 | 说明 | 示例 |
|---|---|---|
| `PASSWORD_HASH` | PBKDF2-SHA256 哈希。**含 `$` 字符，在 compose 里必须用单引号包住**，否则 Docker 会把 `$` 后内容当成变量替换导致格式损坏 | `'pbkdf2-sha256$100000$aWx...bXk='` |
| `SESSION_SECRET` | 会话签名密钥，至少 16 字符随机字符串 | `'a1b2c3d4e5f6g7h8...'` |

> ⚠️ **关键**：`PASSWORD_HASH` 里含有 `$` 符号。Docker Compose 解析 `.env` 时会把 `${VAR}` 和 `$VAR` 当成插值变量。不包单引号的结果是哈希被截断，登录永远失败。
>
> ```env
> # ❌ 错误——Docker 会尝试替换 $100000、$salt、$hash
> PASSWORD_HASH=pbkdf2-sha256$100000$abc$def
>
> # ✅ 正确——单引号阻止 Docker 解析内部变量
> PASSWORD_HASH='pbkdf2-sha256$100000$abc$def'
> ```

### 可选项

| 变量 | 默认 | 说明 |
|---|---|---|
| `PUBLIC_READ` | 关（启用登录后页面/列表需认证） | 设 `1` 恢复"读公开、只保护写" |
| `WEBDAV_USER` | 空（不启用） | WebDAV 用户名；必须和 `WEBDAV_PASS` 同时设置 |
| `WEBDAV_PASS` | 空（不启用） | WebDAV 密码 |
| `TELEGRAM_ALLOWED_USERS` | 空（允许所有用户） | Bot 入库白名单，逗号/空格分隔的 Telegram user ID |
| `HOST` | `127.0.0.1` | 容器内监听地址。容器内固定 `0.0.0.0`，此变量在 compose 里被覆盖 |
| `PORT` | `8080` | 容器内监听端口。容器内固定 `8080` |
| `DB_PATH` | `/data/filego.sqlite` | SQLite 数据库路径，容器内默认 |
| `TRUST_PROXY` | `0` | 放在 Nginx/Caddy/Tunnel 后面时设 `1`，信任 `X-Forwarded-*` 头 |
| `ENV_FILE` | `.env` | 如果 `.env` 名字或路径变了，通过此变量指定 |

### 不存放在 `.env` 的凭据

| 凭据 | 存放位置 | 说明 |
|---|---|---|
| `BOT_TOKEN` | Cloudflare Worker secrets（`wrangler secret put BOT_TOKEN`） | NAS 容器里**绝对不能出现** |
| `CHAT_ID` | `wrangler.toml` `[vars]` | 存储频道的 Chat ID，仅 Worker 需要 |
| `WEBHOOK_SECRET` | Cloudflare Worker secrets（可选） | Telegram setWebhook 的 secret_token |
| `NAS_URL` | `wrangler.toml` `[vars]` | Worker 转发 Webhook 时用的 NAS 公网地址 |

**记忆口诀**：`.env` 里只有 NAS 自己的配置和中继地址；Telegram 凭据只存在 Worker 侧。

---

## 四、启动服务

### 快速启动（推荐）

```bash
# 1. 确认 .env 已填好 RELAY_URL 和 RELAY_KEY
# 2. 启动（默认直接拉取 GHCR 预构建镜像，无需本地构建）
docker compose up -d

# 3. 查看日志
docker compose logs -f file-go

# 4. 浏览器访问
# http://127.0.0.1:8089
```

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

数据库文件路径：`./data/filego.sqlite`（相对于 `docker-compose.yml`）。

- **备份**：直接复制 `data/` 目录即可
- **迁移**：把整个 `data/` 目录移到新机器，重新启动容器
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
#    - 设置 BOT_TOKEN, CHAT_ID, RELAY_KEY（wrangler secret）
#    - npx wrangler deploy，记下 Worker 地址

# ③ 生成 NAS 配置
npm run setup
#    输入 Worker 地址，留空 RELAY_KEY 自动生成，设登录密码
#    脚本生成 .env

# ④ 同步中继密钥
#    打开 .env 复制 RELAY_KEY
#    在 Worker 项目执行 npx wrangler secret put RELAY_KEY

# ⑤ 启动 NAS 容器（默认拉取 GHCR 预构建镜像）
docker compose up -d

# ⑥ 验证
curl http://127.0.0.1:8089/healthz
# 应返回 ok

# ⑦ 回填 Worker 的 NAS_URL
#    编辑 wrangler.toml: NAS_URL = "https://file.example.com"
#    npx wrangler deploy
#    Bot 文件入库从此生效
```

---

## 九、常见问题

### Q: 容器启动失败，日志显示"缺少环境变量"

`.env` 文件不存在或内容有误。确认：
- 文件名是 `.env`（不是 `env`、不是 `.env.txt`）
- 在 `docker-compose.yml` 同一目录
- 至少包含 `RELAY_URL` 和 `RELAY_KEY`

```bash
ls -la .env
cat .env
docker compose logs file-go | grep -i "环境变量"
```

### Q: 登录失败，提示"密码错误"

`PASSWORD_HASH` 被 Docker Compose 截断了。检查 `.env` 里是否用**单引号**包住了哈希值：

```bash
# 查看实际注入的值（容器内）
docker compose exec file-go printenv PASSWORD_HASH
# 应显示完整的 pbkdf2-sha256$100000$...$...
```

### Q: 如何重置登录密码

1. 在宿主机运行 `node scripts/hash-password.mjs "新密码"`
2. 把新哈希和密钥写入 `.env`（记得用单引号）
3. 重启容器：`docker compose restart`

> 所有已有会话立即失效（签名密钥基于 `PASSWORD_HASH` 派生）。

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

- 确认 `.env` 里 `WEBDAV_USER` 和 `WEBDAV_PASS` **同时**设置
- 只设其中一项时服务会启动但 WebDAV 返回 503（启动日志会有警告）
- 测试：`curl -u filego:密码 http://127.0.0.1:8089/dav/ -X PROPFIND`

### Q: Bot 转发文件没有入库

- 检查 `wrangler.toml` 的 `NAS_URL` 是否填了 NAS 的公网地址
- 检查 Worker 的 `RELAY_KEY` secret 是否与 `.env` 一致
- 检查 `TELEGRAM_ALLOWED_USERS` 是否限制了 user ID（留空=允许所有）
- Worker 日志：`npx wrangler tail`

---

## 十、文件清单

| 文件 | 用途 |
|---|---|
| `Dockerfile` | 构建镜像：node:22-alpine，非 root 运行 |
| `docker-entrypoint.sh` | 启动脚本：数据目录权限 + su-exec 降级 |
| `docker-compose.yml` | 一键启动：端口映射、数据卷、env_file、健康检查、日志限制 |
| `.dockerignore` | 构建排除：`.env`、`data/`、`node_modules/`、`.git/`、`test/` |
| `.env.example` | 配置模板（所有变量说明） |
| `.env` | 实际配置（由 setup 脚本生成或手动填写） |
