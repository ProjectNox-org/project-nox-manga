<script lang="ts">
  import { onDestroy, onMount, untrack } from 'svelte';
  import { SvelteSet } from 'svelte/reactivity';
  import { goto } from '$app/navigation';
  import { chapterDisplayNumber, chapterReaderHref } from '$lib/chapter-identity';
  import { resolveCoverUrl } from '$lib/covers';
  import { isAdultWork } from '$lib/adult-classification';
  import { action } from '$lib/actions';
  import { page } from '$app/state';
  import { enhance } from '$app/forms';
  import ScrollableTabsRow from '$lib/components/ScrollableTabsRow.svelte';
  import { modalScrollLock } from '$lib/actions/modal-scroll-lock';
  import { restoreScrollPosition } from '$lib/home-snapshot';
  import type { SubmitFunction } from '@sveltejs/kit';
  import type { Snapshot } from './$types';
  import {
    Sparkles,
    BookOpen,
    Bookmark,
    Clock,
    Trophy,
    ShoppingBag,
    Download,
    Bell,
    Settings,
    Edit3,
    Crown,
    CheckCircle2,
    AlertCircle,
    Trash2,
    Eye,
    Upload,
    Check,
    Lock,
    Moon,
    Flame,
    Heart,
    Star,
    Zap,
    Shield,
    Compass,
    Award,
    Feather,
    Swords,
    Target,
    Gem,
    Coffee,
    Gift,
    Search,
    Users,
    Library,
    Move,
    ZoomIn,
    X,
    ExternalLink,
    CheckCheck,
    EyeOff
  } from '@lucide/svelte';
  import UserAvatar from '$lib/components/UserAvatar.svelte';
  import CosmeticsInventory from '$lib/components/CosmeticsInventory.svelte';
  import AccountSettings from '$lib/components/AccountSettings.svelte';
  import { getNameColorInfo } from '$lib/name-colors';
  import WorkCard from '$lib/components/WorkCard.svelte';
  import { relativeTime, date } from '$lib/types';
  import { normalizeAvatarCrop } from '$lib/avatar';
  import { gifPerf, isGifUrl } from '$lib/actions/gif-perf';
  import { resolveMediaResizeUrl } from '$lib/covers';
  import { getAdaptiveBudget } from '$lib/perf-tier';
  import {
    getOfflineChapters,
    removeOfflineChapter,
    type OfflineChapter
  } from '$lib/offline-storage';

  let { data, form } = $props();

  let achStatusFilter = $state<'ALL' | 'UNLOCKED' | 'LOCKED' | 'SECRET'>('ALL');
  let achCategoryFilter = $state<string>('ALL');

  const categoryLabels: Record<string, string> = {
    ALL: 'Todas as Categorias',
    INICIACAO: 'Iniciação',
    LEITURA: 'Leitura',
    MARATONA: 'Maratonas',
    OBRAS: 'Obras',
    CONCLUSAO: 'Conclusões',
    BIBLIOTECA: 'Biblioteca',
    FAVORITOS: 'Favoritos',
    GENEROS: 'Gêneros',
    EXPLORACAO: 'Exploração',
    SCANS: 'Scans & Parcerias',
    COMUNIDADE: 'Comunidade',
    OFFLINE: 'Offline',
    PROGRESSAO: 'Progressão',
    LOJA: 'Loja',
    SECRETAS: 'Secretas'
  };

  let filteredAchievements = $derived(
    (data.achievements || []).filter((ach: any) => {
      if (achStatusFilter === 'UNLOCKED' && !ach.unlocked) return false;
      if (achStatusFilter === 'LOCKED' && (ach.unlocked || ach.is_secret)) return false;
      if (achStatusFilter === 'SECRET' && !ach.is_secret) return false;
      if (achCategoryFilter !== 'ALL' && ach.category !== achCategoryFilter) return false;
      return true;
    })
  );

  let achStats = $derived.by(() => {
    const list = data.achievements || [];
    const unlocked = list.filter((a: any) => a.unlocked);
    const totalXp = unlocked.reduce((acc: number, a: any) => acc + (a.xp_reward || 0), 0);
    const rarities = ['COMUM', 'INCOMUM', 'RARA', 'EPICA', 'LENDARIA', 'MITICA'] as const;
    const byRarity: Record<string, { total: number; unlocked: number }> = {};
    for (const r of rarities) {
      const items = list.filter((a: any) => a.rarity === r);
      const unl = items.filter((a: any) => a.unlocked);
      byRarity[r] = { total: items.length, unlocked: unl.length };
    }
    return {
      total: list.length,
      unlockedCount: unlocked.length,
      percentage: list.length ? Math.round((unlocked.length / list.length) * 100) : 0,
      totalXp,
      byRarity
    };
  });

  // Active tab synchronized with URL param
  type TabId =
    | 'library'
    | 'favorites'
    | 'history'
    | 'achievements'
    | 'inventory'
    | 'downloads'
    | 'notifications'
    | 'edit'
    | 'privacy'
    | 'settings';

  const tabAliases: Record<string, TabId> = {
    overview: 'edit',
    geral: 'edit',
    library: 'library',
    biblioteca: 'library',
    favorites: 'favorites',
    favoritos: 'favorites',
    history: 'history',
    historico: 'history',
    achievements: 'achievements',
    conquistas: 'achievements',
    inventory: 'inventory',
    inventario: 'inventory',
    cosmeticos: 'inventory',
    downloads: 'downloads',
    baixados: 'downloads',
    notifications: 'notifications',
    notificacoes: 'notifications',
    edit: 'edit',
    editar: 'edit',
    privacy: 'privacy',
    privacidade: 'privacy',
    settings: 'settings',
    configuracoes: 'settings'
  };

  let activeTab = $state<TabId>('edit');
  let pendingTab = $state<TabId | null>(null);

  $effect(() => {
    const rawParam = page.url.searchParams.get('tab')?.toLowerCase();
    const nextTab = (rawParam && tabAliases[rawParam]) || 'edit';
    if (pendingTab) {
      // The URL still carries the previous tab while goto() settles.
      if (nextTab !== pendingTab) return;
      pendingTab = null;
    }
    if (nextTab !== activeTab) activeTab = nextTab;
  });

  function switchTab(t: TabId) {
    if (t === activeTab && page.url.searchParams.get('tab') === t) return;
    pendingTab = t;
    activeTab = t;
    const url = new URL(window.location.href);
    url.searchParams.set('tab', t);
    goto(url.toString(), { keepFocus: true, noScroll: true });
  }

  // Library filter status
  let libStatus = $state<'ALL' | 'READING' | 'PLANNED' | 'COMPLETED'>('ALL');

  export const snapshot: Snapshot<{
    activeTab: TabId;
    libStatus: 'ALL' | 'READING' | 'PLANNED' | 'COMPLETED';
    achStatusFilter: 'ALL' | 'UNLOCKED' | 'LOCKED' | 'SECRET';
    achCategoryFilter: string;
    scrollY: number;
  }> = {
    capture: () => ({
      activeTab,
      libStatus,
      achStatusFilter,
      achCategoryFilter,
      scrollY: typeof window !== 'undefined' ? window.scrollY : 0
    }),
    restore: (value) => {
      if (!value) return;
      if (value.activeTab) activeTab = value.activeTab;
      if (value.libStatus) libStatus = value.libStatus;
      if (value.achStatusFilter) achStatusFilter = value.achStatusFilter;
      if (value.achCategoryFilter) achCategoryFilter = value.achCategoryFilter;
      if (value.scrollY > 0) {
        void restoreScrollPosition(value.scrollY);
      }
    }
  };
  let filteredLibrary = $derived(
    (data.library || []).filter((item: any) => {
      if (libStatus === 'ALL') return true;
      return item.status === libStatus;
    })
  );

  let favorites = $derived((data.library || []).filter((item: any) => item.favorite));

  // Offline downloads state
  let offlineList = $state<OfflineChapter[]>([]);

  async function loadOfflineList() {
    try {
      offlineList = await getOfflineChapters();
    } catch {
      offlineList = [];
    }
  }

  async function handleDeleteOffline(chapterId: string) {
    await removeOfflineChapter(chapterId);
    await loadOfflineList();
  }

  // History tab reactive state (immediate sync without F5)
  // eslint-disable-next-line svelte/prefer-writable-derived
  let historyList = $state<any[]>(untrack(() => data.history || []));
  $effect(() => {
    historyList = data.history || [];
  });
  let selectedHistoryIds = new SvelteSet<string>();
  let historyBusy = $state(false);
  let historyNotice = $state('');

  function toggleHistorySelect(chapterId: string) {
    if (selectedHistoryIds.has(chapterId)) {
      selectedHistoryIds.delete(chapterId);
    } else {
      selectedHistoryIds.add(chapterId);
    }
  }

  function toggleSelectAllHistory() {
    if (!historyList.length) return;
    const allSelected = historyList.every((item: any) => selectedHistoryIds.has(item.chapter_id));
    if (allSelected) {
      selectedHistoryIds.clear();
    } else {
      for (const item of historyList) {
        if (item?.chapter_id) selectedHistoryIds.add(item.chapter_id);
      }
    }
  }

  async function markHistoryChaptersRead(chapterIds: string[], markAsRead: boolean) {
    const uniqueIds = Array.from(new Set(chapterIds.filter(Boolean)));
    if (!uniqueIds.length || historyBusy) return;
    const prevSnapshot = [...historyList];
    const idSet = new Set(uniqueIds);
    const nowIso = new Date().toISOString();

    historyList = historyList.map((item: any) => {
      if (!idSet.has(item.chapter_id)) return item;
      return markAsRead
        ? {
            ...item,
            completed_at: item.completed_at || nowIso,
            page: Math.max(1, Number(item.max_page || item.page || 1)),
            updated_at: nowIso
          }
        : {
            ...item,
            completed_at: null,
            page: 1,
            max_page: 1,
            updated_at: nowIso
          };
    });

    historyBusy = true;
    historyNotice = '';
    try {
      await action('member', markAsRead ? 'mark_chapters_read' : 'unmark_chapters_read', {
        chapterIds: uniqueIds,
        preserveHistory: true
      });
      historyNotice =
        uniqueIds.length === 1
          ? markAsRead
            ? 'Capítulo marcado como lido.'
            : 'Capítulo marcado como não lido.'
          : markAsRead
            ? `${uniqueIds.length} capítulos marcados como lidos.`
            : `${uniqueIds.length} capítulos marcados como não lidos.`;
    } catch (err: any) {
      historyList = prevSnapshot;
      historyNotice = err?.message || 'Não foi possível atualizar o histórico.';
    } finally {
      historyBusy = false;
    }
  }

  async function removeHistoryItems(chapterIds: string[]) {
    const uniqueIds = Array.from(new Set(chapterIds.filter(Boolean)));
    if (!uniqueIds.length || historyBusy) return;
    const prevSnapshot = [...historyList];
    const idSet = new Set(uniqueIds);

    historyList = historyList.filter((item: any) => !idSet.has(item.chapter_id));
    for (const id of uniqueIds) selectedHistoryIds.delete(id);

    historyBusy = true;
    historyNotice = '';
    try {
      await action('member', 'delete_history_items', { chapterIds: uniqueIds });
      historyNotice =
        uniqueIds.length === 1
          ? 'Item removido do histórico.'
          : `${uniqueIds.length} itens removidos do histórico.`;
    } catch (err: any) {
      historyList = prevSnapshot;
      historyNotice = err?.message || 'Não foi possível remover itens do histórico.';
    } finally {
      historyBusy = false;
    }
  }

  async function clearAllHistory() {
    if (historyBusy || !historyList.length) return;
    if (!window.confirm('Tem certeza que deseja limpar todo o seu histórico de leitura?')) return;
    const prevSnapshot = [...historyList];
    historyList = [];
    selectedHistoryIds.clear();
    historyBusy = true;
    historyNotice = '';
    try {
      await action('member', 'clear_history', {});
      historyNotice = 'Histórico de leitura limpo com sucesso.';
    } catch (err: any) {
      historyList = prevSnapshot;
      historyNotice = err?.message || 'Não foi possível limpar o histórico.';
    } finally {
      historyBusy = false;
    }
  }

  let notifsBc: BroadcastChannel | null = null;
  let confirmClearMode = $state<'read' | 'unread' | 'all' | null>(null);
  let notifBusyClear = $state(false);
  let notifActionNotice = $state('');
  let notifActionError = $state('');
  const deletingNotifIds = new SvelteSet<string>();

  function emitNotificationsSync(nextUnread: number, bcMessage?: Record<string, any>) {
    if (typeof window !== 'undefined') {
      window.dispatchEvent(
        new CustomEvent('nox:notifications-updated', {
          detail: { unread: nextUnread, unreadCount: nextUnread }
        })
      );
    }
    if (bcMessage) {
      try {
        notifsBc?.postMessage(bcMessage);
      } catch {
        // BroadcastChannel unavailable
      }
    }
  }

  let bannerWidth = $state(960);

  onMount(() => {
    const budget = getAdaptiveBudget();
    if (window.innerWidth <= 768 || budget.isConstrainedNetwork) {
      bannerWidth = 650;
    }
    loadOfflineList();
    if (typeof BroadcastChannel !== 'undefined') {
      try {
        notifsBc = new BroadcastChannel('nox_notifications');
        notifsBc.onmessage = (ev) => {
          const msg = ev.data;
          if (!msg || typeof msg !== 'object') return;
          if (msg.type === 'ALL_READ') {
            notifsList = notifsList.map((n) => ({ ...n, read_at: n.read_at || new Date().toISOString() }));
          } else if (msg.type === 'ONE_READ' && msg.id) {
            notifsList = notifsList.map((n) => (n.id === msg.id ? { ...n, read_at: n.read_at || new Date().toISOString() } : n));
          } else if (msg.type === 'DELETED' && msg.id) {
            notifsList = notifsList.filter((n) => n.id !== msg.id);
          } else if (msg.type === 'CLEARED') {
            if (msg.mode === 'read') notifsList = notifsList.filter((n) => !n.read_at);
            else if (msg.mode === 'unread') notifsList = notifsList.filter((n) => Boolean(n.read_at));
            else if (msg.mode === 'all') notifsList = [];
          }
        };
      } catch {
        notifsBc = null;
      }
    }
  });

  // Notifications State
  // Mutated locally when a notification is marked as read, so it cannot be $derived.
  // eslint-disable-next-line svelte/prefer-writable-derived
  let notifsList = $state<any[]>(data.notifications || []);
  $effect(() => {
    notifsList = data.notifications || [];
  });
  let notifFilter = $state<'ALL' | 'UNREAD'>('ALL');
  let notifCategory = $state<'ALL' | 'MENTIONS' | 'CHAPTERS' | 'SECURITY' | 'OTHER'>('ALL');
  let notifVisibleLimit = $state(20);

  let notifPrefs = $state({
    email_new_chapters: data.notificationPreferences?.email_new_chapters ?? true,
    email_mentions: data.notificationPreferences?.email_mentions ?? true,
    email_replies: data.notificationPreferences?.email_replies ?? true,
    email_activity: data.notificationPreferences?.email_activity ?? true,
    inapp_new_chapters: data.notificationPreferences?.inapp_new_chapters ?? true,
    inapp_mentions: data.notificationPreferences?.inapp_mentions ?? true,
    inapp_replies: data.notificationPreferences?.inapp_replies ?? true,
    inapp_activity: data.notificationPreferences?.inapp_activity ?? true
  });
  $effect(() => {
    if (data.notificationPreferences) {
      notifPrefs = { ...data.notificationPreferences };
    }
  });
  let notifPrefsBusy = $state(false);
  let notifPrefsStatus = $state('');
  let notifPrefsError = $state('');

  function classifyNotifCategory(n: any): 'MENTIONS' | 'CHAPTERS' | 'SECURITY' | 'OTHER' {
    const t = String(n?.type || n?.kind || '').toUpperCase();
    if (t.includes('SECURITY') || t.includes('PASSWORD') || t.includes('2FA') || t.includes('EMAIL_CHANGE') || t.includes('RECOVERY')) {
      return 'SECURITY';
    }
    if (t.includes('MENTION') || t.includes('REPLY')) {
      return 'MENTIONS';
    }
    if (t.includes('CHAPTER')) {
      return 'CHAPTERS';
    }
    return 'OTHER';
  }

  let displayedNotifs = $derived(
    notifsList.filter((n: any) => {
      if (notifFilter === 'UNREAD' && n.read_at) return false;
      if (notifCategory !== 'ALL' && classifyNotifCategory(n) !== notifCategory) return false;
      return true;
    })
  );

  let pagedNotifs = $derived(displayedNotifs.slice(0, notifVisibleLimit));
  let unreadNotifsCount = $derived(notifsList.filter((n: any) => !n.read_at).length);
  let readNotifsCount = $derived(notifsList.filter((n: any) => Boolean(n.read_at)).length);

  function setNotifFilter(next: 'ALL' | 'UNREAD') {
    notifFilter = next;
    notifVisibleLimit = 20;
  }

  function setNotifCategory(next: 'ALL' | 'MENTIONS' | 'CHAPTERS' | 'SECURITY' | 'OTHER') {
    notifCategory = next;
    notifVisibleLimit = 20;
  }

  const submitNotifPrefs: SubmitFunction = () => {
    notifPrefsBusy = true;
    notifPrefsStatus = '';
    notifPrefsError = '';
    return async ({ result, update }) => {
      notifPrefsBusy = false;
      if (result.type === 'success' && (result.data as any)?.success) {
        notifPrefsStatus = (result.data as any)?.message || 'Preferências de notificações atualizadas.';
        await update({ reset: false, invalidateAll: true });
      } else {
        notifPrefsError = (result.type === 'failure' && (result.data as any)?.error) || 'Não foi possível salvar suas preferências.';
      }
    };
  };

  async function markSingleRead(notifId: string) {
    const prevList = notifsList;
    notifsList = notifsList.map((n) => (n.id === notifId ? { ...n, read_at: n.read_at || new Date().toISOString() } : n));
    const nextUnread = notifsList.filter((n) => !n.read_at).length;
    emitNotificationsSync(nextUnread, { type: 'ONE_READ', id: notifId });
    const fd = new FormData();
    fd.append('id', notifId);
    const res = await fetch('?/markNotificationRead', { method: 'POST', body: fd }).catch(() => null);
    if (res && !res.ok) {
      notifsList = prevList;
      emitNotificationsSync(prevList.filter((n) => !n.read_at).length);
    }
  }

  async function deleteNotification(notifId: string, e?: Event) {
    if (e) {
      e.preventDefault();
      e.stopPropagation();
    }
    if (!notifId || deletingNotifIds.has(notifId)) return;

    const prevList = notifsList.map((n) => ({ ...n }));
    const prevUnread = prevList.filter((n) => !n.read_at).length;
    const removed = prevList.find((n) => n.id === notifId);
    if (!removed) return;

    notifActionNotice = '';
    notifActionError = '';
    deletingNotifIds.add(notifId);
    notifsList = notifsList.filter((n) => n.id !== notifId);
    const optimisticUnread = notifsList.filter((n) => !n.read_at).length;
    emitNotificationsSync(optimisticUnread);

    let persisted = false;
    let authoritativeUnread = optimisticUnread;

    try {
      const res = await fetch('/api/action', {
        method: 'POST',
        headers: { 'content-type': 'application/json' },
        body: JSON.stringify({
          scope: 'member',
          action: 'delete_notification',
          data: { id: notifId }
        })
      });
      if (res.ok) {
        const body = await res.json().catch(() => ({}));
        if (body.ok) {
          persisted = true;
          if (typeof body.unreadCount === 'number') authoritativeUnread = body.unreadCount;
        }
      }

      if (!persisted) {
        const fd = new FormData();
        fd.set('id', notifId);
        const fbRes = await fetch('?/deleteNotification', { method: 'POST', body: fd });
        if (fbRes.ok) {
          const fbBody = await fbRes.json().catch(() => ({}));
          const payload = fbBody?.data && typeof fbBody.data === 'string' ? JSON.parse(fbBody.data) : fbBody?.data || fbBody;
          if (fbRes.type !== 'error' && (fbBody.type === 'success' || payload?.success)) {
            persisted = true;
            if (typeof payload?.unreadCount === 'number') authoritativeUnread = payload.unreadCount;
          }
        }
      }

      if (!persisted) throw new Error('Falha ao excluir notificação');

      emitNotificationsSync(authoritativeUnread, {
        type: 'DELETED',
        id: notifId,
        unreadCount: authoritativeUnread
      });
      if (!removed.read_at) {
        try {
          notifsBc?.postMessage(authoritativeUnread === 0 ? { type: 'ALL_READ' } : { type: 'ONE_READ', id: notifId });
        } catch {
          // ignore
        }
      }
      notifActionNotice = 'Notificação excluída.';
    } catch {
      notifsList = prevList;
      emitNotificationsSync(prevUnread);
      notifActionError = 'Não foi possível excluir a notificação. Tente novamente.';
    } finally {
      deletingNotifIds.delete(notifId);
    }
  }

  function requestClearNotifications(mode: 'read' | 'unread' | 'all') {
    if (notifBusyClear) return;
    if (mode === 'read' && readNotifsCount === 0) return;
    if (mode === 'unread' && unreadNotifsCount === 0) return;
    if (mode === 'all' && notifsList.length === 0) return;
    notifActionNotice = '';
    notifActionError = '';
    confirmClearMode = mode;
  }

  async function confirmClearNotifications() {
    const mode = confirmClearMode;
    if (!mode || notifBusyClear) return;
    confirmClearMode = null;
    notifBusyClear = true;
    notifActionNotice = '';
    notifActionError = '';

    const prevList = notifsList.map((n) => ({ ...n }));
    const prevUnread = prevList.filter((n) => !n.read_at).length;

    if (mode === 'read') {
      notifsList = notifsList.filter((n) => !n.read_at);
    } else if (mode === 'unread') {
      notifsList = notifsList.filter((n) => Boolean(n.read_at));
    } else {
      notifsList = [];
    }

    const optimisticUnread = notifsList.filter((n) => !n.read_at).length;
    emitNotificationsSync(optimisticUnread);

    let persisted = false;
    let authoritativeUnread = optimisticUnread;

    try {
      const res = await fetch('/api/action', {
        method: 'POST',
        headers: { 'content-type': 'application/json' },
        body: JSON.stringify({
          scope: 'member',
          action: 'clear_notifications',
          data: { mode }
        })
      });
      if (res.ok) {
        const body = await res.json().catch(() => ({}));
        if (body.ok) {
          persisted = true;
          if (typeof body.unreadCount === 'number') authoritativeUnread = body.unreadCount;
        }
      }

      if (!persisted) {
        const fd = new FormData();
        fd.set('mode', mode);
        const fbRes = await fetch('?/clearNotifications', { method: 'POST', body: fd });
        if (fbRes.ok) {
          const fbBody = await fbRes.json().catch(() => ({}));
          const payload = fbBody?.data && typeof fbBody.data === 'string' ? JSON.parse(fbBody.data) : fbBody?.data || fbBody;
          if (fbBody.type !== 'error' && (fbBody.type === 'success' || payload?.success)) {
            persisted = true;
            if (typeof payload?.unreadCount === 'number') authoritativeUnread = payload.unreadCount;
          }
        }
      }

      if (!persisted) throw new Error('Falha ao limpar notificações');

      emitNotificationsSync(authoritativeUnread, {
        type: 'CLEARED',
        mode,
        unreadCount: authoritativeUnread
      });
      if (authoritativeUnread === 0 && prevUnread > 0) {
        try {
          notifsBc?.postMessage({ type: 'ALL_READ' });
        } catch {
          // ignore
        }
      }
      notifActionNotice =
        mode === 'read'
          ? 'Notificações lidas removidas.'
          : mode === 'unread'
            ? 'Notificações não lidas removidas.'
            : 'Todas as notificações foram limpas.';
    } catch {
      notifsList = prevList;
      emitNotificationsSync(prevUnread);
      notifActionError = 'Não foi possível limpar as notificações. Tente novamente.';
    } finally {
      notifBusyClear = false;
    }
  }

  // Level computation
  let currentXp = $derived(data.member.xp || 0);
  let levelXp = $derived(Math.max(Number(data.member.season_xp ?? 0), currentXp));
  let userLevel = $derived(Math.min(100, Math.max(1, Math.floor(Math.sqrt(1 + levelXp / 50)))));
  let meColorInfo = $derived(getNameColorInfo(data.member.name_color));

  // Media is staged locally until the profile form is submitted. This keeps
  // the canonical profile unchanged while a member experiments with a crop.
  type Crop = { x: number; y: number; zoom: number };
  type MediaDraft = { file: File | null; previewUrl: string; crop: Crop };
  let draftAvatar = $state<MediaDraft | null>(null);
  let draftBanner = $state<MediaDraft | null>(null);
  let hasPendingMediaDrafts = $derived(Boolean(draftAvatar || draftBanner));
  let profileFormEl = $state<HTMLFormElement | null>(null);
  let editDisplayName = $state(data.member.display_name || '');
  let editBio = $state(data.member.bio || '');
  let profileSaving = $state(false);
  let uploadNotice = $state('');
  let profileError = $state('');
  let savedMemberOverride = $state<Record<string, any> | null>(null);
  let effectiveMember = $derived(
    savedMemberOverride ? { ...data.member, ...savedMemberOverride } : data.member
  );
  const pendingBlobRevokes = new SvelteSet<string>();

  function portalToBody(node: HTMLElement) {
    if (typeof document === 'undefined') return {};
    document.body.appendChild(node);
    return {
      destroy() {
        node.remove();
      }
    };
  }

  // Crop & Reposition States
  let showCropModal = $state(false);
  let cropType = $state<'avatar' | 'banner'>('avatar');
  let pendingFile = $state<File | null>(null);
  let cropPreviewUrl = $state<string>('');
  let cropX = $state(50);
  let cropY = $state(50);
  let cropZoom = $state(1);
  let cropSaving = $state(false);
  let modalNotice = $state('');
  let cropBaseDraft = $state<MediaDraft | null>(null);
  let cropPreviewOwnedByModal = $state(false);
  let lastServerMember = $state<{
    id: string;
    display_name: string;
    bio: string;
    avatar_id: string | null;
    banner_id: string | null;
    avatar_crop: string;
    banner_crop: string;
  } | null>(null);

  const canonicalMediaUrl = (type: 'avatar' | 'banner') => {
    const mediaId = type === 'avatar' ? effectiveMember.avatar_id : effectiveMember.banner_id;
    return mediaId ? `/media/${mediaId}` : '';
  };

  const currentDraft = (type: 'avatar' | 'banner') => (type === 'avatar' ? draftAvatar : draftBanner);

  function deferRevokeBlobUrl(blobUrl: string | undefined | null, canonicalMediaId?: string | null) {
    if (!blobUrl || !blobUrl.startsWith('blob:')) return;
    if (!canonicalMediaId || typeof Image === 'undefined') {
      URL.revokeObjectURL(blobUrl);
      return;
    }
    pendingBlobRevokes.add(blobUrl);
    let settled = false;
    const finish = () => {
      if (settled) return;
      settled = true;
      pendingBlobRevokes.delete(blobUrl);
      URL.revokeObjectURL(blobUrl);
    };
    const img = new Image();
    img.onload = finish;
    img.onerror = finish;
    img.src = `/media/${canonicalMediaId}`;
    setTimeout(finish, 10_000);
  }

  function setDraft(type: 'avatar' | 'banner', next: MediaDraft | null, revokePrevious = true) {
    const previous = currentDraft(type);
    if (revokePrevious && previous?.previewUrl.startsWith('blob:') && previous.previewUrl !== next?.previewUrl) {
      URL.revokeObjectURL(previous.previewUrl);
    }
    if (type === 'avatar') draftAvatar = next;
    else draftBanner = next;
  }

  function discardMediaDrafts(revokeImmediately = true) {
    setDraft('avatar', null, revokeImmediately);
    setDraft('banner', null, revokeImmediately);
  }

  function cancelProfileChanges() {
    closeCropModal(false);
    discardMediaDrafts();
    editDisplayName = effectiveMember.display_name || '';
    editBio = effectiveMember.bio || '';
    profileError = '';
    uploadNotice = 'Alterações descartadas. Seu perfil oficial não foi modificado.';
  }

  $effect(() => {
    const nextSnapshot = {
      id: String(data.member.id || ''),
      display_name: String(data.member.display_name || ''),
      bio: String(data.member.bio || ''),
      avatar_id: (data.member.avatar_id as string | null) ?? null,
      banner_id: (data.member.banner_id as string | null) ?? null,
      avatar_crop: JSON.stringify(data.member.avatar_crop ?? null),
      banner_crop: JSON.stringify(data.member.banner_crop ?? null)
    };

    const prev = untrack(() => lastServerMember);
    if (!prev) {
      lastServerMember = nextSnapshot;
      return;
    }

    if (prev.id !== nextSnapshot.id) {
      lastServerMember = nextSnapshot;
      savedMemberOverride = null;
      discardMediaDrafts();
      editDisplayName = nextSnapshot.display_name;
      editBio = nextSnapshot.bio;
      return;
    }

    const avatarCommitted =
      prev.avatar_id !== nextSnapshot.avatar_id || prev.avatar_crop !== nextSnapshot.avatar_crop;
    const bannerCommitted =
      prev.banner_id !== nextSnapshot.banner_id || prev.banner_crop !== nextSnapshot.banner_crop;
    const displayNameChanged = prev.display_name !== nextSnapshot.display_name;
    const bioChanged = prev.bio !== nextSnapshot.bio;

    lastServerMember = nextSnapshot;

    // Background invalidateAll() (e.g. equipping cosmetics, XP sync, marking
    // notifications) must NEVER wipe unsaved local media drafts or text edits.
    if (avatarCommitted && untrack(() => draftAvatar)) {
      setDraft('avatar', null);
    }
    if (bannerCommitted && untrack(() => draftBanner)) {
      setDraft('banner', null);
    }
    if (displayNameChanged) {
      editDisplayName = nextSnapshot.display_name;
    }
    if (bioChanged) {
      editBio = nextSnapshot.bio;
    }
    if (
      untrack(() => savedMemberOverride) &&
      (avatarCommitted || bannerCommitted || displayNameChanged || bioChanged)
    ) {
      savedMemberOverride = null;
    }
  });

  onDestroy(() => {
    notifsBc?.close();
    if (cropPreviewOwnedByModal && cropPreviewUrl.startsWith('blob:')) {
      URL.revokeObjectURL(cropPreviewUrl);
    }
    for (const url of pendingBlobRevokes) {
      URL.revokeObjectURL(url);
    }
    pendingBlobRevokes.clear();
    discardMediaDrafts();
  });

  function openCropForNewFile(type: 'avatar' | 'banner', file: File) {
    modalNotice = '';
    cropType = type;
    pendingFile = file;
    cropBaseDraft = currentDraft(type);
    if (cropPreviewOwnedByModal && cropPreviewUrl.startsWith('blob:')) {
      URL.revokeObjectURL(cropPreviewUrl);
    }
    cropPreviewUrl = URL.createObjectURL(file);
    cropPreviewOwnedByModal = true;
    const existing = cropBaseDraft?.crop || (type === 'avatar' ? data.member.avatar_crop : data.member.banner_crop) as any;
    cropX = existing?.x ?? 50;
    cropY = existing?.y ?? 50;
    cropZoom = existing?.zoom ?? 1;
    showCropModal = true;
  }

  function openReposition(type: 'avatar' | 'banner') {
    modalNotice = '';
    cropType = type;
    cropBaseDraft = currentDraft(type);
    const mediaUrl = cropBaseDraft?.previewUrl || canonicalMediaUrl(type);
    if (!mediaUrl) return;
    pendingFile = cropBaseDraft?.file || null;
    cropPreviewUrl = mediaUrl;
    cropPreviewOwnedByModal = false;
    const existing = cropBaseDraft?.crop || (type === 'avatar' ? data.member.avatar_crop : data.member.banner_crop) as any;
    cropX = existing?.x ?? 50;
    cropY = existing?.y ?? 50;
    cropZoom = existing?.zoom ?? 1;
    showCropModal = true;
  }

  function closeCropModal(keepPreview = false) {
    modalNotice = '';
    showCropModal = false;
    if (!keepPreview && cropPreviewOwnedByModal && cropPreviewUrl.startsWith('blob:')) {
      URL.revokeObjectURL(cropPreviewUrl);
    }
    pendingFile = null;
    cropPreviewUrl = '';
    cropBaseDraft = null;
    cropPreviewOwnedByModal = false;
  }

  function saveCrop() {
    cropSaving = true;
    modalNotice = '';
    try {
      const draft: MediaDraft = {
        file: pendingFile || cropBaseDraft?.file || null,
        previewUrl: cropPreviewUrl || canonicalMediaUrl(cropType),
        crop: normalizeAvatarCrop({ x: cropX, y: cropY, zoom: cropZoom })
      };
      if (!draft.previewUrl) throw new Error('Selecione uma imagem antes de ajustar o enquadramento.');
      setDraft(cropType, draft);
      uploadNotice = `${cropType === 'avatar' ? 'Avatar' : 'Banner'} pronto para prévia. Salve as alterações para confirmar.`;
      closeCropModal(true);
    } catch (err: any) {
      modalNotice = err.message || 'Erro ao salvar posicionamento.';
    } finally {
      cropSaving = false;
    }
  }

  function handleAvatarUpload(event: Event) {
    const input = event.target as HTMLInputElement;
    if (!input.files?.length) return;
    openCropForNewFile('avatar', input.files[0]);
    input.value = '';
  }

  function handleBannerUpload(event: Event) {
    const input = event.target as HTMLInputElement;
    if (!input.files?.length) return;
    openCropForNewFile('banner', input.files[0]);
    input.value = '';
  }

  const submitProfile: SubmitFunction = ({ formData }) => {
    uploadNotice = '';
    profileError = '';
    if (draftAvatar?.file) formData.set('avatar_file', draftAvatar.file, draftAvatar.file.name);
    if (draftBanner?.file) formData.set('banner_file', draftBanner.file, draftBanner.file.name);
    if (draftAvatar) formData.set('avatar_crop', JSON.stringify(draftAvatar.crop));
    if (draftBanner) formData.set('banner_crop', JSON.stringify(draftBanner.crop));
    profileSaving = true;

    return async ({ result, update }) => {
      profileSaving = false;
      if (result.type === 'success') {
        const canonicalMember = (result.data as any)?.member;
        const avatarBlob = draftAvatar?.previewUrl;
        const bannerBlob = draftBanner?.previewUrl;
        if (canonicalMember) {
          savedMemberOverride = canonicalMember;
          window.dispatchEvent(new CustomEvent('nox:profile-updated', { detail: canonicalMember }));
        }
        deferRevokeBlobUrl(avatarBlob, canonicalMember?.avatar_id);
        deferRevokeBlobUrl(bannerBlob, canonicalMember?.banner_id);
        discardMediaDrafts(false);
        await update({ reset: false, invalidateAll: true });
        uploadNotice = 'Perfil salvo. Sua mídia oficial foi atualizada.';
      } else if (result.type === 'failure') {
        profileError =
          (result.data as any)?.message ||
          (result.data as any)?.error ||
          'Não foi possível salvar as alterações.';
        await update({ reset: false, invalidateAll: false });
      } else {
        profileError =
          (result.type === 'error' ? (result.error as any)?.message : '') ||
          'Não foi possível salvar as alterações. Verifique o tamanho dos arquivos e tente novamente.';
      }
    };
  };
</script>

<svelte:head>
  <title>Meu Espaço | Project Nox</title>
</svelte:head>

<div class="me-page">
  <div class="me-container">
    <!-- Top Identity Strip -->
    <header class="me-header-strip">
      <div class="header-avatar-col">
        <UserAvatar
          user={effectiveMember}
          avatarId={draftAvatar ? null : effectiveMember.avatar_id}
          avatarUrl={draftAvatar?.previewUrl || undefined}
          frameId={effectiveMember.frame_id ?? effectiveMember.avatar_frame_id}
          crop={draftAvatar?.crop || effectiveMember.avatar_crop}
          displayName={effectiveMember.display_name || effectiveMember.username}
          size={72}
        />
      </div>

      <div class="header-details-col">
        <div class="title-row">
          <h1
            class="me-display-name {meColorInfo.className}"
            style={meColorInfo.style}
          >
            {effectiveMember.display_name || effectiveMember.username}
          </h1>
          <span class="level-pill">
            <Crown size={13} />
            <span>Nível {userLevel}</span>
          </span>
          {#if data.activeTitles && data.activeTitles.length > 0}
            {#each data.activeTitles as t (`${t.category}:${t.id}`)}
              <span
                class="cosmetic-title"
                class:is-site={t.category === 'SITE'}
                class:is-scan={t.category === 'SCAN'}
                title={t.categoryLabel}
              >
                {t.name}
              </span>
            {/each}
          {:else if data.equipped_title_name}
            <span class="cosmetic-title">{data.equipped_title_name}</span>
          {/if}
        </div>

        <div class="meta-row">
          <span class="user-handle">@{data.member.username}</span>
          <span class="dot">·</span>
          <span class="xp-chip">
            <Sparkles size={13} />
            <span>{new Intl.NumberFormat('pt-BR').format(currentXp)} XP</span>
          </span>
          <span class="dot">·</span>
          <a href="/u/{data.member.username}" class="public-link">
            <span>Ver perfil público ↗</span>
          </a>
        </div>
      </div>
    </header>

    <!-- Main Tabs Layout -->
    <div class="me-layout">
      <!-- Navigation Sidebar / Tabs -->
      <nav class="me-nav-sidebar" aria-label="Navegação do Meu Espaço">
        <p class="nav-group-label">Perfil e conta</p>
        <button type="button" class="me-nav-item" class:active={activeTab === 'edit'} aria-current={activeTab === 'edit' ? 'page' : undefined} onclick={() => switchTab('edit')}>
          <Edit3 size={17} />
          <span>Editar Perfil</span>
        </button>
        <button type="button" class="me-nav-item" class:active={activeTab === 'privacy'} aria-current={activeTab === 'privacy' ? 'page' : undefined} onclick={() => switchTab('privacy')}>
          <Shield size={17} />
          <span>Privacidade</span>
        </button>
        <button type="button" class="me-nav-item" class:active={activeTab === 'settings'} aria-current={activeTab === 'settings' ? 'page' : undefined} onclick={() => switchTab('settings')}>
          <Settings size={17} />
          <span>Configurações</span>
        </button>
        <div class="nav-separator"></div>
        <p class="nav-group-label">Biblioteca e atividade</p>
        <button type="button" class="me-nav-item" class:active={activeTab === 'library'} aria-current={activeTab === 'library' ? 'page' : undefined} onclick={() => switchTab('library')}>
          <BookOpen size={17} />
          <span>Biblioteca</span>
          <span class="count-badge">{data.library.length}</span>
        </button>
        <button type="button" class="me-nav-item" class:active={activeTab === 'favorites'} aria-current={activeTab === 'favorites' ? 'page' : undefined} onclick={() => switchTab('favorites')}>
          <Bookmark size={17} />
          <span>Favoritos</span>
          <span class="count-badge">{favorites.length}</span>
        </button>
        <button type="button" class="me-nav-item" class:active={activeTab === 'history'} aria-current={activeTab === 'history' ? 'page' : undefined} onclick={() => switchTab('history')}>
          <Clock size={17} />
          <span>Histórico</span>
        </button>
        <button type="button" class="me-nav-item" class:active={activeTab === 'achievements'} aria-current={activeTab === 'achievements' ? 'page' : undefined} onclick={() => switchTab('achievements')}>
          <Trophy size={17} />
          <span>Conquistas</span>
        </button>
        <div class="nav-separator"></div>
        <p class="nav-group-label">Recursos</p>
        <button type="button" class="me-nav-item" class:active={activeTab === 'inventory'} aria-current={activeTab === 'inventory' ? 'page' : undefined} onclick={() => switchTab('inventory')}>
          <ShoppingBag size={17} />
          <span>Cosméticos</span>
        </button>
        <button type="button" class="me-nav-item" class:active={activeTab === 'downloads'} aria-current={activeTab === 'downloads' ? 'page' : undefined} onclick={() => switchTab('downloads')}>
          <Download size={17} />
          <span>Downloads</span>
          {#if offlineList.length > 0}
            <span class="count-badge highlight">{offlineList.length}</span>
          {/if}
        </button>
        <button type="button" class="me-nav-item" class:active={activeTab === 'notifications'} aria-current={activeTab === 'notifications' ? 'page' : undefined} onclick={() => switchTab('notifications')}>
          <Bell size={17} />
          <span>Notificações</span>
          {#if unreadNotifsCount > 0}
            <span class="count-badge">{unreadNotifsCount}</span>
          {/if}
        </button>
      </nav>

      <div class="me-nav-compact">
        <div class="me-compact-bar">
          <ScrollableTabsRow activeKey={activeTab} variant="pills">
            <nav class="mobile-quick-pills" aria-label="Seções do Meu Espaço">
              <button type="button" class="quick-pill" class:active={activeTab === 'edit'} onclick={() => switchTab('edit')}>Perfil</button>
              <button type="button" class="quick-pill" class:active={activeTab === 'library'} onclick={() => switchTab('library')}>Biblioteca ({data.library.length})</button>
              <button type="button" class="quick-pill" class:active={activeTab === 'favorites'} onclick={() => switchTab('favorites')}>Favoritos ({favorites.length})</button>
              <button type="button" class="quick-pill" class:active={activeTab === 'history'} onclick={() => switchTab('history')}>Histórico</button>
              <button type="button" class="quick-pill" class:active={activeTab === 'achievements'} onclick={() => switchTab('achievements')}>Conquistas</button>
              <button type="button" class="quick-pill" class:active={activeTab === 'inventory'} onclick={() => switchTab('inventory')}>Cosméticos</button>
              <button type="button" class="quick-pill" class:active={activeTab === 'downloads'} onclick={() => switchTab('downloads')}>
                Downloads{#if offlineList.length > 0}<span class="pill-badge">{offlineList.length}</span>{/if}
              </button>
              <button type="button" class="quick-pill" class:active={activeTab === 'notifications'} onclick={() => switchTab('notifications')}>
                Notificações{#if unreadNotifsCount > 0}<span class="pill-badge">{unreadNotifsCount}</span>{/if}
              </button>
              <button type="button" class="quick-pill" class:active={activeTab === 'privacy'} onclick={() => switchTab('privacy')}>Privacidade</button>
              <button type="button" class="quick-pill" class:active={activeTab === 'settings'} onclick={() => switchTab('settings')}>Configurações</button>
            </nav>
          </ScrollableTabsRow>
        </div>
      </div>

      <!-- Tab View Pane -->
      <div class="me-content-pane">
        {#if activeTab === 'edit'}
          <!-- 9. Edit Profile -->
          <div class="pane-section">
            <h2 class="pane-title">Editar Perfil</h2>

            {#if hasPendingMediaDrafts}
              <div class="pending-drafts-banner" role="status">
                <div class="pending-drafts-copy">
                  <strong>Alterações de mídia pendentes</strong>
                  <span>Sua prévia ainda não foi salva no servidor. Clique em "Salvar perfil" para confirmar.</span>
                </div>
                <div class="pending-drafts-actions">
                  <button
                    type="button"
                    class="btn-save-drafts-cta"
                    disabled={profileSaving}
                    onclick={() => profileFormEl?.requestSubmit()}
                  >
                    {profileSaving ? 'Salvando...' : 'Salvar perfil'}
                  </button>
                  <button
                    type="button"
                    class="btn-discard-drafts-cta"
                    disabled={profileSaving}
                    onclick={cancelProfileChanges}
                  >
                    Descartar
                  </button>
                </div>
              </div>
            {/if}

            {#if uploadNotice}
              <div class="info-toast">
                <CheckCircle2 size={16} />
                <span>{uploadNotice}</span>
              </div>
            {/if}

            <!-- Avatar & Banner Uploaders -->
            <div class="media-uploaders-grid">
              <!-- Avatar Upload -->
              <div class="uploader-box">
                <span class="upload-label">Foto de Perfil (Suporta GIFs)</span>
                <div class="avatar-preview-wrap">
                  <UserAvatar
                    avatarId={draftAvatar ? null : effectiveMember.avatar_id}
                    avatarUrl={draftAvatar?.previewUrl || undefined}
                    frameId={effectiveMember.frame_id ?? effectiveMember.avatar_frame_id}
                    crop={draftAvatar?.crop || effectiveMember.avatar_crop}
                    displayName={effectiveMember.display_name || effectiveMember.username}
                     size={96}
                  />
                </div>
                <div class="uploader-actions-row">
                  <label class="btn-file-upload">
                    <Upload size={14} />
                    <span>Escolher Avatar</span>
                    <input
                      type="file"
                      accept="image/png,image/jpeg,image/webp,image/gif"
                      onchange={handleAvatarUpload}
                      disabled={profileSaving}
                      hidden
                    />
                  </label>
                  {#if effectiveMember.avatar_id || draftAvatar}
                    <button
                      type="button"
                      class="btn-reposition"
                      onclick={() => openReposition('avatar')}
                    >
                      <Move size={14} />
                      <span>Reposicionar</span>
                    </button>
                  {/if}
                </div>
              </div>

              <!-- Banner Upload -->
              <div class="uploader-box">
                <span class="upload-label">Banner de Perfil (Suporta GIFs)</span>
                <div
                  class="banner-preview-box"
                  class:is-empty={!draftBanner?.previewUrl && !effectiveMember.banner_id}
                >
                  {#if draftBanner?.previewUrl || effectiveMember.banner_id}
                    <img
                      src={draftBanner?.previewUrl || resolveMediaResizeUrl(effectiveMember.banner_id, bannerWidth)}
                      alt="Preview do banner"
                      class="banner-preview-img"
                      decoding="async"
                      use:gifPerf={{
                        isAnimated: Boolean(
                          draftBanner?.file?.type === 'image/gif' ||
                            isGifUrl(draftBanner?.previewUrl) ||
                            (effectiveMember as any).banner_is_animated ||
                            (effectiveMember as any).banner_mime === 'image/gif'
                        ),
                        pauseOffscreen: true,
                        pauseHidden: true,
                        pauseOnScroll: true
                      }}
                      style={(draftBanner?.crop || effectiveMember.banner_crop) ? `object-position: ${(draftBanner?.crop || effectiveMember.banner_crop as any).x ?? 50}% ${(draftBanner?.crop || effectiveMember.banner_crop as any).y ?? 50}%; transform: scale(${(draftBanner?.crop || effectiveMember.banner_crop as any).zoom ?? 1});` : ''}
                    />
                  {:else}
                    <div class="banner-preview-placeholder">Nenhum banner</div>
                  {/if}
                  <label class="btn-file-upload banner-upload-button">
                    <Upload size={14} />
                    <span>Trocar banner</span>
                    <input
                      type="file"
                      accept="image/png,image/jpeg,image/webp,image/gif"
                      onchange={handleBannerUpload}
                      disabled={profileSaving}
                      hidden
                    />
                  </label>
                </div>
                <div class="uploader-actions-row">
                  {#if effectiveMember.banner_id || draftBanner}
                    <button
                      type="button"
                      class="btn-reposition"
                      onclick={() => openReposition('banner')}
                    >
                      <Move size={14} />
                      <span>Reposicionar</span>
                    </button>
                  {/if}
                </div>
              </div>
            </div>

            <!-- Profile Info Form -->
            <form bind:this={profileFormEl} method="POST" action="?/updateProfile" enctype="multipart/form-data" use:enhance={submitProfile} class="profile-form">
              {#if form?.success && form?.action === 'profile'}
                <div class="success-banner">
                  <CheckCircle2 size={16} />
                  <span>Informações do perfil salvas com sucesso!</span>
                </div>
              {/if}
              {#if profileError || ((form as any)?.message && (form as any)?.action === 'profile')}
                <div class="error-banner" role="alert">
                  <AlertCircle size={16} />
                  <span>{profileError || (form as any).message}</span>
                </div>
              {/if}

              <div class="form-field">
                <label for="display_name">Nome de Exibição</label>
                <input
                  id="display_name"
                  name="display_name"
                  type="text"
                  bind:value={editDisplayName}
                  required
                  minlength="2"
                  maxlength="50"
                />
              </div>

              <div class="form-field">
                <label for="bio">Biografia</label>
                <textarea
                  id="bio"
                  name="bio"
                  rows="4"
                  maxlength="500"
                  placeholder="Escreva algo sobre seus gostos de mangás..."
                  bind:value={editBio}
                ></textarea>
              </div>

              <div class="profile-form-actions">
                <button type="button" class="btn-cancel-profile" onclick={cancelProfileChanges} disabled={profileSaving}>
                  Cancelar alterações
                </button>
                <button type="submit" class="btn-primary" disabled={profileSaving}>
                  {profileSaving ? 'Salvando...' : 'Salvar Alterações'}
                </button>
              </div>
            </form>
          </div>

        {:else if activeTab === 'library'}

          <!-- 2. Library -->
          <div class="pane-section">
            <div class="sub-header">
              <h2 class="pane-title">Minha Biblioteca ({filteredLibrary.length})</h2>
              <div class="filter-pills">
                <button
                  type="button"
                  class="pill-btn"
                  class:active={libStatus === 'ALL'}
                  onclick={() => (libStatus = 'ALL')}
                >
                  Todas
                </button>
                <button
                  type="button"
                  class="pill-btn"
                  class:active={libStatus === 'READING'}
                  onclick={() => (libStatus = 'READING')}
                >
                  Lendo
                </button>
                <button
                  type="button"
                  class="pill-btn"
                  class:active={libStatus === 'PLANNED'}
                  onclick={() => (libStatus = 'PLANNED')}
                >
                  Para Ler
                </button>
                <button
                  type="button"
                  class="pill-btn"
                  class:active={libStatus === 'COMPLETED'}
                  onclick={() => (libStatus = 'COMPLETED')}
                >
                  Concluídas
                </button>
              </div>
            </div>

            {#if filteredLibrary.length > 0}
              <div class="works-grid">
                {#each filteredLibrary as item (item.work_id)}
                  <WorkCard work={item.works} />
                {/each}
              </div>
            {:else}
              <div class="empty-state">
                <BookOpen size={36} />
                <p>Nenhuma obra nesta categoria.</p>
              </div>
            {/if}
          </div>

        {:else if activeTab === 'favorites'}
          <!-- 3. Favorites -->
          <div class="pane-section">
            <h2 class="pane-title">Obras Favoritas ({favorites.length})</h2>
            {#if favorites.length > 0}
              <div class="works-grid">
                {#each favorites as item (item.work_id)}
                  <WorkCard work={item.works} />
                {/each}
              </div>
            {:else}
              <div class="empty-state">
                <Bookmark size={36} />
                <p>Você ainda não favoritou nenhuma obra.</p>
              </div>
            {/if}
          </div>

        {:else if activeTab === 'history'}
          <!-- 4. History -->
          <div class="pane-section">
            <div class="history-header-bar">
              <h2 class="pane-title">Histórico de Leitura ({historyList.length})</h2>
              {#if historyList.length > 0}
                <div class="history-toolbar-actions">
                  <button
                    type="button"
                    class="btn-hist-tool"
                    onclick={toggleSelectAllHistory}
                    disabled={historyBusy}
                  >
                    {historyList.every((item: any) => selectedHistoryIds.has(item.chapter_id))
                      ? 'Limpar seleção'
                      : 'Selecionar todos'}
                  </button>
                  {#if selectedHistoryIds.size > 0}
                    <button
                      type="button"
                      class="btn-hist-tool is-read"
                      disabled={historyBusy}
                      onclick={() => void markHistoryChaptersRead(Array.from(selectedHistoryIds), true)}
                    >
                      Marcar lidos ({selectedHistoryIds.size})
                    </button>
                    <button
                      type="button"
                      class="btn-hist-tool"
                      disabled={historyBusy}
                      onclick={() => void markHistoryChaptersRead(Array.from(selectedHistoryIds), false)}
                    >
                      Não lidos ({selectedHistoryIds.size})
                    </button>
                    <button
                      type="button"
                      class="btn-hist-tool is-danger"
                      disabled={historyBusy}
                      onclick={() => void removeHistoryItems(Array.from(selectedHistoryIds))}
                    >
                      Remover ({selectedHistoryIds.size})
                    </button>
                  {/if}
                  <button
                    type="button"
                    class="btn-hist-tool is-danger"
                    disabled={historyBusy}
                    onclick={clearAllHistory}
                  >
                    Limpar histórico
                  </button>
                </div>
              {/if}
            </div>

            {#if historyNotice}
              <p class="history-feedback" role="status" aria-live="polite">{historyNotice}</p>
            {/if}

            {#if historyList.length > 0}
              <div class="history-table">
                {#each historyList as item (item.chapter_id)}
                  {@const histHref = chapterReaderHref(item.chapters)}
                  {@const chDisplay = item.chapters ? chapterDisplayNumber(item.chapters) : ''}
                  {@const work = item.chapters?.works}
                  {@const coverSrc = resolveCoverUrl(work?.cover_id, { size: 'thumb' })}
                  {@const blurCover = isAdultWork(work) && (data.member?.blur_nsfw ?? true)}
                  {@const isRead = Boolean(item.completed_at)}
                  {@const isChecked = selectedHistoryIds.has(item.chapter_id)}
                  {#if histHref}
                    <div class="history-item-row" class:is-selected={isChecked}>
                      <label class="history-check-wrap" aria-label="Selecionar capítulo {chDisplay}">
                        <input
                          type="checkbox"
                          checked={isChecked}
                          onchange={() => toggleHistorySelect(item.chapter_id)}
                          class="history-check-input"
                        />
                      </label>

                      <a href={histHref} class="history-item-link">
                        <div class="h-cover-wrap">
                          <img
                            src={coverSrc}
                            alt={work?.title || 'Obra'}
                            loading="lazy"
                            decoding="async"
                            class="h-mini-cover"
                            class:is-adult-blurred={blurCover}
                            onerror={(e) => {
                              const img = e.currentTarget as HTMLImageElement;
                              if (!img.src.includes('/brand/nox-symbol.webp')) {
                                img.src = '/brand/nox-symbol.webp?v=3';
                              }
                            }}
                          />
                          {#if isAdultWork(work)}
                            <span class="h-adult-pill">+18</span>
                          {/if}
                        </div>
                        <div class="h-meta">
                          <span class="h-work">{work?.title || 'Obra indisponível'}</span>
                          <span class="h-ch">
                            Capítulo {chDisplay} {isRead ? '✓ Concluído' : `· Pág. ${item.page || 1}`}
                          </span>
                        </div>
                        <span class="h-time">{relativeTime(item.updated_at)}</span>
                      </a>

                      <div class="h-row-actions">
                        <button
                          type="button"
                          class="btn-h-action"
                          class:is-read={isRead}
                          disabled={historyBusy}
                          title={isRead ? 'Marcar como não lido' : 'Marcar como lido'}
                          aria-label={isRead ? 'Marcar como não lido' : 'Marcar como lido'}
                          onclick={() => void markHistoryChaptersRead([item.chapter_id], !isRead)}
                        >
                          {#if isRead}
                            <EyeOff size={15} />
                          {:else}
                            <CheckCheck size={15} />
                          {/if}
                        </button>
                        <button
                          type="button"
                          class="btn-h-action is-danger"
                          disabled={historyBusy}
                          title="Remover do histórico"
                          aria-label="Remover do histórico"
                          onclick={() => void removeHistoryItems([item.chapter_id])}
                        >
                          <Trash2 size={15} />
                        </button>
                      </div>
                    </div>
                  {/if}
                {/each}
              </div>
            {:else}
              <div class="empty-state">
                <Clock size={36} />
                <p>Seu histórico de leitura está vazio.</p>
              </div>
            {/if}
          </div>

        {:else if activeTab === 'achievements'}
          <!-- 5. Achievements (Redesigned) -->
          <div class="pane-section achievements-pane">
            <div class="ach-header-block">
              <div class="ach-header-title-row">
                <div>
                  <h2 class="pane-title">Conquistas & Distintivos Cósmicos</h2>
                  <p class="ach-header-sub">
                    {achStats.unlockedCount} de {achStats.total} desbloqueadas ({achStats.percentage}%) · <strong>+{achStats.totalXp} XP</strong> conquistados
                  </p>
                </div>
                <div class="ach-progress-pill">
                  <div class="ach-progress-fill" style="width: {achStats.percentage}%"></div>
                  <span class="ach-progress-num">{achStats.percentage}%</span>
                </div>
              </div>

              <!-- Rarity counters row -->
              <div class="ach-rarity-breakdown">
                <div class="rarity-stat-chip rarity-comum">
                  <span class="r-dot"></span>
                  <span class="r-name">Comum</span>
                  <span class="r-count">{achStats.byRarity['COMUM']?.unlocked || 0}/{achStats.byRarity['COMUM']?.total || 0}</span>
                </div>
                <div class="rarity-stat-chip rarity-incomum">
                  <span class="r-dot"></span>
                  <span class="r-name">Incomum</span>
                  <span class="r-count">{achStats.byRarity['INCOMUM']?.unlocked || 0}/{achStats.byRarity['INCOMUM']?.total || 0}</span>
                </div>
                <div class="rarity-stat-chip rarity-rara">
                  <span class="r-dot"></span>
                  <span class="r-name">Rara</span>
                  <span class="r-count">{achStats.byRarity['RARA']?.unlocked || 0}/{achStats.byRarity['RARA']?.total || 0}</span>
                </div>
                <div class="rarity-stat-chip rarity-epica">
                  <span class="r-dot"></span>
                  <span class="r-name">Épica</span>
                  <span class="r-count">{achStats.byRarity['EPICA']?.unlocked || 0}/{achStats.byRarity['EPICA']?.total || 0}</span>
                </div>
                <div class="rarity-stat-chip rarity-lendaria">
                  <span class="r-dot"></span>
                  <span class="r-name">Lendária</span>
                  <span class="r-count">{achStats.byRarity['LENDARIA']?.unlocked || 0}/{achStats.byRarity['LENDARIA']?.total || 0}</span>
                </div>
                <div class="rarity-stat-chip rarity-mitica">
                  <span class="r-dot"></span>
                  <span class="r-name">Mítica</span>
                  <span class="r-count">{achStats.byRarity['MITICA']?.unlocked || 0}/{achStats.byRarity['MITICA']?.total || 0}</span>
                </div>
              </div>
            </div>

            <!-- Filter Controls -->
            <div class="ach-toolbar">
              <div class="ach-status-chips">
                <button
                  type="button"
                  class="ach-tab-chip"
                  class:active={achStatusFilter === 'ALL'}
                  onclick={() => (achStatusFilter = 'ALL')}
                >
                  Todas ({achStats.total})
                </button>
                <button
                  type="button"
                  class="ach-tab-chip"
                  class:active={achStatusFilter === 'UNLOCKED'}
                  onclick={() => (achStatusFilter = 'UNLOCKED')}
                >
                  Desbloqueadas ({achStats.unlockedCount})
                </button>
                <button
                  type="button"
                  class="ach-tab-chip"
                  class:active={achStatusFilter === 'LOCKED'}
                  onclick={() => (achStatusFilter = 'LOCKED')}
                >
                  Bloqueadas ({achStats.total - achStats.unlockedCount})
                </button>
                <button
                  type="button"
                  class="ach-tab-chip"
                  class:active={achStatusFilter === 'SECRET'}
                  onclick={() => (achStatusFilter = 'SECRET')}
                >
                  Secretas ({data.achievements.filter((a: any) => a.is_secret).length})
                </button>
              </div>

              <div class="ach-category-select-wrap">
                <select class="ach-category-select" bind:value={achCategoryFilter}>
                  {#each Object.entries(categoryLabels) as [catKey, catLabel] (catKey)}
                    <option value={catKey}>{catLabel}</option>
                  {/each}
                </select>
              </div>
            </div>

            <!-- Achievements Cards Grid -->
            <div class="achievements-catalog-grid">
              {#each filteredAchievements as ach (ach.id)}
                {@const isSecretLocked = ach.is_secret && !ach.unlocked}
                {@const rarityClass = `rarity-${ach.rarity.toLowerCase()}`}
                <div
                  class="ach-catalog-card {rarityClass}"
                  class:unlocked={ach.unlocked}
                  class:is-secret-locked={isSecretLocked}
                >
                  <div
                    class="ach-icon-circle"
                    style="background: {ach.unlocked ? `${ach.badge_color || '#8b5cf6'}22` : 'rgba(255, 255, 255, 0.04)'}; color: {ach.unlocked ? (ach.badge_color || '#c4b5fd') : '#64748b'}"
                  >
                    {#if isSecretLocked}
                      <Lock size={18} />
                    {:else if ach.icon === 'Moon'}
                      <Moon size={18} />
                    {:else if ach.icon === 'Flame'}
                      <Flame size={18} />
                    {:else if ach.icon === 'Heart'}
                      <Heart size={18} />
                    {:else if ach.icon === 'Eye'}
                      <Eye size={18} />
                    {:else if ach.icon === 'Download'}
                      <Download size={18} />
                    {:else if ach.icon === 'Crown'}
                      <Crown size={18} />
                    {:else if ach.icon === 'Star'}
                      <Star size={18} />
                    {:else if ach.icon === 'Zap'}
                      <Zap size={18} />
                    {:else if ach.icon === 'Shield'}
                      <Shield size={18} />
                    {:else if ach.icon === 'Compass'}
                      <Compass size={18} />
                    {:else if ach.icon === 'Award'}
                      <Award size={18} />
                    {:else if ach.icon === 'Feather'}
                      <Feather size={18} />
                    {:else if ach.icon === 'Swords'}
                      <Swords size={18} />
                    {:else if ach.icon === 'Target'}
                      <Target size={18} />
                    {:else if ach.icon === 'Gem'}
                      <Gem size={18} />
                    {:else if ach.icon === 'Coffee'}
                      <Coffee size={18} />
                    {:else if ach.icon === 'Gift'}
                      <Gift size={18} />
                    {:else if ach.icon === 'Search'}
                      <Search size={18} />
                    {:else if ach.icon === 'Users'}
                      <Users size={18} />
                    {:else if ach.icon === 'CheckCircle2'}
                      <CheckCircle2 size={18} />
                    {:else if ach.icon === 'Library'}
                      <Library size={18} />
                    {:else if ach.icon === 'Sparkles'}
                      <Sparkles size={18} />
                    {:else if ach.icon === 'BookOpen'}
                      <BookOpen size={18} />
                    {:else}
                      <Trophy size={18} />
                    {/if}
                  </div>

                  <div class="ach-content">
                    <div class="ach-top">
                      <div class="ach-tags-row">
                        <span class="ach-rarity-badge">{ach.rarity}</span>
                        <span class="ach-category-tag">{categoryLabels[ach.category] || ach.category}</span>
                      </div>
                      <span class="ach-xp">+{ach.xp_reward} XP</span>
                    </div>

                    <h4 class="ach-title">
                      {#if isSecretLocked}
                        ???
                      {:else}
                        {ach.title}
                      {/if}
                    </h4>

                    <p class="ach-desc">
                      {#if isSecretLocked}
                        Conquista secreta oculta nas sombras. Continue explorando o Project Nox para desvendá-la.
                      {:else}
                        {ach.description}
                      {/if}
                    </p>

                    <div class="ach-footer">
                      {#if ach.unlocked}
                        <div class="ach-footer-actions">
                          <span class="unlocked-tag">
                            <CheckCircle2 size={12} />
                            <span>Desbloqueada {ach.unlocked_at ? `em ${date(ach.unlocked_at)}` : ''}</span>
                          </span>
                        </div>
                      {:else if isSecretLocked}
                        <span class="secret-tag">
                          <Lock size={12} />
                          <span>Conquista Secreta</span>
                        </span>
                      {:else}
                        <div class="ach-locked-progress">
                          <span class="locked-tag">
                            <Lock size={12} />
                            <span>Bloqueada</span>
                          </span>
                          {#if typeof ach.progress_current === 'number' && ach.progress_target > 1}
                            <div class="ach-mini-progress" title="{ach.progress_current} de {ach.progress_target}">
                              <div class="ach-mini-bar">
                                <div
                                  class="ach-mini-fill"
                                  style="width: {Math.min(100, Math.round((ach.progress_current / ach.progress_target) * 100))}%"
                                ></div>
                              </div>
                              <span class="ach-mini-label">{ach.progress_current}/{ach.progress_target}</span>
                            </div>
                          {/if}
                        </div>
                      {/if}
                    </div>
                  </div>
                </div>
              {/each}

              {#if !filteredAchievements.length}
                <div class="empty-state col-span-all">
                  <Trophy size={36} class="muted" />
                  <p>Nenhuma conquista encontrada com os filtros selecionados.</p>
                </div>
              {/if}
            </div>
          </div>

        {:else if activeTab === 'inventory'}
          <div class="pane-section">
            <div class="sub-header">
              <h2 class="pane-title">Meus Cosméticos ({data.inventory.length})</h2>
              <a href="/loja" class="btn-primary-subtle">Ir para a Loja Nox ↗</a>
            </div>
            <CosmeticsInventory items={data.inventory} member={data.member} profile={{ ...data.member }} />
          </div>

        {:else if activeTab === 'downloads'}
          <!-- 7. Offline Downloads -->
          <div class="pane-section">
            <div class="sub-header">
              <h2 class="pane-title">Capítulos Salvos Offline ({offlineList.length})</h2>
              <a
                href="/downloads"
                class="btn-text"
                style="margin-left: auto; display: inline-flex; align-items: center; gap: 6px; font-size: 13px; font-weight: 600; color: #b59af5;"
              >
                <Download size={14} />
                <span>Nova Biblioteca de Downloads →</span>
              </a>
            </div>

            {#if offlineList.length > 0}
              <div class="offline-chapters-list">
                {#each offlineList as ch (ch.chapterId)}
                  <div class="offline-row">
                    <div class="off-info">
                      <span class="off-work">{ch.workTitle}</span>
                      <span class="off-ch">Capítulo {ch.number} ({ch.totalPages} páginas)</span>
                    </div>
                    <div class="off-actions">
                      {#if chapterReaderHref(ch?.chapterId)}
                        <a href={chapterReaderHref(ch?.chapterId)!} class="btn-read-offline">Ler</a>
                      {/if}
                      <button
                        type="button"
                        class="btn-trash"
                        aria-label="Excluir download"
                        onclick={() => handleDeleteOffline(ch.chapterId)}
                      >
                        <Trash2 size={16} />
                      </button>
                    </div>
                  </div>
                {/each}
              </div>
            {:else}
              <div class="empty-state">
                <Download size={36} />
                <p>Nenhum capítulo baixado para leitura offline no momento.</p>
              </div>
            {/if}
          </div>

        {:else if activeTab === 'notifications'}
          <!-- 8. Notifications -->
          <div class="pane-section notifications-pane">
            <div class="sub-header">
              <div>
                <h2 class="pane-title">Notificações</h2>
                <div class="notif-chips-row">
                  <button
                    type="button"
                    class="notif-filter-btn"
                    class:active={notifFilter === 'ALL'}
                    onclick={() => setNotifFilter('ALL')}
                  >
                    Todas ({notifsList.length})
                  </button>
                  <button
                    type="button"
                    class="notif-filter-btn"
                    class:active={notifFilter === 'UNREAD'}
                    onclick={() => setNotifFilter('UNREAD')}
                  >
                    Não lidas ({unreadNotifsCount})
                  </button>
                </div>
                <div class="notif-chips-row category-row" aria-label="Filtrar por categoria">
                  <button type="button" class="notif-filter-btn subtle" class:active={notifCategory === 'ALL'} onclick={() => setNotifCategory('ALL')}>Tudo</button>
                  <button type="button" class="notif-filter-btn subtle" class:active={notifCategory === 'MENTIONS'} onclick={() => setNotifCategory('MENTIONS')}>Menções e respostas</button>
                  <button type="button" class="notif-filter-btn subtle" class:active={notifCategory === 'CHAPTERS'} onclick={() => setNotifCategory('CHAPTERS')}>Capítulos</button>
                  <button type="button" class="notif-filter-btn subtle" class:active={notifCategory === 'SECURITY'} onclick={() => setNotifCategory('SECURITY')}>Segurança</button>
                  <button type="button" class="notif-filter-btn subtle" class:active={notifCategory === 'OTHER'} onclick={() => setNotifCategory('OTHER')}>Outras</button>
                </div>
              </div>

              <div class="notif-header-actions">
                <a href="#preferencias" class="button-link secondary">Preferências</a>
                {#if unreadNotifsCount > 0}
                  <form method="POST" action="?/markAllNotificationsRead" use:enhance={() => {
                    notifsList = notifsList.map(n => ({ ...n, read_at: n.read_at || new Date().toISOString() }));
                    emitNotificationsSync(0, { type: 'ALL_READ' });
                    return async ({ update }) => { await update({ reset: false, invalidateAll: false }); };
                  }}>
                    <button type="submit" class="button secondary">Marcar todas como lidas</button>
                  </form>
                {/if}
                {#if notifsList.length > 0}
                  <button
                    type="button"
                    class="btn-notif-cleanup"
                    disabled={readNotifsCount === 0 || notifBusyClear}
                    onclick={() => requestClearNotifications('read')}
                  >
                    Limpar lidas
                  </button>
                  <button
                    type="button"
                    class="btn-notif-cleanup"
                    disabled={unreadNotifsCount === 0 || notifBusyClear}
                    onclick={() => requestClearNotifications('unread')}
                  >
                    Limpar não lidas
                  </button>
                  <button
                    type="button"
                    class="btn-notif-cleanup danger"
                    disabled={notifBusyClear}
                    onclick={() => requestClearNotifications('all')}
                  >
                    Limpar todas
                  </button>
                {/if}
              </div>
            </div>

            {#if notifActionError}
              <div class="error-banner" role="alert">
                <AlertCircle size={16} />
                <span>{notifActionError}</span>
              </div>
            {/if}
            {#if notifActionNotice}
              <div class="info-toast" role="status">
                <CheckCircle2 size={16} />
                <span>{notifActionNotice}</span>
              </div>
            {/if}

            {#if confirmClearMode}
              <div class="notif-confirm-bar" role="alertdialog" aria-label="Confirmar limpeza de notificações">
                <span>
                  {#if confirmClearMode === 'read'}
                    Remover todas as <strong>{readNotifsCount}</strong> notificações já lidas?
                  {:else if confirmClearMode === 'unread'}
                    Remover todas as <strong>{unreadNotifsCount}</strong> notificações não lidas?
                  {:else}
                    Remover todas as <strong>{notifsList.length}</strong> notificações da sua central? Essa ação não pode ser desfeita.
                  {/if}
                </span>
                <div class="notif-confirm-actions">
                  <button type="button" class="btn-notif-confirm-cancel" onclick={() => (confirmClearMode = null)}>
                    Cancelar
                  </button>
                  <button type="button" class="btn-notif-confirm-danger" disabled={notifBusyClear} onclick={confirmClearNotifications}>
                    {notifBusyClear ? 'Limpando...' : 'Confirmar limpeza'}
                  </button>
                </div>
              </div>
            {/if}

            {#if pagedNotifs.length > 0}
              <div class="notifs-list">
                {#each pagedNotifs as n (n.id)}
                  <a
                    href={n.href || '/me'}
                    class="notif-card"
                    class:unread={!n.read_at}
                    onclick={() => { if (!n.read_at) markSingleRead(n.id); }}
                  >
                    <div class="notif-card-header">
                      <div class="notif-tag-wrap">
                        <span class="notif-type-pill notif-type-{n.type ? n.type.toLowerCase() : (n.kind || 'system')}">
                          {n.type === 'LEVEL_UP' ? 'LEVEL UP' : n.type === 'ACHIEVEMENT' ? 'CONQUISTA' : n.type === 'NEW_CHAPTER' ? 'CAPÍTULO' : n.type === 'ROLE_MENTION' ? 'CARGO' : n.type === 'MENTION' ? 'MENÇÃO' : n.type === 'REPLY_CHAT' || n.type === 'REPLY_COMMENT' ? 'RESPOSTA' : n.type?.startsWith('SECURITY_') ? 'SEGURANÇA' : n.type === 'QC_ISSUE' ? 'QC' : n.type === 'APPLICATION' ? 'RECRUTAMENTO' : (n.type || 'SISTEMA')}
                        </span>
                        {#if n.context}
                          <span class="notif-context-pill">{n.context}</span>
                        {/if}
                      </div>
                      <span class="notif-time">{relativeTime(n.created_at)}</span>
                    </div>

                    <h3 class="notif-title">{n.title || n.body || 'Notificação'}</h3>
                    {#if n.body && n.body !== n.title}
                      <p class="notif-body">{n.body}</p>
                    {/if}

                    <div class="notif-card-footer">
                      <span class="notif-cta-link">
                        <span>Acessar</span>
                        <ExternalLink size={13} />
                      </span>

                      <div class="notif-card-actions">
                        {#if !n.read_at}
                          <button
                            type="button"
                            class="btn-mark-single-read"
                            title="Marcar como lida"
                            onclick={(e) => { e.preventDefault(); e.stopPropagation(); markSingleRead(n.id); }}
                          >
                            <Check size={14} />
                            <span>Lida</span>
                          </button>
                        {/if}
                        <button
                          type="button"
                          class="btn-delete-single-notif"
                          title="Excluir notificação"
                          aria-label="Excluir notificação"
                          disabled={deletingNotifIds.has(n.id)}
                          onclick={(e) => deleteNotification(n.id, e)}
                        >
                          <Trash2 size={14} />
                          <span>Excluir</span>
                        </button>
                      </div>
                    </div>
                  </a>
                {/each}
              </div>

              {#if displayedNotifs.length > notifVisibleLimit}
                <div class="notif-load-more-row">
                  <button type="button" class="button secondary" onclick={() => (notifVisibleLimit += 20)}>
                    Carregar mais ({displayedNotifs.length - notifVisibleLimit} restantes)
                  </button>
                </div>
              {/if}
            {:else}
              <div class="empty-state">
                <Bell size={36} />
                <p>{notifFilter === 'UNREAD' ? 'Nenhuma notificação não lida.' : 'Nenhuma notificação para este filtro.'}</p>
              </div>
            {/if}

            <section id="preferencias" class="notif-prefs-card" aria-labelledby="notif-prefs-heading">
              <div class="prefs-card-head">
                <div>
                  <h3 id="notif-prefs-heading">Preferências de notificações</h3>
                  <p>Escolha o que deseja receber na central interna do Project Nox.</p>
                </div>
                <span class="prefs-security-note">
                  <Lock size={14} />
                  <span>Alertas de segurança (2FA, senha, e-mail e sessões) são obrigatórios</span>
                </span>
              </div>

              {#if notifPrefsError}<p class="prefs-feedback error" role="alert">{notifPrefsError}</p>{/if}
              {#if notifPrefsStatus}<p class="prefs-feedback success" role="status">{notifPrefsStatus}</p>{/if}

              <form method="POST" action="?/updateNotificationPreferences" use:enhance={submitNotifPrefs} class="notif-prefs-form">
                <div class="prefs-columns">
                  <fieldset class="prefs-fieldset">
                    <legend>No Site</legend>
                    <label class="pref-toggle-row">
                      <span><strong>Novos capítulos</strong><small>Sino e painel interno de atualizações.</small></span>
                      <input type="checkbox" name="inapp_new_chapters" bind:checked={notifPrefs.inapp_new_chapters} />
                    </label>
                    <label class="pref-toggle-row">
                      <span><strong>Menções @usuário</strong><small>Destaque imediato quando marcarem seu perfil.</small></span>
                      <input type="checkbox" name="inapp_mentions" bind:checked={notifPrefs.inapp_mentions} />
                    </label>
                    <label class="pref-toggle-row">
                      <span><strong>Respostas</strong><small>Notificações quando responderem a você.</small></span>
                      <input type="checkbox" name="inapp_replies" bind:checked={notifPrefs.inapp_replies} />
                    </label>
                    <label class="pref-toggle-row">
                      <span><strong>Conquistas e novidades</strong><small>Resumo de conquistas e avisos gerais.</small></span>
                      <input type="checkbox" name="inapp_activity" bind:checked={notifPrefs.inapp_activity} />
                    </label>
                  </fieldset>

                  <div class="prefs-fieldset prefs-email-info">
                    <span class="prefs-info-title">Por E-mail</span>
                    <p class="prefs-info-copy">
                      Notificações de leitura e comunidade (novos capítulos, menções, respostas e conquistas) ficam concentradas aqui na central do site.
                    </p>
                    <p class="prefs-info-copy">
                      O envio por e-mail permanece ativo para confirmação de conta, recuperação de senha, alterações de e-mail, alertas de segurança e fluxos de produção das scans.
                    </p>
                  </div>
                </div>

                <div class="prefs-actions-row">
                  <button type="submit" class="btn-save-prefs" disabled={notifPrefsBusy}>
                    {notifPrefsBusy ? 'Salvando preferências…' : 'Salvar preferências'}
                  </button>
                </div>
              </form>
            </section>
          </div>

        {:else if activeTab === 'privacy' || activeTab === 'settings'}
          <div class="pane-section">
            <h2 class="pane-title">{activeTab === 'privacy' ? 'Privacidade' : 'Configurações'}</h2>
            <AccountSettings
              view={activeTab === 'privacy' ? 'privacy' : 'account'}
              member={data.member}
              sessions={data.sessions}
              totpEnabled={data.totpEnabled}
              currentSessionId={data.currentSessionId}
              sessionsLoadError={data.sessionsLoadError}
              recoveryCodesRemaining={data.recoveryCodesRemaining}
              currentEmail={data.currentEmail}
              pendingEmailChange={data.pendingEmailChange}
              usernameMeta={data.usernameMeta}
            />
          </div>
        {/if}
      </div>
    </div>
  </div>
</div>

{#if showCropModal}
  <div
    id="crop-modal"
    class="crop-modal-backdrop"
    role="dialog"
    aria-modal="true"
    aria-labelledby="crop-modal-title"
    use:portalToBody
    use:modalScrollLock={{ onClose: () => closeCropModal(false) }}
    onclick={(e) => {
      if (e.target === e.currentTarget) closeCropModal(false);
    }}
  >
    <div class="crop-modal-content">
      <div class="crop-modal-header">
        <div class="header-titles">
          <h3 id="crop-modal-title">{cropType === 'avatar' ? 'Ajustar Foto de Perfil' : 'Ajustar Banner de Perfil'}</h3>
          <p>Ajuste o zoom e posição. GIFs animados permanecem com todos os frames.</p>
        </div>
        <button type="button" class="btn-close-modal" onclick={() => closeCropModal(false)} aria-label="Fechar">
          <X size={18} />
        </button>
      </div>

      <div class="crop-modal-body">
        {#if modalNotice}
          <div class="crop-modal-notice">
            {modalNotice}
          </div>
        {/if}

        <div class="crop-viewport-wrap">
          <div class="crop-viewport {cropType === 'avatar' ? 'viewport-circle' : 'viewport-banner'}">
            <img
              src={cropPreviewUrl.startsWith('/media/') && !cropPreviewUrl.includes('?') ? resolveMediaResizeUrl(cropPreviewUrl, 384) : cropPreviewUrl}
              alt="Preview de enquadramento"
              class="crop-img-preview"
              decoding="async"
              use:gifPerf={{
                isAnimated: Boolean(
                  pendingFile?.type === 'image/gif' ||
                    isGifUrl(cropPreviewUrl) ||
                    (cropType === 'avatar'
                      ? (effectiveMember as any).avatar_is_animated || (effectiveMember as any).avatar_mime === 'image/gif'
                      : (effectiveMember as any).banner_is_animated || (effectiveMember as any).banner_mime === 'image/gif')
                ),
                pauseOffscreen: true,
                pauseHidden: true,
                pauseOnScroll: true
              }}
              style="object-position: {cropX}% {cropY}%; transform: scale({cropZoom});"
            />
          </div>
        </div>

        <div class="crop-controls">
          {#if cropType === 'avatar'}
            <div class="crop-presets-strip">
              <span class="crop-preset-label">Atalhos de Enquadramento:</span>
              <button
                type="button"
                class="crop-preset-btn"
                onclick={() => { cropX = 50; cropY = 50; cropZoom = 1; }}
              >
                Centralizar (50%)
              </button>
              <button
                type="button"
                class="crop-preset-btn highlight"
                onclick={() => { cropX = 50; cropY = 12; cropZoom = 1.05; }}
              >
                🎯 Foco no Rosto (Topo)
              </button>
              <button
                type="button"
                class="crop-preset-btn"
                onclick={() => { cropX = 50; cropY = 15; cropZoom = 1.35; }}
              >
                🔍 Zoom Face (1.35x)
              </button>
            </div>
          {/if}

          <div class="control-row">
            <label for="crop-zoom"><ZoomIn size={14} /> Zoom ({cropZoom.toFixed(2)}x)</label>
            <input
              id="crop-zoom"
              type="range"
              min="1"
              max="3"
              step="0.05"
              bind:value={cropZoom}
              class="range-slider"
            />
          </div>

          <div class="control-row">
            <label for="crop-x"><Move size={14} /> Posição Horizontal ({cropX}%)</label>
            <input
              id="crop-x"
              type="range"
              min="0"
              max="100"
              step="1"
              bind:value={cropX}
              class="range-slider"
            />
          </div>

          <div class="control-row">
            <label for="crop-y"><Move size={14} /> Posição Vertical ({cropY}%)</label>
            <input
              id="crop-y"
              type="range"
              min="0"
              max="100"
              step="1"
              bind:value={cropY}
              class="range-slider"
            />
          </div>
        </div>
      </div>

      <div class="crop-modal-footer">
        <button type="button" class="btn-cancel" onclick={() => closeCropModal(false)}>
          Cancelar
        </button>
        <button
          type="button"
          class="btn-save-crop"
          onclick={saveCrop}
          disabled={cropSaving}
        >
          {#if cropSaving}
            <span>Salvando...</span>
          {:else}
            <Check size={16} />
            <span>Salvar Enquadramento</span>
          {/if}
        </button>
      </div>
    </div>
  </div>
{/if}

<style>
  .crop-modal-backdrop {
    position: fixed;
    inset: 0;
    background: rgba(4, 7, 18, 0.94);
    z-index: var(--z-modal, 2000);
    display: flex;
    align-items: center;
    justify-content: center;
    padding: max(0.75rem, env(safe-area-inset-top)) 0.75rem max(0.75rem, env(safe-area-inset-bottom));
    overscroll-behavior: contain;
    animation: fadeIn 0.15s ease-out;
  }
  .crop-modal-content {
    background: #0d111d;
    border: 1px solid rgba(139, 92, 246, 0.3);
    border-radius: 16px;
    width: 100%;
    max-width: 540px;
    max-height: min(94dvh, 760px);
    box-shadow: 0 20px 60px rgba(0, 0, 0, 0.7), 0 0 30px rgba(139, 92, 246, 0.15);
    display: flex;
    flex-direction: column;
    overflow: hidden;
  }
  .crop-modal-header {
    display: flex;
    align-items: flex-start;
    justify-content: space-between;
    flex-shrink: 0;
    padding: 1.15rem 1.35rem;
    border-bottom: 1px solid rgba(255, 255, 255, 0.08);
  }
  .crop-modal-body {
    flex: 1 1 auto;
    min-height: 0;
    overflow-y: auto;
    overscroll-behavior: contain;
  }
  .crop-modal-header h3 {
    margin: 0 0 0.25rem;
    font-size: 1.15rem;
    font-weight: 700;
    color: #f3f4f6;
  }
  .crop-modal-header p {
    margin: 0;
    font-size: 0.82rem;
    color: #9ca3af;
  }
  .crop-modal-notice {
    margin: 1rem 1.5rem 0;
    padding: 0.65rem 1rem;
    background: rgba(139, 92, 246, 0.15);
    border: 1px solid rgba(139, 92, 246, 0.4);
    border-radius: 8px;
    font-size: 0.85rem;
    color: #c4b5fd;
    display: flex;
    align-items: center;
    gap: 0.5rem;
  }
  .btn-close-modal {
    background: transparent;
    border: none;
    color: #9ca3af;
    cursor: pointer;
    padding: 4px;
    border-radius: 6px;
    display: flex;
    align-items: center;
    justify-content: center;
  }
  .btn-close-modal:hover {
    color: #fff;
    background: rgba(255, 255, 255, 0.1);
  }
  .crop-viewport-wrap {
    padding: 1.5rem;
    background: #080b14;
    display: flex;
    align-items: center;
    justify-content: center;
  }
  .crop-viewport {
    background: #111422;
    overflow: hidden;
    position: relative;
    contain: layout paint;
    isolation: isolate;
    box-shadow: 0 0 25px rgba(139, 92, 246, 0.2);
  }
  .viewport-circle {
    width: 200px;
    height: 200px;
    border-radius: 50%;
    border: 3px solid #8b5cf6;
  }
  .viewport-banner {
    width: 100%;
    aspect-ratio: 16 / 6;
    border-radius: 12px;
    border: 2px solid #8b5cf6;
  }
  .crop-img-preview {
    width: 100%;
    height: 100%;
    object-fit: cover;
    display: block;
    user-select: none;
    pointer-events: none;
    transition: transform 0.05s ease-out, object-position 0.05s ease-out;
  }
  .crop-controls {
    padding: 1.25rem 1.5rem;
    display: flex;
    flex-direction: column;
    gap: 0.85rem;
    background: #0d111d;
  }
  .crop-presets-strip {
    display: flex;
    flex-wrap: wrap;
    align-items: center;
    gap: 8px;
    padding: 8px 12px;
    background: rgba(255, 255, 255, 0.04);
    border-radius: 8px;
    border: 1px solid rgba(255, 255, 255, 0.08);
  }
  .crop-preset-label {
    font-size: 0.75rem;
    font-weight: 700;
    color: #9ca3af;
    text-transform: uppercase;
    letter-spacing: 0.05em;
  }
  .crop-preset-btn {
    background: rgba(255, 255, 255, 0.08);
    border: 1px solid rgba(255, 255, 255, 0.15);
    color: #e5e7eb;
    padding: 4px 10px;
    border-radius: 14px;
    font-size: 0.75rem;
    font-weight: 600;
    cursor: pointer;
    transition: all 0.15s ease;
  }
  .crop-preset-btn:hover {
    background: rgba(255, 255, 255, 0.18);
    border-color: rgba(255, 255, 255, 0.3);
  }
  .crop-preset-btn.highlight {
    background: rgba(139, 92, 246, 0.25);
    border-color: #8b5cf6;
    color: #c4b5fd;
  }
  .crop-preset-btn.highlight:hover {
    background: rgba(139, 92, 246, 0.4);
  }
  .control-row {
    display: flex;
    flex-direction: column;
    gap: 0.35rem;
  }
  .control-row label {
    font-size: 0.8rem;
    font-weight: 600;
    color: #d1d5db;
    display: flex;
    align-items: center;
    gap: 6px;
  }
  .range-slider {
    width: 100%;
    accent-color: #8b5cf6;
    cursor: pointer;
  }
  .crop-modal-footer {
    position: sticky;
    bottom: 0;
    z-index: 2;
    display: flex;
    align-items: center;
    justify-content: flex-end;
    gap: 0.75rem;
    flex-shrink: 0;
    padding: 0.95rem 1.35rem max(0.75rem, env(safe-area-inset-bottom));
    border-top: 1px solid rgba(255, 255, 255, 0.08);
    background: #0b0e18;
  }
  @media (max-width: 640px) {
    .crop-modal-backdrop {
      align-items: flex-end;
      padding: max(0.5rem, env(safe-area-inset-top)) 0.5rem max(0.5rem, env(safe-area-inset-bottom));
    }
    .crop-modal-content {
      max-height: 100%;
      max-height: min(100dvh - 1rem, 100%);
      border-radius: 16px;
    }
    .crop-modal-header {
      padding: 0.9rem 1rem;
    }
    .crop-viewport-wrap {
      padding: 0.9rem;
    }
    .viewport-circle {
      width: 156px;
      height: 156px;
    }
    .crop-controls {
      padding: 0.9rem 1rem;
      gap: 0.7rem;
    }
    .crop-modal-footer {
      padding: 0.85rem 1rem max(0.85rem, env(safe-area-inset-bottom));
    }
    .crop-modal-footer .btn-cancel,
    .crop-modal-footer .btn-save-crop {
      flex: 1 1 0;
      min-height: 44px;
      justify-content: center;
    }
  }
  .btn-cancel {
    padding: 0.5rem 1rem;
    background: rgba(255, 255, 255, 0.06);
    border: 1px solid rgba(255, 255, 255, 0.12);
    color: #d1d5db;
    border-radius: 8px;
    font-size: 0.85rem;
    font-weight: 600;
    cursor: pointer;
  }
  .btn-cancel:hover {
    background: rgba(255, 255, 255, 0.1);
    color: #fff;
  }
  .btn-save-crop {
    padding: 0.5rem 1.25rem;
    background: linear-gradient(135deg, #7c3aed, #6d28d9);
    border: none;
    color: #fff;
    border-radius: 8px;
    font-size: 0.85rem;
    font-weight: 600;
    cursor: pointer;
    display: flex;
    align-items: center;
    gap: 6px;
    box-shadow: 0 4px 15px rgba(124, 58, 237, 0.4);
  }
  .btn-save-crop:hover:not(:disabled) {
    background: linear-gradient(135deg, #8b5cf6, #7c3aed);
  }
  .btn-save-crop:disabled {
    opacity: 0.6;
    cursor: not-allowed;
  }
  .uploader-actions-row {
    display: flex;
    align-items: center;
    gap: 0.5rem;
    width: 100%;
    margin-top: 0.5rem;
  }
  .btn-reposition {
    display: inline-flex;
    align-items: center;
    gap: 6px;
    padding: 0.5rem 0.85rem;
    background: rgba(139, 92, 246, 0.12);
    border: 1px solid rgba(139, 92, 246, 0.3);
    color: #c4b5fd;
    border-radius: 8px;
    font-size: 0.82rem;
    font-weight: 600;
    cursor: pointer;
    transition: all 0.15s;
  }
  .btn-reposition:hover {
    background: rgba(139, 92, 246, 0.22);
    color: #fff;
    border-color: rgba(139, 92, 246, 0.5);
  }
  .me-page {
    min-height: 100vh;
    padding: 2rem 1.5rem 5rem;
    color: #e2e8f0;
  }

  .me-container {
    max-width: 1360px;
    margin: 0 auto;
  }

  /* Identity Strip */
  .me-header-strip {
    display: flex;
    align-items: center;
    gap: 1.5rem;
    background: linear-gradient(135deg, rgba(24, 30, 54, 0.96) 0%, rgba(15, 19, 34, 0.98) 100%);
    border: 1px solid rgba(181, 154, 245, 0.22);
    box-shadow: 0 14px 36px rgba(4, 7, 17, 0.42);
    border-radius: 18px;
    padding: 1.5rem 2rem;
    margin-bottom: 2rem;
  }

  .header-details-col {
    display: flex;
    flex-direction: column;
    gap: 0.35rem;
  }

  .title-row {
    display: flex;
    align-items: center;
    gap: 0.75rem;
    flex-wrap: wrap;
  }

  .me-display-name {
    font-family: 'Manrope', -apple-system, BlinkMacSystemFont, sans-serif;
    font-size: 1.6rem;
    font-weight: 800;
    color: #ffffff;
    margin: 0;
  }

  .level-pill {
    display: inline-flex;
    align-items: center;
    gap: 0.35rem;
    padding: 0.2rem 0.6rem;
    background: rgba(139, 92, 246, 0.2);
    border: 1px solid rgba(167, 139, 250, 0.4);
    border-radius: 9999px;
    font-size: 0.75rem;
    font-weight: 700;
    color: #ddd6fe;
  }

  .cosmetic-title {
    padding: 0.2rem 0.6rem;
    background: rgba(223, 194, 141, 0.16);
    border: 1px solid rgba(223, 194, 141, 0.42);
    border-radius: 9999px;
    font-size: 0.75rem;
    font-weight: 700;
    color: #f3d9a4;
  }

  .cosmetic-title.is-site {
    background: rgba(168, 85, 247, 0.18);
    border-color: rgba(192, 132, 252, 0.45);
    color: #e9d5ff;
  }

  .cosmetic-title.is-scan {
    background: rgba(56, 189, 248, 0.16);
    border-color: rgba(56, 189, 248, 0.42);
    color: #bae6fd;
  }

  .meta-row {
    display: flex;
    align-items: center;
    gap: 0.6rem;
    font-size: 0.85rem;
    color: #cbd5e1;
  }

  .xp-chip {
    display: inline-flex;
    align-items: center;
    gap: 0.3rem;
    color: #f3d9a4;
    font-weight: 700;
  }

  .public-link {
    color: #ddd6fe;
    text-decoration: none;
    transition: color 0.2s ease;
  }

  .public-link:hover {
    color: #ffffff;
  }

  /* Layout */
  .me-layout {
    display: grid;
    grid-template-columns: 240px 1fr;
    gap: 2rem;
  }

  .me-layout > * {
    min-width: 0;
  }

  .me-nav-sidebar {
    display: flex;
    flex-direction: column;
    gap: 0.35rem;
    position: sticky;
    top: 88px;
    align-self: start;
  }

  .nav-group-label {
    margin: 0.5rem 0 0.15rem 0.75rem;
    color: #94a3b8;
    font-size: 0.68rem;
    font-weight: 700;
    letter-spacing: 0.09em;
    text-transform: uppercase;
  }

  .me-nav-compact {
    display: none;
    min-width: 0;
  }

  .me-compact-bar {
    display: block;
    min-width: 0;
  }

  .quick-pill:focus-visible {
    outline: 2px solid var(--purple, #8b5cf6);
    outline-offset: 2px;
  }

  .pending-drafts-banner {
    display: flex;
    flex-wrap: wrap;
    align-items: center;
    justify-content: space-between;
    gap: 0.75rem 1rem;
    padding: 0.85rem 1rem;
    margin-bottom: 1rem;
    border-radius: 12px;
    border: 1px solid rgba(251, 191, 36, 0.48);
    background: rgba(245, 158, 11, 0.12);
    color: #fef3c7;
  }

  .pending-drafts-copy {
    display: flex;
    flex-direction: column;
    gap: 0.2rem;
    min-width: 0;
    flex: 1 1 240px;
  }

  .pending-drafts-copy strong {
    font-size: 0.88rem;
    color: #fde68a;
  }

  .pending-drafts-copy span {
    font-size: 0.8rem;
    color: #f3e8ff;
    opacity: 0.9;
  }

  .pending-drafts-actions {
    display: flex;
    align-items: center;
    gap: 0.5rem;
    flex-wrap: wrap;
  }

  .btn-save-drafts-cta {
    min-height: 40px;
    padding: 0.45rem 0.95rem;
    border: none;
    border-radius: 9px;
    background: linear-gradient(135deg, #f59e0b 0%, #d97706 100%);
    color: #0b0e17;
    font-weight: 800;
    font-size: 0.83rem;
    cursor: pointer;
  }

  .btn-save-drafts-cta:disabled {
    opacity: 0.6;
    cursor: wait;
  }

  .btn-discard-drafts-cta {
    min-height: 40px;
    padding: 0.45rem 0.85rem;
    border-radius: 9px;
    border: 1px solid rgba(255, 255, 255, 0.2);
    background: rgba(15, 23, 42, 0.65);
    color: #e2e8f0;
    font-weight: 600;
    font-size: 0.82rem;
    cursor: pointer;
  }

  .mobile-quick-pills {
    display: inline-flex;
    align-items: center;
    gap: 0.45rem;
    min-width: 100%;
    width: max-content;
    padding: 0.15rem 0.25rem;
  }

  .quick-pill {
    flex: 0 0 auto;
    scroll-snap-align: start;
    display: inline-flex;
    align-items: center;
    gap: 0.35rem;
    min-height: 44px;
    padding: 0.45rem 0.85rem;
    border-radius: 999px;
    border: 1px solid rgba(181, 154, 245, 0.2);
    background: rgba(20, 25, 44, 0.92);
    color: #cbd5e1;
    font: inherit;
    font-size: 0.82rem;
    font-weight: 600;
    white-space: nowrap;
    cursor: pointer;
    transition: all 0.16s ease;
  }

  .quick-pill.active {
    background: linear-gradient(135deg, #7c3aed 0%, #6d28d9 100%);
    border-color: rgba(196, 181, 253, 0.55);
    color: #ffffff;
    box-shadow: 0 4px 14px rgba(109, 40, 217, 0.36);
  }

  .pill-badge {
    display: inline-flex;
    align-items: center;
    justify-content: center;
    min-width: 18px;
    height: 18px;
    padding: 0 5px;
    border-radius: 999px;
    background: rgba(255, 255, 255, 0.2);
    color: #ffffff;
    font-size: 0.72rem;
    font-weight: 700;
  }

  .me-nav-item {
    display: flex;
    align-items: center;
    gap: 0.75rem;
    padding: 0.75rem 1rem;
    border-radius: 12px;
    background: none;
    border: none;
    color: #cbd5e1;
    font-size: 0.9rem;
    font-weight: 600;
    min-height: 44px;
    cursor: pointer;
    text-align: left;
    transition: all 0.2s ease;
  }

  .me-nav-item:hover {
    background: rgba(255, 255, 255, 0.06);
    color: #ffffff;
  }

  .me-nav-item.active {
    background: rgba(139, 92, 246, 0.22);
    border: 1px solid rgba(167, 139, 250, 0.32);
    color: #ffffff;
    font-weight: 700;
  }

  .count-badge {
    margin-left: auto;
    padding: 0.15rem 0.45rem;
    background: rgba(255, 255, 255, 0.1);
    color: #e2e8f0;
    border-radius: 9999px;
    font-size: 0.72rem;
  }

  .count-badge.highlight {
    background: #8b5cf6;
    color: #ffffff;
  }

  .nav-separator {
    height: 2px;
    background: linear-gradient(90deg, transparent, rgba(255, 255, 255, 0.14), transparent);
    margin: 1rem 0;
  }

  /* Panes */
  .me-content-pane {
    background: linear-gradient(180deg, rgba(19, 24, 42, 0.95) 0%, rgba(12, 16, 30, 0.98) 100%);
    border: 1px solid rgba(181, 154, 245, 0.18);
    box-shadow: 0 16px 40px rgba(4, 7, 17, 0.4);
    border-radius: 20px;
    padding: 2rem;
    width: 100%;
    max-width: 1080px;
  }

  .pane-title {
    font-family: 'Manrope', -apple-system, BlinkMacSystemFont, sans-serif;
    font-size: 1.4rem;
    font-weight: 800;
    color: #ffffff;
    margin: 0 0 1.5rem;
  }

  .sub-header {
    display: flex;
    align-items: center;
    justify-content: space-between;
    margin-bottom: 1.5rem;
  }


  .filter-pills {
    display: flex;
    gap: 0.4rem;
  }

  .pill-btn {
    padding: 0.35rem 0.8rem;
    background: rgba(255, 255, 255, 0.05);
    border: 1px solid rgba(255, 255, 255, 0.08);
    border-radius: 8px;
    color: #94a3b8;
    font-size: 0.8rem;
    font-weight: 600;
    cursor: pointer;
  }

  .pill-btn.active {
    background: rgba(139, 92, 246, 0.2);
    border-color: #8b5cf6;
    color: #ffffff;
  }

  @media (max-width: 899px) {
    .sub-header {
      flex-direction: column;
      align-items: flex-start;
      gap: 8px;
      overflow: visible;
    }

    .filter-pills {
      flex-wrap: wrap;
      gap: 8px;
      overflow: visible;
    }

    .pill-btn {
      min-height: 40px;
      padding: 0 14px;
    }
  }

  .works-grid {
    display: grid;
    grid-template-columns: repeat(auto-fill, minmax(150px, 1fr));
    gap: 1.25rem;
  }

  /* History list */
  .history-header-bar {
    display: flex;
    flex-wrap: wrap;
    align-items: center;
    justify-content: space-between;
    gap: 10px;
    margin-bottom: 12px;
  }

  .history-toolbar-actions {
    display: flex;
    flex-wrap: wrap;
    gap: 6px;
  }

  .btn-hist-tool {
    padding: 6px 10px;
    border-radius: 8px;
    font-size: 0.78rem;
    font-weight: 600;
    border: 1px solid rgba(255, 255, 255, 0.14);
    background: rgba(255, 255, 255, 0.04);
    color: #e2e8f0;
    cursor: pointer;
    transition: background 0.15s ease;
  }

  .btn-hist-tool:hover:not(:disabled) {
    background: rgba(255, 255, 255, 0.1);
  }

  .btn-hist-tool.is-read {
    border-color: rgba(52, 211, 153, 0.35);
    background: rgba(52, 211, 153, 0.12);
    color: #a7f3d0;
  }

  .btn-hist-tool.is-danger {
    border-color: rgba(248, 113, 113, 0.35);
    background: rgba(239, 68, 68, 0.12);
    color: #fecaca;
  }

  .history-feedback {
    margin: 0 0 10px;
    font-size: 0.84rem;
    color: #c4b5fd;
  }

  .history-item-row {
    display: flex;
    align-items: center;
    gap: 0.85rem;
    padding: 0.7rem 0.9rem;
    background: rgba(255, 255, 255, 0.03);
    border: 1px solid rgba(255, 255, 255, 0.06);
    border-radius: 10px;
    color: inherit;
    transition: background 0.2s ease, border-color 0.2s ease;
    margin-bottom: 0.5rem;
  }

  .history-item-row:hover {
    background: rgba(255, 255, 255, 0.06);
  }

  .history-item-row.is-selected {
    border-color: rgba(181, 154, 245, 0.5);
    background: rgba(181, 154, 245, 0.08);
  }

  .history-check-wrap {
    display: inline-flex;
    align-items: center;
    flex-shrink: 0;
    cursor: pointer;
  }

  .history-check-input {
    width: 16px;
    height: 16px;
    accent-color: #b59af5;
    cursor: pointer;
  }

  .history-item-link {
    display: flex;
    align-items: center;
    gap: 0.9rem;
    flex: 1;
    min-width: 0;
    text-decoration: none;
    color: inherit;
  }

  .h-cover-wrap {
    position: relative;
    width: 38px;
    height: 52px;
    border-radius: 6px;
    overflow: hidden;
    flex-shrink: 0;
  }

  .h-mini-cover {
    width: 38px;
    height: 52px;
    object-fit: cover;
    border-radius: 6px;
    display: block;
  }

  .h-mini-cover.is-adult-blurred {
    filter: blur(10px) brightness(0.75);
    transform: scale(1.1);
  }

  .h-adult-pill {
    position: absolute;
    bottom: 2px;
    right: 2px;
    padding: 1px 4px;
    border-radius: 4px;
    background: rgba(220, 38, 38, 0.9);
    color: #fff;
    font-size: 9px;
    font-weight: 800;
    line-height: 1.1;
  }

  .h-meta {
    display: flex;
    flex-direction: column;
    flex: 1;
    min-width: 0;
  }

  .h-work {
    font-weight: 700;
    color: #ffffff;
    overflow: hidden;
    text-overflow: ellipsis;
    white-space: nowrap;
  }

  .h-ch {
    font-size: 0.8rem;
    color: #94a3b8;
  }

  .h-time {
    font-size: 0.78rem;
    color: #64748b;
    flex-shrink: 0;
  }

  .h-row-actions {
    display: inline-flex;
    align-items: center;
    gap: 6px;
    flex-shrink: 0;
  }

  .btn-h-action {
    width: 32px;
    height: 32px;
    display: inline-flex;
    align-items: center;
    justify-content: center;
    border-radius: 8px;
    border: 1px solid rgba(255, 255, 255, 0.12);
    background: rgba(255, 255, 255, 0.04);
    color: #cbd5e1;
    cursor: pointer;
    transition: all 0.15s ease;
  }

  .btn-h-action:hover:not(:disabled) {
    background: rgba(181, 154, 245, 0.16);
    color: #fff;
  }

  .btn-h-action.is-read {
    color: #34d399;
    border-color: rgba(52, 211, 153, 0.35);
    background: rgba(52, 211, 153, 0.1);
  }

  .btn-h-action.is-danger:hover:not(:disabled) {
    color: #f87171;
    border-color: rgba(248, 113, 113, 0.4);
    background: rgba(239, 68, 68, 0.14);
  }

  /* Achievements Pane & Catalog */
  .achievements-pane {
    display: flex;
    flex-direction: column;
    gap: 1.25rem;
  }

  .ach-header-block {
    background: rgba(13, 16, 26, 0.92);
    border: 1px solid rgba(255, 255, 255, 0.08);
    border-radius: 14px;
    padding: 1.25rem 1.5rem;
    display: flex;
    flex-direction: column;
    gap: 1rem;
  }

  .ach-header-title-row {
    display: flex;
    justify-content: space-between;
    align-items: center;
    gap: 1rem;
    flex-wrap: wrap;
  }

  .ach-header-sub {
    font-size: 0.85rem;
    color: #94a3b8;
    margin: 0.25rem 0 0;
  }

  .ach-header-sub strong {
    color: #dfc28d;
  }

  .ach-progress-pill {
    position: relative;
    width: 140px;
    height: 24px;
    background: rgba(0, 0, 0, 0.4);
    border: 1px solid rgba(255, 255, 255, 0.1);
    border-radius: 12px;
    overflow: hidden;
    display: flex;
    align-items: center;
    justify-content: center;
  }

  .ach-progress-fill {
    position: absolute;
    left: 0;
    top: 0;
    bottom: 0;
    background: linear-gradient(90deg, #8b5cf6, #c084fc);
    border-radius: 12px;
    transition: width 0.4s ease;
  }

  .ach-progress-num {
    position: relative;
    z-index: 2;
    font-size: 0.72rem;
    font-weight: 800;
    color: #ffffff;
    text-shadow: 0 1px 2px rgba(0, 0, 0, 0.8);
  }

  .ach-rarity-breakdown {
    display: flex;
    gap: 0.5rem;
    flex-wrap: wrap;
    padding-top: 0.5rem;
    border-top: 1px solid rgba(255, 255, 255, 0.05);
  }

  .rarity-stat-chip {
    display: inline-flex;
    align-items: center;
    gap: 0.4rem;
    padding: 0.35rem 0.65rem;
    border-radius: 8px;
    background: rgba(255, 255, 255, 0.03);
    border: 1px solid rgba(255, 255, 255, 0.06);
    font-size: 0.72rem;
  }

  .r-dot {
    width: 6px;
    height: 6px;
    border-radius: 50%;
  }

  .rarity-comum .r-dot { background: #94a3b8; }
  .rarity-incomum .r-dot { background: #34d399; }
  .rarity-rara .r-dot { background: #60a5fa; }
  .rarity-epica .r-dot { background: #c084fc; }
  .rarity-lendaria .r-dot { background: #fbbf24; }
  .rarity-mitica .r-dot { background: #f43f5e; box-shadow: 0 0 6px #f43f5e; }

  .r-name {
    color: #cbd5e1;
    font-weight: 600;
  }

  .r-count {
    color: #8c899e;
    font-weight: 700;
  }

  /* Toolbar */
  .ach-toolbar {
    display: flex;
    justify-content: space-between;
    align-items: center;
    gap: 1rem;
    flex-wrap: wrap;
  }

  .ach-status-chips {
    display: flex;
    gap: 0.4rem;
    flex-wrap: wrap;
  }

  .ach-tab-chip {
    padding: 0.45rem 0.85rem;
    border-radius: 8px;
    background: rgba(255, 255, 255, 0.03);
    border: 1px solid rgba(255, 255, 255, 0.07);
    color: #94a3b8;
    font-size: 0.76rem;
    font-weight: 600;
    cursor: pointer;
    transition: all 0.2s ease;
  }

  .ach-tab-chip:hover {
    background: rgba(255, 255, 255, 0.06);
    color: #ffffff;
  }

  .ach-tab-chip.active {
    background: rgba(139, 92, 246, 0.18);
    border-color: rgba(139, 92, 246, 0.45);
    color: #ffffff;
  }

  .ach-category-select-wrap {
    min-width: 180px;
  }

  .ach-category-select {
    width: 100%;
    padding: 0.45rem 0.85rem;
    border-radius: 8px;
    background: rgba(13, 16, 26, 0.8);
    border: 1px solid rgba(255, 255, 255, 0.08);
    color: #cbd5e1;
    font-size: 0.78rem;
    outline: none;
    cursor: pointer;
  }

  .ach-category-select:focus {
    border-color: #8b5cf6;
  }

  /* Cards Grid */
  .achievements-catalog-grid {
    display: grid;
    grid-template-columns: repeat(auto-fill, minmax(min(310px, 100%), 1fr));
    gap: 1rem;
  }

  .ach-catalog-card {
    display: flex;
    gap: 1rem;
    padding: 1.1rem;
    background: rgba(13, 16, 26, 0.88);
    border: 1px solid rgba(255, 255, 255, 0.05);
    border-radius: 14px;
    opacity: 0.65;
    transition: all 0.2s ease;
  }

  .ach-catalog-card:hover {
    opacity: 0.85;
    border-color: rgba(255, 255, 255, 0.12);
    transform: translateY(-2px);
  }

  .ach-catalog-card.unlocked {
    opacity: 1;
    background: rgba(18, 22, 34, 0.85);
  }

  .ach-catalog-card.unlocked.rarity-comum {
    border-color: rgba(148, 163, 184, 0.3);
  }

  .ach-catalog-card.unlocked.rarity-incomum {
    border-color: rgba(52, 211, 153, 0.4);
    box-shadow: 0 4px 16px rgba(52, 211, 153, 0.08);
  }

  .ach-catalog-card.unlocked.rarity-rara {
    border-color: rgba(96, 165, 250, 0.4);
    box-shadow: 0 4px 18px rgba(96, 165, 250, 0.1);
  }

  .ach-catalog-card.unlocked.rarity-epica {
    border-color: rgba(192, 132, 252, 0.45);
    box-shadow: 0 4px 22px rgba(192, 132, 252, 0.15);
  }

  .ach-catalog-card.unlocked.rarity-lendaria {
    border-color: rgba(251, 191, 36, 0.5);
    box-shadow: 0 4px 26px rgba(251, 191, 36, 0.18);
    background: linear-gradient(180deg, rgba(251, 191, 36, 0.05) 0%, rgba(18, 22, 34, 0.85) 100%);
  }

  .ach-catalog-card.unlocked.rarity-mitica {
    border-color: rgba(244, 63, 94, 0.6);
    box-shadow: 0 4px 30px rgba(244, 63, 94, 0.25);
    background: linear-gradient(180deg, rgba(244, 63, 94, 0.08) 0%, rgba(18, 22, 34, 0.9) 100%);
  }

  .ach-catalog-card.is-secret-locked {
    border-style: dashed;
    background: rgba(10, 12, 20, 0.4);
  }

  .ach-icon-circle {
    width: 44px;
    height: 44px;
    border-radius: 12px;
    display: flex;
    align-items: center;
    justify-content: center;
    flex-shrink: 0;
    border: 1px solid rgba(255, 255, 255, 0.06);
  }

  .ach-content {
    display: flex;
    flex-direction: column;
    flex: 1;
    min-width: 0;
    gap: 0.35rem;
  }

  .ach-top {
    display: flex;
    align-items: center;
    justify-content: space-between;
    gap: 0.5rem;
  }

  .ach-tags-row {
    display: flex;
    align-items: center;
    gap: 0.4rem;
    flex-wrap: wrap;
  }

  .ach-rarity-badge {
    font-size: 0.65rem;
    font-weight: 800;
    padding: 1px 5px;
    border-radius: 4px;
    letter-spacing: 0.05em;
  }

  .rarity-comum .ach-rarity-badge { background: rgba(148, 163, 184, 0.15); color: #94a3b8; }
  .rarity-incomum .ach-rarity-badge { background: rgba(52, 211, 153, 0.15); color: #34d399; }
  .rarity-rara .ach-rarity-badge { background: rgba(96, 165, 250, 0.15); color: #60a5fa; }
  .rarity-epica .ach-rarity-badge { background: rgba(192, 132, 252, 0.15); color: #c084fc; }
  .rarity-lendaria .ach-rarity-badge { background: rgba(251, 191, 36, 0.15); color: #fbbf24; }
  .rarity-mitica .ach-rarity-badge { background: rgba(244, 63, 94, 0.15); color: #f43f5e; }

  .ach-category-tag {
    font-size: 0.65rem;
    color: #64748b;
    font-weight: 600;
  }

  .ach-xp {
    font-size: 0.72rem;
    font-weight: 800;
    color: #dfc28d;
    flex-shrink: 0;
  }

  .ach-title {
    font-size: 0.92rem;
    font-weight: 750;
    color: #ffffff;
    margin: 0;
  }

  .ach-desc {
    font-size: 0.78rem;
    color: #94a3b8;
    line-height: 1.35;
    margin: 0;
  }

  .ach-footer {
    display: flex;
    align-items: center;
    gap: 0.4rem;
    margin-top: auto;
    padding-top: 0.35rem;
  }

  .unlocked-tag {
    display: inline-flex;
    align-items: center;
    gap: 4px;
    font-size: 0.7rem;
    color: #34d399;
    font-weight: 700;
  }

  .ach-footer-actions {
    display: flex;
    align-items: center;
    justify-content: space-between;
    width: 100%;
    gap: 0.5rem;
  }

  .ach-locked-progress {
    display: flex;
    align-items: center;
    justify-content: space-between;
    width: 100%;
    gap: 0.5rem;
  }

  .ach-mini-progress {
    display: flex;
    align-items: center;
    gap: 0.4rem;
    min-width: 90px;
  }

  .ach-mini-bar {
    width: 56px;
    height: 5px;
    border-radius: 999px;
    background: rgba(255, 255, 255, 0.08);
    overflow: hidden;
  }

  .ach-mini-fill {
    height: 100%;
    background: linear-gradient(90deg, #8b5cf6, #dfc28d);
    border-radius: 999px;
  }

  .ach-mini-label {
    font-size: 0.7rem;
    color: #94a3b8;
    font-weight: 700;
    font-variant-numeric: tabular-nums;
  }

  .secret-tag {
    display: inline-flex;
    align-items: center;
    gap: 4px;
    font-size: 0.7rem;
    color: #c084fc;
    font-weight: 600;
  }

  .locked-tag {
    display: inline-flex;
    align-items: center;
    gap: 4px;
    font-size: 0.7rem;
    color: #64748b;
    font-weight: 600;
  }

  .col-span-all {
    grid-column: 1 / -1;
  }

  /* Offline Downloads */
  .offline-chapters-list {
    display: flex;
    flex-direction: column;
    gap: 0.5rem;
  }

  .offline-row {
    display: flex;
    align-items: center;
    justify-content: space-between;
    padding: 0.85rem 1.25rem;
    background: rgba(255, 255, 255, 0.03);
    border-radius: 10px;
  }

  .off-info {
    display: flex;
    flex-direction: column;
  }

  .off-work {
    font-weight: 700;
    color: #ffffff;
  }

  .off-ch {
    font-size: 0.8rem;
    color: #94a3b8;
  }

  .off-actions {
    display: flex;
    align-items: center;
    gap: 0.75rem;
  }

  .btn-read-offline {
    padding: 0.45rem 1rem;
    background: #8b5cf6;
    color: #ffffff;
    border-radius: 8px;
    font-size: 0.85rem;
    font-weight: 700;
    text-decoration: none;
  }

  .btn-trash {
    padding: 0.45rem;
    background: rgba(239, 68, 68, 0.15);
    border: none;
    border-radius: 8px;
    color: #ef4444;
    cursor: pointer;
  }

  /* Edit Profile Media */
  .media-uploaders-grid {
    display: grid;
    grid-template-columns: 1fr 1fr;
    gap: 1.5rem;
    margin-bottom: 2rem;
  }

  .uploader-box {
    display: flex;
    flex-direction: column;
    align-items: center;
    gap: 1rem;
    padding: 1.5rem;
    background: rgba(255, 255, 255, 0.03);
    border: 1px solid rgba(255, 255, 255, 0.06);
    border-radius: 14px;
    text-align: center;
  }

  .upload-label {
    font-size: 0.85rem;
    font-weight: 700;
    color: #cbd5e1;
  }

  .banner-preview-box {
    width: 100%;
    aspect-ratio: 16 / 5;
    min-height: 108px;
    border-radius: 10px;
    overflow: hidden;
    background: #141724;
    display: flex;
    align-items: center;
    justify-content: center;
    position: relative;
    contain: layout paint;
    isolation: isolate;
  }

  .banner-preview-img {
    width: 100%;
    height: 100%;
    object-fit: cover;
    transform: translateZ(0);
  }

  .banner-preview-placeholder {
    font-size: 0.82rem;
    font-weight: 500;
    color: #94a3b8;
  }

  /* Empty state: stack placeholder above the upload button instead of
     centering the text under the absolutely positioned button. */
  .banner-preview-box.is-empty {
    flex-direction: column;
    gap: 0.5rem;
  }

  .banner-preview-box.is-empty .banner-upload-button {
    position: static;
  }

  .btn-file-upload {
    display: inline-flex;
    align-items: center;
    gap: 0.5rem;
    padding: 0.6rem 1.25rem;
    background: rgba(139, 92, 246, 0.15);
    border: 1px solid rgba(139, 92, 246, 0.35);
    border-radius: 10px;
    color: #c4b5fd;
    font-size: 0.85rem;
    font-weight: 700;
    cursor: pointer;
    transition: all 0.2s ease;
  }

  .btn-file-upload:hover {
    background: rgba(139, 92, 246, 0.25);
    color: #ffffff;
  }

  .banner-upload-button {
    position: absolute;
    right: 0.75rem;
    bottom: 0.75rem;
    min-height: 40px;
    background: rgba(14, 17, 29, 0.94);
  }

  .profile-form {
    display: flex;
    flex-direction: column;
    gap: 1.25rem;
    max-width: 540px;
  }

  .profile-form-actions {
    display: flex;
    flex-wrap: wrap-reverse;
    align-items: center;
    gap: 0.75rem;
  }

  .btn-cancel-profile {
    min-height: 42px;
    padding: 0.65rem 1rem;
    background: rgba(255, 255, 255, 0.05);
    border: 1px solid rgba(255, 255, 255, 0.14);
    border-radius: 10px;
    color: #cbd5e1;
    font-weight: 700;
    cursor: pointer;
  }

  .btn-cancel-profile:hover:not(:disabled) {
    background: rgba(255, 255, 255, 0.1);
    color: #fff;
  }

  .form-field {
    display: flex;
    flex-direction: column;
    gap: 0.4rem;
  }

  .form-field label {
    font-size: 0.85rem;
    color: #cbd5e1;
    font-weight: 600;
  }

  .form-field input,
  .form-field textarea {
    padding: 0.75rem 1rem;
    background: rgba(255, 255, 255, 0.04);
    border: 1px solid rgba(255, 255, 255, 0.1);
    border-radius: 10px;
    color: #ffffff;
    font-size: 0.9rem;
    outline: none;
  }

  .btn-primary {
    display: inline-flex;
    align-items: center;
    justify-content: center;
    padding: 0.75rem 1.5rem;
    background: #8b5cf6;
    color: #ffffff;
    border: none;
    border-radius: 10px;
    font-weight: 700;
    font-size: 0.9rem;
    cursor: pointer;
    text-decoration: none;
    width: fit-content;
  }

  .btn-primary:hover {
    background: #7c3aed;
  }

  .empty-state {
    padding: 4rem 2rem;
    text-align: center;
    color: #64748b;
    display: flex;
    flex-direction: column;
    align-items: center;
    gap: 1rem;
  }

  .empty-state p {
    margin: 0;
    font-size: 0.95rem;
  }

  .success-banner {
    display: flex;
    align-items: center;
    gap: 0.5rem;
    padding: 0.75rem 1rem;
    background: rgba(16, 185, 129, 0.15);
    border: 1px solid rgba(16, 185, 129, 0.3);
    border-radius: 8px;
    color: #6ee7b7;
    font-size: 0.88rem;
  }

  .error-banner {
    display: flex;
    align-items: center;
    gap: 0.5rem;
    padding: 0.75rem 1rem;
    background: rgba(239, 68, 68, 0.15);
    border: 1px solid rgba(239, 68, 68, 0.3);
    border-radius: 8px;
    color: #fca5a5;
    font-size: 0.88rem;
  }

  .info-toast {
    display: flex;
    align-items: center;
    gap: 0.5rem;
    padding: 0.75rem 1rem;
    background: rgba(139, 92, 246, 0.15);
    border: 1px solid rgba(139, 92, 246, 0.3);
    border-radius: 8px;
    color: #c4b5fd;
    font-size: 0.88rem;
    margin-bottom: 1.5rem;
  }

  .settings-row {
    display: flex;
    align-items: center;
    justify-content: space-between;
    padding: 1rem;
    background: rgba(255, 255, 255, 0.03);
    border-radius: 12px;
    margin-bottom: 1.5rem;
  }

  .settings-row h4 {
    margin: 0 0 0.25rem;
    font-size: 0.95rem;
    color: #ffffff;
  }

  .settings-row p {
    margin: 0;
    font-size: 0.8rem;
    color: #94a3b8;
  }

  .toggle-input {
    width: 20px;
    height: 20px;
    accent-color: #8b5cf6;
    cursor: pointer;
  }

  @media (max-width: 1023px) {
    .me-page {
      padding-bottom: calc(96px + env(safe-area-inset-bottom));
    }

    .me-layout {
      grid-template-columns: 1fr;
    }

    .me-nav-sidebar {
      display: none;
    }

    .me-nav-compact {
      display: grid;
      gap: 0.65rem;
      margin-bottom: 0.85rem;
    }

    .media-uploaders-grid {
      grid-template-columns: 1fr;
    }
  }

   @media (max-width: 640px) {
    .me-page {
      padding: 0.6rem 0.5rem calc(6.25rem + env(safe-area-inset-bottom));
    }

    .me-header-strip {
      align-items: flex-start;
      gap: 0.7rem;
      padding: 0.85rem;
      margin-bottom: 0.75rem;
      border-radius: 14px;
    }

    .banner-preview-box {
      aspect-ratio: auto;
      height: 108px;
      min-height: 96px;
    }

    .uploader-actions-row {
      flex-direction: row;
      flex-wrap: wrap;
    }

    .uploader-actions-row > * {
      width: auto;
    }

    .profile-form-actions > * {
      flex: 1 1 100%;
      justify-content: center;
    }

    .header-avatar-col :global(.user-avatar-root) {
      box-shadow: 0 10px 24px rgba(0, 0, 0, 0.34);
    }

    .header-details-col {
      width: 100%;
      min-width: 0;
      gap: 0.55rem;
    }

    .title-row {
      align-items: flex-start;
      gap: 0.45rem 0.5rem;
    }

    .me-display-name {
      width: 100%;
      font-size: clamp(1.45rem, 7vw, 1.75rem);
      line-height: 1.08;
      overflow-wrap: anywhere;
    }

    .level-pill {
      max-width: 100%;
      white-space: nowrap;
      flex-shrink: 0;
    }

    .cosmetic-title {
      max-width: 100%;
      white-space: normal;
      overflow-wrap: anywhere;
      line-height: 1.25;
      text-align: left;
    }

    .meta-row {
      flex-direction: column;
      align-items: flex-start;
      gap: 0.5rem;
      font-size: 0.82rem;
      line-height: 1.35;
    }

    .meta-row .dot {
      display: none;
    }

    .public-link {
      display: inline-flex;
      align-items: center;
      min-height: 42px;
      width: auto;
      padding: 0.6rem 0.8rem;
      border: 1px solid rgba(181, 154, 245, 0.28);
      border-radius: 10px;
      background: rgba(181, 154, 245, 0.08);
      font-weight: 700;
    }

    .me-layout {
      gap: 0.75rem;
    }

    .me-content-pane {
      padding: 0.85rem;
      border-radius: 14px;
    }

    .pane-title {
      margin-bottom: 0.7rem;
      font-size: 1.15rem;
    }

    .uploader-box {
      align-items: flex-start;
      padding: 1rem;
      text-align: left;
    }

    .uploader-box:first-child {
      display: grid;
      grid-template-columns: 96px minmax(0, 1fr);
      align-items: center;
      column-gap: 1rem;
    }

    .uploader-box:first-child .upload-label {
      grid-column: 1 / -1;
    }

    .avatar-preview-wrap {
      width: 96px;
      height: 96px;
      display: grid;
      place-items: center;
    }

    .uploader-box:first-child .uploader-actions-row {
      justify-content: flex-start;
    }


    .works-grid {
      grid-template-columns: repeat(2, minmax(0, 1fr));
      gap: 0.75rem;
    }

    .history-item-row {
      align-items: flex-start;
      gap: 0.75rem;
      padding: 0.75rem;
    }

    .h-meta {
      min-width: 0;
    }

    .h-work,
    .h-ch {
      overflow: hidden;
      text-overflow: ellipsis;
      white-space: nowrap;
    }

    .h-time {
      display: none;
    }

    .settings-row {
      align-items: flex-start;
      gap: 1rem;
      flex-direction: column;
    }

    .settings-row :global(.button) {
      width: 100%;
    }
  }

  @media (max-width: 639px) {
    .sub-header:has(.btn-primary-subtle) {
      flex-direction: column;
      align-items: flex-start;
      gap: 6px;
    }

    .sub-header .btn-primary-subtle {
      font-size: 13px;
    }
  }

  @media (max-width: 400px) {
    .me-page {
      padding: 0.5rem 0.4rem calc(6.25rem + env(safe-area-inset-bottom));
    }

    .me-header-strip {
      padding: 0.7rem;
      gap: 0.55rem;
    }

    .me-display-name {
      font-size: clamp(1.2rem, 6.6vw, 1.5rem);
    }

    .public-link {
      min-height: 42px;
      padding: 0.5rem 0.7rem;
      font-size: 0.8rem;
    }

    .me-content-pane {
      padding: 0.7rem;
    }

    .banner-preview-box {
      height: 92px;
      min-height: 84px;
    }

    .banner-preview-placeholder {
      font-size: 0.72rem;
    }

    .user-handle {
      display: block;
      max-width: 100%;
      overflow: hidden;
      text-overflow: ellipsis;
      white-space: nowrap;
    }

    .uploader-box {
      padding: 0.85rem;
    }

    .uploader-box:first-child {
      grid-template-columns: 96px minmax(0, 1fr);
      column-gap: 0.9rem;
    }

    .avatar-preview-wrap {
      width: 96px;
      height: 96px;
    }

    .btn-file-upload {
      padding: 0.55rem 0.85rem;
      font-size: 0.8rem;
    }
  }

  @media (max-width: 370px) {
    .uploader-box:first-child {
      display: flex;
      flex-direction: column;
      align-items: center;
      text-align: center;
      gap: 0.85rem;
    }

    .uploader-box:first-child .uploader-actions-row {
      justify-content: center;
      width: 100%;
    }
  }

  /* Notifications Center Styles */
  .notif-header-actions {
    display: flex;
    flex-wrap: wrap;
    align-items: center;
    gap: 0.6rem;
  }

  .button-link.secondary {
    display: inline-flex;
    align-items: center;
    min-height: 40px;
    padding: 0.45rem 0.85rem;
    border-radius: 10px;
    border: 1px solid rgba(181, 154, 245, 0.28);
    background: rgba(30, 41, 59, 0.72);
    color: #f8fafc;
    font-size: 0.84rem;
    font-weight: 650;
    text-decoration: none;
  }

  .notif-chips-row {
    display: flex;
    flex-wrap: wrap;
    gap: 0.45rem;
    margin-top: 0.5rem;
  }

  .notif-chips-row.category-row {
    margin-top: 0.45rem;
  }

  .notif-filter-btn {
    min-height: 36px;
    padding: 0.3rem 0.8rem;
    font-size: 0.8125rem;
    font-weight: 600;
    color: #cbd5e1;
    background: rgba(15, 20, 36, 0.8);
    border: 1px solid rgba(255, 255, 255, 0.12);
    border-radius: 9999px;
    cursor: pointer;
    transition: all 0.15s ease;
  }

  .notif-filter-btn.subtle {
    font-size: 0.78rem;
    background: rgba(255, 255, 255, 0.04);
  }

  .notif-filter-btn:hover {
    color: #ffffff;
    border-color: rgba(167, 139, 250, 0.45);
  }

  .notif-filter-btn.active {
    color: #ffffff;
    background: linear-gradient(135deg, #6d28d9 0%, #4f46e5 100%);
    border-color: rgba(167, 139, 250, 0.65);
  }

  .notifs-list {
    display: flex;
    flex-direction: column;
    gap: 0.8rem;
  }

  .notif-card {
    display: flex;
    flex-direction: column;
    background: rgba(20, 26, 46, 0.9);
    border: 1px solid rgba(181, 154, 245, 0.18);
    border-radius: 14px;
    padding: 1.05rem 1.25rem;
    text-decoration: none;
    color: inherit;
    transition: all 0.15s ease;
  }

  .notif-card:hover {
    background: rgba(26, 33, 58, 0.96);
    border-color: rgba(167, 139, 250, 0.42);
    transform: translateY(-1px);
  }

  .notif-card.unread {
    border-left: 3px solid #8b5cf6;
    background: linear-gradient(135deg, rgba(109, 40, 217, 0.14) 0%, rgba(20, 26, 46, 0.94) 100%);
    border-color: rgba(167, 139, 250, 0.36);
  }

  .notif-card-header {
    display: flex;
    align-items: center;
    justify-content: space-between;
    gap: 0.5rem;
    flex-wrap: wrap;
    margin-bottom: 0.5rem;
  }

  .notif-tag-wrap {
    display: flex;
    align-items: center;
    flex-wrap: wrap;
    gap: 0.5rem;
  }

  .notif-type-pill {
    display: inline-block;
    font-size: 0.6875rem;
    font-weight: 700;
    text-transform: uppercase;
    letter-spacing: 0.05em;
    padding: 0.18rem 0.55rem;
    border-radius: 6px;
    background: rgba(148, 163, 184, 0.18);
    color: #e2e8f0;
  }

  .notif-type-pill.notif-type-level_up {
    background: rgba(234, 179, 8, 0.18);
    color: #fde047;
    border: 1px solid rgba(234, 179, 8, 0.35);
  }

  .notif-type-pill.notif-type-achievement {
    background: rgba(245, 158, 11, 0.18);
    color: #fcd34d;
    border: 1px solid rgba(245, 158, 11, 0.35);
  }

  .notif-type-pill.notif-type-new_chapter,
  .notif-type-pill.notif-type-chapter_published {
    background: rgba(16, 185, 129, 0.18);
    color: #6ee7b7;
    border: 1px solid rgba(16, 185, 129, 0.35);
  }

  .notif-type-pill.notif-type-mention,
  .notif-type-pill.notif-type-role_mention {
    background: rgba(139, 92, 246, 0.22);
    color: #ddd6fe;
    border: 1px solid rgba(167, 139, 250, 0.42);
  }

  .notif-type-pill.notif-type-reply_chat,
  .notif-type-pill.notif-type-reply_comment {
    background: rgba(56, 189, 248, 0.18);
    color: #7dd3fc;
    border: 1px solid rgba(56, 189, 248, 0.35);
  }

  .notif-context-pill {
    font-size: 0.75rem;
    color: #cbd5e1;
    background: rgba(255, 255, 255, 0.08);
    padding: 0.15rem 0.5rem;
    border-radius: 6px;
  }

  .notif-time {
    font-size: 0.78rem;
    color: #94a3b8;
  }

  .notif-title {
    margin: 0 0 0.35rem 0;
    font-size: 0.96rem;
    font-weight: 700;
    color: #ffffff;
    line-height: 1.38;
  }

  .notif-body {
    margin: 0 0 0.75rem 0;
    font-size: 0.86rem;
    color: #cbd5e1;
    line-height: 1.5;
  }

  .notif-card-footer {
    display: flex;
    align-items: center;
    justify-content: space-between;
    padding-top: 0.55rem;
    border-top: 1px solid rgba(255, 255, 255, 0.08);
  }

  .notif-cta-link {
    display: flex;
    align-items: center;
    gap: 0.35rem;
    font-size: 0.84rem;
    font-weight: 600;
    color: #c4b5fd;
  }

  .notif-card-actions {
    display: flex;
    align-items: center;
    gap: 0.45rem;
  }

  .btn-notif-cleanup {
    min-height: 40px;
    padding: 0.45rem 0.85rem;
    border-radius: 10px;
    border: 1px solid rgba(181, 154, 245, 0.24);
    background: rgba(20, 26, 46, 0.8);
    color: #e2e8f0;
    font-size: 0.82rem;
    font-weight: 600;
    cursor: pointer;
    transition: all 0.15s ease;
  }

  .btn-notif-cleanup:hover:not(:disabled) {
    border-color: rgba(167, 139, 250, 0.55);
    background: rgba(124, 58, 237, 0.22);
    color: #ffffff;
  }

  .btn-notif-cleanup.danger:hover:not(:disabled) {
    border-color: rgba(248, 113, 113, 0.55);
    background: rgba(239, 68, 68, 0.2);
    color: #fecaca;
  }

  .btn-notif-cleanup:disabled {
    opacity: 0.45;
    cursor: not-allowed;
  }

  .notif-confirm-bar {
    display: flex;
    flex-wrap: wrap;
    align-items: center;
    justify-content: space-between;
    gap: 0.75rem;
    padding: 0.85rem 1rem;
    margin-bottom: 1rem;
    border-radius: 12px;
    border: 1px solid rgba(248, 113, 113, 0.42);
    background: rgba(127, 29, 29, 0.24);
    color: #fee2e2;
    font-size: 0.85rem;
  }

  .notif-confirm-actions {
    display: flex;
    align-items: center;
    gap: 0.5rem;
  }

  .btn-notif-confirm-cancel {
    min-height: 36px;
    padding: 0.35rem 0.75rem;
    border-radius: 8px;
    border: 1px solid rgba(255, 255, 255, 0.2);
    background: rgba(15, 23, 42, 0.75);
    color: #e2e8f0;
    font-size: 0.8rem;
    font-weight: 600;
    cursor: pointer;
  }

  .btn-notif-confirm-danger {
    min-height: 36px;
    padding: 0.35rem 0.85rem;
    border-radius: 8px;
    border: none;
    background: #dc2626;
    color: #ffffff;
    font-size: 0.8rem;
    font-weight: 700;
    cursor: pointer;
  }

  .btn-delete-single-notif {
    display: flex;
    align-items: center;
    gap: 0.3rem;
    background: rgba(239, 68, 68, 0.08);
    border: 1px solid rgba(248, 113, 113, 0.28);
    border-radius: 8px;
    min-height: 34px;
    padding: 0.25rem 0.65rem;
    color: #fca5a5;
    font-size: 0.78rem;
    font-weight: 600;
    cursor: pointer;
    transition: all 0.15s ease;
  }

  .btn-delete-single-notif:hover:not(:disabled) {
    color: #ffffff;
    border-color: rgba(248, 113, 113, 0.65);
    background: rgba(220, 38, 38, 0.32);
  }

  .btn-delete-single-notif:disabled {
    opacity: 0.5;
    cursor: wait;
  }

  .btn-mark-single-read {
    display: flex;
    align-items: center;
    gap: 0.3rem;
    background: rgba(255, 255, 255, 0.05);
    border: 1px solid rgba(255, 255, 255, 0.16);
    border-radius: 8px;
    min-height: 34px;
    padding: 0.25rem 0.65rem;
    color: #e2e8f0;
    font-size: 0.78rem;
    font-weight: 600;
    cursor: pointer;
    transition: all 0.15s ease;
  }

  .btn-mark-single-read:hover {
    color: #ffffff;
    border-color: rgba(167, 139, 250, 0.55);
    background: rgba(124, 58, 237, 0.25);
  }

  .notif-load-more-row {
    display: flex;
    justify-content: center;
    margin-top: 1rem;
  }

  .notif-prefs-card {
    margin-top: 1.75rem;
    padding: 1.35rem;
    border-radius: 16px;
    border: 1px solid rgba(181, 154, 245, 0.24);
    background: linear-gradient(180deg, rgba(24, 30, 54, 0.94) 0%, rgba(15, 19, 36, 0.98) 100%);
    display: grid;
    gap: 1rem;
  }

  .prefs-card-head {
    display: flex;
    justify-content: space-between;
    align-items: flex-start;
    gap: 1rem;
    flex-wrap: wrap;
  }

  .prefs-card-head h3 {
    margin: 0 0 0.25rem;
    font-size: 1.08rem;
    color: #f8fafc;
  }

  .prefs-card-head p {
    margin: 0;
    font-size: 0.88rem;
    color: #cbd5e1;
  }

  .prefs-security-note {
    display: inline-flex;
    align-items: center;
    gap: 0.4rem;
    padding: 0.4rem 0.75rem;
    border-radius: 10px;
    background: rgba(139, 92, 246, 0.14);
    border: 1px solid rgba(167, 139, 250, 0.32);
    color: #ddd6fe;
    font-size: 0.78rem;
    font-weight: 600;
  }

  .prefs-feedback {
    margin: 0;
    padding: 0.75rem 0.9rem;
    border-radius: 10px;
    font-size: 0.88rem;
  }

  .prefs-feedback.success {
    background: rgba(6, 78, 59, 0.56);
    border: 1px solid rgba(52, 211, 153, 0.35);
    color: #bbf7d0;
  }

  .prefs-feedback.error {
    background: rgba(127, 29, 29, 0.52);
    border: 1px solid rgba(248, 113, 113, 0.35);
    color: #fecaca;
  }

  .notif-prefs-form {
    display: grid;
    gap: 1rem;
  }

  .prefs-columns {
    display: grid;
    grid-template-columns: repeat(2, minmax(0, 1fr));
    gap: 1rem;
  }

  .prefs-fieldset {
    margin: 0;
    padding: 0.9rem;
    border-radius: 12px;
    border: 1px solid rgba(255, 255, 255, 0.1);
    background: rgba(10, 14, 26, 0.55);
    display: grid;
    gap: 0.65rem;
  }

  .prefs-fieldset legend {
    padding: 0 0.45rem;
    font-size: 0.76rem;
    font-weight: 700;
    letter-spacing: 0.07em;
    text-transform: uppercase;
    color: #c4b5fd;
  }

  .prefs-email-info {
    align-content: start;
    gap: 0.55rem;
  }

  .prefs-info-title {
    font-size: 0.76rem;
    font-weight: 700;
    letter-spacing: 0.07em;
    text-transform: uppercase;
    color: #c4b5fd;
  }

  .prefs-info-copy {
    margin: 0;
    font-size: 0.84rem;
    line-height: 1.5;
    color: #cbd5e1;
  }

  .pref-toggle-row {
    display: flex;
    justify-content: space-between;
    align-items: center;
    gap: 0.85rem;
    min-height: 48px;
    padding: 0.55rem 0.7rem;
    border-radius: 10px;
    background: rgba(255, 255, 255, 0.03);
    cursor: pointer;
  }

  .pref-toggle-row span {
    display: grid;
    gap: 0.15rem;
    min-width: 0;
  }

  .pref-toggle-row strong {
    font-size: 0.88rem;
    color: #f8fafc;
  }

  .pref-toggle-row small {
    font-size: 0.78rem;
    color: #94a3b8;
    line-height: 1.35;
  }

  .pref-toggle-row input {
    appearance: none;
    width: 44px;
    height: 24px;
    min-height: 24px;
    flex: 0 0 44px;
    margin: 0;
    border-radius: 999px;
    background: radial-gradient(circle at 12px center, #fff 8px, transparent 9px), #475569;
    border: 0;
    cursor: pointer;
    transition: background 0.2s ease;
  }

  .pref-toggle-row input:checked {
    background: radial-gradient(circle at 32px center, #fff 8px, transparent 9px), var(--purple, #8b5cf6);
  }

  .prefs-actions-row {
    display: flex;
    justify-content: flex-end;
  }

  .btn-save-prefs {
    min-height: 44px;
    padding: 0.65rem 1.15rem;
    border-radius: 10px;
    border: 1px solid rgba(167, 139, 250, 0.55);
    background: linear-gradient(135deg, #7c3aed 0%, #6d28d9 100%);
    color: #ffffff;
    font: inherit;
    font-size: 0.9rem;
    font-weight: 700;
    cursor: pointer;
  }

  .btn-save-prefs:disabled {
    opacity: 0.55;
    cursor: not-allowed;
  }

  @media (max-width: 760px) {
    .prefs-columns {
      grid-template-columns: 1fr;
    }

    .notif-prefs-card {
      padding: 1rem;
    }

    .btn-save-prefs {
      width: 100%;
    }
  }

  @media (max-width: 640px) {
    .prefs-fieldset {
      border: 0;
      padding: 0;
      background: transparent;
    }

    .prefs-fieldset legend {
      padding: 0 0 0.25rem;
    }
  }
</style>
