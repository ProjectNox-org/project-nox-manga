import { withYugabyteTransaction } from '$lib/server/yugabyte';

const SLUG_RE = /^[a-z0-9]+(-[a-z0-9]+)*$/;

// The address the applicant asked for; the name only when that field is missing or invalid.
export function partnerSlug(req: { scan_slug?: string | null; scan_name: string }): string {
  const asked = (req.scan_slug || '').trim().toLowerCase();
  if (SLUG_RE.test(asked)) return asked;
  return (
    req.scan_name
      .toLowerCase()
      .normalize('NFD')
      .replace(/[̀-ͯ]/g, '')
      .replace(/[^a-z0-9]+/g, '-')
      .replace(/(^-|-$)+/g, '') || `scan-${Date.now().toString(36)}`
  );
}

export type PartnerDecision = { ok: true; scanId: string | null; slug?: string } | { ok: false; status: number; message: string };

// M21 (B-100): one decision per pending request, in one transaction. Approving never touches an existing Scan: a slug
// that is taken is refused (before, ON CONFLICT reactivated that Scan and made the applicant its OWNER).
export async function decidePartnerRequest(
  env: any,
  args: { requestId: string; reviewerId: string; action: 'APPROVE' | 'REJECT'; reason: string | null; meta: { logo_id?: string | null; banner_id?: string | null } }
): Promise<PartnerDecision> {
  try {
    return await withYugabyteTransaction(env, async (db: any) => {
      const { rows: [req] } = await db.query(
        `SELECT id, user_id, scan_name, scan_slug, description, website, discord, status
         FROM public.scan_partner_requests WHERE id = $1 AND deleted_at IS NULL FOR UPDATE`,
        [args.requestId]
      );
      if (!req) return { ok: false, status: 404, message: 'Solicitação de parceria não encontrada.' };
      if (req.status !== 'PENDING') {
        return { ok: false, status: 409, message: `Esta solicitação já foi avaliada (${req.status}). Nada foi alterado.` };
      }
      if (args.action === 'REJECT') {
        await db.query(
          `UPDATE public.scan_partner_requests SET status = 'REJECTED', reviewed_by = $2, reviewed_at = now(), rejection_reason = $3 WHERE id = $1`,
          [req.id, args.reviewerId, args.reason]
        );
        await db.query(
          `INSERT INTO public.audit_log (actor_id, action, target_id, metadata) VALUES ($1, 'scan_partner_reject', $2, $3::jsonb)`,
          [args.reviewerId, req.id, JSON.stringify({ scan_name: req.scan_name, reason: args.reason })]
        );
        return { ok: true, scanId: null };
      }
      const slug = partnerSlug(req);
      const { rows: taken } = await db.query(`SELECT name FROM public.scans WHERE slug = $1`, [slug]);
      if (taken.length) {
        return {
          ok: false,
          status: 409,
          message: `Já existe uma Scan com o endereço "${slug}" (${taken[0].name}). Nada foi aprovado: recuse pedindo outro nome/endereço.`,
        };
      }
      const { rows: [scan] } = await db.query(
        `INSERT INTO public.scans (name, slug, description, website, discord, status, logo_id, banner_id)
         VALUES ($1, $2, $3, $4, $5, 'ACTIVE', $6, $7) RETURNING id`,
        [req.scan_name, slug, req.description || '', req.website || null, req.discord || null, args.meta.logo_id || null, args.meta.banner_id || null]
      );
      if (req.user_id) {
        await db.query(`INSERT INTO public.scan_members (scan_id, user_id, role) VALUES ($1, $2, 'OWNER')`, [scan.id, req.user_id]);
      }
      await db.query(
        `UPDATE public.scan_partner_requests SET status = 'APPROVED', reviewed_by = $2, reviewed_at = now() WHERE id = $1`,
        [req.id, args.reviewerId]
      );
      await db.query(
        `INSERT INTO public.audit_log (actor_id, action, target_id, metadata) VALUES ($1, 'scan_partner_approve', $2, $3::jsonb)`,
        [args.reviewerId, req.id, JSON.stringify({ scan_id: scan.id, slug, owner: req.user_id })]
      );
      return { ok: true, scanId: scan.id, slug };
    });
  } catch (e: any) {
    // a Scan with this slug committed between our check and insert
    if (e?.code === '23505') return { ok: false, status: 409, message: 'Outra Scan acabou de ocupar este endereço. Nada foi aprovado.' };
    throw e;
  }
}
