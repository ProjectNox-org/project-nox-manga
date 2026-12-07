export interface AchievementQueueInput {
  eventId: number;
  achievementId: string;
  title: string;
  xp: number;
  description?: string | null;
  rarity?: string | null;
  icon?: string | null;
  createdAt?: string;
  onAck?: (eventId: number) => Promise<boolean>;
}

export interface ActiveAchievementToast {
  eventId: number;
  achievementId: string;
  title: string;
  xp: number;
  description?: string | null;
  rarity?: string | null;
  icon?: string | null;
}

export interface ActiveXpToast {
  id: string;
  amount: number;
  title: string;
  badge: string;
  created: number;
}

export type QueuePhase = 'idle' | 'achievement_gold' | 'xp_purple';

export interface RewardToastSnapshot {
  phase: QueuePhase;
  activeAchievement: ActiveAchievementToast | null;
  activeXp: ActiveXpToast | null;
  pendingCount: number;
}

type QueueItem =
  | { kind: 'achievement'; payload: AchievementQueueInput }
  | { kind: 'xp'; amount: number; title: string };

type Listener = (snapshot: RewardToastSnapshot) => void;

export interface RewardQueueTiming {
  goldMs: number;
  purpleMs: number;
  goldReducedMs: number;
  purpleReducedMs: number;
  gapMs: number;
  xpDedupeMs: number;
}

const DEFAULT_TIMING: RewardQueueTiming = {
  goldMs: 3600,
  purpleMs: 3800,
  goldReducedMs: 2200,
  purpleReducedMs: 2200,
  gapMs: 180,
  xpDedupeMs: 1500
};

function defaultReducedMotion(): boolean {
  if (typeof window === 'undefined' || typeof window.matchMedia !== 'function') return false;
  try {
    return window.matchMedia('(prefers-reduced-motion: reduce)').matches;
  } catch {
    return false;
  }
}

export class RewardToastQueue {
  private items: QueueItem[] = [];
  private listeners = new Set<Listener>();
  private knownEventIds = new Set<number>();
  private ackedEventIds = new Set<number>();
  private phase: QueuePhase = 'idle';
  private activeAchievement: ActiveAchievementToast | null = null;
  private activeXp: ActiveXpToast | null = null;
  private currentAchievementItem: AchievementQueueInput | null = null;
  private timer: ReturnType<typeof setTimeout> | null = null;
  private lastXpKey = '';
  private lastXpAt = 0;
  private timing: RewardQueueTiming;
  private isReducedMotion: () => boolean;

  constructor(
    timing: Partial<RewardQueueTiming> = {},
    isReducedMotion: () => boolean = defaultReducedMotion
  ) {
    this.timing = { ...DEFAULT_TIMING, ...timing };
    this.isReducedMotion = isReducedMotion;
  }

  getSnapshot(): RewardToastSnapshot {
    return {
      phase: this.phase,
      activeAchievement: this.activeAchievement,
      activeXp: this.activeXp,
      pendingCount: this.items.length
    };
  }

  subscribe(listener: Listener): () => void {
    this.listeners.add(listener);
    listener(this.getSnapshot());
    return () => {
      this.listeners.delete(listener);
    };
  }

  private emit() {
    const snap = this.getSnapshot();
    for (const listener of this.listeners) {
      try {
        listener(snap);
      } catch {
        // Non-blocking UI subscriber error
      }
    }
  }

  private clearTimer() {
    if (this.timer) {
      clearTimeout(this.timer);
      this.timer = null;
    }
  }

  enqueueAchievement(input: AchievementQueueInput): boolean {
    if (!Number.isFinite(input.eventId) || input.eventId <= 0) return false;
    if (this.ackedEventIds.has(input.eventId) || this.knownEventIds.has(input.eventId)) {
      return false;
    }
    this.knownEventIds.add(input.eventId);
    this.items.push({ kind: 'achievement', payload: input });

    if (this.phase === 'idle' && !this.timer) {
      this.advance();
    } else {
      this.emit();
    }
    return true;
  }

  enqueueXp(amount: number, title: string): boolean {
    const numericAmount = Number(amount) || 0;
    if (numericAmount <= 0) return false;
    const cleanTitle = (title || 'Experiência recebida').trim();
    const now = Date.now();
    const key = `${numericAmount}:${cleanTitle}`;
    if (key === this.lastXpKey && now - this.lastXpAt < this.timing.xpDedupeMs) {
      return false;
    }
    this.lastXpKey = key;
    this.lastXpAt = now;

    this.items.push({ kind: 'xp', amount: numericAmount, title: cleanTitle });
    if (this.phase === 'idle' && !this.timer) {
      this.advance();
    } else {
      this.emit();
    }
    return true;
  }

  private advance() {
    this.clearTimer();
    const next = this.items.shift();
    if (!next) {
      this.phase = 'idle';
      this.activeAchievement = null;
      this.activeXp = null;
      this.currentAchievementItem = null;
      this.emit();
      return;
    }

    const reduced = this.isReducedMotion();

    if (next.kind === 'xp') {
      this.currentAchievementItem = null;
      this.activeAchievement = null;
      this.phase = 'xp_purple';
      const now = Date.now();
      this.activeXp = {
        id: `xp_${now}_${Math.random().toString(36).slice(2, 7)}`,
        amount: next.amount,
        title: next.title,
        badge: `✦ +${next.amount} XP`,
        created: now
      };
      this.emit();
      const purpleDuration = reduced ? this.timing.purpleReducedMs : this.timing.purpleMs;
      this.timer = setTimeout(() => {
        this.finishCurrentPurple();
      }, purpleDuration);
      return;
    }

    // Single authoritative gold popup per achievement (already includes XP reward pill when > 0)
    const ach = next.payload;
    this.currentAchievementItem = ach;
    this.activeXp = null;
    this.phase = 'achievement_gold';
    this.activeAchievement = {
      eventId: ach.eventId,
      achievementId: ach.achievementId,
      title: ach.title,
      xp: Number(ach.xp) || 0,
      description: ach.description || null,
      rarity: ach.rarity || null,
      icon: ach.icon || null
    };
    this.emit();

    const goldDuration = reduced ? this.timing.goldReducedMs : this.timing.goldMs;
    this.timer = setTimeout(() => {
      this.finishCurrentGold();
    }, goldDuration);
  }

  private finishCurrentGold() {
    this.clearTimer();
    const ach = this.currentAchievementItem;
    this.activeAchievement = null;
    this.currentAchievementItem = null;
    this.phase = 'idle';
    this.emit();

    if (ach) {
      this.ackAchievement(ach);
    }

    this.timer = setTimeout(() => {
      this.advance();
    }, this.timing.gapMs);
  }

  private finishCurrentPurple() {
    this.clearTimer();
    this.activeXp = null;
    this.currentAchievementItem = null;
    this.phase = 'idle';
    this.emit();

    this.timer = setTimeout(() => {
      this.advance();
    }, this.timing.gapMs);
  }

  /**
   * UI-only dismissal of the currently displayed toast in the matching lane
   * (or whichever lane is active when omitted). Does not mutate XP or achievement state.
   */
  dismissCurrent(lane?: 'gold' | 'purple'): boolean {
    if (this.phase === 'achievement_gold' && (!lane || lane === 'gold')) {
      this.finishCurrentGold();
      return true;
    }
    if (this.phase === 'xp_purple' && (!lane || lane === 'purple')) {
      this.finishCurrentPurple();
      return true;
    }
    return false;
  }

  private ackAchievement(ach: AchievementQueueInput) {
    if (!ach.onAck) {
      this.knownEventIds.delete(ach.eventId);
      this.ackedEventIds.add(ach.eventId);
      return;
    }
    void ach
      .onAck(ach.eventId)
      .then((ok) => {
        this.knownEventIds.delete(ach.eventId);
        if (ok) {
          this.ackedEventIds.add(ach.eventId);
        }
      })
      .catch(() => {
        this.knownEventIds.delete(ach.eventId);
      });
  }

  reset() {
    this.clearTimer();
    this.items = [];
    this.knownEventIds.clear();
    this.ackedEventIds.clear();
    this.phase = 'idle';
    this.activeAchievement = null;
    this.activeXp = null;
    this.currentAchievementItem = null;
    this.lastXpKey = '';
    this.lastXpAt = 0;
    this.emit();
  }
}

export const rewardToastQueue = new RewardToastQueue();
