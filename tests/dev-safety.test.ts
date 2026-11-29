import { describe, it, expect } from 'vitest';
import { assertLocalDevDatabaseUrl, DEFAULT_LOCAL_DATABASE_URL } from '../scripts/lib/dev-safety.mjs';

describe('dev-safety database URL guard', () => {
  it('accepts isolated localhost, IPv6 loopback and docker postgres URLs', () => {
    expect(assertLocalDevDatabaseUrl(DEFAULT_LOCAL_DATABASE_URL).hostname).toBe('127.0.0.1');
    expect(assertLocalDevDatabaseUrl('postgresql://dev:dev@localhost:5432/nox').hostname).toBe('localhost');
    expect(assertLocalDevDatabaseUrl('postgresql://dev:dev@[::1]:54329/nox').hostname).toBe('[::1]');
    expect(assertLocalDevDatabaseUrl('postgresql://dev:dev@postgres:5432/nox').hostname).toBe('postgres');
  });

  it('rejects missing, malformed, or database-less URLs', () => {
    expect(() => assertLocalDevDatabaseUrl('')).toThrow();
    expect(() => assertLocalDevDatabaseUrl('not-a-valid-url')).toThrow(/DATABASE_URL inválida/);
    expect(() => assertLocalDevDatabaseUrl('http://127.0.0.1:54329/dev')).toThrow(/Protocolo não suportado/);
    expect(() => assertLocalDevDatabaseUrl('postgresql://dev:dev@127.0.0.1:54329')).toThrow(/DATABASE_URL inválida/);
    expect(() => assertLocalDevDatabaseUrl('postgresql://dev:dev@127.0.0.1:54329/')).toThrow(/DATABASE_URL inválida/);
  });

  it('rejects production, external IP, external domain, host override and remote SSL database URLs', () => {
    expect(() => assertLocalDevDatabaseUrl('postgresql://u:p@db.projectnox.org:5432/prod')).toThrow(/BLOQUEIO DE SEGURANÇA/);
    expect(() => assertLocalDevDatabaseUrl('postgresql://u:p@vps.ovh.net:5432/prod')).toThrow(/BLOQUEIO DE SEGURANÇA/);
    expect(() => assertLocalDevDatabaseUrl('postgresql://u:p@sa-east-1.aws.yugabyte.cloud:5433/yugabyte')).toThrow(/BLOQUEIO DE SEGURANÇA/);
    expect(() => assertLocalDevDatabaseUrl('postgresql://u:p@db.example.supabase.co:5432/postgres')).toThrow(/BLOQUEIO DE SEGURANÇA/);
    expect(() => assertLocalDevDatabaseUrl('postgresql://u:p@192.0.2.10:5432/prod')).toThrow(/BLOQUEIO DE SEGURANÇA/);
    expect(() => assertLocalDevDatabaseUrl('postgresql://u:p@localhost.evil.com:5432/prod')).toThrow(/BLOQUEIO DE SEGURANÇA/);
    expect(() => assertLocalDevDatabaseUrl('postgresql://u:p@127.0.0.1:54329/dev?host=db.projectnox.org')).toThrow(/BLOQUEIO DE SEGURANÇA/);
    expect(() => assertLocalDevDatabaseUrl('postgresql://u:p@127.0.0.1:54329/dev?sslmode=require')).toThrow(/BLOQUEIO DE SEGURANÇA/);
    expect(() => assertLocalDevDatabaseUrl('postgresql://u:p@127.0.0.1:54329/dev?sslmode=verify-full')).toThrow(/BLOQUEIO DE SEGURANÇA/);
  });
});
