/**
 * Guards local development, seed, migration and reset scripts so they can
 * never execute against production, staging or any non-local PostgreSQL host.
 */

const ALLOWED_LOCAL_HOSTS = new Set([
  '127.0.0.1',
  'localhost',
  '::1',
  '[::1]',
  'postgres',
  'db',
  'host.docker.internal'
]);

const FORBIDDEN_HOST_FRAGMENTS = [
  'projectnox.org',
  'ovh',
  'yugabyte',
  'supabase',
  'amazonaws',
  'neon.tech',
  'cloudflare'
];

export const DEFAULT_LOCAL_DATABASE_URL =
  'postgresql://nox_dev:nox_dev_local@127.0.0.1:54329/project_nox_dev';

/**
 * Validates that `databaseUrl` targets an isolated local PostgreSQL instance.
 * Throws if the URL is missing, invalid, forces remote TLS, or points outside localhost.
 * @param {string} databaseUrl
 * @returns {URL}
 */
export function assertLocalDevDatabaseUrl(databaseUrl) {
  if (!databaseUrl || typeof databaseUrl !== 'string') {
    throw new Error(
      'DATABASE_URL não definida. Configure o .env a partir do .env.example antes de executar comandos locais de banco.'
    );
  }

  let parsed;
  try {
    parsed = new URL(databaseUrl.trim());
  } catch {
    throw new Error('DATABASE_URL inválida. Use o formato postgresql://usuario:senha@127.0.0.1:54329/project_nox_dev');
  }

  if (parsed.protocol !== 'postgresql:' && parsed.protocol !== 'postgres:') {
    throw new Error(`Protocolo não suportado em DATABASE_URL: ${parsed.protocol}`);
  }

  const host = parsed.hostname.toLowerCase();
  if (FORBIDDEN_HOST_FRAGMENTS.some((fragment) => host.includes(fragment))) {
    throw new Error(
      `BLOQUEIO DE SEGURANÇA: o host "${host}" parece remoto/produção. Scripts locais só aceitam banco local isolado.`
    );
  }

  if (!ALLOWED_LOCAL_HOSTS.has(host)) {
    throw new Error(
      `BLOQUEIO DE SEGURANÇA: host "${host}" recusado. Apenas hosts locais (${Array.from(ALLOWED_LOCAL_HOSTS).join(', ')}) são permitidos.`
    );
  }

  const queryHost = parsed.searchParams.get('host');
  if (queryHost) {
    throw new Error(
      `BLOQUEIO DE SEGURANÇA: parâmetro "?host=${queryHost}" não é permitido em DATABASE_URL local.`
    );
  }

  const dbName = parsed.pathname.replace(/^\//, '').trim();
  if (!dbName) {
    throw new Error(
      'DATABASE_URL inválida: informe o nome do banco local no caminho da URL (ex.: /project_nox_dev).'
    );
  }

  const sslMode = (parsed.searchParams.get('sslmode') || '').toLowerCase();
  if (sslMode === 'require' || sslMode === 'verify-ca' || sslMode === 'verify-full') {
    throw new Error(
      `BLOQUEIO DE SEGURANÇA: sslmode=${sslMode} não é esperado para o banco local isolado.`
    );
  }

  return parsed;
}
