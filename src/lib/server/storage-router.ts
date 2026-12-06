import { env } from '$env/dynamic/private';
import { executeYugabyteSql } from '$lib/server/yugabyte';
import { telegramStorage, TelegramStorageError, type TelegramUploadReceipt } from '$lib/server/telegram';
import { inspectImage } from '$lib/media-validation';
import { RateLimitError } from '$lib/server/media';
import { classifyData } from '$lib/server/data-sieve';
import { devFakeTelegramEnabled, devTelegramTransport } from './dev-telegram';

// Real Telegram in every build; the in-memory fake only on a dev server that opts in (B-018).
const storageTransport = (): typeof fetch => (devFakeTelegramEnabled() ? devTelegramTransport : fetch);

export type StoragePoolKey =
  | 'MANGA_STORAGE'
  | 'STAFF_STORAGE'
  | 'PRODUCTION_STORAGE'
  | 'PARTNER_SCAN_STORAGE'
  | 'PROFILE_MEDIA'
  | 'SCAN_MEDIA'
  | 'OVERFLOW_STORAGE';

export interface StorageShardInfo {
  shardId: string;
  poolId: string;
  backend: string;
  botReference: string;
  channelId: string;
  displayName: string;
  writeStatus: string;
  isOverflow: boolean;
}

export interface MediaUploadOptions {
  bytes: Uint8Array;
  mime?: string;
  purpose?: string;
  userId: string;
  mediaId?: string;
  scanId?: string;
  chapterId?: string;
  workId?: string;
  accessClass?: 'PUBLIC' | 'AUTHENTICATED' | 'STAFF_ONLY' | 'SCAN_MEMBER' | 'ADMIN_ONLY' | 'STAGING';
}

export interface StoredMediaRecord {
  id: string;
  providerKey: string;
  shardId: string;
  poolKey: StoragePoolKey;
  botReference: string;
  mime: string;
  width: number;
  height: number;
  bytes: number;
  sha256: string;
  isOverflow: boolean;
}

/** Best-effort physical cleanup for a Telegram object with persisted metadata. */
export async function deleteTelegramObject(
  botReference: string,
  chatId: string | null | undefined,
  messageId: string | null | undefined
): Promise<boolean> {
  if (!chatId || !messageId) return false;
  const client = resolveBotClient(botReference, chatId);
  return client.client.deleteMessage(messageId, chatId);
}

/**
 * Maps a media purpose string to one of the 6 canonical storage pools.
 */
export function resolveStoragePoolForPurpose(purpose: string): StoragePoolKey {
  switch (purpose) {
    case 'staff_manual':
    case 'staff_chapter':
    case 'staff':
      return 'STAFF_STORAGE';
    case 'pipeline':
    case 'scan_pipeline':
    case 'production':
      return 'PRODUCTION_STORAGE';
    case 'scan_chapter':
      return 'PARTNER_SCAN_STORAGE';
    case 'avatar':
    case 'banner':
    case 'profile_banner':
    case 'comment_banner':
    case 'profile_media':
    case 'comment_media':
    case 'comment_attachment':
    case 'cosmetic':
      return 'PROFILE_MEDIA';
    case 'scan_logo':
    case 'scan_banner':
    case 'scan_media':
      return 'SCAN_MEDIA';
    case 'overflow':
      return 'OVERFLOW_STORAGE';
    case 'editorial':
    default:
      return 'MANGA_STORAGE';
  }
}

/**
 * Fair Scheduler concurrency tracking per partner scan.
 * Prevents any single scan from monopolizing workers or storage bandwidth.
 */
const scanInFlightMap = new Map<string, number>();
const MAX_SCAN_CONCURRENT = 4;

export async function acquireScanSlot(scanId: string): Promise<() => void> {
  const current = scanInFlightMap.get(scanId) || 0;
  if (current >= MAX_SCAN_CONCURRENT) {
    let waited = 0;
    while ((scanInFlightMap.get(scanId) || 0) >= MAX_SCAN_CONCURRENT && waited < 10_000) {
      await new Promise((r) => setTimeout(r, 150));
      waited += 150;
    }
  }
  scanInFlightMap.set(scanId, (scanInFlightMap.get(scanId) || 0) + 1);

  return () => {
    const c = scanInFlightMap.get(scanId) || 1;
    if (c <= 1) {
      scanInFlightMap.delete(scanId);
    } else {
      scanInFlightMap.set(scanId, c - 1);
    }
  };
}

export function normalizeBotReference(rawRef: string | null | undefined): string {
  if (!rawRef) return 'MANGA_STORAGE_01';
  const clean = rawRef.trim().toUpperCase().replace(/[^A-Z0-9]/g, '_');
  if (['MANGA_STORAGE_02', 'MANGA_STORAGE_2', 'MANGA_02', 'MANGA_2', 'STORAGE_02', 'STORAGE_2', 'BOT_02', 'BOT_2'].includes(clean)) {
    return 'MANGA_STORAGE_2';
  }
  if (['MANGA_STORAGE_01', 'MANGA_STORAGE_1', 'MANGA_01', 'MANGA_1', 'STORAGE_01', 'STORAGE_1', 'BOT_01', 'BOT_1', 'PRIMARY', 'LEGACY'].includes(clean)) {
    return 'MANGA_STORAGE_01';
  }
  if (['PRODUCTION_STORAGE', 'PRODUCTION', 'PIPELINE'].includes(clean)) return 'PRODUCTION_STORAGE';
  if (['STAFF_STORAGE', 'STAFF'].includes(clean)) return 'STAFF_STORAGE';
  if (['PARTNER_SCAN_STORAGE', 'PARTNER_STORAGE', 'PARTNER'].includes(clean)) return 'PARTNER_STORAGE';
  if (['PROFILE_MEDIA', 'PROFILE'].includes(clean)) return 'PROFILE_MEDIA';
  if (['SCAN_MEDIA', 'SCAN'].includes(clean)) return 'SCAN_MEDIA';
  if (['OVERFLOW_STORAGE', 'OVERFLOW'].includes(clean)) return 'OVERFLOW_STORAGE';
  return clean;
}

export const KNOWN_MANGA_SHARDS: Record<string, { name: string; botRef: string; shardId: string; channelId: string }> = {
  '0383b872': { name: 'Nox Mangá',                botRef: 'MANGA_STORAGE_01', shardId: '935e146d-de3f-4a8e-b393-692944c716fa', channelId: '-1004353931378' },
  'd22770c9': { name: 'Nox Manga Storage 001',    botRef: 'MANGA_STORAGE_01', shardId: '3a4be1a3-f5d2-40c9-9eab-697c2357b183', channelId: '-1003525800137' },
  'dbc29f11': { name: 'Nox Manga Storage 002',    botRef: 'MANGA_STORAGE_01', shardId: 'a3b6a10e-f53a-4873-9f19-d4cc8576de3a', channelId: '-1003686965009' },
  '064ee013': { name: 'Nox Manga Storage 003',    botRef: 'MANGA_STORAGE_01', shardId: '424e8be1-dc8a-4d97-a904-119c7ef1c9b5', channelId: '-1004400799763' },
  '053996b5': { name: 'Nox Manga Storage 004',    botRef: 'MANGA_STORAGE_01', shardId: 'b8fd37d7-3923-4e04-be37-610a1079aa43', channelId: '-1004382627509' },
  'e7d202e3': { name: 'Nox Manga Storage 005',    botRef: 'MANGA_STORAGE_2',  shardId: '80ead41f-7b58-492d-a028-ae0b2669cd93', channelId: '-1003889300195' },
  '03acc769': { name: 'Nox Manga Storage 006',    botRef: 'MANGA_STORAGE_2',  shardId: '98701fd5-d376-4310-b664-6aa13bf0cbb1', channelId: '-1004356622185' },
  '070a0e6a': { name: 'Nox Manga Storage 007',    botRef: 'MANGA_STORAGE_2',  shardId: '3535da22-cb50-4b7b-b12f-96c25460d0b6', channelId: '-1004413066858' },
  '0289a08a': { name: 'Nox Manga Storage 008',    botRef: 'MANGA_STORAGE_2',  shardId: '23518242-ad31-44e9-9997-add190b0a930', channelId: '-1004337541258' }
};

export function deduceMangaShardFromFileId(fileId: string) {
  try {
    const buf = Buffer.from(fileId.replace(/-/g, '+').replace(/_/g, '/'), 'base64');
    const hex = buf.toString('hex');
    for (const [chanHex, info] of Object.entries(KNOWN_MANGA_SHARDS)) {
      if (hex.includes(chanHex)) return info;
    }
  } catch {
    // Invalid opaque provider IDs simply cannot be attributed to a shard.
  }
  return null;
}

function getEnvToken(rawUpper: string): string | undefined {
  if (rawUpper === 'MANGA_STORAGE_01_LEGACY') {
    return (env as any).TELEGRAM_BOT_MANGA_STORAGE_01_LEGACY || (env as any).MANGA_STORAGE_01_LEGACY;
  }
  const norm = normalizeBotReference(rawUpper);
  if (norm === 'MANGA_STORAGE_2') {
    const t = (env as any).TELEGRAM_BOT_MANGA_STORAGE_2 || (env as any).TELEGRAM_BOT_MANGA_02;
    if (t) return t;
  }
  if (norm === 'MANGA_STORAGE_01') {
    const t = (env as any).TELEGRAM_BOT_MANGA_STORAGE_01 || (env as any).TELEGRAM_BOT_MANGA_01;
    if (t) return t;
  }
  if (norm === 'PRODUCTION_STORAGE') {
    const t = (env as any).TELEGRAM_BOT_PRODUCTION_STORAGE || (env as any).TELEGRAM_BOT_PRODUCTION;
    return t; // Strictly NO fallback to STAFF_STORAGE or default TELEGRAM_BOT_TOKEN (Fail-Closed)
  }
  const variations = [
    `TELEGRAM_BOT_${norm}`,
    `TELEGRAM_BOT_${rawUpper}`,
    `TELEGRAM_BOT_${norm.replace(/_STORAGE$/, '')}`,
    `TELEGRAM_BOT_${norm.replace(/_MEDIA$/, '')}`,
    `TELEGRAM_BOT_${norm.replace(/^STORAGE_/, '')}`,
    `TELEGRAM_BOT_${norm}_STORAGE`,
    `TELEGRAM_BOT_${norm}_MEDIA`
  ];
  for (const v of variations) {
    if ((env as any)[v]) return (env as any)[v];
  }
  return undefined;
}

function getEnvChat(rawUpper: string): string | undefined {
  const norm = normalizeBotReference(rawUpper);
  if (norm === 'MANGA_STORAGE_2') {
    const c = (env as any).TELEGRAM_CHAT_MANGA_STORAGE_2 || (env as any).TELEGRAM_CHAT_MANGA_02;
    if (c) return c;
  }
  if (norm === 'MANGA_STORAGE_01') {
    const c = (env as any).TELEGRAM_CHAT_MANGA_STORAGE_01 || (env as any).TELEGRAM_CHAT_MANGA_01;
    if (c) return c;
  }
  const variations = [
    `TELEGRAM_CHAT_${norm}`,
    `TELEGRAM_CHAT_${rawUpper}`,
    `TELEGRAM_CHAT_${norm.replace(/_STORAGE$/, '')}`,
    `TELEGRAM_CHAT_${norm.replace(/_MEDIA$/, '')}`,
    `TELEGRAM_CHANNEL_${norm}`
  ];
  for (const v of variations) {
    if ((env as any)[v]) return (env as any)[v];
  }
  return undefined;
}

export function hasConfiguredBotToken(botRef: string): boolean {
  const norm = normalizeBotReference(botRef);
  if (norm === 'PRODUCTION_STORAGE') {
    return Boolean(getEnvToken(norm));
  }
  return Boolean(getEnvToken(norm) || env.TELEGRAM_BOT_TOKEN);
}

/**
 * Resolves the Telegram client with token and chat ID for the designated bot reference.
 * Supports dedicated bot tokens per shard pool or gracefully falls back to primary credentials.
 */
export function resolveBotClient(botRef: string, targetChannel?: string) {
  const norm = normalizeBotReference(botRef);

  if (norm === 'PRODUCTION_STORAGE') {
    const token = getEnvToken(norm);
    if (!token) {
      throw new Error('FAIL_CLOSED: TELEGRAM_BOT_PRODUCTION_STORAGE is required for Telegram PRODUCTION_STORAGE pool. Fallback to STAFF_STORAGE is strictly forbidden.');
    }
    const specificChat = getEnvChat(norm);
    const chat = targetChannel || specificChat;
    if (!chat) {
      throw new Error('FAIL_CLOSED: Target channel for PRODUCTION_STORAGE is not configured.');
    }
    return {
      client: telegramStorage(token, chat, storageTransport()),
      token,
      chat,
      botRef: 'PRODUCTION_STORAGE'
    };
  }

  const token = getEnvToken(norm) || env.TELEGRAM_BOT_TOKEN;
  const specificChat = getEnvChat(norm);
  const chat = targetChannel || specificChat || env.TELEGRAM_CHAT_ID;

  if (!token || !chat) {
    throw new Error(`Armazenamento Telegram não configurado para o shard [${botRef}].`);
  }

  return {
    client: telegramStorage(token, chat, storageTransport()),
    token,
    chat,
    botRef: norm
  };
}

/**
 * Resolves download client with strict Bot Affinity.
 */
export function resolveBotDownloadClient(botRef: string) {
  const isLegacyOne = String(botRef || '').trim().toUpperCase() === 'MANGA_STORAGE_01_LEGACY';
  const norm = isLegacyOne ? 'MANGA_STORAGE_01_LEGACY' : normalizeBotReference(botRef);

  if (norm === 'MANGA_STORAGE_01_LEGACY') {
    const legacyToken = getEnvToken('MANGA_STORAGE_01_LEGACY');
    if (!legacyToken) {
      throw new Error('Credenciais de leitura Telegram não encontradas para [MANGA_STORAGE_01_LEGACY].');
    }
    const client = telegramStorage(legacyToken, '', storageTransport());
    return {
      ...client,
      botRef: 'MANGA_STORAGE_01_LEGACY'
    };
  }

  if (norm === 'PRODUCTION_STORAGE') {
    const token = getEnvToken(norm);
    if (!token) {
      throw new Error('FAIL_CLOSED: TELEGRAM_BOT_PRODUCTION_STORAGE is required for downloading from PRODUCTION_STORAGE. Fallback to STAFF_STORAGE is strictly forbidden.');
    }
    const client = telegramStorage(token, '', storageTransport());
    return {
      ...client,
      botRef: 'PRODUCTION_STORAGE'
    };
  }

  const token = getEnvToken(norm) || (norm === 'MANGA_STORAGE_2' ? undefined : env.TELEGRAM_BOT_TOKEN);

  if (!token) {
    throw new Error(`Credenciais de leitura Telegram não encontradas para [${botRef}].`);
  }

  const client = telegramStorage(token, '', storageTransport());
  return {
    ...client,
    botRef: norm
  };
}

async function selectFailoverShard(
  poolKey: StoragePoolKey,
  attemptedShardIds: string[],
  rateLimitedBotRefs: string[]
) {
  const res = await executeYugabyteSql<{
    shard_id: string;
    pool_id: string;
    backend: string;
    bot_reference: string;
    channel_id: string;
    display_name: string;
    write_status: string;
    is_overflow: boolean;
    owner_scan_id?: string | null;
  }>(
    `SELECT
       s.id AS shard_id,
       s.pool_id,
       s.backend,
       s.bot_reference,
       s.channel_id,
       s.display_name,
       s.write_status,
       (sp.key = 'OVERFLOW_STORAGE') AS is_overflow,
       s.owner_scan_id
     FROM public.storage_shards s
     JOIN public.storage_pools sp ON sp.id = s.pool_id
     WHERE (sp.key = $1 OR (sp.key = 'OVERFLOW_STORAGE' AND EXISTS (
             SELECT 1 FROM public.storage_pools p2 WHERE p2.key = $1 AND p2.overflow_allowed = true
           )))
       AND sp.enabled = true
       AND s.enabled = true
       AND (s.write_status IN ('HEALTHY', 'DEGRADED')
            OR (s.write_status = 'COOLDOWN' AND (s.cooldown_until IS NULL OR s.cooldown_until <= now())))
       AND NOT (s.id = ANY($2::uuid[]))
     ORDER BY
       (sp.key = 'OVERFLOW_STORAGE') ASC,
       (UPPER(COALESCE(s.bot_reference, '')) = ANY($3::text[])) ASC,
       s.active_uploads ASC,
       (s.recent_writes * 10 + s.recent_bytes / 1048576) ASC,
       s.last_selected_at ASC NULLS FIRST,
       random()
     LIMIT 1`,
    [poolKey, attemptedShardIds, rateLimitedBotRefs]
  );
  return res.rows?.[0] ?? null;
}

/**
 * Core upload engine of Project Nox Storage Supremo.
 * Routes media to the optimal shard across the 6 canonical pools with circuit breakers,
 * fair scheduling, intra-request 429 multi-shard failover, and zero artificial hourly limits.
 */
export async function uploadToStorageSupremo(options: MediaUploadOptions): Promise<StoredMediaRecord> {
  const {
    bytes,
    purpose = 'editorial',
    userId,
    mediaId = crypto.randomUUID(),
    scanId,
    chapterId,
    accessClass = 'PUBLIC'
  } = options;

  // 1. Inspect image and validate dimensions
  const info = inspectImage(bytes);

  // 2. Compute SHA-256 hash
  const hashBuffer = await crypto.subtle.digest('SHA-256', bytes as unknown as BufferSource);
  const hash = Array.from(new Uint8Array(hashBuffer), (b) => b.toString(16).padStart(2, '0')).join('');

  // 2.1 Enforce permanent data sieve (Category B routing for binary media)
  const sieveDecision = classifyData({
    type: 'image_binary',
    sizeBytes: bytes.byteLength,
    mimeType: info.mime,
    sha256: hash,
  });
  if (!sieveDecision.allowTelegramStorage) {
    throw new Error(`Media rejected by storage sieve: ${sieveDecision.reason}`);
  }

  // 3. Resolve canonical pool
  const poolKey = resolveStoragePoolForPurpose(purpose);

  // 4. If partner scan upload, enforce fair scheduler token
  let releaseScanSlot: (() => void) | null = null;
  if (scanId) {
    releaseScanSlot = await acquireScanSlot(scanId);
  }

  try {
    let effectivePoolKey: StoragePoolKey = poolKey;
    const attemptedShardIds: string[] = [];
    const rateLimitedBotRefs: string[] = [];
    const MAX_SHARD_FAILOVER_ATTEMPTS = 5;
    let lastRetryAfter = 15;
    let lastError: unknown = null;

    for (let attempt = 1; attempt <= MAX_SHARD_FAILOVER_ATTEMPTS; attempt++) {
      // 5. Select optimal shard (initial RPC call on attempt 1, distinct-bot failover on subsequent attempts)
      let shard: Awaited<ReturnType<typeof selectFailoverShard>> = null;
      if (attempt === 1) {
        const shardQueryRes = await executeYugabyteSql<NonNullable<typeof shard>>(
          `SELECT * FROM public.select_optimal_storage_shard($1, $2, $3);`,
          [effectivePoolKey, chapterId || null, scanId || null]
        );
        shard = shardQueryRes.rows?.[0] ?? null;

        // Production guard: SCAN_MEDIA shards may exist in DB without TELEGRAM_BOT_SCAN_MEDIA configured.
        if (shard && !hasConfiguredBotToken(shard.bot_reference || 'primary') && effectivePoolKey === 'SCAN_MEDIA') {
          const fallbackRes = await executeYugabyteSql<NonNullable<typeof shard>>(
            `SELECT * FROM public.select_optimal_storage_shard('PROFILE_MEDIA', $1, $2);`,
            [chapterId || null, scanId || null]
          );
          const fallbackShard = fallbackRes.rows?.[0];
          if (fallbackShard && hasConfiguredBotToken(fallbackShard.bot_reference || '')) {
            shard = fallbackShard;
            effectivePoolKey = 'PROFILE_MEDIA';
          }
        }
      } else {
        shard = await selectFailoverShard(effectivePoolKey, attemptedShardIds, rateLimitedBotRefs);
      }

      if (!shard) {
        if (attempt === 1) {
          throw new Error(`Falha ao selecionar shard de armazenamento para o pool [${poolKey}]: Nenhum shard disponível`);
        }
        break;
      }

      const shardId = shard.shard_id;
      const botRef = shard.bot_reference || 'primary';
      const channelId = shard.channel_id;
      const isOverflow = Boolean(shard.is_overflow);

      // 6. Reserve media record (zero artificial hourly limit, clean in-flight debounce)
      await executeYugabyteSql(
        `SELECT public.reserve_media($1, $2, 'telegram', $3, $4, $5, $6, $7, $8);`,
        [mediaId, userId, info.mime, info.width, info.height, bytes.byteLength, hash, purpose]
      );

      await executeYugabyteSql(
        `UPDATE public.media
         SET storage_pool_id = $1,
             storage_shard_id = $2,
             bot_reference = $3,
             access_class = $4,
             scan_id = $5,
             chapter_id = $6
         WHERE id = $7;`,
        [shard.pool_id, shardId, botRef, accessClass, scanId || null, chapterId || null, mediaId]
      );

      // 7. Track upload start in control plane
      await executeYugabyteSql(
        `SELECT public.record_shard_upload_start($1);`,
        [shardId]
      );

      // 8. Resolve Telegram bot client for this shard
      const botClient = resolveBotClient(botRef, channelId);

      // Sync database shard channel_id only if shard had no channel configured
      if (!channelId && botClient.chat && !shard.owner_scan_id) {
        await executeYugabyteSql(
          `UPDATE public.storage_shards SET channel_id = $1 WHERE id = $2;`,
          [botClient.chat, shardId]
        );
      }

      const startTime = Date.now();
      let receipt: TelegramUploadReceipt;

      try {
        receipt = await botClient.client.upload(
          bytes as unknown as Uint8Array<ArrayBuffer>,
          info.mime,
          mediaId
        );
      } catch (uploadErr) {
        const elapsedMs = Date.now() - startTime;
        const isTg = uploadErr instanceof TelegramStorageError;
        const statusCode = isTg ? uploadErr.status : undefined;
        const retryAfter = isTg ? uploadErr.retryAfter : undefined;

        // Report failure to circuit breaker (marks COOLDOWN if 429)
        await executeYugabyteSql(
          `SELECT public.record_shard_upload_result($1, false, $2, 0, $3, $4);`,
          [shardId, elapsedMs, statusCode || null, retryAfter || null]
        );

        // Cleanup reservation so next shard attempt can reserve same mediaId cleanly
        await executeYugabyteSql(
          `DELETE FROM public.media WHERE id = $1;`,
          [mediaId]
        );

        attemptedShardIds.push(shardId);
        lastError = uploadErr;

        const isFailoverWorthy =
          (isTg && statusCode === 429) ||
          (isTg && (statusCode == null || statusCode >= 500 || uploadErr.stage === 'network'));

        if (isTg && statusCode === 429) {
          rateLimitedBotRefs.push(normalizeBotReference(botRef));
          if (retryAfter && retryAfter > 0) {
            lastRetryAfter = retryAfter;
          }
        }

        if (isFailoverWorthy && attempt < MAX_SHARD_FAILOVER_ATTEMPTS) {
          continue;
        }

        if (isTg && statusCode === 429) {
          throw new RateLimitError(lastRetryAfter);
        }
        throw uploadErr;
      }

      const elapsedMs = Date.now() - startTime;

      // 9. Record success in circuit breaker & metrics
      await executeYugabyteSql(
        `SELECT public.record_shard_upload_result($1, true, $2, $3, null, null);`,
        [shardId, elapsedMs, bytes.byteLength]
      );

      // 10. Commit media record & location entry (p_message_id: receipt.messageId)
      try {
        await executeYugabyteSql(
          `SELECT public.commit_media_record($1, $2, $3, $4, $5);`,
          [mediaId, shardId, receipt.fileId, receipt.messageId || null, receipt.uniqueFileId || null]
        );
      } catch (commitErr) {
        try {
          await deleteTelegramObject(botRef, receipt.chatId || channelId, receipt.messageId);
        } catch (cleanupError) {
          console.warn('telegram_upload_compensation_failed', {
            mediaId,
            hasMessageMetadata: Boolean(receipt.messageId && (receipt.chatId || channelId)),
            error: String((cleanupError as Error)?.message || 'unknown').slice(0, 160)
          });
        }
        await executeYugabyteSql(`DELETE FROM public.media_locations WHERE media_id = $1;`, [mediaId]);
        await executeYugabyteSql(`DELETE FROM public.media_records WHERE id = $1;`, [mediaId]);
        await executeYugabyteSql(`DELETE FROM public.media WHERE id = $1;`, [mediaId]);
        throw new Error('Falha ao registrar o arquivo no catálogo de mídia.', { cause: commitErr });
      }

      return {
        id: mediaId,
        providerKey: receipt.fileId,
        shardId,
        poolKey: effectivePoolKey,
        botReference: botRef,
        mime: info.mime,
        width: info.width,
        height: info.height,
        bytes: bytes.byteLength,
        sha256: hash,
        isOverflow
      };
    }

    if (rateLimitedBotRefs.length > 0) {
      throw new RateLimitError(lastRetryAfter);
    }
    throw (lastError instanceof Error ? lastError : new Error('Falha ao enviar mídia para os shards disponíveis.'));
  } finally {
    if (releaseScanSlot) {
      releaseScanSlot();
    }
  }
}

export interface PipelineFileUploadOptions {
  bytes: Uint8Array;
  fileName: string;
  mime?: string;
  userId: string;
  scanId: string;
  productionChapterId: string;
  stageId: string;
}

export interface PipelineFileStoredRecord {
  telegramFileId: string;
  telegramMessageId: string | null;
  telegramChatId: string | null;
  telegramUniqueFileId: string | null;
  shardId: string;
  poolId: string;
  botReference: string;
  sha256: string;
  byteSize: number;
}

/**
 * Dedicated secure uploader for Scan Production Editorial Pipeline working files.
 * Enforces Telegram Bot API 20 MB download limit, scan concurrency fair sharing,
 * routes strictly to PRODUCTION_STORAGE pool, and tracks shard metrics.
 */
export async function uploadPipelineFileToStorage(
  options: PipelineFileUploadOptions,
  platformEnv?: any
): Promise<PipelineFileStoredRecord> {
  const { bytes, mime, scanId } = options;

  const MAX_SINGLE_UPLOAD_SIZE = 20_971_520; // 20 MB (Telegram Bot API getFile ceiling)
  const MAX_PIPELINE_SIZE = 524_288_000; // 500 MB ceiling
  if (bytes.byteLength > MAX_PIPELINE_SIZE) {
    throw new Error(
      `Arquivo excede o limite máximo de 500 MB permitido (${(bytes.byteLength / (1024 * 1024)).toFixed(1)} MB enviado).`
    );
  }

  const hashBuffer = await crypto.subtle.digest('SHA-256', bytes as unknown as BufferSource);
  const sha256 = Array.from(new Uint8Array(hashBuffer), (b) => b.toString(16).padStart(2, '0')).join('');

  const releaseScanSlot = await acquireScanSlot(scanId);
  try {
    // Pipeline metadata is authoritative in Yugabyte/YSQL. Selection is
    // deliberately bounded and deterministic; it does not depend on the
    // retired Supabase RPC control plane.
    const shardRows = await executeYugabyteSql<{
      shard_id: string;
      pool_id: string;
      bot_reference: string;
      channel_id: string;
    }>(`
      SELECT shard.id AS shard_id, shard.pool_id, shard.bot_reference, shard.channel_id
      FROM public.storage_pools pool
      JOIN public.storage_shards shard ON shard.pool_id = pool.id
      WHERE pool.key = $1
        AND pool.enabled = true
        AND shard.enabled = true
        AND shard.write_status IN ('HEALTHY', 'DEGRADED')
        AND (shard.cooldown_until IS NULL OR shard.cooldown_until <= now())
      ORDER BY shard.active_uploads ASC, shard.queue_depth ASC,
               shard.recent_failures ASC, shard.last_selected_at ASC NULLS FIRST, shard.id ASC
      LIMIT 1
    `, ['PRODUCTION_STORAGE'], platformEnv);

    const shard = shardRows.rows[0];
    if (!shard) {
      throw new Error('Falha ao selecionar shard de produção editorial: nenhum shard disponível');
    }
    const shardId = shard.shard_id;
    const botRef = shard.bot_reference || 'PRODUCTION_STORAGE';
    const channelId = shard.channel_id;

    await executeYugabyteSql(`
      UPDATE public.storage_shards
      SET active_uploads = active_uploads + 1,
          queue_depth = queue_depth + 1,
          last_selected_at = now(),
          updated_at = now()
      WHERE id = $1
    `, [shardId], platformEnv);
    const botClient = resolveBotClient(botRef, channelId);

    const fileId = crypto.randomUUID();
    const startTime = Date.now();
    let finalTelegramFileId: string;
    let finalMessageId: string | null = null;
    let finalChatId: string | null = channelId || null;
    let finalUniqueFileId: string | null = null;

    try {
      if (bytes.byteLength <= MAX_SINGLE_UPLOAD_SIZE) {
        const receipt = await botClient.client.upload(
          bytes as unknown as Uint8Array<ArrayBuffer>,
          mime || 'application/octet-stream',
          fileId
        );
        finalTelegramFileId = receipt.fileId;
        finalMessageId = receipt.messageId;
        finalChatId = receipt.chatId || channelId || null;
        finalUniqueFileId = receipt.uniqueFileId;
      } else {
        const CHUNK_SIZE = 15 * 1024 * 1024;
        const totalChunks = Math.ceil(bytes.byteLength / CHUNK_SIZE);
        const chunks: Array<{ chunkIndex: number; fileId: string; byteSize: number; messageId: string | null }> = [];

        for (let i = 0; i < totalChunks; i++) {
          const chunkBytes = bytes.subarray(i * CHUNK_SIZE, Math.min((i + 1) * CHUNK_SIZE, bytes.byteLength));
          const receipt = await botClient.client.upload(
            chunkBytes as unknown as Uint8Array<ArrayBuffer>,
            'application/octet-stream',
            `${fileId}.part${i}`
          );
          chunks.push({
            chunkIndex: i,
            fileId: receipt.fileId,
            byteSize: chunkBytes.byteLength,
            messageId: receipt.messageId
          });
          if (i === 0) {
            finalMessageId = receipt.messageId;
            finalChatId = receipt.chatId || channelId || null;
            finalUniqueFileId = receipt.uniqueFileId;
          }
        }
        finalTelegramFileId = JSON.stringify(chunks);
      }
    } catch (uploadErr) {
      const elapsedMs = Date.now() - startTime;
      const isTg = uploadErr instanceof TelegramStorageError;
      const statusCode = isTg ? uploadErr.status : undefined;
      const retryAfter = isTg ? uploadErr.retryAfter : undefined;

      await executeYugabyteSql(`
        UPDATE public.storage_shards
        SET active_uploads = GREATEST(active_uploads - 1, 0),
            queue_depth = GREATEST(queue_depth - 1, 0),
            recent_failures = recent_failures + 1,
            latency_ms = $2,
            last_failure_at = now(),
            cooldown_until = CASE WHEN $3::int = 429 AND $4::int > 0
              THEN now() + ($4::text || ' seconds')::interval ELSE cooldown_until END,
            updated_at = now()
        WHERE id = $1
      `, [shardId, elapsedMs, statusCode || 0, retryAfter || 0], platformEnv);

      if (isTg && statusCode === 429) {
        throw new RateLimitError(retryAfter && retryAfter > 0 ? retryAfter : 15);
      }
      throw uploadErr;
    }

    const elapsedMs = Date.now() - startTime;
    await executeYugabyteSql(`
      UPDATE public.storage_shards
      SET active_uploads = GREATEST(active_uploads - 1, 0),
          queue_depth = GREATEST(queue_depth - 1, 0),
          recent_successes = recent_successes + 1,
          recent_bytes = COALESCE(recent_bytes, 0) + $3::bigint,
          recent_writes = COALESCE(recent_writes, 0) + 1,
          latency_ms = $2,
          last_success_at = now(),
          last_write_at = now(),
          cooldown_until = NULL,
          updated_at = now()
        WHERE id = $1
      `, [shardId, elapsedMs, bytes.byteLength], platformEnv);

    return {
      telegramFileId: finalTelegramFileId,
      telegramMessageId: finalMessageId,
      telegramChatId: finalChatId,
      telegramUniqueFileId: finalUniqueFileId,
      shardId,
      poolId: shard.pool_id,
      botReference: botClient.botRef,
      sha256,
      byteSize: bytes.byteLength
    };
  } finally {
    releaseScanSlot();
  }
}
