# NAS 部署：无运行时依赖，直接拷 src 与入口
FROM node:24-alpine
WORKDIR /app
COPY package.json server.mjs ./
COPY src ./src
COPY scripts ./scripts
ENV HOST=0.0.0.0 PORT=8080 DB_PATH=/data/filego.sqlite
VOLUME /data
EXPOSE 8080
CMD ["node", "server.mjs"]
