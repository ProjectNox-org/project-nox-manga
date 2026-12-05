import { describe, expect, it } from 'vitest';
import { devFakeTelegramEnabled, devTelegramTransport } from '../src/lib/server/dev-telegram';
import { telegramStorage } from '../src/lib/server/telegram';

describe('dev fake Telegram storage (B-018)', () => {
  it('is off outside the dev server', () => {
    expect(devFakeTelegramEnabled()).toBe(false);
  });

  it('round-trips upload, download and delete through the real client', async () => {
    const client = telegramStorage('123456:devfaketoken', '-1001234567890', devTelegramTransport);
    const bytes = new Uint8Array([1, 2, 3, 4, 5]);
    const receipt = await client.upload(bytes, 'image/webp', 'capa');
    const stream = await client.download(receipt.fileId);
    expect(new Uint8Array(await new Response(stream).arrayBuffer())).toEqual(bytes);
    expect(await client.deleteMessage(receipt.messageId!, receipt.chatId ?? undefined)).toBe(true);
    await expect(client.download(receipt.fileId)).rejects.toThrow();
  });
});
