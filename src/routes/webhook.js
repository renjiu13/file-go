// Telegram Bot 入口：文件已在 Telegram 上，直接建节点，不下载也不重传。
// 单文件受 Bot API getFile 20MB 下载限制；相册媒体按 media_group_id 归组。

import { MAX_SIZE, guessMime, json, sanitizeName } from '../utils.js';
import { ensureDirPath, insertFileNode } from '../db/nodes.js';
import { findClash, uniqueName } from '../db/naming.js';
import { addPart } from '../db/parts.js';
import { sendText } from '../relay-client.js';
import { checkIdempotent } from '../db/idem.js';
import { NO_STORE, originOf } from './common.js';

function pickMedia(msg) {
  const direct = ['document', 'video', 'audio', 'voice', 'animation'];
  for (const key of direct) {
    const m = msg[key];
    if (m && m.file_id) {
      const fallback = `${key}-${m.file_unique_id || String(m.file_id).slice(-8)}`;
      return {
        fileId: m.file_id,
        name: m.file_name || fallback,
        mime: m.mime_type || '',
        size: Number(m.file_size) || 0,
        kind: key,
      };
    }
  }
  if (Array.isArray(msg.photo) && msg.photo.length) {
    const p = msg.photo[msg.photo.length - 1];
    return {
      fileId: p.file_id,
      name: `photo-${p.file_unique_id || String(p.file_id).slice(-8)}.jpg`,
      mime: 'image/jpeg',
      size: Number(p.file_size) || 0,
      kind: 'photo',
    };
  }
  return null;
}

const EXT_FALLBACK = {
  photo: '.jpg', video: '.mp4', animation: '.mp4', voice: '.ogg', audio: '.mp3', document: '',
};

function withExtension(name, kind) {
  if (/\.[A-Za-z0-9]{1,8}$/.test(name)) return name;
  return name + (EXT_FALLBACK[kind] || '');
}

function allowedSender(env, msg) {
  const configured = String(env.TELEGRAM_ALLOWED_USERS || '').trim();
  if (!configured) return true; // 配置决策：未设置白名单时允许所有用户
  const allowed = new Set(configured.split(/[\s,;]+/).filter(Boolean));
  const userId = msg && msg.from && msg.from.id != null ? String(msg.from.id) : '';
  return !!userId && allowed.has(userId);
}

function beijingDatePath(timestampMs) {
  const parts = new Intl.DateTimeFormat('en-CA', {
    timeZone: 'Asia/Shanghai', year: 'numeric', month: '2-digit', day: '2-digit',
  }).formatToParts(new Date(timestampMs));
  const values = Object.fromEntries(parts.map((p) => [p.type, p.value]));
  return `${values.year}-${values.month}-${values.day}`;
}

function safeGroupName(groupId) {
  // Telegram 的 media_group_id 是不透明标识；只取安全字符，并限制长度。
  const safe = String(groupId).replace(/[^A-Za-z0-9_-]/g, '_').slice(-32);
  return `相册-${safe || 'media'}`;
}

export async function handleWebhook(env, request) {
  const update = await request.json().catch(() => null);
  if (!update) return json({ ok: true }, 200, NO_STORE);

  const msg = update.message || update.channel_post || update.edited_message;
  if (!msg) {
    console.log('[webhook] 忽略：不含 message 的更新 update_id=' + update.update_id);
    return json({ ok: true, ignored: true }, 200, NO_STORE);
  }
  // 白名单在幂等写入之前检查，未授权更新不会占用幂等记录或产生任何副作用。
  if (!allowedSender(env, msg)) {
    console.log('[webhook] 忽略：发送者不在白名单 user=' + (msg.from && msg.from.id));
    return json({ ok: true, ignored: 'sender not allowed' }, 200, NO_STORE);
  }
  if (update.update_id !== undefined) {
    const fresh = await checkIdempotent(env, update.update_id);
    if (!fresh) {
      console.log('[webhook] 忽略：重复更新 update_id=' + update.update_id);
      return json({ ok: true, duplicate: true }, 200, NO_STORE);
    }
  }

  const media = pickMedia(msg);
  if (!media) {
    console.log('[webhook] 忽略：无媒体附件 update_id=' + update.update_id);
    return json({ ok: true, ignored: 'no media' }, 200, NO_STORE);
  }
  if (media.size > MAX_SIZE) {
    console.log('[webhook] 拒绝：超过 20MB ' + media.name + ' size=' + media.size);
    await sendText(
      env,
      `文件超过 20MB（Bot 入口 getFile 上限），无法直接入库：${media.name}\n` +
      '请打开网页端，在浏览器里分片上传大文件。',
      msg.chat && msg.chat.id,
    );
    return json({ ok: true, rejected: 'too large' }, 200, NO_STORE);
  }

  const name = sanitizeName(withExtension(media.name, media.kind));
  const forwardedAt = Number(msg.date) > 0 ? Number(msg.date) * 1000 : Date.now();
  const datePath = beijingDatePath(forwardedAt);
  const basePath = `收件/${datePath}`;
  const groupId = String(msg.media_group_id || '').trim();
  const targetPath = groupId ? `${basePath}/${safeGroupName(groupId)}` : basePath;
  const parentId = await ensureDirPath(env, targetPath);
  const finalName = (await findClash(env, parentId, name))
    ? await uniqueName(env, parentId, name)
    : name;

  const { id } = await insertFileNode(env, {
    parentId,
    name: finalName,
    size: media.size,
    mime: media.mime || guessMime(finalName),
    status: 'ready',
    chunkSize: Math.max(media.size, 1),
    chunkCount: 1,
    createdAt: forwardedAt,
  });
  await addPart(env, id, 0, media.fileId, null, media.size, null);

  const link = `${originOf(request)}/file/${id}`;
  const where = `/${targetPath}`;
  console.log('[webhook] 已入库 id=' + id + ' name=' + finalName + ' 位置=' + where + ' size=' + media.size);
  await sendText(env, `已入库：${finalName}\n转发时间：${new Date(forwardedAt).toISOString()}\n位置：${where}\n${link}`, msg.chat && msg.chat.id);
  return json({ ok: true, id, name: finalName, path: targetPath, forwardedAt, mediaGroupId: groupId || null, url: link }, 200, NO_STORE);
}
