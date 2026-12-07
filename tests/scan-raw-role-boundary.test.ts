import { describe, expect, it, vi } from 'vitest';
import * as yugabyte from '../src/lib/server/postgres';
import { findEligibleUsersForWorkflowStage } from '../src/lib/server/scan-pipeline-notifications';

describe('RAW workflow stage role boundary (no Clean/Redraw substring leak)', () => {
  it('notifies only Raw Provider when allowed_position_ids is configured or in legacy keyword fallback', async () => {
    const baseRows = [
      {
        user_id: 'u-raw',
        role: 'MEMBER',
        allowed_position_ids: ['pos-raw'],
        position_ids: ['pos-raw'],
        position_names: ['raw provider']
      },
      {
        user_id: 'u-clean',
        role: 'MEMBER',
        allowed_position_ids: ['pos-raw'],
        position_ids: ['pos-clean'],
        position_names: ['clean / redraw']
      },
      {
        user_id: 'u-multi',
        role: 'MEMBER',
        allowed_position_ids: ['pos-raw'],
        position_ids: ['pos-trad', 'pos-clean'],
        position_names: ['tradutor', 'clean / redraw']
      }
    ];

    const spy = vi.spyOn(yugabyte, 'executePostgresSql');
    try {
      spy.mockResolvedValueOnce({ rows: baseRows, rowCount: baseRows.length } as any);
      const strictRecipients = await findEligibleUsersForWorkflowStage('scan-1', 'wf-raw', 'raw');
      expect(strictRecipients).toEqual(['u-raw']);

      const legacyRows = baseRows.map((r) => ({ ...r, allowed_position_ids: [] }));
      spy.mockResolvedValueOnce({ rows: legacyRows, rowCount: legacyRows.length } as any);
      const legacyRecipients = await findEligibleUsersForWorkflowStage('scan-1', 'wf-raw', 'raw');
      expect(legacyRecipients).toEqual(['u-raw']);
    } finally {
      spy.mockRestore();
    }
  });
});
