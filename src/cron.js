// Cron：消费待删除的 Telegram 消息，并清理过期的上传会话。
// 删除动作整批交给中继，NAS 的定时器只负责调度。

import { deleteMessages } from './relay-client.js';
import { dropPendingDeletes, expireUploads, listPendingDeletes } from './db/parts.js';
import { cleanThrottle } from './db/throttle.js';

export async function runCleanup(env, now = Date.now()) {
  const ids = await listPendingDeletes(env, 40);
  const deleted = await deleteMessages(env, ids);
  // Bot API 删除消息有时间和权限限制，删不掉的也出队，接受少量残留
  await dropPendingDeletes(env, ids);

  const expired = await expireUploads(env, now, 20);
  // 登录失败记录只留一天，省得表无限增长
  const throttles = await cleanThrottle(env, now);
  return { queued: ids.length, deleted, expired, throttles };
}
