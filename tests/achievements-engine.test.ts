import { describe, expect, it, vi, beforeEach, afterEach } from 'vitest';
import { readFileSync } from 'node:fs';
import { RewardToastQueue } from '../src/lib/reward-toast-queue';

const read = (p: string) => readFileSync(new URL(`../${p}`, import.meta.url), 'utf8');

describe('RewardToastQueue coordination', () => {
  beforeEach(() => {
    vi.useFakeTimers();
  });

  afterEach(() => {
    vi.useRealTimers();
  });

  it('shows gold achievement toast first, then original purple XP toast, and only ACKs after both finish', async () => {
    const acked: number[] = [];
    const queue = new RewardToastQueue(
      { goldMs: 2600, purpleMs: 4500, gapMs: 180 },
      () => false
    );

    const phases: string[] = [];
    queue.subscribe((snap) => phases.push(snap.phase));

    queue.enqueueAchievement({
      eventId: 101,
      achievementId: 'first_avatar',
      title: 'Rosto no Abismo',
      xp: 100,
      onAck: async (id) => {
        acked.push(id);
        return true;
      }
    });

    // Immediately enters gold phase, not yet acked
    expect(queue.getSnapshot().phase).toBe('achievement_gold');
    expect(queue.getSnapshot().activeAchievement?.title).toBe('Rosto no Abismo');
    expect(queue.getSnapshot().activeXp).toBeNull();
    expect(acked).toEqual([]);

    // Gold completes -> enters brief gap with neither overlapping
    await vi.advanceTimersByTimeAsync(2600);
    expect(queue.getSnapshot().activeAchievement).toBeNull();
    expect(queue.getSnapshot().activeXp).toBeNull();
    expect(acked).toEqual([]);

    // Gap completes -> purple XP toast appears, still not acked until purple ends
    await vi.advanceTimersByTimeAsync(180);
    expect(queue.getSnapshot().phase).toBe('achievement_purple');
    expect(queue.getSnapshot().activeXp?.amount).toBe(100);
    expect(queue.getSnapshot().activeXp?.title).toContain('Rosto no Abismo');
    expect(acked).toEqual([]);

    // Purple completes -> ACK is sent now
    await vi.advanceTimersByTimeAsync(4500);
    expect(queue.getSnapshot().phase).toBe('idle');
    expect(acked).toEqual([101]);
    expect(phases).toContain('achievement_gold');
    expect(phases).toContain('achievement_purple');
  });

  it('queues multiple simultaneous achievements without overlap or drops', async () => {
    const acked: number[] = [];
    const seenOrder: string[] = [];
    const queue = new RewardToastQueue(
      { goldMs: 1000, purpleMs: 1000, gapMs: 100 },
      () => false
    );

    queue.subscribe((snap) => {
      const label =
        snap.phase === 'achievement_gold' && snap.activeAchievement
          ? `gold:${snap.activeAchievement.achievementId}`
          : (snap.phase === 'achievement_purple' || snap.phase === 'xp_purple') && snap.activeXp
            ? `purple:${snap.activeXp.amount}`
            : null;
      if (label && seenOrder[seenOrder.length - 1] !== label) {
        seenOrder.push(label);
      }
    });

    const onAck = async (id: number) => {
      acked.push(id);
      return true;
    };

    queue.enqueueAchievement({ eventId: 1, achievementId: 'a1', title: 'Um', xp: 50, onAck });
    queue.enqueueAchievement({ eventId: 2, achievementId: 'a2', title: 'Dois', xp: 75, onAck });
    // Duplicate enqueue of same eventId must be ignored
    expect(queue.enqueueAchievement({ eventId: 2, achievementId: 'a2', title: 'Dois', xp: 75, onAck })).toBe(false);
    queue.enqueueXp(150, 'Capítulo concluído!');

    await vi.advanceTimersByTimeAsync(10_000);

    expect(acked).toEqual([1, 2]);
    expect(seenOrder).toEqual([
      'gold:a1',
      'purple:50',
      'gold:a2',
      'purple:75',
      'purple:150'
    ]);
    expect(queue.getSnapshot().phase).toBe('idle');
  });

  it('respects prefers-reduced-motion durations and allows re-enqueue when ACK fails', async () => {
    const queue = new RewardToastQueue(
      { goldMs: 2600, purpleMs: 4500, goldReducedMs: 500, purpleReducedMs: 500, gapMs: 50 },
      () => true
    );

    queue.enqueueAchievement({
      eventId: 55,
      achievementId: 'profile_setup',
      title: 'Identidade Forjada',
      xp: 75,
      onAck: async () => false
    });

    await vi.advanceTimersByTimeAsync(1200);
    expect(queue.getSnapshot().phase).toBe('idle');
    // Since ACK returned false, event 55 can be recovered on next fetch
    expect(
      queue.enqueueAchievement({
        eventId: 55,
        achievementId: 'profile_setup',
        title: 'Identidade Forjada',
        xp: 75
      })
    ).toBe(true);
  });
});

describe('achievements engine & contracts', () => {
  it('defines complete engine migration, time tracking, owner reset, and dedup', () => {
    const sql = read('supabase/migrations/20261128200000_achievements_complete_engine.sql');
    for (const token of [
      'achievement_metrics',
      'evaluate_achievements',
      'record_reading_heartbeat',
      'reading_time_sessions',
      'member_achievement_activities',
      'reading_sync_events',
      'ux_xp_achievement_once',
      'pg_advisory_xact_lock',
      'achievement_user_resets'
    ]) {
      expect(sql).toContain(token);
    }
  });

  it('aligns AchievementNotifier and XpProgressionToast on the same region and queue', () => {
    const notifier = read('src/lib/components/AchievementNotifier.svelte');
    const xpToast = read('src/lib/components/XpProgressionToast.svelte');
    expect(notifier).toContain('CONQUISTA DESBLOQUEADA!');
    expect(notifier).toContain('rewardToastQueue');
    expect(notifier).toContain('nox:profile-updated');
    expect(notifier).toContain('nox:achievement-check');
    expect(notifier).toContain('afterNavigate');
    expect(notifier).toContain('prefers-reduced-motion');
    expect(xpToast).toContain('rewardToastQueue');
    expect(xpToast).toContain('__noxTriggerXpReward');
  });

  it('removes featured achievement feature from /me and /u/[username]', () => {
    const meServer = read('src/routes/me/+page.server.ts');
    const mePage = read('src/routes/me/+page.svelte');
    const pubServer = read('src/routes/u/[username]/+page.server.ts');
    const pubPage = read('src/routes/u/[username]/+page.svelte');

    expect(meServer).not.toContain('setFeaturedAchievement');
    expect(mePage).not.toContain('setFeaturedAchievement');
    expect(mePage).not.toContain('btn-pin-featured');
    expect(pubServer).not.toContain('featuredAchievement');
    expect(pubServer).toContain('a.retired_at IS NULL');
    expect(pubPage).not.toContain('featured-achievement-card');
    expect(pubPage).not.toContain('CONQUISTA EM DESTAQUE');
  });
});
