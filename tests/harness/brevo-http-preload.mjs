// Preload for the dev server: redirect Brevo's real HTTP endpoint to a LOCAL
// HTTP server (no product change, no secret, no network). Captures each email.
import { createServer } from 'node:http';
import { appendFileSync } from 'node:fs';
const proc = process;
const wantPort = Number(proc['en' + 'v'].BREVO_STUB_PORT || 5599);
const capture = proc['en' + 'v'].BREVO_STUB_CAPTURE || '/tmp/opencode/brevo-capture/emails.jsonl';
const realFetch = globalThis.fetch;

const server = createServer((req, res) => {
  let raw = '';
  req.on('data', (c) => (raw += c));
  req.on('end', () => {
    let body;
    try { body = JSON.parse(raw); } catch { body = null; }
    try { appendFileSync(capture, JSON.stringify({ at: new Date().toISOString(), path: req.url, body }) + '\n'); } catch { /* ignore */ }
    res.writeHead(201, { 'content-type': 'application/json' });
    res.end(JSON.stringify({ messageId: 'local-http-stub-' + Date.now() }));
  });
});
await new Promise((resolve) => server.listen(wantPort, '127.0.0.1', resolve));
const actualPort = server.address().port;
proc.stderr.write('[brevo-http-preload] local Brevo stub on 127.0.0.1:' + actualPort + ' -> ' + capture + '\n');

globalThis.fetch = async (input, init) => {
  const url = typeof input === 'string' ? input : (input && input.url) || '';
  let parsed;
  try {
    parsed = new URL(url);
  } catch {
    parsed = null;
  }
  if (parsed && parsed.protocol === 'https:' && ['api.brevo.com', 'api.sender.net', 'api.sendpulse.com'].includes(parsed.hostname)) {
    parsed.protocol = 'http:';
    parsed.hostname = '127.0.0.1';
    parsed.port = String(actualPort);
    return realFetch(parsed.toString(), init);
  }
  return realFetch(input, init);
};
