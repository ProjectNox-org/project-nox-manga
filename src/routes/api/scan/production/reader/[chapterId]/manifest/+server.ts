import { json } from '@sveltejs/kit';
import { getQcChapterManifest } from '$lib/server/qc-reader-service';

export const GET = async ({ locals, params, platform }) => {
  if (!locals.user) {
    return json({ error: 'Autenticação necessária' }, { status: 401 });
  }

  const chapterId = params.chapterId;
  if (!chapterId) {
    return json({ error: 'ID do capítulo ausente' }, { status: 400 });
  }

  try {
    const manifest = await getQcChapterManifest(
      platform,
      chapterId,
      locals.user.id,
      locals.role === 'ADMIN'
    );

    return json(manifest, {
      headers: {
        'Cache-Control': 'private, no-cache, no-store, must-revalidate',
        'X-Content-Type-Options': 'nosniff'
      }
    });
  } catch (error: any) {
    const msg = String(error?.message || '');
    if (msg.includes('FORBIDDEN')) {
      return json({ error: 'Acesso negado. Apenas membros desta Scan podem revisar este capítulo.', code: 'FORBIDDEN' }, { status: 403 });
    }
    if (msg.includes('CHAPTER_NOT_FOUND')) {
      return json({ error: 'Capítulo não encontrado.', code: 'CHAPTER_NOT_FOUND' }, { status: 404 });
    }
    if (msg.includes('NO_DELIVERABLES_FOUND')) {
      return json({ error: 'Nenhum pacote de imagens ou entrega foi localizado para este capítulo.', code: 'NO_DELIVERABLES_FOUND' }, { status: 404 });
    }
    if (msg.includes('LEGACY_MATERIAL_UNAVAILABLE')) {
      return json(
        {
          error: 'Os bytes históricos deste pacote não estão disponíveis no armazenamento privado.',
          code: 'LEGACY_MATERIAL_UNAVAILABLE'
        },
        { status: 422 }
      );
    }
    if (msg.includes('CORRUPT_') || msg.includes('ARCHIVE_') || msg.includes('DELIVERABLE_NOT_IMAGE_ARCHIVE') || msg.includes('MATERIAL_INVALIDO_PLACEHOLDER')) {
      return json(
        {
          error: `Não foi possível abrir o pacote de revisão (${msg.slice(0, 120)}).`,
          code: msg.slice(0, 64)
        },
        { status: 422 }
      );
    }
    if (msg.includes('STORAGE_DOWNLOAD_FAILED')) {
      return json({ error: 'Não foi possível carregar o arquivo do armazenamento no momento.', code: 'STORAGE_DOWNLOAD_FAILED' }, { status: 502 });
    }

    console.error('qc_reader_manifest_error:', error);
    return json({ error: 'Falha interna ao gerar o leitor de revisão.', details: msg }, { status: 500 });
  }
};
