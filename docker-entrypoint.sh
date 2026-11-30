#!/bin/sh
set -e

# 确保数据目录可写（绑定挂载时可能是 root 所有）
if [ "$(id -u)" = "0" ]; then
  mkdir -p "$(dirname "$DB_PATH")"
  chown -R filego:filego "$(dirname "$DB_PATH")"
  # 降级到非 root 用户运行
  exec su-exec filego node --disable-warning=ExperimentalWarning server.mjs
fi

# 已经是非 root，直接运行
exec node --disable-warning=ExperimentalWarning server.mjs
