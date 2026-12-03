import { error, json } from '@sveltejs/kit';
import { z } from 'zod';
import { withYugabyteTransaction } from '$lib/server/yugabyte';
import { invalidateAdminCatalogCaches } from '$lib/server/admin-cache';
import { isSiteAdminRole } from '$lib/role-labels';

const paramsSchema = z.object({ id: z.uuid() });
const bodySchema = z.object({ confirmUnassign: z.boolean().optional().default(false) });

export const DELETE = async ({ locals, params, request, platform }: any) => {
  // Server-side check: hiding the UI must never be the only authorization for a destructive action.
  if (!isSiteAdminRole(locals.role)) error(403, 'Somente a liderança e a moderação podem excluir gêneros e tags');

  const parsedParams = paramsSchema.safeParse(params);
  if (!parsedParams.success) error(400, 'Termo inválido');
  const parsedBody = bodySchema.safeParse(await request.json().catch(() => ({})));
  if (!parsedBody.success) error(400, 'Confirmação inválida');

  // B-071: public.delete_taxonomy_term() authorized with is_owner()/auth.uid(), which the server never sets (and
  // production lacks is_owner), so deleting failed for everyone. Same rules here, authorized by the route above.
  const { id } = parsedParams.data;
  const result = await withYugabyteTransaction(platform?.env, async (client: any) => {
    const tag = (await client.query(`SELECT id, name, slug, kind FROM public.tags WHERE id = $1 FOR UPDATE`, [id])).rows[0];
    if (!tag) error(404, 'Gênero ou tag não encontrado');
    if (tag.slug === 'adulto-18') error(400, 'A classificação canônica Adulto (+18) é protegida');
    const used = Number((await client.query(`SELECT count(*) AS n FROM public.work_tags WHERE tag_id = $1`, [id])).rows[0].n);
    if (used > 0 && !parsedBody.data.confirmUnassign) {
      error(409, `Este termo está associado a ${used} obra(s). Confirme a remoção das associações para excluí-lo.`);
    }
    const removed = (await client.query(`DELETE FROM public.work_tags WHERE tag_id = $1`, [id])).rowCount ?? 0;
    await client.query(`DELETE FROM public.tags WHERE id = $1`, [id]);
    await client.query(
      `INSERT INTO public.audit_log (actor_id, action, target_id, metadata) VALUES ($1, 'delete_taxonomy_term', $2, $3::jsonb)`,
      [locals.user.id, id, JSON.stringify({ name: tag.name, kind: tag.kind, removed_work_associations: removed })]
    );
    return { ok: true, id, removed_work_associations: removed };
  });
  invalidateAdminCatalogCaches(); // B-074: the 45 s panel cache kept showing the deleted term
  return json(result, { headers: { 'Cache-Control': 'private, no-store' } });
};
