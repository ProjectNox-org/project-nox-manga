import { json, error } from '@sveltejs/kit';
import type { RequestHandler } from './$types';
import { env } from '$env/dynamic/private';
import { executeYugabyteSql } from '$lib/server/yugabyte';
import { createScanNotification } from '$lib/server/scan-notifications';
import { findEligibleUsersForWorkflowStage } from '$lib/server/scan-pipeline-notifications';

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

function verifyAuthorization(request: Request, locals: App.Locals, platformEnv?: any): void {
  if (locals.user && ['ADMIN', 'STAFF_SITE', 'EDITOR'].includes(locals.role || '')) {
    return;
  }
  const expectedToken = platformEnv?.NOX_STORAGE_BRIDGE_TOKEN || env.NOX_STORAGE_BRIDGE_TOKEN;
  const authHeader = request.headers.get('authorization') || '';
  if (expectedToken && authHeader.startsWith('Bearer ')) {
    const token = authHeader.slice(7).trim();
    if (safeTokenCompare(token, expectedToken)) {
      return;
    }
  }
  // Also allow loopback systemd timer calls on localhost if explicitly tagged and no external origin
  const url = new URL(request.url);
  if (['127.0.0.1', 'localhost', '::1'].includes(url.hostname) && !request.headers.get('cf-connecting-ip') && !request.headers.get('x-forwarded-for')) {
    return;
  }
  error(401, 'Unauthorized');
}

async function runAutoDrop(
  scanId: string | null,
  onlyTestChapters: boolean,
  platform?: any,
  allowTestEmail = false
) {
  const res = await executeYugabyteSql<{ result: any }>(
    `SELECT public.process_expired_scan_stages_ysql($1::uuid, $2::boolean) AS result`,
    [scanId, onlyTestChapters],
    platform?.env
  );
  const payload = res.rows[0]?.result || { success: true, devolved_count: 0, devolved_stage_ids: [], events: [] };
  const events: Array<{
    stage_id: string;
    scan_id: string;
    production_chapter_id: string;
    workflow_stage_id: string;
    stage_slug: string;
    stage_name: string;
    chapter_number: number;
    work_title: string;
    previous_assignee: string;
    due_at: string;
    availability_version: number;
  }> = Array.isArray(payload.events) ? payload.events : [];

  const scanSlugCache = new Map<string, string | null>();
  const shouldSkipEmail = onlyTestChapters && !allowTestEmail;
  let notificationsDispatched = 0;
  for (const ev of events) {
    if (!scanSlugCache.has(ev.scan_id)) {
      const slugRes = await executeYugabyteSql<{ slug: string | null }>(
        'SELECT slug FROM public.scans WHERE id = $1 LIMIT 1',
        [ev.scan_id],
        platform?.env
      ).catch(() => ({ rows: [] as Array<{ slug: string | null }> }));
      scanSlugCache.set(ev.scan_id, slugRes.rows[0]?.slug || null);
    }
    const scanSlug = scanSlugCache.get(ev.scan_id);
    const deepLink = scanSlug
      ? `/scan/${scanSlug}?tab=pipeline&stage=${ev.stage_slug}`
      : `/scan?id=${ev.scan_id}&tab=pipeline&stage=${ev.stage_slug}`;
    const dueTag = String(ev.due_at || '').slice(0, 13);

    if (ev.previous_assignee) {
      const r = await createScanNotification({
        recipientUserId: ev.previous_assignee,
        type: 'STAGE_DEVOLVED',
        title: `Prazo expirado: ${ev.work_title} Cap. #${ev.chapter_number}`,
        body: `O prazo da etapa "${ev.stage_name}" expirou e a tarefa voltou para a fila disponível da Scan.`,
        deepLink,
        scanId: ev.scan_id,
        context: `${ev.work_title} • Cap. #${ev.chapter_number}`,
        priority: 'URGENT',
        dedupeKey: `autodrop_prev:${ev.stage_id}:${ev.previous_assignee}:v${ev.availability_version}:${dueTag}`,
        eventCategory: 'PIPELINE',
        skipEmail: shouldSkipEmail,
        platform
      }).catch(() => ({ notificationId: null }));
      if (r.notificationId) notificationsDispatched++;
    }

    // Notify eligible members (unified role/alias matching) who can pick up the re-opened stage
    const eligibleIds = await findEligibleUsersForWorkflowStage(
      ev.scan_id,
      ev.workflow_stage_id,
      ev.stage_slug,
      platform?.env
    ).catch(() => []);

    for (const eligibleUserId of eligibleIds) {
      if (eligibleUserId === ev.previous_assignee) continue;
      const r = await createScanNotification({
        recipientUserId: eligibleUserId,
        type: 'STAGE_READY',
        title: `Etapa liberada na fila: ${ev.stage_name}`,
        body: `${ev.work_title} Cap. #${ev.chapter_number} voltou à fila após expiração de prazo.`,
        deepLink,
        scanId: ev.scan_id,
        context: `${ev.work_title} • Cap. #${ev.chapter_number}`,
        priority: 'NORMAL',
        dedupeKey: `autodrop_avail:${ev.stage_id}:${eligibleUserId}:v${ev.availability_version}:${dueTag}`,
        eventCategory: 'PIPELINE',
        skipEmail: shouldSkipEmail,
        platform
      }).catch(() => ({ notificationId: null }));
      if (r.notificationId) notificationsDispatched++;
    }
  }

  return {
    ok: true,
    devolvedCount: payload.devolved_count ?? events.length,
    devolvedStageIds: payload.devolved_stage_ids ?? [],
    notificationsDispatched
  };
}

export const POST: RequestHandler = async ({ request, locals, platform, url }) => {
  verifyAuthorization(request, locals, platform?.env);
  let body: any;
  try {
    body = await request.json();
  } catch {
    body = {};
  }
  const scanIdParam = body?.scanId || url.searchParams.get('scanId') || null;
  const onlyTest = Boolean(body?.onlyTestChapters ?? (url.searchParams.get('onlyTestChapters') === '1'));
  const allowTestEmail = Boolean(body?.allowTestEmail ?? (url.searchParams.get('allowTestEmail') === '1'));
  const scanId = typeof scanIdParam === 'string' && /^[0-9a-f-]{36}$/i.test(scanIdParam) ? scanIdParam : null;
  const result = await runAutoDrop(scanId, onlyTest, platform, allowTestEmail);
  return json(result);
};

export const GET: RequestHandler = async ({ request, locals, platform, url }) => {
  verifyAuthorization(request, locals, platform?.env);
  const scanIdParam = url.searchParams.get('scanId');
  const onlyTest = url.searchParams.get('onlyTestChapters') === '1';
  const allowTestEmail = url.searchParams.get('allowTestEmail') === '1';
  const scanId = scanIdParam && /^[0-9a-f-]{36}$/i.test(scanIdParam) ? scanIdParam : null;
  const result = await runAutoDrop(scanId, onlyTest, platform, allowTestEmail);
  return json(result);
};
