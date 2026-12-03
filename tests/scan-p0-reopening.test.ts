import { describe, expect, it, vi, beforeEach } from 'vitest';
import { readFileSync } from 'node:fs';
import { resolve } from 'node:path';

const mocks = vi.hoisted(() => ({
  executeYugabyteSql: vi.fn(async (): Promise<{ rows: any[]; rowCount: number }> => ({ rows: [], rowCount: 0 })),
  createScanNotification: vi.fn(async () => ({ notificationId: 'notif-1', deduped: false, emailQueued: true }))
}));

vi.mock('$lib/server/yugabyte', () => ({
  executeYugabyteSql: mocks.executeYugabyteSql
}));

vi.mock('$lib/server/scan-notifications', () => ({
  createScanNotification: mocks.createScanNotification
}));

import {
  canExtendStageDeadline,
  formatBrtDate,
  getClaimDeadlineOptions,
  getExtendDeadlineOptions,
  getExtensionBlockedReason,
  getSaoPauloDateKey,
  getStageDeadlineBounds
} from '../src/lib/scan-deadlines';
import {
  findEligibleUsersForWorkflowStage,
  notifyChapterPublished,
  notifyStageReleasedToQueue
} from '../src/lib/server/scan-pipeline-notifications';

function readRepo(relPath: string): string {
  return readFileSync(resolve(process.cwd(), relPath), 'utf8');
}

describe('P0 Reopening — BRT Deadline & Extension Rules', () => {
  it('computes D+0..D+3 BRT dates accurately across UTC midnight', () => {
    // 2026-12-03T01:30:00Z is still 2026-12-02 22:30 BRT
    const baseMs = Date.parse('2026-12-03T01:30:00Z');
    expect(getSaoPauloDateKey(new Date(baseMs))).toBe('2026-12-02');

    const opts = getClaimDeadlineOptions(baseMs);
    expect(opts).toHaveLength(4);
    expect(opts[0]).toMatchObject({
      offset: 0,
      shortDate: '02/12',
      fullDate: '02/12/2026',
      dueIso: '2026-12-02T23:59:59-03:00'
    });
    expect(opts[3]).toMatchObject({
      offset: 3,
      shortDate: '05/12',
      fullDate: '05/12/2026',
      dueIso: '2026-12-05T23:59:59-03:00'
    });
  });

  it('allows multi-step extensions strictly up to original claimed_at + 3 days BRT', () => {
    const claimedAt = new Date(Date.now() - 2 * 3600_000).toISOString();
    const anchorYmd = getSaoPauloDateKey(new Date(claimedAt));
    const sameDayDue = `${anchorYmd}T23:59:59-03:00`;

    // Claimed with D+0 due -> remaining options D+1, D+2, D+3 (even after 2 extensions!)
    const stage = {
      id: 'st-1',
      status: 'IN_PROGRESS',
      claimed_at: claimedAt,
      due_at: sameDayDue,
      extension_count: 2
    };

    const extendOpts = getExtendDeadlineOptions(stage);
    expect(extendOpts.length).toBe(3);
    expect(canExtendStageDeadline(stage)).toBe(true);
    expect(getExtensionBlockedReason(stage)).toBeNull();

    // Once due reaches D+3 anchor, extension must be blocked
    const bounds = getStageDeadlineBounds(stage);
    const maxStage = {
      ...stage,
      due_at: `${bounds.maxYmd}T23:59:59-03:00`,
      extension_count: 1
    };
    expect(getExtendDeadlineOptions(maxStage)).toEqual([]);
    expect(canExtendStageDeadline(maxStage)).toBe(false);
    expect(getExtensionBlockedReason(maxStage)).toContain('D+3');
  });

  it('blocks extension when deadline is already expired', () => {
    const expired = {
      id: 'st-exp',
      status: 'IN_PROGRESS',
      claimed_at: '2026-12-01T12:00:00Z',
      due_at: '2026-12-01T23:59:59-03:00',
      extension_count: 0
    };
    expect(canExtendStageDeadline(expired)).toBe(false);
    expect(getExtensionBlockedReason(expired)).toContain('expirou');
    expect(formatBrtDate('2026-12-01T23:59:59-03:00')).toBe('01/12/2026');
  });
});

describe('P0 Reopening — Code Architecture & Guardrails Verification', () => {
  it('loads all stage statuses on initial Home entry and uses chapterId in note deep-links', () => {
    const serverSrc = readRepo('src/routes/scan/+page.server.ts');
    expect(serverSrc).not.toContain("if (isHome) {\n      stageQuery += \" AND cs.status IN ('AVAILABLE'");
    expect(serverSrc).toContain('notifyStageReleasedToQueue');
    expect(serverSrc).toContain('notifyStageDeadlineExtended');
    expect(serverSrc).toContain('notifyChapterPublished');
    expect(serverSrc).toContain('tab=capitulo&chapterId=${productionChapterId}');
  });

  it('prevents notification mark-read redirect and wires explicit navigation back to site', () => {
    const inboxSrc = readRepo('src/routes/scan/components/InboxTab.svelte');
    expect(inboxSrc).not.toContain('invalidateAll()');
    expect(inboxSrc).toContain("BroadcastChannel('nox_notifications')");

    const pageSrc = readRepo('src/routes/scan/+page.svelte');
    expect(pageSrc).toContain('Voltar ao site');
    expect(pageSrc).toContain('desktop-utility-bell-btn');
    expect(pageSrc).toContain('nox-mobile-chat-open');
    expect(pageSrc).toContain('chapterStages={data.chapterStages || []}');

    const sidebarSrc = readRepo('src/routes/scan/components/ScanSidebar.svelte');
    expect(sidebarSrc).toContain('href="/"');
    expect(sidebarSrc).toContain('Voltar ao site');
  });

  it('restores 6-column horizontal Fluxo Editorial diagram and action modals without window.confirm', () => {
    const detailsSrc = readRepo('src/routes/scan/components/ChapterDetailsView.svelte');
    expect(detailsSrc).toContain('desktop-pipeline-flow-scroll');
    expect(detailsSrc).not.toContain('.desktop-pipeline-flow > :global(.flow-connector)');
    expect(detailsSrc).not.toContain('grid-template-columns: repeat(3');
    expect(detailsSrc).toContain('ClaimStageModal');
    expect(detailsSrc).toContain('ExtendStageModal');
    expect(detailsSrc).toContain('ReleaseStageModal');
    expect(detailsSrc).toContain('DeleteChapterModal');

    const edSrc = readRepo('src/routes/scan/components/EditorialStageWorkspace.svelte');
    expect(edSrc).not.toContain('!confirm(');
    expect(edSrc).toContain('ClaimStageModal');
    expect(edSrc).toContain('ReleaseStageModal');
    expect(edSrc).toContain('ExtendStageModal');
    expect(edSrc).toContain('DeleteChapterModal');

    const tasksSrc = readRepo('src/routes/scan/components/TasksTab.svelte');
    expect(tasksSrc).toContain('canExtendStageDeadline');
    expect(tasksSrc).toContain('ClaimStageModal');
    expect(tasksSrc).toContain('DeleteChapterModal');
  });

  it('hardens mobile chat viewport sizing, smart scroll, and profile/mention links', () => {
    const chatSrc = readRepo('src/routes/scan/components/ChatTab.svelte');
    expect(chatSrc).toContain('visualViewport');
    expect(chatSrc).toContain('nox-mobile-keyboard-open');
    expect(chatSrc).toContain('hasUnseenWhileScrolledUp');
    expect(chatSrc).toContain('Novas mensagens');
    expect(chatSrc).toContain('/u/{authorUsername}');
    expect(chatSrc).toContain('/u/{segment.username}');
  });

  it('unifies scan-autodrop role eligibility matching', () => {
    const autoSrc = readRepo('src/routes/api/internal/scan-autodrop/+server.ts');
    expect(autoSrc).toContain('findEligibleUsersForWorkflowStage');
  });
});

describe('P0 Reopening — Pipeline Notification Dispatchers', () => {
  beforeEach(() => {
    mocks.executeYugabyteSql.mockReset();
    mocks.createScanNotification.mockReset();
  });

  it('matches Typer / Typeset and Clean / Redraw aliases cleanly in findEligibleUsersForWorkflowStage', async () => {
    mocks.executeYugabyteSql.mockResolvedValueOnce({
      rows: [
        {
          user_id: 'u-typer',
          role: 'MEMBER',
          allowed_position_ids: [],
          position_ids: [],
          position_names: ['typer']
        },
        {
          user_id: 'u-cleaner',
          role: 'MEMBER',
          allowed_position_ids: [],
          position_ids: [],
          position_names: ['clean / redraw']
        },
        {
          user_id: 'u-raw',
          role: 'MEMBER',
          allowed_position_ids: [],
          position_ids: [],
          position_names: ['raw provider']
        }
      ],
      rowCount: 3
    });

    const typerMatches = await findEligibleUsersForWorkflowStage('scan-1', 'ws-typeset', 'typeset');
    expect(typerMatches).toEqual(['u-typer']);
  });

  it('notifies eligible members on releaseStage and chapter contributors on publishProductionChapter', async () => {
    // 1. releaseStage -> query stage, context, eligible members
    mocks.executeYugabyteSql
      .mockResolvedValueOnce({
        rows: [
          {
            scan_id: 'scan-1',
            production_chapter_id: 'pch-1',
            workflow_stage_id: 'ws-trad',
            slug: 'traducao',
            name: 'Tradução',
            availability_version: 2
          }
        ],
        rowCount: 1
      })
      .mockResolvedValueOnce({
        rows: [{ chapter_number: 10, chapter_label: null, work_title: 'Obra Teste', scan_name: 'Scan QA', scan_slug: 'scan-qa' }],
        rowCount: 1
      })
      .mockResolvedValueOnce({
        rows: [
          { user_id: 'actor-1', role: 'MEMBER', allowed_position_ids: [], position_ids: [], position_names: ['tradutor'] },
          { user_id: 'trad-2', role: 'MEMBER', allowed_position_ids: [], position_ids: [], position_names: ['tradutor'] }
        ],
        rowCount: 2
      });

    await notifyStageReleasedToQueue({ stageId: 'cs-1', actorId: 'actor-1', reason: 'Sem tempo' });
    expect(mocks.createScanNotification).toHaveBeenCalledTimes(1);
    expect(mocks.createScanNotification).toHaveBeenCalledWith(
      expect.objectContaining({
        recipientUserId: 'trad-2',
        type: 'STAGE_READY',
        eventCategory: 'PIPELINE'
      })
    );

    mocks.createScanNotification.mockClear();

    // 2. publish -> context + contributors excluding actor
    mocks.executeYugabyteSql
      .mockResolvedValueOnce({
        rows: [{ chapter_number: 10, chapter_label: null, work_title: 'Obra Teste', scan_name: 'Scan QA', scan_slug: 'scan-qa' }],
        rowCount: 1
      })
      .mockResolvedValueOnce({
        rows: [{ user_id: 'actor-1' }, { user_id: 'raw-1' }, { user_id: 'type-1' }],
        rowCount: 3
      });

    await notifyChapterPublished({ scanId: 'scan-1', productionChapterId: 'pch-1', actorId: 'actor-1' });
    expect(mocks.createScanNotification).toHaveBeenCalledTimes(2);
  });

  it('populates chat role mentions and autocomplete positions on direct ?tab=chat navigation and SPA transitions', async () => {
    const { readFileSync } = await import('node:fs');
    const chatSrc = readFileSync('src/routes/scan/components/ChatTab.svelte', 'utf8');
    const pageServerSrc = readFileSync('src/routes/scan/+page.server.ts', 'utf8');

    expect(chatSrc).toContain('let effectivePositions = $derived.by');
    expect(chatSrc).toContain('for (const p of effectivePositions)');
    expect(pageServerSrc).toContain('scan_chat_positions_ysql');
    expect(pageServerSrc).toContain("requestedTab === 'chat'");
  });
});
