import { json, error } from '@sveltejs/kit';
import { env } from '$env/dynamic/private';
import { executePostgresSql } from '$lib/server/postgres';
import { TelegramStorageError } from '$lib/server/telegram';
import { resolveBotClient, resolveStoragePoolForPurpose, KNOWN_MANGA_SHARDS } from '$lib/server/storage-router';
import { inspectImage } from '$lib/media-validation';
import type { RequestHandler } from './$types';

// In-memory sliding-window rate limiter (300 requests / 60 seconds per IP across 9 shards)
const rateLimitMap = new Map<string, number[]>();

function checkRateLimit(ip: string, limit = 300, windowMs = 60_000): boolean {
  const now = Date.now();
  const timestamps = (rateLimitMap.get(ip) || []).filter((t) => now - t < windowMs);
  if (timestamps.length >= limit) {
    rateLimitMap.set(ip, timestamps);
    return false;
  }
  timestamps.push(now);
  rateLimitMap.set(ip, timestamps);
  return true;
}

function safeTokenCompare(provided: string, expected: string): boolean {
  if (!provided || !expected) return false;
  const encoder = new TextEncoder();
  const a = encoder.encode(provided);
  const b = encoder.encode(expected);
  if (a.byteLength !== b.byteLength) return false;
  let diff = 0;
  for (let i = 0; i < a.byteLength; i++) {
    diff |= a[i] ^ b[i];
  }
  return diff === 0;
}

function authenticate(request: Request, getClientAddress: () => string, url: URL): void {
  // 1. Enforce HTTPS in production
  if (url.protocol !== 'https:' && url.hostname !== '127.0.0.1' && url.hostname !== 'localhost') {
    error(403, 'Apenas conexões seguras HTTPS são permitidas');
  }

  // 2. Rate limit defensive check
  const ip = request.headers.get('cf-connecting-ip') || getClientAddress() || '127.0.0.1';
  if (!checkRateLimit(ip)) {
    error(429, 'Limite de requisições excedido. Tente novamente em instantes.');
  }

  // 3. Constant-time token verification against dedicated NOX_STORAGE_BRIDGE_TOKEN
  const authHeader = request.headers.get('authorization') || '';
  if (!authHeader.startsWith('Bearer ')) {
    error(401, 'Acesso não autorizado');
  }

  const token = authHeader.slice(7).trim();
  const expectedToken = env.NOX_STORAGE_BRIDGE_TOKEN;

  if (!expectedToken || !safeTokenCompare(token, expectedToken)) {
    error(401, 'Acesso não autorizado');
  }
}

export const GET: RequestHandler = async ({ request, getClientAddress, url }) => {
  authenticate(request, getClientAddress, url);

  const targetShard = url.searchParams.get('bot') || url.searchParams.get('shard') || 'MANGA_STORAGE_01';
  let configured: boolean;
  try {
    const client = resolveBotClient(targetShard);
    configured = Boolean(client.token && client.chat);
  } catch {
    configured = Boolean(env.TELEGRAM_BOT_TOKEN && env.TELEGRAM_CHAT_ID);
  }

  return json({
    ok: configured,
    provider: 'telegram'
  });
};

export const POST: RequestHandler = async ({ request, getClientAddress, url, platform }: any) => {
  authenticate(request, getClientAddress, url);

  const id = url.searchParams.get('id') || crypto.randomUUID();
  if (!/^[0-9a-f-]{36}$/.test(id)) {
    error(400, 'Identificador de mídia inválido');
  }

  const explicitShard = url.searchParams.get('bot') || url.searchParams.get('shard');
  const chapterId = url.searchParams.get('chapter_id') || request.headers.get('x-chapter-id') || undefined;
  const scanId = url.searchParams.get('scan_id') || request.headers.get('x-scan-id') || undefined;
  const purpose = url.searchParams.get('purpose') || request.headers.get('x-media-purpose') || 'editorial';

  let arrayBuffer: ArrayBuffer;
  try {
    arrayBuffer = await request.arrayBuffer();
  } catch {
    error(400, 'Falha ao ler dados da imagem');
  }

  if (arrayBuffer.byteLength < 24 || arrayBuffer.byteLength > 19_000_000) {
    error(413, 'Cada página deve ter no máximo 19 MB e no mínimo 24 bytes');
  }

  const bytes = new Uint8Array(arrayBuffer);

  let info;
  try {
    info = inspectImage(bytes);
  } catch (e) {
    error(400, (e as Error).message);
  }

  let shardId: string | null = null;
  let botClient;
  let selectedShardDisplayName: string | undefined;

  const hasDb = Boolean(
    platform?.env?.HYPERDRIVE ||
    (typeof process !== 'undefined' && process.env?.DATABASE_URL)
  );

  if (explicitShard || !hasDb) {
    // Explicit shard requested or db unconfigured (e.g. diagnostic / unit tests)
    const target = explicitShard || 'MANGA_STORAGE_01';
    try {
      botClient = resolveBotClient(target);
    } catch (err1) {
      if (!explicitShard && target !== 'MANGA_STORAGE_01') {
        botClient = resolveBotClient('MANGA_STORAGE_01');
      } else {
        try {
          botClient = resolveBotClient('primary');
        } catch (err2) {
          console.warn('storage_resolve_failed', {
            target,
            err1: (err1 as Error).message,
            err2: (err2 as Error).message
          });
          error(503, 'Armazenamento temporariamente indisponível');
        }
      }
    }
  } else {
    // Dynamic routing through Storage Supremo control plane via YugabyteDB
    const poolKey = resolveStoragePoolForPurpose(purpose);
    let shardRows: any[] = [];
    try {
      const qRes = await executePostgresSql<{
        shard_id: string;
        pool_id: string;
        backend: string;
        bot_reference: string;
        channel_id: string;
        display_name: string;
        write_status: string;
        is_overflow: boolean;
      }>(
        `SELECT * FROM public.select_optimal_storage_shard($1, $2, $3);`,
        [poolKey, chapterId || null, scanId || null],
        platform?.env
      );
      shardRows = qRes.rows || [];
    } catch (err: any) {
      console.warn('storage_router_selection_postgres_failed', err?.message);
    }

    if (!shardRows.length) {
      // Fallback: pick a known healthy manga shard from control plane definition
      const fallbackShard = KNOWN_MANGA_SHARDS['0383b872'] || Object.values(KNOWN_MANGA_SHARDS)[0];
      if (fallbackShard) {
        shardId = fallbackShard.shardId;
        selectedShardDisplayName = fallbackShard.name;
        botClient = resolveBotClient(fallbackShard.botRef, fallbackShard.channelId);
      } else {
        try {
          botClient = resolveBotClient('MANGA_STORAGE_01');
        } catch {
          botClient = resolveBotClient('primary');
        }
      }
    } else {
      const selectedShard = shardRows[0];
      shardId = selectedShard.shard_id;
      selectedShardDisplayName = selectedShard.display_name;
      const targetBotRef = selectedShard.bot_reference || 'primary';
      const targetChannel = selectedShard.channel_id;

      botClient = resolveBotClient(targetBotRef, targetChannel);
    }
  }

  if (shardId) {
    await executePostgresSql(
      `SELECT public.record_shard_upload_start($1);`,
      [shardId],
      platform?.env
    ).catch(() => {});
  }

  const startTime = Date.now();

  try {
    const receipt = await botClient.client.upload(
      bytes,
      info.mime,
      id
    );

    const elapsedMs = Date.now() - startTime;

    if (shardId) {
      await executePostgresSql(
        `SELECT public.record_shard_upload_result($1, true, $2, $3, null, null);`,
        [shardId, elapsedMs, bytes.byteLength],
        platform?.env
      ).catch(() => {});
    }

    const resultPayload: Record<string, any> = {
      providerKey: receipt.fileId,
      telegramMessageId: receipt.messageId,
      telegramChatId: receipt.chatId || botClient.chat || null,
      telegramUniqueFileId: receipt.uniqueFileId,
      botReference: botClient.botRef,
      mime: info.mime,
      width: info.width,
      height: info.height,
      bytes: bytes.byteLength
    };

    if (shardId) {
      resultPayload.shardId = shardId;
      resultPayload.channelId = botClient.chat;
      resultPayload.displayName = selectedShardDisplayName;
    }

    return json(resultPayload);
  } catch (failure) {
    const elapsedMs = Date.now() - startTime;
    const isTg = failure instanceof TelegramStorageError;
    const statusCode = isTg ? failure.status : undefined;
    const retryAfter = isTg ? failure.retryAfter : undefined;

    console.warn('internal_storage_upload_failed', {
      shardId,
      stage: isTg ? failure.stage : 'upload',
      status: statusCode,
      retryAfter
    });

    if (shardId) {
      await executePostgresSql(
        `SELECT public.record_shard_upload_result($1, false, $2, 0, $3, $4);`,
        [shardId, elapsedMs, statusCode || null, retryAfter || null],
        platform?.env
      ).catch(() => {});
    }

    if (isTg && statusCode === 429) {
      const effectiveRetryAfter = retryAfter && retryAfter > 0 ? retryAfter : 15;
      return new Response(
        JSON.stringify({ error: 'Telegram rate limit (FloodWait)', retryAfter: effectiveRetryAfter }),
        {
          status: 429,
          headers: {
            'Content-Type': 'application/json',
            'Retry-After': String(effectiveRetryAfter)
          }
        }
      );
    }

    error(502, 'Não foi possível armazenar a imagem. Tente novamente.');
  }
};
