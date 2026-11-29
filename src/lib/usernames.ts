export const RESERVED_USERNAMES = new Set([
  'admin', 'administrator', 'administrador', 'root', 'staff', 'editor', 'mod', 'moderador',
  'project-nox', 'projectnox', 'nox', 'sistema', 'system', 'suporte', 'support', 'ajuda',
  'help', 'api', 'auth', 'login', 'cadastrar', 'entrar', 'sair', 'recuperar', 'redefinir',
  'scans', 'scan', 'catalogo', 'ranking', 'loja', 'shop', 'me', 'u', 'obra', 'ler', 'media',
  'termos', 'privacidade', 'sobre'
]);

export function validateUsername(raw: string): { ok: true; username: string } | { ok: false; reason: string } {
  const username = raw.trim().toLowerCase();
  if (username.length < 3) return { ok: false, reason: 'Mínimo de 3 caracteres.' };
  if (username.length > 30) return { ok: false, reason: 'Máximo de 30 caracteres.' };
  if (!/^[a-z0-9_]+$/.test(username)) return { ok: false, reason: 'Use apenas letras minúsculas, números e sublinhados (_).' };
  if (RESERVED_USERNAMES.has(username)) return { ok: false, reason: 'Este @handle é reservado pelo Project Nox.' };
  return { ok: true, username };
}
