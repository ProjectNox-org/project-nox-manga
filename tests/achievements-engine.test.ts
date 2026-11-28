import { describe, expect, it } from 'vitest';
import { readFileSync } from 'node:fs';
const read=(p:string)=>readFileSync(new URL(`../${p}`, import.meta.url),'utf8');
describe('achievements engine',()=>{
  it('defines metrics, evaluator, events and unique gate',()=>{
    const sql=read('supabase/migrations/20261128190000_achievements_engine.sql');
    for (const t of ['achievement_metrics','evaluate_achievements','achievement_unlock_events','member_achievements','xp_awards','ACHIEVEMENT','ON CONFLICT DO NOTHING']) expect(sql).toContain(t);
  });
  it('retires duplicated legacy achievements with traceability',()=>{
    const sql=read('supabase/migrations/20261128190100_achievements_dedup.sql');
    expect(sql).toContain('canonical_id'); expect(sql).toContain('retired_at');
    expect(sql).toContain('achievement_dedup_audit'); expect(sql).toContain("'reader_5'");
  });
  it('recreates the four evaluation triggers',()=>{
    const sql=read('supabase/migrations/20261128190200_achievements_triggers.sql');
    for (const t of ['ach_eval_reading','ach_eval_library','ach_eval_comments','ach_eval_members']) expect(sql).toContain(t);
  });
  it('pending endpoint requires authentication and acks consumed events',()=>{
    const api=read('src/routes/api/achievements/pending/+server.ts');
    expect(api).toContain("status: 401"); expect(api).toContain('seen_at IS NULL');
    expect(api).toContain('UPDATE achievement_unlock_events');
  });
  it('notifier chains amber popup with the existing purple XP popup',()=>{
    const ui=read('src/lib/components/AchievementNotifier.svelte');
    expect(ui).toContain('Conquista desbloqueada!');
    expect(ui).toContain('__noxTriggerXpReward');
    expect(ui).toContain('prefers-reduced-motion');
  });
});
