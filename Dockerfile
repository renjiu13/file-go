# NAS 部署：无运行时依赖，直接拷 src 与入口
FROM node:22-alpine

# 安装 su-exec 用于降级权限（alpine 里替代 gosu），并创建非 root 用户
RUN apk add --no-cache su-exec && \
    addgroup -S filego && adduser -S filego -G filego

WORKDIR /app
COPY package.json server.mjs docker-entrypoint.sh ./
COPY src ./src
COPY scripts ./scripts

RUN chmod +x /app/docker-entrypoint.sh && \
    chown -R filego:filego /app

ENV HOST=0.0.0.0 PORT=8080 DB_PATH=/data/filego.sqlite
VOLUME /data
EXPOSE 8080

HEALTHCHECK --interval=30s --timeout=5s --start-period=15s --retries=3 \
  CMD node -e "fetch('http://127.0.0.1:8080/healthz').then(r=>process.exit(r.ok?0:1)).catch(()=>process.exit(1))"

ENTRYPOINT ["/app/docker-entrypoint.sh"]
