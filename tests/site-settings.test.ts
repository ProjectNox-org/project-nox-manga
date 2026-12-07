import { describe, expect, it, vi } from 'vitest';

vi.mock('$lib/server/postgres', () => ({ withPostgresTransaction: async () => undefined }));

import { validateSettingValue } from '../src/lib/server/editor-actions';

describe('validateSettingValue', () => {
  it('aceita valores válidos e devolve o texto sem espaços nas bordas', () => {
    expect(validateSettingValue('site_name', '  Project Nox  ')).toEqual({ ok: true, value: 'Project Nox' });
    expect(validateSettingValue('description', 'Linha 1\nLinha 2')).toEqual({ ok: true, value: 'Linha 1\nLinha 2' });
    expect(validateSettingValue('contact', 'contato@project-nox.com')).toEqual({ ok: true, value: 'contato@project-nox.com' });
    expect(validateSettingValue('contact', '   ')).toEqual({ ok: true, value: '' });
    expect(validateSettingValue('description', '')).toEqual({ ok: true, value: '' });
  });

  it('rejeita caracteres de controle', () => {
    expect(validateSettingValue('site_name', 'Nox\u0007').ok).toBe(false);
    expect(validateSettingValue('description', 'a\u0000b').ok).toBe(false);
    expect(validateSettingValue('description', 'a\u007Fb').ok).toBe(false);
    expect(validateSettingValue('description', 'a\rb').ok).toBe(false);
  });

  it('rejeita quebra de linha fora da descrição', () => {
    expect(validateSettingValue('site_name', 'Nox\nManga')).toMatchObject({ ok: false });
    expect(validateSettingValue('contact', 'a@b\n.co')).toMatchObject({ ok: false });
  });

  it('aplica os limites do nome (2 a 80)', () => {
    expect(validateSettingValue('site_name', 'A')).toMatchObject({ ok: false });
    expect(validateSettingValue('site_name', 'AB')).toEqual({ ok: true, value: 'AB' });
    expect(validateSettingValue('site_name', 'x'.repeat(80)).ok).toBe(true);
    expect(validateSettingValue('site_name', 'x'.repeat(81))).toMatchObject({ ok: false });
  });

  it('aplica o limite da descrição (500)', () => {
    expect(validateSettingValue('description', 'x'.repeat(500)).ok).toBe(true);
    expect(validateSettingValue('description', 'x'.repeat(501))).toMatchObject({ ok: false });
  });

  it('valida e-mail de contato (vazio ou e-mail, até 254)', () => {
    expect(validateSettingValue('contact', 'sem-arroba.com')).toMatchObject({ ok: false });
    expect(validateSettingValue('contact', 'a b@c.com')).toMatchObject({ ok: false });
    expect(validateSettingValue('contact', `${'a'.repeat(250)}@b.co`)).toMatchObject({ ok: false });
  });

  it('recusa chaves fora da lista pública (inclusive as do Importer)', () => {
    for (const key of ['maintenance', 'registration_open', 'importer_protective_stop', '']) {
      expect(validateSettingValue(key, 'x')).toMatchObject({ ok: false, error: expect.stringContaining('não pode ser alterada') });
    }
  });
});
