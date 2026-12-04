import { describe, expect, it } from 'vitest';
import {
  SCAN_INVITE_ROLE_OPTIONS,
  formatInviteGrantedSummary,
  formatInvitePositionDisplayName,
  getInviteRoleOptionsForCaller
} from '$lib/scan-roles';
import { formatScanBadgeText, formatScanRoleTitle } from '$lib/scans';
import {
  enrichInvitesWithPositions,
  extractInvitePositionIds,
  resolveInviteCreationPlan,
  validateReviewApplicationRole
} from '$lib/server/scan-invites';

const SAMPLE_POSITIONS = [
  { id: '11111111-1111-4111-8111-111111111111', name: 'RAW Provider' },
  { id: '22222222-2222-4222-8222-222222222222', name: 'Tradutor' },
  { id: '33333333-3333-4333-8333-333333333333', name: 'Clean/Redraw' },
  { id: '44444444-4444-4444-8444-444444444444', name: 'Typer' },
  { id: '55555555-5555-4555-8555-555555555555', name: 'Revisor (QC)' }
];

describe('Scan Invites & Final Re-Audit Regression Suite', () => {
  it('exposes the exact 6 scan roles without legacy UPLOADER or Administrador labels', () => {
    expect(SCAN_INVITE_ROLE_OPTIONS.map((o) => o.label)).toEqual([
      'RAW Provider',
      'Tradutor',
      'Clean/Redraw',
      'Typeset',
      'Revisor (QC)',
      'Gerente'
    ]);

    const ownerOptions = getInviteRoleOptionsForCaller('OWNER');
    const managerOptions = getInviteRoleOptionsForCaller('ADMIN');

    expect(ownerOptions.map((o) => o.code)).toEqual([
      'RAW_PROVIDER',
      'TRADUTOR',
      'CLEAN_REDRAW',
      'TYPESET',
      'REVISOR_QC',
      'MANAGER'
    ]);
    expect(managerOptions.map((o) => o.code)).toEqual([
      'RAW_PROVIDER',
      'TRADUTOR',
      'CLEAN_REDRAW',
      'TYPESET',
      'REVISOR_QC'
    ]);
    expect(ownerOptions.some((o) => /upload|administrador/i.test(o.label))).toBe(false);
  });

  it('resolves all 5 editorial roles + Gerente and supports multi-area invites (#174)', () => {
    const trad = resolveInviteCreationPlan({
      callerRole: 'OWNER',
      rawRole: 'TRADUTOR',
      hoursRaw: '48',
      submittedPositionIds: [],
      scanPositions: SAMPLE_POSITIONS
    });
    expect(trad).toMatchObject({
      ok: true,
      dbRole: 'MEMBER',
      hours: 48,
      positionIds: ['22222222-2222-4222-8222-222222222222']
    });

    // Legacy Typer column matches TYPESET canonical invite code
    const typeset = resolveInviteCreationPlan({
      callerRole: 'ADMIN',
      rawRole: 'TYPESET',
      hoursRaw: '24',
      submittedPositionIds: [],
      scanPositions: SAMPLE_POSITIONS
    });
    expect(typeset).toMatchObject({
      ok: true,
      dbRole: 'MEMBER',
      positionIds: ['44444444-4444-4444-8444-444444444444']
    });

    // Multi-area: Tradutor + Typeset
    const multi = resolveInviteCreationPlan({
      callerRole: 'OWNER',
      rawRole: 'TRADUTOR',
      hoursRaw: '72',
      submittedPositionIds: ['44444444-4444-4444-8444-444444444444'],
      scanPositions: SAMPLE_POSITIONS
    });
    expect(multi).toMatchObject({
      ok: true,
      dbRole: 'MEMBER',
      positionIds: [
        '22222222-2222-4222-8222-222222222222',
        '44444444-4444-4444-8444-444444444444'
      ]
    });

    // OWNER inviting Gerente
    const mgr = resolveInviteCreationPlan({
      callerRole: 'OWNER',
      rawRole: 'MANAGER',
      hoursRaw: '24',
      submittedPositionIds: [],
      scanPositions: SAMPLE_POSITIONS
    });
    expect(mgr).toMatchObject({
      ok: true,
      dbRole: 'ADMIN',
      positionIds: []
    });
  });

  it('blocks privilege escalation, legacy UPLOADER, non-staff callers, and foreign position_ids', () => {
    // Manager cannot invite Gerente (MANAGER or ADMIN)
    expect(
      resolveInviteCreationPlan({
        callerRole: 'ADMIN',
        rawRole: 'MANAGER',
        hoursRaw: '24',
        submittedPositionIds: [],
        scanPositions: SAMPLE_POSITIONS
      })
    ).toMatchObject({ ok: false, status: 403 });

    expect(
      resolveInviteCreationPlan({
        callerRole: 'ADMIN',
        rawRole: 'ADMIN',
        hoursRaw: '24',
        submittedPositionIds: [],
        scanPositions: SAMPLE_POSITIONS
      })
    ).toMatchObject({ ok: false, status: 403 });

    // Staff/MEMBER cannot invite at all
    expect(
      resolveInviteCreationPlan({
        callerRole: 'MEMBER',
        rawRole: 'TRADUTOR',
        hoursRaw: '24',
        submittedPositionIds: [],
        scanPositions: SAMPLE_POSITIONS
      })
    ).toMatchObject({ ok: false, status: 403 });

    // OWNER target role is forbidden
    expect(
      resolveInviteCreationPlan({
        callerRole: 'OWNER',
        rawRole: 'OWNER',
        hoursRaw: '24',
        submittedPositionIds: [],
        scanPositions: SAMPLE_POSITIONS
      })
    ).toMatchObject({ ok: false, status: 403 });

    // UPLOADER / SITE_ADMIN / ADMINISTRADOR / unknown rejected with 400
    for (const badRole of ['UPLOADER', 'SITE_ADMIN', 'ADMINISTRADOR', 'UNKNOWN']) {
      expect(
        resolveInviteCreationPlan({
          callerRole: 'OWNER',
          rawRole: badRole,
          hoursRaw: '24',
          submittedPositionIds: [],
          scanPositions: SAMPLE_POSITIONS
        })
      ).toMatchObject({ ok: false, status: 400 });
    }

    // Foreign scan position_id rejected with 400
    expect(
      resolveInviteCreationPlan({
        callerRole: 'OWNER',
        rawRole: 'TRADUTOR',
        hoursRaw: '24',
        submittedPositionIds: ['99999999-9999-4999-8999-999999999999'],
        scanPositions: SAMPLE_POSITIONS
      })
    ).toMatchObject({ ok: false, status: 400 });

    // Invalid non-UUID position_id rejected with 400
    const fd = new FormData();
    fd.append('position_ids', 'not-a-uuid');
    const parsedBad = extractInvitePositionIds(fd);
    expect(parsedBad.invalidFound).toBe(true);
    expect(
      resolveInviteCreationPlan({
        callerRole: 'OWNER',
        rawRole: 'TRADUTOR',
        hoursRaw: '24',
        submittedPositionIds: parsedBad.ids,
        invalidPositionIdFound: parsedBad.invalidFound,
        scanPositions: SAMPLE_POSITIONS
      })
    ).toMatchObject({ ok: false, status: 400 });
  });

  it('prevents application role tampering and MANAGER-to-ADMIN escalation', () => {
    expect(
      validateReviewApplicationRole({
        callerRole: 'OWNER',
        action: 'APPROVE',
        addToTeam: true,
        initialRole: 'UPLOADER'
      })
    ).toMatchObject({ ok: false, status: 400 });

    expect(
      validateReviewApplicationRole({
        callerRole: 'ADMIN',
        action: 'APPROVE',
        addToTeam: true,
        initialRole: 'ADMIN'
      })
    ).toMatchObject({ ok: false, status: 403 });

    expect(
      validateReviewApplicationRole({
        callerRole: 'OWNER',
        action: 'APPROVE',
        addToTeam: true,
        initialRole: 'ADMIN'
      })
    ).toEqual({ ok: true, initialRole: 'ADMIN' });

    expect(
      validateReviewApplicationRole({
        callerRole: 'ADMIN',
        action: 'APPROVE',
        addToTeam: true,
        initialRole: 'MEMBER'
      })
    ).toEqual({ ok: true, initialRole: 'MEMBER' });
  });

  it('formats active invites, /convite/[code], and role titles consistently while keeping legacy compatibility', () => {
    expect(formatInvitePositionDisplayName('Typer')).toBe('Typeset');
    expect(formatInviteGrantedSummary('ADMIN', [])).toBe('Gerente da Scan');
    expect(
      formatInviteGrantedSummary('MEMBER', [
        { name: 'Tradutor' },
        { name: 'Typer' }
      ])
    ).toBe('Tradutor + Typeset');
    // Legacy invite with no position_ids
    expect(formatInviteGrantedSummary('MEMBER', [])).toBe('Staff da Scan');
    expect(formatInviteGrantedSummary('UPLOADER', [])).toBe('Staff da Scan');

    const enriched = enrichInvitesWithPositions(
      [
        {
          id: 'inv-1',
          role: 'MEMBER',
          position_id: null,
          position_ids: ['44444444-4444-4444-8444-444444444444']
        },
        {
          id: 'inv-legacy',
          role: 'MEMBER',
          position_id: null,
          position_ids: []
        }
      ],
      SAMPLE_POSITIONS
    );
    expect(enriched[0].positions).toEqual([
      { id: '44444444-4444-4444-8444-444444444444', name: 'Typer' }
    ]);
    expect(enriched[1].positions).toEqual([]);

    expect(formatScanRoleTitle('ADMIN', null, 'Project Nox', 'de')).toBe('Gerente de Project Nox');
    expect(formatScanRoleTitle('UPLOADER', null, 'Project Nox', 'da')).toBe('Staff da Project Nox');
    expect(formatScanBadgeText('ADMIN', null, 'Project Nox')).toBe('Gerente · Project Nox');
    expect(formatScanBadgeText('UPLOADER', null, 'Project Nox')).toBe('Staff · Project Nox');
  });
});
