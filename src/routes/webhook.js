// Telegram Bot 入口：文件留在用户与 Bot 的私聊里，只写元数据（不下载、不转发、不重传）。
// 仅 Bot 所有者可用；按 file_unique_id 去重；按消息发送日期归档到 /Telegram/YYYY-MM-DD/。

import { guessMime, json, sanitizeName } from '../utils.js';
import { ensureDirPath, findLiveByFileUniqueId, getNodePath, insertFileNode } from '../db/nodes.js';
import { findClash, uniqueName } from '../db/naming.js';
import { addPart } from '../db/parts.js';
import { sendText } from '../relay-client.js';
import { checkIdempotent } from '../db/idem.js';
import { NO_STORE } from './common.js';

const DEFAULT_MAX_SIZE = 20 * 1024 * 1024;

const KIND_EXT = {
  document: '',
  video: '.mp4',
  video_note: '.mp4',
  animation: '.mp4',
  voice: '.ogg',
  audio: '.mp3',
  photo: '.jpg',
};

const MIME_EXT = {
  'application/pdf': '.pdf',
  'application/zip': '.zip',
  'application/x-7z-compressed': '.7z',
  'application/vnd.rar': '.rar',
  'application/gzip': '.gz',
  'text/plain': '.txt',
  'application/json': '.json',
  'video/mp4': '.mp4',
  'video/quicktime': '.mov',
  'video/webm': '.webm',
  'audio/mpeg': '.mp3',
  'audio/mp4': '.m4a',
  'audio/ogg': '.ogg',
  'audio/wav': '.wav',
  'audio/x-wav': '.wav',
  'audio/flac': '.flac',
  'image/jpeg': '.jpg',
  'image/png': '.png',
  'image/gif': '.gif',
  'image/webp': '.webp',
};

const FALLBACK_MIME = {
  document: '',
  video: 'video/mp4',
  video_note: 'video/mp4',
  animation: 'video/mp4',
  voice: 'audio/ogg',
  audio: 'audio/mpeg',
  photo: 'image/jpeg',
};

function maxSize(env) {
  const n = Number(env.BOT_MAX_FILE_SIZE);
  return Number.isFinite(n) && n > 0 ? n : DEFAULT_MAX_SIZE;
}

function fmtMb(bytes) {
  return String(Math.round((bytes / (1024 * 1024)) * 10) / 10);
}

function fmtSize(bytes) {
  const n = Number(bytes) || 0;
  if (n < 1024) return n + ' B';
  if (n < 1024 * 1024) return (n / 1024).toFixed(1).replace(/\.0$/, '') + ' KB';
  if (n < 1024 * 1024 * 1024) return (n / (1024 * 1024)).toFixed(1).replace(/\.0$/, '') + ' MB';
  return (n / (1024 * 1024 * 1024)).toFixed(1).replace(/\.0$/, '') + ' GB';
}

function helpText(env) {
  return [
    '把文件发给我或转发给我，我会自动存入 File-Go!',
    '• 支持：文档/视频/音频/图片/语音/动图',
    `• 单个 ≤ ${fmtMb(maxSize(env))} MB（更大请用网页端分片上传）`,
    '• 按发送日期归档到 /Telegram/YYYY-MM-DD/',
    '• 文件名优先 caption，其次原文件名；重复自动跳过',
  ].join('\n');
}

// 消息发送时刻换算到 Asia/Shanghai：归档日期与自动文件名都用这个时刻。
function beijingStamp(timestampMs) {
  const parts = new Intl.DateTimeFormat('en-CA', {
    timeZone: 'Asia/Shanghai',
    year: 'numeric', month: '2-digit', day: '2-digit',
    hour: '2-digit', minute: '2-digit', second: '2-digit',
    hourCycle: 'h23',
  }).formatToParts(new Date(timestampMs));
  const v = Object.fromEntries(parts.map((p) => [p.type, p.value]));
  return { date: `${v.year}-${v.month}-${v.day}`, time: `${v.hour}${v.minute}${v.second}` };
}

function mediaOf(kind, m) {
  return {
    kind,
    fileId: m.file_id,
    uniqueId: m.file_unique_id || '',
    size: Number(m.file_size) || 0,
    mime: m.mime_type || FALLBACK_MIME[kind] || '',
    fileName: m.file_name || '',
  };
}

// 返回 { media } / { unsupported: true } / null（没有文件）
function pickMedia(msg) {
  // 具体的媒体键先判断：animation 消息可能同时带 document 字段。
  for (const kind of ['video_note', 'voice', 'animation', 'video', 'audio', 'document']) {
    const m = msg[kind];
    if (m && m.file_id) return { media: mediaOf(kind, m) };
  }
  if (Array.isArray(msg.photo) && msg.photo.length) {
    const largest = msg.photo[msg.photo.length - 1];
    if (largest && largest.file_id) return { media: mediaOf('photo', largest) };
  }
  if (msg.sticker && msg.sticker.file_id) return { unsupported: true };
  return null;
}

// caption 只有在“像文件名”时才当文件名：单行、不太长、不是完整句子。
function captionName(caption) {
  const text = String(caption || '').trim();
  if (!text || text.length > 100) return '';
  if (/[\r\n]/.test(text)) return '';
  if (/[。！？!?；;]$/.test(text)) return '';
  if (/\.[A-Za-z0-9]{1,8}$/.test(text)) return text;
  return /\s/.test(text) ? '' : text;
}

function forceExt(name, ext) {
  const m = /\.[A-Za-z0-9]{1,8}$/.exec(name);
  return m ? name.slice(0, m.index) + ext : name + ext;
}

function withExt(name, kind, mime) {
  if (kind === 'photo') return forceExt(name, '.jpg');
  if (kind === 'video_note') return forceExt(name, '.mp4');
  if (/\.[A-Za-z0-9]{1,8}$/.test(name)) return name;
  return name + (KIND_EXT[kind] || MIME_EXT[mime] || '');
}

function isOwner(env, msg) {
  const from = msg && msg.from;
  if (!from || from.is_bot) return false;
  const owner = String(env.BOT_OWNER_ID || '').trim();
  if (owner) return String(from.id) === owner;
  // 兼容旧部署：未设置所有者时退回 TELEGRAM_ALLOWED_USERS；两者都空则拒绝所有人。
  const legacy = String(env.TELEGRAM_ALLOWED_USERS || '').trim();
  if (!legacy) return false;
  return new Set(legacy.split(/[\s,;]+/).filter(Boolean)).has(String(from.id));
}

async function reply(env, chatId, text) {
  try {
    await sendText(env, text, chatId);
  } catch (err) {
    console.error('[webhook] 回复失败: ' + (err.message || err));
  }
}

export async function handleWebhook(env, request) {
  const update = await request.json().catch(() => null);
  if (!update) return json({ ok: true }, 200, NO_STORE);

  // 只处理私聊里的新消息；编辑消息、频道帖子不重复入库。
  const msg = update.message;
  if (!msg || !msg.chat || msg.chat.type !== 'private') {
    return json({ ok: true, ignored: true }, 200, NO_STORE);
  }
  const chatId = msg.chat.id;

  if (!isOwner(env, msg)) {
    console.log('[webhook] 未授权 user=' + (msg.from && msg.from.id));
    await reply(env, chatId, '未授权');
    return json({ ok: true, ignored: 'sender not allowed' }, 200, NO_STORE);
  }

  if (update.update_id !== undefined) {
    const fresh = await checkIdempotent(env, update.update_id);
    if (!fresh) return json({ ok: true, duplicate: true }, 200, NO_STORE);
  }

  const picked = pickMedia(msg);
  if (!picked) {
    await reply(env, chatId, helpText(env));
    return json({ ok: true, help: true }, 200, NO_STORE);
  }
  if (picked.unsupported) {
    await reply(env, chatId, '不支持该类型');
    return json({ ok: true, ignored: 'unsupported' }, 200, NO_STORE);
  }

  const media = picked.media;
  if (media.size > maxSize(env)) {
    console.log('[webhook] 拒绝：超过上限 ' + media.kind + ' size=' + media.size);
    const web = String(env.PUBLIC_URL || '').replace(/\/+$/, '');
    await reply(
      env,
      chatId,
      `❌ 文件超过 ${fmtMb(maxSize(env))} MB 上限，未入库\n` +
      (web ? `请打开网页端用分片上传大文件：${web}` : '请打开 File-Go 网页端，用分片上传大文件。'),
    );
    return json({ ok: true, rejected: 'too large' }, 200, NO_STORE);
  }

  try {
    if (media.uniqueId) {
      const existing = await findLiveByFileUniqueId(env, media.uniqueId);
      if (existing) {
        const path = '/' + (await getNodePath(env, existing));
        await reply(env, chatId, `已存在：${path}`);
        return json({ ok: true, duplicate: 'file', id: existing.id, path }, 200, NO_STORE);
      }
    }

    const sentAt = Number(msg.date) > 0 ? Number(msg.date) * 1000 : Date.now();
    const stamp = beijingStamp(sentAt);
    const dirPath = `Telegram/${stamp.date}`;
    const parentId = await ensureDirPath(env, dirPath, 'bot');

    const fromCaption = captionName(msg.caption);
    const raw = fromCaption || media.fileName || `${media.kind}_${stamp.time}`;
    const baseName = sanitizeName(withExt(raw, media.kind, media.mime));
    const finalName = (await findClash(env, parentId, baseName))
      ? await uniqueName(env, parentId, baseName)
      : baseName;

    const { id } = await insertFileNode(env, {
      parentId,
      name: finalName,
      size: media.size,
      mime: media.mime || guessMime(finalName),
      status: 'ready',
      chunkSize: Math.max(media.size, 1),
      chunkCount: 1,
      createdAt: sentAt,
      source: 'bot',
      fileUniqueId: media.uniqueId || null,
    });
    await addPart(env, id, 0, media.fileId, msg.message_id ?? null, media.size, null, chatId);

    const path = `/${dirPath}/${finalName}`;
    console.log('[webhook] 已入库 id=' + id + ' path=' + path + ' size=' + media.size);
    await reply(env, chatId, `✅ 已入库\n📁 路径：${path}\n📦 ${fmtSize(media.size)}\n🆔 ${id}`);
    return json({ ok: true, id, name: finalName, path, size: media.size }, 200, NO_STORE);
  } catch (err) {
    console.error('[webhook] 入库失败：', err);
    await reply(env, chatId, '❌ 入库失败，请稍后重试');
    return json({ ok: false, error: 'internal' }, 200, NO_STORE);
  }
}
