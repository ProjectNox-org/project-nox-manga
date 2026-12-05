// B-121: multi-chapter ZIP is indexed from its central directory; pages are inflated one at a time on load().
import { afterAll, expect, it } from 'vitest';
import { createWriteStream, openAsBlob, rmSync, mkdtempSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { Zip, ZipPassThrough, zipSync } from 'fflate';
import { extractChaptersFromZip } from '../src/lib/uploads';

const png = Uint8Array.from(
  Buffer.from('iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAQAAAC1HAwCAAAAC0lEQVR42mP8/x8AAwMCAO+jRZkAAAAASUVORK5CYII=', 'base64')
);
const dir = mkdtempSync(join(tmpdir(), 'nox-b121-'));
afterAll(() => rmSync(dir, { recursive: true, force: true }));

it('groups deflated chapters and inflates each page byte-exact on demand', async () => {
  const big = new Uint8Array(200_000).map((_, i) => i % 251);
  const zip = zipSync({ 'Obra/Cap 2/10.png': png, 'Obra/Cap 2/2.webp': big, 'Obra/Cap 1/1.png': png, 'Obra/__MACOSX/x.png': png }, { level: 6 });
  const { groups, rootFiles } = await extractChaptersFromZip(new File([zip], 'lote.zip'));
  expect(rootFiles).toBe(0);
  expect(groups.map((g) => [g.folder, g.files.map((f) => f.name)])).toEqual([
    ['Cap 2', ['2.webp', '10.png']],
    ['Cap 1', ['1.png']]
  ]);
  expect(groups[0].files[0].size).toBe(big.length);
  expect(new Uint8Array(await (await groups[0].files[0].load()).arrayBuffer())).toEqual(big);
  expect(new Uint8Array(await (await groups[1].files[0].load()).arrayBuffer())).toEqual(png);
});

it('rejects a corrupt archive and traversal entries without reading page data', async () => {
  await expect(extractChaptersFromZip(new File([new Uint8Array(100)], 'x.zip'))).rejects.toThrow();
  await expect(extractChaptersFromZip(new File([zipSync({ 'a/../../x.png': png, 'c/1.png': png })], 'x.zip'))).rejects.toThrow(/inválidas/);
});

it('indexes a 320 MB ZIP and loads a page with memory far below the archive size', { timeout: 120_000 }, async () => {
  const path = join(dir, 'grande.zip');
  const page = new Uint8Array(4_000_000).map((_, i) => (i * 7) & 255);
  page.set(png.subarray(0, 8)); // PNG signature, like a real page
  await new Promise<void>((resolve, reject) => {
    const ws = createWriteStream(path);
    const zip = new Zip((err, chunk, final) => {
      if (err) return reject(err);
      ws.write(chunk);
      if (final) ws.end(resolve);
    });
    for (let c = 1; c <= 4; c++)
      for (let p = 1; p <= 20; p++) {
        const f = new ZipPassThrough(`Cap ${c}/${p}.png`);
        zip.add(f);
        f.push(page, true);
      }
    zip.end();
  });
  const file = new File([await openAsBlob(path)], 'grande.zip');
  expect(file.size).toBeGreaterThan(320_000_000);

  globalThis.gc?.();
  const before = process.memoryUsage();
  const { groups } = await extractChaptersFromZip(file);
  const loaded = await groups[3].files[19].load();
  const same = Buffer.from(await loaded.arrayBuffer()).equals(Buffer.from(page.buffer));
  expect(same).toBe(true);
  const after = process.memoryUsage();
  console.log(`B-121 memória: rss +${((after.rss - before.rss) / 1e6).toFixed(0)} MB, arrayBuffers +${((after.arrayBuffers - before.arrayBuffers) / 1e6).toFixed(0)} MB para ZIP de ${(file.size / 1e6).toFixed(0)} MB`);
  expect(groups.map((g) => g.files.length)).toEqual([20, 20, 20, 20]);
  // The old extractor kept every inflated page (≥ 320 MB) in memory; now only the page being loaded is read.
  expect(after.arrayBuffers - before.arrayBuffers).toBeLessThan(64_000_000);
  expect(after.rss - before.rss).toBeLessThan(128_000_000);
});
