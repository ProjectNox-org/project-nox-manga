import { describe, expect, it } from 'vitest';
import { classifyMediaAccess } from '../src/lib/server/media-revocation';

// B-067: covers uploaded from the admin editor are staff_manual media in STAFF_STORAGE.
const base = {
  id: '00000000-0000-4000-8000-000000000001', status: 'ACTIVE', storage_ready: true, provider: 'telegram',
  access_class: 'PUBLIC', purpose: 'staff_manual', all_works_published: true, all_chapters_published: true,
  has_published_association: true, has_published_chapter: true, is_adult_associated: false
};

describe('staff_manual covers (B-067)', () => {
  it('is public once it is the cover of a published work', () => {
    expect(classifyMediaAccess({ ...base, is_published_cover: true }).isPublic).toBe(true);
  });
  it('stays internal when it is not a published cover', () => {
    expect(classifyMediaAccess({ ...base, is_published_cover: false }).reason).toBe('INTERNAL_PURPOSE_staff_manual');
    expect(classifyMediaAccess(base).isPublic).toBe(false);
  });
  it('stays private on an unpublished or +18 work', () => {
    expect(classifyMediaAccess({ ...base, is_published_cover: true, all_works_published: false }).isPublic).toBe(false);
    expect(classifyMediaAccess({ ...base, is_published_cover: true, is_adult_associated: true }).isPublic).toBe(false);
  });
  it('does not open other internal purposes', () => {
    expect(classifyMediaAccess({ ...base, purpose: 'pipeline', is_published_cover: true }).isPublic).toBe(false);
  });
});
