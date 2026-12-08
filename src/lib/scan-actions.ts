import { deserialize } from '$app/forms';
import { invalidateAll } from '$app/navigation';

export type ScanMutationAction =
  | 'claimStage'
  | 'extendStageDeadline'
  | 'releaseStage'
  | 'deleteProductionChapter'
  | 'claimTask'
  | 'releaseTask'
  | 'updateTaskStatus'
  | 'handoffTask'
  | 'deleteTask';

export async function submitScanAction(
  actionName: ScanMutationAction,
  fields: Record<string, string | null | undefined>
): Promise<{ ok: boolean; message?: string; data?: any }> {
  const formData = new FormData();
  for (const [key, value] of Object.entries(fields)) {
    if (value !== null && value !== undefined) {
      formData.append(key, value);
    }
  }

  const res = await fetch(`?/${actionName}`, {
    method: 'POST',
    body: formData,
    headers: { 'x-sveltekit-action': 'true' }
  });

  const text = await res.text();
  const parsed = deserialize(text);

  if (parsed.type === 'failure') {
    return {
      ok: false,
      message: String((parsed.data as any)?.message || 'Não foi possível concluir a ação solicitada.')
    };
  }

  if (parsed.type === 'error') {
    return {
      ok: false,
      message: parsed.error?.message || 'Erro interno ao processar a solicitação.'
    };
  }

  await invalidateAll();
  return { ok: true, data: (parsed as any).data };
}
