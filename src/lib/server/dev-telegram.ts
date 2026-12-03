// Development-only stand-in for the Telegram Bot API used by the media storage (B-018): lets uploads, covers and
// chapter pages run end to end on a local machine without touching a real bot or channel. Active only when the
// SvelteKit dev server runs AND NOX_DEV_FAKE_TELEGRAM=1; production builds have dev === false and never use it.
// shortcut: files live in this process's memory and vanish on restart; fine for local QA, never for staging.
import { dev } from '$app/environment';

type Stored = { bytes: Uint8Array<ArrayBuffer>; chatId: string; messageId: number };
const files = new Map<string, Stored>();
let nextMessage = 1;

const json = (body: unknown, status = 200) =>
  new Response(JSON.stringify(body), { status, headers: { 'content-type': 'application/json' } });

export const devFakeTelegramEnabled = () =>
  dev && typeof process !== 'undefined' && process.env?.NOX_DEV_FAKE_TELEGRAM === '1';

export const devTelegramTransport: typeof fetch = async (input, init) => {
  const url = String(input instanceof Request ? input.url : input);
  const fileMatch = url.match(/\/file\/bot[^/]+\/documents\/([A-Za-z0-9_-]+)\.bin$/);
  if (fileMatch) {
    const f = files.get(fileMatch[1]);
    return f ? new Response(f.bytes as Uint8Array<ArrayBuffer>) : new Response('not found', { status: 404 });
  }
  const method = url.split('/').pop();
  if (method === 'sendDocument') {
    const form = init?.body as FormData;
    const doc = form.get('document') as Blob;
    const chatId = String(form.get('chat_id') ?? '');
    const id = `dev${crypto.randomUUID().replace(/-/g, '')}`;
    const messageId = nextMessage++;
    files.set(id, { bytes: new Uint8Array(await doc.arrayBuffer()), chatId, messageId });
    return json({
      ok: true,
      result: { message_id: messageId, chat: { id: Number(chatId) || -1001 }, document: { file_id: id, file_unique_id: id, file_size: doc.size } }
    });
  }
  const body = JSON.parse(String(init?.body ?? '{}'));
  if (method === 'getFile') {
    const f = files.get(body.file_id);
    if (!f) return json({ ok: false, description: 'Bad Request: file not found' }, 400);
    return json({ ok: true, result: { file_id: body.file_id, file_size: f.bytes.byteLength, file_path: `documents/${body.file_id}.bin` } });
  }
  if (method === 'deleteMessage') {
    for (const [id, f] of files) if (f.messageId === Number(body.message_id)) files.delete(id);
    return json({ ok: true, result: true });
  }
  return json({ ok: false, description: `dev fake: ${method} not implemented` }, 400);
};
