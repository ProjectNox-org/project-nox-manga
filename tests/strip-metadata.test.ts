import { expect, it } from 'vitest';
import { stripMetadata } from '../src/lib/uploads';

const seg = (marker: number, body: number[]) => [0xff, marker, (body.length + 2) >> 8, (body.length + 2) & 255, ...body];

it('drops EXIF/XMP/comments from JPEG and keeps JFIF, ICC, Adobe and the scan data byte for byte', () => {
  const jfif = seg(0xe0, [74, 70, 73, 70, 0]);
  const exif = seg(0xe1, [69, 120, 105, 102, 0, 0, 1, 2, 3]);
  const icc = seg(0xe2, [73, 67, 67, 9]);
  const comment = seg(0xfe, [104, 105]);
  const adobe = seg(0xee, [65, 100, 111, 98, 101]);
  const scan = [...seg(0xda, [1, 2, 3]), 9, 8, 0xff, 0x00, 7, 0xff, 0xd9];
  const jpeg = Uint8Array.from([0xff, 0xd8, ...jfif, ...exif, ...icc, ...comment, ...adobe, ...scan]);
  expect([...stripMetadata(jpeg, 'image/jpeg')]).toEqual([0xff, 0xd8, ...jfif, ...icc, ...adobe, ...scan]);
});

const chunk = (type: string, data: number[]) => {
  const len = data.length;
  return [len >>> 24, (len >> 16) & 255, (len >> 8) & 255, len & 255, ...[...type].map((c) => c.charCodeAt(0)), ...data, 1, 2, 3, 4];
};

it('drops PNG text, EXIF and time chunks and keeps image chunks', () => {
  const sig = [137, 80, 78, 71, 13, 10, 26, 10];
  const ihdr = chunk('IHDR', [0, 0, 0, 1, 0, 0, 0, 1, 8, 6, 0, 0, 0]);
  const idat = chunk('IDAT', [5, 6, 7]);
  const iend = chunk('IEND', []);
  const png = Uint8Array.from([...sig, ...ihdr, ...chunk('tEXt', [65, 0, 66]), ...chunk('eXIf', [1]), ...chunk('tIME', [1, 2]), ...idat, ...iend]);
  expect([...stripMetadata(png, 'image/png')]).toEqual([...sig, ...ihdr, ...idat, ...iend]);
});

it('drops WebP EXIF/XMP chunks, clears their VP8X flags and fixes the RIFF size', () => {
  const ch = (type: string, data: number[]) => [...[...type].map((c) => c.charCodeAt(0)), data.length & 255, 0, 0, 0, ...data, ...(data.length & 1 ? [0] : [])];
  const vp8x = ch('VP8X', [0x0c | 0x10, 0, 0, 0, 0, 0, 0, 0, 0, 0]);
  const body = [...vp8x, ...ch('VP8L', [1, 2, 3]), ...ch('EXIF', [9, 9]), ...ch('XMP ', [8])];
  const riff = (rest: number[]) => [82, 73, 70, 70, (rest.length + 4) & 255, 0, 0, 0, 87, 69, 66, 80, ...rest];
  const out = stripMetadata(Uint8Array.from(riff(body)), 'image/webp');
  const expected = riff([...ch('VP8X', [0x10, 0, 0, 0, 0, 0, 0, 0, 0, 0]), ...ch('VP8L', [1, 2, 3])]);
  expect([...out]).toEqual(expected);
});
