import { describe, expect, it } from 'vitest';
import { readFileSync } from 'node:fs';
const read=(p:string)=>readFileSync(new URL(`../${p}`, import.meta.url),'utf8');
describe('scan published chapter actions',()=>{
  it('migration defines blocks, audit, functions and importer guard',()=>{
    const sql=read('supabase/migrations/20261128180000_scan_chapter_unpublish_delete.sql');
    for (const t of ['chapter_publication_blocks','admin_chapter_actions','admin_unpublish_chapter','admin_delete_chapter','chapters_block_autopublish_trg','DELETED_ADMIN','UNPUBLISHED_FOR_REVISION']) expect(sql).toContain(t);
  });
  it('endpoint restricts to global admins or scan managers',()=>{
    const api=read('src/routes/api/scan/published-chapter/+server.ts');
    expect(api).toContain("'ADMIN', 'STAFF_SITE'");
    expect(api).toContain('admin_scan_may_manage');
    expect(api).toContain('admin_delete_chapter');
    expect(api).toContain('admin_unpublish_chapter');
  });
  it('reader blocks deleted chapters',()=>{
    const page=read('src/routes/ler/[id]/+page.server.ts');
    expect(page).toContain('chapter_publication_blocks');
    expect(page).toContain("publicationBlock === 'DELETED_ADMIN'");
  });
  it('published tab exposes both actions with distinct confirmations',()=>{
    const ui=read('src/routes/scan/components/PublicadoStageView.svelte');
    expect(ui).toContain('Despublicar');
    expect(ui).toContain('Excluir');
    expect(ui).toContain('Confirmar despublicação');
    expect(ui).toContain('Confirmar exclusão');
    expect(ui).toContain('canManagePublished');
  });
});
