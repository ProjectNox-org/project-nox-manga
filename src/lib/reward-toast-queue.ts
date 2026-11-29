export interface AchievementQueueInput {
  eventId: number;
  achievementId: string;
  title: string;
  xp: number;
  createdAt?: string;
  onAck?: (eventId: number) => Promise<boolean>;
}

export interface ActiveAchievementToast {
  eventId: number;
  achievementId: string;
  title: string;
  xp: number;
}

export interface ActiveXpToast {
  id: string;
  amount: number;
  title: string;
  badge: string;
  created: number;
}

export type QueuePhase = 'idle' | 'achievement_gold' | 'achievement_purple' | 'xp_purple';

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
  goldMs: 2600,
  purpleMs: 4500,
  goldReducedMs: 1800,
  purpleReducedMs: 2500,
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
    for (const l of this.listeners) {
      try {
        l(snap);
      } catch {
        // Ignore subscriber error so queue never stalls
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
    if (this.phase === 'idle') {
      this.advance();
    } else {
      this.emit();
    }
    return true;
  }

  enqueueXp(amount: number, title: string): boolean {
    const numericAmount = Number(amount) || 0;
    if (numericAmount <= 0) return false;
    const cleanTitle = String(title || 'XP recebido')
      .replace(/^✦\s*\+\d+\s*XP\s*—\s*/, '')
      .trim();
    const now = Date.now();
    const key = `${numericAmount}|${cleanTitle}`;
    if (key === this.lastXpKey && now - this.lastXpAt < this.timing.xpDedupeMs) {
      return false;
    }
    this.lastXpKey = key;
    this.lastXpAt = now;

    this.items.push({ kind: 'xp', amount: numericAmount, title: cleanTitle });
    if (this.phase === 'idle') {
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

    // Achievement sequence: FIRST gold popup, THEN original purple XP toast, THEN ACK
    const ach = next.payload;
    this.currentAchievementItem = ach;
    this.activeXp = null;
    this.phase = 'achievement_gold';
    this.activeAchievement = {
      eventId: ach.eventId,
      achievementId: ach.achievementId,
      title: ach.title,
      xp: Number(ach.xp) || 0
    };
    this.emit();

    const goldDuration = reduced ? this.timing.goldReducedMs : this.timing.goldMs;
    this.timer = setTimeout(() => {
      this.transitionGoldToPurple();
    }, goldDuration);
  }

  private transitionGoldToPurple() {
    this.clearTimer();
    const ach = this.currentAchievementItem;
    this.activeAchievement = null;

    if (!ach) {
      this.phase = 'idle';
      this.emit();
      this.advance();
      return;
    }

    if ((Number(ach.xp) || 0) <= 0) {
      // Zero-XP achievement: ACK immediately after gold phase and move on
      this.ackAchievement(ach);
      this.currentAchievementItem = null;
      this.phase = 'idle';
      this.emit();
      this.timer = setTimeout(() => this.advance(), this.timing.gapMs);
      return;
    }

    this.phase = 'idle';
    this.emit();

    // Small non-overlapping gap before the purple XP popup enters the same screen region
    this.timer = setTimeout(() => {
      const reduced = this.isReducedMotion();
      const now = Date.now();
      this.phase = 'achievement_purple';
      this.activeXp = {
        id: `ach_xp_${ach.eventId}_${now}`,
        amount: Number(ach.xp) || 0,
        title: `Você ganhou XP! · Conquista: ${ach.title}`,
        badge: `✦ +${Number(ach.xp) || 0} XP`,
        created: now
      };
      this.emit();

      const purpleDuration = reduced ? this.timing.purpleReducedMs : this.timing.purpleMs;
      this.timer = setTimeout(() => {
        this.finishCurrentPurple();
      }, purpleDuration);
    }, this.timing.gapMs);
  }

  private finishCurrentPurple() {
    this.clearTimer();
    const ach = this.currentAchievementItem;
    this.activeXp = null;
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
