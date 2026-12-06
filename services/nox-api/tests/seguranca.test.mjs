import test from 'node:test';
import assert from 'node:assert/strict';
import seguranca from '../seguranca.js';

async function hookFor() {
  let hook;
  await seguranca({ addHook: (_name, fn) => { hook = fn; } });
  return hook;
}
const reply = { header() { return this; }, code() { return this; }, send() { return 'blocked'; } };

test('X-Forwarded-For rotation does not bypass the limit (B-076)', async () => {
  const hook = await hookFor();
  let blocked = 0;
  for (let i = 0; i < 12; i++) {
    const r = await hook({ url: '/api/report', ip: '127.0.0.9', headers: { 'x-forwarded-for': `203.0.113.${i}` } }, reply);
    if (r === 'blocked') blocked++;
  }
  assert.equal(blocked, 2);
});

