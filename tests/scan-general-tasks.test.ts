import { beforeEach, describe, expect, it, vi } from 'vitest';
import { PGlite } from '@electric-sql/pglite';
import { readFileSync } from 'node:fs';
import { resolve } from 'node:path';

let activeDb: PGlite;

vi.mock('$lib/server/yugabyte', () => ({
  executeYugabyteSql: vi.fn(async (sql: string, params: unknown[] = []) => {
    const res = await activeDb.query(sql, params as any[]);
    return { rows: res.rows as any[], rowCount: res.affectedRows ?? res.rows.length };
  }),
  withYugabyteReadSession: vi.fn(async (_env: any, fn: (env: any) => Promise<any>) => fn(_env))
}));

import { actions } from '../src/routes/scan/+page.server';

const ids = {
  scan: '50000000-0000-4000-8000-000000000001',
  owner: '50000000-0000-4000-8000-000000000002',
  memberA: '50000000-0000-4000-8000-000000000003',
  memberB: '50000000-0000-4000-8000-000000000004',
  outsider: '50000000-0000-4000-8000-000000000005',
  stage: '50000000-0000-4000-8000-000000000006',
  deletedStage: '50000000-0000-4000-8000-000000000099',
  chapterTask: '50000000-0000-4000-8000-000000000011',
  generalTask: '50000000-0000-4000-8000-000000000012',
  overdueTask: '50000000-0000-4000-8000-000000000013',
  orphanRefTask: '50000000-0000-4000-8000-000000000014'
};

function makeReq(fields: Record<string, string>) {
  const fd = new FormData();
  for (const [k, v] of Object.entries(fields)) fd.set(k, v);
  return new Request('https://projectnox.org/scan', { method: 'POST', body: fd });
}

describe('P0 general tasks (scan_tasks) full lifecycle & recurrence prevention', () => {
  beforeEach(async () => {
    activeDb = new PGlite();
    await activeDb.exec(`
      CREATE TABLE public.scan_members (
        scan_id uuid NOT NULL,
        user_id uuid NOT NULL,
        role text NOT NULL,
        hidden_by_admin boolean NOT NULL DEFAULT false,
        PRIMARY KEY (scan_id, user_id)
      );
      CREATE TABLE public.scan_member_positions (scan_id uuid NOT NULL, user_id uuid NOT NULL, position_id uuid NOT NULL);
      CREATE TABLE public.scan_workflow_stages (
        id uuid PRIMARY KEY, scan_id uuid NOT NULL, name text NOT NULL, slug text NOT NULL,
        display_order integer NOT NULL, is_active boolean NOT NULL DEFAULT true, allowed_position_ids uuid[]
      );
      CREATE TABLE public.scan_tasks (
        id uuid PRIMARY KEY DEFAULT gen_random_uuid(),
        scan_id uuid NOT NULL,
        work_id uuid,
        chapter_id uuid,
        stage_id uuid,
        title text NOT NULL,
        description text,
        assigned_to uuid,
        created_by uuid NOT NULL,
        priority text NOT NULL DEFAULT 'NORMAL',
        status text NOT NULL DEFAULT 'TODO',
        due_at timestamptz,
        completed_at timestamptz,
        created_at timestamptz NOT NULL DEFAULT now(),
        updated_at timestamptz NOT NULL DEFAULT now()
      );
      CREATE TABLE public.scan_activity (
        id uuid PRIMARY KEY DEFAULT gen_random_uuid(), scan_id uuid NOT NULL, user_id uuid,
        action text NOT NULL, details jsonb NOT NULL DEFAULT '{}'::jsonb, created_at timestamptz NOT NULL DEFAULT now()
      );
      CREATE TABLE public.scan_notifications (
        id uuid PRIMARY KEY DEFAULT gen_random_uuid(), scan_id uuid NOT NULL, user_id uuid NOT NULL,
        type text NOT NULL, title text NOT NULL, body text NOT NULL, deep_link text, created_at timestamptz NOT NULL DEFAULT now()
      );
      CREATE TABLE public.scan_production_chapters (
        id uuid PRIMARY KEY, scan_id uuid NOT NULL, target_chapter_id uuid, current_stage_slug text, updated_at timestamptz
      );
    `);

    await activeDb.exec(readFileSync(resolve('yugabyte/migrations/20261002230000_scan_task_transitions_ysql.sql'), 'utf8'));
    await activeDb.exec(readFileSync(resolve('yugabyte/migrations/20261203120000_scan_tasks_legacy_resilience.sql'), 'utf8'));

    await activeDb.query(
      `INSERT INTO public.scan_members (scan_id, user_id, role) VALUES ($1, $2, 'OWNER'), ($1, $3, 'MEMBER'), ($1, $4, 'MEMBER')`,
      [ids.scan, ids.owner, ids.memberA, ids.memberB]
    );
    await activeDb.query(
      `INSERT INTO public.scan_workflow_stages (id, scan_id, name, slug, display_order, is_active, allowed_position_ids)
       VALUES ($1, $2, 'Clean/Redraw', 'clean_redraw', 3, true, '{}'::uuid[])`,
      [ids.stage, ids.scan]
    );

    await activeDb.query(
      `INSERT INTO public.scan_tasks (id, scan_id, work_id, chapter_id, stage_id, title, assigned_to, created_by, priority, status, due_at)
       VALUES
         ($1, $2, gen_random_uuid(), gen_random_uuid(), $3, 'Tarefa com Capítulo', NULL, $4, 'HIGH', 'TODO', now() + interval '1 day'),
         ($5, $2, NULL, NULL, NULL, 'Tarefa Geral Livre', NULL, $4, 'NORMAL', 'TODO', NULL),
         ($6, $2, NULL, NULL, $3, 'Tarefa Atrasada 80d', $7, $4, 'HIGH', 'IN_PROGRESS', now() - interval '80 days'),
         ($8, $2, NULL, NULL, $9, 'Tarefa Referencia Orfa', $7, $4, 'HIGH', 'IN_PROGRESS', now() - interval '10 days')`,
      [ids.chapterTask, ids.scan, ids.stage, ids.owner, ids.generalTask, ids.overdueTask, ids.memberA, ids.orphanRefTask, ids.deletedStage]
    );
  });

  it('supports claim, release, re-claim by another member, complete, cancel, and authorized delete', async () => {
    // 1. memberA claims unlinked general task
    const claimRes = await actions.claimTask({
      request: makeReq({ task_id: ids.generalTask }),
      locals: { user: { id: ids.memberA }, role: 'MEMBER' }
    } as any);
    expect((claimRes as any).success).toBe(true);

    // 2. Concurrent claim by memberB fails cleanly
    const raceRes: any = await actions.claimTask({
      request: makeReq({ task_id: ids.generalTask }),
      locals: { user: { id: ids.memberB }, role: 'MEMBER' }
    } as any);
    expect(raceRes.status).toBe(409);

    // 3. Double click idempotent claim by memberA succeeds
    const dblRes = await actions.claimTask({
      request: makeReq({ task_id: ids.generalTask }),
      locals: { user: { id: ids.memberA }, role: 'MEMBER' }
    } as any);
    expect((dblRes as any).success).toBe(true);

    // 4. Release by memberA returns to TODO / unassigned
    const relRes = await actions.releaseTask({
      request: makeReq({ task_id: ids.generalTask, reason: 'Trocando tarefa' }),
      locals: { user: { id: ids.memberA }, role: 'MEMBER' }
    } as any);
    expect((relRes as any).success).toBe(true);
    const afterRel = await activeDb.query<{ status: string; assigned_to: string | null }>(
      `SELECT status, assigned_to FROM public.scan_tasks WHERE id = $1`,
      [ids.generalTask]
    );
    expect(afterRel.rows[0]).toEqual({ status: 'TODO', assigned_to: null });

    // 5. Re-claim by memberB & complete
    const reclaimRes = await actions.claimTask({
      request: makeReq({ task_id: ids.generalTask }),
      locals: { user: { id: ids.memberB }, role: 'MEMBER' }
    } as any);
    expect((reclaimRes as any).success).toBe(true);

    // Unauthorized complete by memberA (no longer assignee) -> 403
    const unauthDone: any = await actions.updateTaskStatus({
      request: makeReq({ task_id: ids.generalTask, status: 'DONE' }),
      locals: { user: { id: ids.memberA }, role: 'MEMBER' }
    } as any);
    expect(unauthDone.status).toBe(403);

    // Assignee completes
    const doneRes = await actions.updateTaskStatus({
      request: makeReq({ task_id: ids.generalTask, status: 'DONE' }),
      locals: { user: { id: ids.memberB }, role: 'MEMBER' }
    } as any);
    expect((doneRes as any).success).toBe(true);
    const afterDone = await activeDb.query<{ status: string }>(
      `SELECT status FROM public.scan_tasks WHERE id = $1`,
      [ids.generalTask]
    );
    expect(afterDone.rows[0].status).toBe('DONE');
  });

  it('releases overdue and orphaned-stage tasks cleanly and enforces deleteTask RBAC', async () => {
    // Release overdue 80d task
    const relOverdue = await actions.releaseTask({
      request: makeReq({ task_id: ids.overdueTask, reason: 'Limpeza tarefa atrasada' }),
      locals: { user: { id: ids.memberA }, role: 'MEMBER' }
    } as any);
    expect((relOverdue as any).success).toBe(true);

    // Release & re-claim task with deleted/orphaned stage_id
    const relOrphan = await actions.releaseTask({
      request: makeReq({ task_id: ids.orphanRefTask, reason: 'Referencia orfa' }),
      locals: { user: { id: ids.owner }, role: 'MEMBER' }
    } as any);
    expect((relOrphan as any).success).toBe(true);
    const reclaimOrphan = await actions.claimTask({
      request: makeReq({ task_id: ids.orphanRefTask }),
      locals: { user: { id: ids.memberB }, role: 'MEMBER' }
    } as any);
    expect((reclaimOrphan as any).success).toBe(true);

    // Unauthorized member delete -> 403; outsider -> 403
    const forbiddenDel: any = await actions.deleteTask({
      request: makeReq({ task_id: ids.chapterTask }),
      locals: { user: { id: ids.memberA }, role: 'MEMBER' }
    } as any);
    expect(forbiddenDel.status).toBe(403);

    const outsiderDel: any = await actions.deleteTask({
      request: makeReq({ task_id: ids.chapterTask }),
      locals: { user: { id: ids.outsider }, role: 'MEMBER' }
    } as any);
    expect(outsiderDel.status).toBe(403);

    // Cancel & authorized delete by OWNER
    const cancelRes = await actions.updateTaskStatus({
      request: makeReq({ task_id: ids.overdueTask, status: 'CANCELLED' }),
      locals: { user: { id: ids.owner }, role: 'MEMBER' }
    } as any);
    expect((cancelRes as any).success).toBe(true);

    const ownerDel = await actions.deleteTask({
      request: makeReq({ task_id: ids.overdueTask }),
      locals: { user: { id: ids.owner }, role: 'MEMBER' }
    } as any);
    expect((ownerDel as any).success).toBe(true);
    const gone = await activeDb.query(`SELECT id FROM public.scan_tasks WHERE id = $1`, [ids.overdueTask]);
    expect(gone.rows).toHaveLength(0);
  });

  it('wires general tasks (type !== stage) cleanly in TasksTab, ScanHome, and ReleaseStageModal', () => {
    const tasksTabSrc = readFileSync(resolve('src/routes/scan/components/TasksTab.svelte'), 'utf8');
    const scanHomeSrc = readFileSync(resolve('src/routes/scan/components/ScanHome.svelte'), 'utf8');
    const releaseModalSrc = readFileSync(resolve('src/routes/scan/components/ReleaseStageModal.svelte'), 'utf8');

    expect(tasksTabSrc).toContain("submitScanAction('releaseTask'");
    expect(tasksTabSrc).toContain("submitScanAction('claimTask'");
    expect(tasksTabSrc).toContain("submitScanAction('deleteTask'");
    expect(tasksTabSrc).toContain("submitScanAction('updateTaskStatus'");
    expect(tasksTabSrc).toContain('handleOverrideTaskSubmit');
    expect(tasksTabSrc).toContain("item.status !== 'DONE' && item.status !== 'CANCELLED'");
    expect(scanHomeSrc).toContain("submitScanAction('releaseTask'");
    expect(scanHomeSrc).toContain("submitScanAction('deleteTask'");
    expect(releaseModalSrc).toContain("targetType = 'stage'");
  });
});
