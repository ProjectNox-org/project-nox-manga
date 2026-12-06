
// seguranca.js - limite de tentativas em memória (sem dependência externa)
const janelas = new Map();
const REGRAS = [
  { re: /^\/api\/auth\/(login|register|reset)/, max: 10, ms: 60000, rotulo: 'auth' },
  { re: /^\/api\/report$/, max: 10, ms: 60000, rotulo: 'report' },
  { re: /^\/api\/comentarios$/, max: 20, ms: 60000, rotulo: 'comentarios' },
];
function ip(req) {
  return String(req.headers['cf-connecting-ip'] || req.ip || '')
    .split(',')[0].trim() || 'desconhecido';
}
export default async function seguranca(app) {
  app.addHook('onRequest', async (req, reply) => {
    const regra = REGRAS.find((r) => r.re.test(req.url.split('?')[0]));
    if (!regra) return;
    const chave = regra.rotulo + '|' + ip(req);
    const agora = Date.now();
    let w = janelas.get(chave);
    if (!w || agora - w.inicio > regra.ms) { w = { inicio: agora, n: 0, ms: regra.ms }; janelas.set(chave, w); }
    w.n++;
    if (janelas.size > 5000) for (const [k, v] of janelas) if (agora - v.inicio > v.ms) janelas.delete(k);
    if (w.n > regra.max) {
      reply.header('retry-after', String(Math.ceil((w.inicio + regra.ms - agora) / 1000)));
      return reply.code(429).send({ ok: false, error: 'muitas_tentativas' });
    }
  });
}
