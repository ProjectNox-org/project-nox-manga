import { describe, expect, it } from 'vitest';
import {
  isSupportedChatImageFilename,
  parseChatAttachmentLink
} from '../src/lib/scan-chat-attachments';
import {
  appendGranularPermissionsToFormData,
  createPermissionStateFromRecord
} from '../src/lib/scan-chat-permissions-form';

const ATT_ID = '11111111-1111-4111-8111-111111111111';

describe('Scan chat attachments & permissions form helpers', () => {
  it('recognizes supported chat image extensions case-insensitively', () => {
    expect(isSupportedChatImageFilename('capa.PNG')).toBe(true);
    expect(isSupportedChatImageFilename('pagina-01.webp')).toBe(true);
    expect(isSupportedChatImageFilename('teste.jpg')).toBe(true);
    expect(isSupportedChatImageFilename('animacao.gif')).toBe(true);
    expect(isSupportedChatImageFilename('roteiro.pdf')).toBe(false);
    expect(isSupportedChatImageFilename('pacote.zip')).toBe(false);
  });

  it('parses legacy download-only image links into inline preview + optional download URLs', () => {
    const parsed = parseChatAttachmentLink(
      'pagina_03.png',
      `/api/scan/attachments/${ATT_ID}?download=1`,
      '142 KB'
    );
    expect(parsed).toEqual({
      kind: 'image',
      id: ATT_ID,
      filename: 'pagina_03.png',
      previewUrl: `/api/scan/attachments/${ATT_ID}`,
      downloadUrl: `/api/scan/attachments/${ATT_ID}?download=1`,
      sizeLabel: '142 KB'
    });
  });

  it('parses non-image chat attachments as file cards without treating them as inline images', () => {
    const parsed = parseChatAttachmentLink(
      '📎 script-cap10.pdf',
      `/api/scan/attachments/${ATT_ID}?download=1`,
      '84 KB'
    );
    expect(parsed).toEqual({
      kind: 'file',
      id: ATT_ID,
      filename: 'script-cap10.pdf',
      previewUrl: `/api/scan/attachments/${ATT_ID}`,
      downloadUrl: `/api/scan/attachments/${ATT_ID}?download=1`,
      sizeLabel: '84 KB'
    });
  });

  it('rejects non-attachment or unsafe URLs cleanly', () => {
    expect(parseChatAttachmentLink('evil.png', 'javascript:alert(1)')).toBeNull();
    expect(parseChatAttachmentLink('ext.png', 'https://example.com/a.png')).toBeNull();
    expect(parseChatAttachmentLink('bad-id.png', '/api/scan/attachments/not-a-uuid')).toBeNull();
  });

  it('serializes granular permissions with clear flags when clearing roles, positions and users', () => {
    const state = createPermissionStateFromRecord({
      is_private: true,
      allowed_roles: ['OWNER'],
      allowed_position_ids: [],
      allowed_user_ids: [],
      denied_user_ids: [],
      write_mode: 'READ_ONLY',
      write_roles: ['OWNER'],
      write_position_ids: [],
      write_user_ids: [],
      denied_write_user_ids: []
    });
    const fd = new FormData();
    appendGranularPermissionsToFormData(fd, state, true);
    expect(fd.get('is_private')).toBe('true');
    expect(fd.getAll('allowed_roles')).toEqual(['OWNER']);
    expect(fd.get('clear_positions')).toBe('1');
    expect(fd.get('clear_users')).toBe('1');
    expect(fd.get('write_mode')).toBe('READ_ONLY');
    expect(fd.get('clear_write_positions')).toBe('1');
  });
});
