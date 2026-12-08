<script lang="ts">
  import {
    ShieldCheck,
    Sparkles,
    BookOpen,
    Layers,
    Eye,
    Users,
    MessageSquare,
    CheckCircle2,
    Settings,
    Clock,
    AlertCircle,
    Copy,
    Check,
    Plus,
    X,
    UserMinus,
    Crown,
    AlertTriangle,
    Send,
    Briefcase,
    FileText,
    Activity,
    Tag,
    ExternalLink,
    Edit2,
    PlayCircle,
    PauseCircle,
    UserCheck,
    Pin,
    Trash2,
    Shield,
    User,
    Sliders,
    RefreshCw
  } from '@lucide/svelte';
  import { enhance } from '$app/forms';
  import { relativeTime, slugify } from '$lib/types';
  import UserAvatar from '$lib/components/UserAvatar.svelte';
  import {
    canManageMembers,
    canRemoveMember,
    formatInviteGrantedSummary,
    formatInvitePositionDisplayName,
    getInviteRoleOptionsForCaller,
    normalizePositionName
  } from '$lib/scan-roles';
  import PipelineTab from './components/PipelineTab.svelte';
  import PipelineStageView from './components/PipelineStageView.svelte';
  import TasksTab from './components/TasksTab.svelte';
  import KnowledgeHubTab from './components/KnowledgeHubTab.svelte';
  import SourcesTab from './components/SourcesTab.svelte';
  import SettingsTab from './components/SettingsTab.svelte';
  import AnalyticsTab from './components/AnalyticsTab.svelte';
  import CalendarTab from './components/CalendarTab.svelte';
  import OnboardingTab from './components/OnboardingTab.svelte';
  import ChatTab from './components/ChatTab.svelte';
  import InboxTab from './components/InboxTab.svelte';
  import QCTab from './components/QCTab.svelte';
  import WorkloadTab from './components/WorkloadTab.svelte';
  import WorkspaceCommandPalette from './components/WorkspaceCommandPalette.svelte';
  import ScanSidebar from './components/ScanSidebar.svelte';
  import ScanHome from './components/ScanHome.svelte';
  import MuralTab from './components/MuralTab.svelte';
  import ChapterDetailsView from './components/ChapterDetailsView.svelte';
  import QcReaderView from './components/QcReaderView.svelte';
  import PipelineConfigTab from './components/PipelineConfigTab.svelte';
  import ObrasDaScanView from './components/ObrasDaScanView.svelte';
  import ChatChannelsConfigTab from './components/ChatChannelsConfigTab.svelte';
  import './scan-design-system.css';
  import { onMount, untrack } from 'svelte';
  import { SvelteSet } from 'svelte/reactivity';
  import { invalidateAll, pushState } from '$app/navigation';
  import { page } from '$app/state';
  import {
    Menu,
    Search,
    Home,
    CheckSquare,
    MoreHorizontal,
    Bell,
    ArrowLeft,
    CheckCheck
  } from '@lucide/svelte';

  let { data, form } = $props();

  let works = $derived(data.works || []);
  let chapters = $derived(data.chapters || []);
  let team = $derived(data.team || []);

  let currentMember = $derived(
    (data.team || []).find((m: any) => m.id === data.userId || m.user_id === data.userId) || null
  );

  let dynamicModuleData = $state<Record<string, any>>({});
  const loadingModules: Record<string, boolean> = {};

  async function ensureModuleLoaded(mod: string, force = false) {
    if ((!force && dynamicModuleData[mod]) || loadingModules[mod] || !data.currentScan?.id || typeof window === 'undefined') return;
    loadingModules[mod] = true;
    try {
      const res = await fetch(`/api/scan/module?scan_id=${data.currentScan.id}&module=${mod}`);
      if (res.ok) {
        const json = await res.json();
        dynamicModuleData[mod] = json;
      }
    } catch (err) {
      console.error('Failed to load scan module:', mod, err);
    } finally {
      delete loadingModules[mod];
    }
  }

  function triggerModuleLoadForTab(tab: string) {
    if (tab === 'recrutamento' || tab === 'candidaturas' || tab === 'positions') {
      if (!dynamicModuleData.recruitment) ensureModuleLoaded('recruitment');
    } else if (tab === 'conhecimento' || tab === 'wiki' || tab === 'glossario' || tab === 'tutoriais') {
      if (!dynamicModuleData.conhecimento && !(data.wikiPages?.length && data.tutorials?.length)) {
        ensureModuleLoaded('conhecimento');
      }
    } else if (tab === 'fontes' || tab === 'referencias') {
      if (!dynamicModuleData.fontes && !(data.references?.length)) {
        ensureModuleLoaded('fontes');
      }
    } else if (tab === 'activity') {
      if (!data.activity || data.activity.length === 0) ensureModuleLoaded('activity');
    } else if (tab === 'staff_notes') {
      if (!data.staffNotes || data.staffNotes.length === 0) ensureModuleLoaded('staff_notes');
    } else if (tab === 'settings') {
      if (!data.integrations || data.integrations.length === 0) ensureModuleLoaded('settings');
    } else if (tab === 'canais_config') {
      ensureModuleLoaded('channels_admin');
    } else if (tab === 'chat' && ['OWNER', 'ADMIN', 'MANAGER'].includes(data.userRole)) {
      if (!dynamicModuleData.channels_admin) ensureModuleLoaded('channels_admin');
    } else if (tab === 'membros') {
      if (!data.invites || data.invites.length === 0) ensureModuleLoaded('team_invites');
    } else if (tab === 'obras' || tab === 'capitulos') {
      if (!data.projectRequests || data.projectRequests.length === 0) ensureModuleLoaded('obras_metadata');
    } else if (tab === 'mural') {
      if (!data.muralPosts || data.muralPosts.length === 0) ensureModuleLoaded('mural');
    } else if (tab === 'minha_fila' || tab === 'pipeline' || tab === 'qc_leitor' || tab === 'pre_aprovado' || tab === 'publicado') {
      if (!data.workOverrides || data.workOverrides.length === 0) ensureModuleLoaded('queue_metadata');
      if (!data.productionFiles || data.productionFiles.length === 0) ensureModuleLoaded('pipeline_files');
      if (tab === 'pipeline' && (!data.references || data.references.length === 0) && !dynamicModuleData.fontes && !dynamicModuleData.knowledge) {
        ensureModuleLoaded('fontes');
      }
    } else if (tab === 'capitulo') {
      ensureModuleLoaded('pipeline_files');
    } else if (tab === 'inbox') {
      ensureModuleLoaded('inbox');
      if (!dynamicModuleData.recruitment) ensureModuleLoaded('recruitment');
    }
  }

  let positions = $derived(
    (dynamicModuleData.recruitment?.positions?.length ? dynamicModuleData.recruitment.positions : null) ||
      (dynamicModuleData.team_invites?.positions?.length ? dynamicModuleData.team_invites.positions : null) ||
      (dynamicModuleData.channels_admin?.positions?.length ? dynamicModuleData.channels_admin.positions : null) ||
      data.positions ||
      []
  );
  let adminChannels = $derived(dynamicModuleData.channels_admin?.adminChannels ?? data.adminChannels ?? []);
  let adminCategories = $derived(dynamicModuleData.channels_admin?.adminCategories ?? data.adminCategories ?? []);
  let adminMembers = $derived(dynamicModuleData.channels_admin?.adminMembers ?? data.adminMembers ?? team ?? []);
  let openings = $derived(dynamicModuleData.recruitment?.openings || data.openings || []);
  let applications = $derived(dynamicModuleData.recruitment?.applications || data.applications || []);
  let applicationAnswers = $derived(dynamicModuleData.recruitment?.applicationAnswers || data.applicationAnswers || []);

  let wikiPages = $derived(dynamicModuleData.conhecimento?.wikiPages || dynamicModuleData.knowledge?.wikiPages || data.wikiPages || []);
  let glossary = $derived(dynamicModuleData.conhecimento?.glossary || dynamicModuleData.knowledge?.glossary || data.glossary || []);
  let references = $derived(dynamicModuleData.fontes?.references || dynamicModuleData.knowledge?.references || data.references || []);

  let tutorials = $derived(dynamicModuleData.conhecimento?.tutorials || dynamicModuleData.academy?.tutorials || data.tutorials || []);
  let knowledgeAttachments = $derived(dynamicModuleData.conhecimento?.attachments || dynamicModuleData.academy?.attachments || data.attachments || []);
  let activity = $derived(dynamicModuleData.activity?.activity || data.activity || []);
  let staffNotes = $derived(dynamicModuleData.staff_notes?.staffNotes || data.staffNotes || []);
  let integrations = $derived(dynamicModuleData.settings?.integrations || data.integrations || []);
  let transferRequests = $derived(dynamicModuleData.settings?.transferRequests || data.transferRequests || []);
  let projectRequests = $derived(dynamicModuleData.obras_metadata?.projectRequests || data.projectRequests || []);
  let invites = $derived(dynamicModuleData.team_invites?.invites || data.invites || []);
  let muralPosts = $derived(dynamicModuleData.mural?.posts || data.muralPosts || []);
  let isMuralPrivileged = $derived(Boolean(dynamicModuleData.mural?.isMuralPrivileged ?? data.isMuralPrivileged));
  let productionFiles = $derived(dynamicModuleData.pipeline_files?.productionFiles ?? data.productionFiles ?? []);
  let chapterNotes = $derived(dynamicModuleData.pipeline_files?.chapterNotes ?? data.chapterNotes ?? []);
  let qcIssues = $derived(dynamicModuleData.pipeline_files?.qcIssues ?? data.qcIssues ?? []);
  let localReadNotifIds = $state<Record<string, boolean>>({});
  let allReadTimestamp = $state<number>(0);
  let localClearedNotifIds = $state<Record<string, boolean>>({});
  let clearAllBeforeTimestamp = $state<number>(0);
  let clearReadBeforeTimestamp = $state<number>(0);
  let clearUnreadBeforeTimestamp = $state<number>(0);
  let notifications = $derived.by(() => {
    const base = dynamicModuleData.inbox?.notifications ?? data.notifications ?? [];
    const list: any[] = [];
    for (const n of base) {
      if (!n) continue;
      if (localClearedNotifIds[n.id]) continue;
      const createdMs = new Date(n.created_at || 0).getTime() || 0;
      if (clearAllBeforeTimestamp > 0 && createdMs <= clearAllBeforeTimestamp) continue;
      const isReadEffective = Boolean(n.is_read || localReadNotifIds[n.id] || (allReadTimestamp > 0 && createdMs <= allReadTimestamp));
      if (isReadEffective && clearReadBeforeTimestamp > 0 && createdMs <= clearReadBeforeTimestamp) continue;
      if (!isReadEffective && clearUnreadBeforeTimestamp > 0 && createdMs <= clearUnreadBeforeTimestamp) continue;
      list.push(isReadEffective ? { ...n, is_read: true } : n);
    }
    return list;
  });
  let unreadNotificationsCountOverride = $state<number | null>(null);
  let unreadNotificationsCount = $derived(
    unreadNotificationsCountOverride ??
      dynamicModuleData.inbox?.unreadNotificationsCount ??
      dynamicModuleData.pipeline_files?.unreadNotificationsCount ??
      data.unreadNotificationsCount ??
      notifications.filter((n: any) => !n.is_read).length
  );
  let readNotificationsCount = $derived(notifications.filter((n: any) => n.is_read).length);

  function applyLocalNotificationsRead(target: string, unreadCount?: number) {
    if (target === 'ALL') {
      allReadTimestamp = Date.now();
      const nextMap: Record<string, boolean> = { ...localReadNotifIds };
      for (const n of notifications || []) {
        if (n?.id) nextMap[n.id] = true;
      }
      localReadNotifIds = nextMap;
      unreadNotificationsCountOverride = typeof unreadCount === 'number' ? unreadCount : 0;
    } else if (target) {
      localReadNotifIds = { ...localReadNotifIds, [target]: true };
      unreadNotificationsCountOverride =
        typeof unreadCount === 'number'
          ? unreadCount
          : Math.max(0, notifications.filter((n: any) => !n.is_read && n.id !== target).length);
    }
  }

  function applyLocalNotificationsCleared(
    mode: 'one' | 'read' | 'unread' | 'all',
    notificationId?: string | null,
    unreadCount?: number
  ) {
    const nowMs = Date.now();
    if (mode === 'one' && notificationId) {
      localClearedNotifIds = { ...localClearedNotifIds, [notificationId]: true };
    } else if (mode === 'read') {
      clearReadBeforeTimestamp = nowMs;
    } else if (mode === 'unread') {
      clearUnreadBeforeTimestamp = nowMs;
    } else if (mode === 'all') {
      clearAllBeforeTimestamp = nowMs;
    }
    if (typeof unreadCount === 'number') {
      unreadNotificationsCountOverride = unreadCount;
    } else if (mode === 'unread' || mode === 'all') {
      unreadNotificationsCountOverride = 0;
    } else if (mode === 'one' && notificationId) {
      unreadNotificationsCountOverride = Math.max(
        0,
        notifications.filter((n: any) => !n.is_read && n.id !== notificationId).length
      );
    }
  }

  let showQuickInbox = $state(false);
  let quickInboxBusyId = $state<string | null>(null);
  let quickInboxMarkingAll = $state(false);
  let quickInboxClearingMode = $state<string | null>(null);
  let quickInboxError = $state('');

  async function markQuickNotificationRead(notificationId?: string) {
    const scanId = data.currentScan?.id;
    if (!scanId) return;
    quickInboxError = '';
    if (notificationId) quickInboxBusyId = notificationId;
    else quickInboxMarkingAll = true;
    try {
      const payload = notificationId ? { scanId, notificationId } : { scanId, markAll: true };
      const res = await fetch('/api/scan/notifications/read', {
        method: 'POST',
        headers: { 'content-type': 'application/json' },
        body: JSON.stringify(payload)
      });
      const resData = await res.json().catch(() => ({}));
      if (!res.ok || !resData?.ok) {
        quickInboxError = resData?.error || 'Não foi possível marcar como lida.';
        return;
      }
      applyLocalNotificationsRead(notificationId || 'ALL', typeof resData.unreadCount === 'number' ? resData.unreadCount : undefined);
      try {
        if (typeof BroadcastChannel !== 'undefined') {
          const bc = new BroadcastChannel('nox_notifications');
          bc.postMessage({ type: 'SCAN_NOTIF_READ', scanId, target: notificationId || 'ALL', unreadCount: unreadNotificationsCount });
          bc.close();
        }
      } catch {
        // ignore
      }
      if (typeof window !== 'undefined') {
        window.dispatchEvent(new CustomEvent('nox:scan-notifications-updated', { detail: { scanId, unreadCount: unreadNotificationsCount } }));
      }
    } catch {
      quickInboxError = 'Falha de rede ao atualizar notificações.';
    } finally {
      quickInboxBusyId = null;
      quickInboxMarkingAll = false;
    }
  }

  async function clearQuickNotifications(mode: 'one' | 'read' | 'unread' | 'all', notificationId?: string) {
    const scanId = data.currentScan?.id;
    if (!scanId) return;
    if (mode === 'all' && typeof window !== 'undefined' && !window.confirm('Excluir todas as suas notificações desta Scan?')) {
      return;
    }
    if (mode === 'unread' && typeof window !== 'undefined' && !window.confirm('Excluir todas as notificações não lidas desta Scan?')) {
      return;
    }
    quickInboxError = '';
    quickInboxClearingMode = mode === 'one' && notificationId ? `one:${notificationId}` : mode;
    try {
      const res = await fetch('/api/scan/notifications/clear', {
        method: 'POST',
        headers: { 'content-type': 'application/json' },
        body: JSON.stringify({
          scanId,
          mode,
          ...(mode === 'one' && notificationId ? { notificationId } : {})
        })
      });
      const resData = await res.json().catch(() => ({}));
      if (!res.ok || !resData?.ok) {
        quickInboxError = resData?.error || 'Não foi possível limpar notificações.';
        return;
      }
      const nextUnread = typeof resData.unreadCount === 'number' ? resData.unreadCount : undefined;
      applyLocalNotificationsCleared(mode, notificationId || null, nextUnread);
      try {
        if (typeof BroadcastChannel !== 'undefined') {
          const bc = new BroadcastChannel('nox_notifications');
          bc.postMessage({
            type: 'SCAN_NOTIF_CLEARED',
            scanId,
            mode,
            notificationId: notificationId || null,
            unreadCount: unreadNotificationsCount
          });
          bc.close();
        }
      } catch {
        // ignore
      }
      if (typeof window !== 'undefined') {
        window.dispatchEvent(
          new CustomEvent('nox:scan-notifications-updated', {
            detail: {
              scanId,
              mode,
              notificationId: notificationId || null,
              unreadCount: unreadNotificationsCount
            }
          })
        );
      }
    } catch {
      quickInboxError = 'Falha de rede ao limpar notificações.';
    } finally {
      quickInboxClearingMode = null;
    }
  }
  let sidebarOpenQueueCount = $derived.by(() => {
    const activeGeneral = (data.tasks || []).filter(
      (t: any) => t.status !== 'DONE' && (t.assigned_to === data.userId || t.assignee_id === data.userId)
    ).length;
    const activeChapters = (data.chapterStages || []).filter((cs: any) => {
      const ch = (data.productionChapters || []).find(
        (c: any) => c.id === (cs.production_chapter_id || cs.chapter_id)
      );
      if (!ch || ['PUBLISHED', 'CANCELLED', 'ARCHIVED', 'INACTIVE'].includes(ch.status)) return false;
      return (
        cs.status === 'IN_PROGRESS' &&
        (cs.assigned_to === data.userId || cs.qc_assignee_id === data.userId)
      );
    }).length;
    return activeGeneral + activeChapters;
  });

  let previousDataRef: any = data;
  $effect(() => {
    const currentDataRef = data;
    if (currentDataRef !== previousDataRef) {
      previousDataRef = currentDataRef;
      untrack(() => {
        dynamicModuleData = {};
        if (typeof window !== 'undefined') {
          triggerModuleLoadForTab(currentWorkspaceTab);
        }
      });
    }
  });

  type DashTab =
    | 'works'
    | 'inbox'
    | 'chat'
    | 'pipeline'
    | 'tasks'
    | 'qc'
    | 'calendar'
    | 'team'
    | 'workload'
    | 'openings'
    | 'applications'
    | 'onboarding'
    | 'positions'
    | 'conhecimento'
    | 'fontes'
    | 'staff_notes'
    | 'analytics'
    | 'activity'
    | 'settings';

  function resolveKnowledgeSection(rawTab: string | null, categoriaParam?: string | null): 'ALL' | 'tutoriais' | 'wiki' | 'glossario' {
    const clean = (rawTab || '').toLowerCase().trim();
    if (clean === 'wiki') return 'wiki';
    if (clean === 'glossario') return 'glossario';
    if (clean === 'tutoriais' || clean === 'academia' || clean === 'academy') return 'tutoriais';
    const cat = (categoriaParam || '').toLowerCase().trim();
    if (cat === 'tutoriais' || cat === 'wiki' || cat === 'glossario') return cat;
    return 'ALL';
  }

  function normalizeTab(t: string | null): string {
    if (!t) return 'home';
    const clean = t.toLowerCase().trim();
    if (clean === 'tarefas' || clean === 'tasks' || clean === 'queue') return 'minha_fila';
    if (clean === 'capitulos' || clean === 'works') return 'obras';
    if (clean === 'applications') return 'candidaturas';
    if (clean === 'dashboard') return 'home';
    if (clean === 'notificacoes' || clean === 'notifications') return 'inbox';
    if (clean === 'capitulo' || clean === 'detalhes_capitulo' || clean === 'chapter') return 'capitulo';
    if (clean === 'qc_leitor' || clean === 'revisor_leitor' || clean === 'qc_reader') return 'qc_leitor';
    if (['tutoriais', 'academia', 'academy', 'wiki', 'glossario', 'conhecimento'].includes(clean)) return 'conhecimento';
    if (clean === 'referencias' || clean === 'fontes') return 'fontes';
    if (['revisor_qc', 'typeset', 'clean_redraw', 'traducao', 'raw_provider'].includes(clean)) return 'pipeline';
    return clean;
  }

  let currentWorkspaceTab = $state<string>(normalizeTab(page.url.searchParams.get('tab')));
  let knowledgeSectionHint = $state<'ALL' | 'tutoriais' | 'wiki' | 'glossario'>(
    resolveKnowledgeSection(page.url.searchParams.get('tab'), page.url.searchParams.get('categoria'))
  );
  let knowledgeItemHint = $state<string>('');
  let currentPipelineStage = $state<string>(page.url.searchParams.get('stage') || (['revisor_qc', 'typeset', 'clean_redraw', 'traducao', 'raw_provider'].includes(page.url.searchParams.get('tab') || '') ? (page.url.searchParams.get('tab') as string) : 'clean_redraw'));
  let pendingAutoOpenAppId = $state<string | null>(page.url.searchParams.get('app'));
  let sidebarMobileOpen = $state(false);

  // Global Realtime synchronization across sessions


  let lastNavigatedHref = '';

  function safePushUrl(url: URL, statePayload: Record<string, any>) {
    if (typeof window === 'undefined') return;
    const href = url.pathname + url.search;
    try {
      pushState(href, statePayload);
    } catch {
      window.history.pushState(statePayload, '', href);
    }
    lastNavigatedHref = window.location.href;
  }

  $effect(() => {
    const currentHref = page.url.href;
    if (currentHref === lastNavigatedHref) return;
    if (typeof window !== 'undefined' && currentHref !== window.location.href && window.location.search.includes('tab=')) {
      lastNavigatedHref = currentHref;
      return;
    }
    lastNavigatedHref = currentHref;

    const rawTab = page.url.searchParams.get('tab');
    const tabParam = normalizeTab(rawTab);
    const appParam = page.url.searchParams.get('app');
    const stageParam = page.url.searchParams.get('stage') || (['revisor_qc', 'typeset', 'clean_redraw', 'traducao', 'raw_provider'].includes(rawTab || '') ? rawTab : null);
    const chParam =
      page.url.searchParams.get('id') ||
      page.url.searchParams.get('chapter_id') ||
      page.url.searchParams.get('chapterId');
    untrack(() => {
      if (appParam) {
        pendingAutoOpenAppId = appParam;
      }
      if (rawTab && tabParam !== currentWorkspaceTab) {
        currentWorkspaceTab = tabParam;
        knowledgeSectionHint = resolveKnowledgeSection(rawTab, page.url.searchParams.get('categoria'));
        triggerModuleLoadForTab(tabParam);
      } else if (!rawTab && typeof window !== 'undefined' && !window.location.search.includes('tab=') && currentWorkspaceTab !== 'home') {
        currentWorkspaceTab = 'home';
      }
      if (stageParam && stageParam !== currentPipelineStage) {
        currentPipelineStage = stageParam;
      }
      if (tabParam === 'capitulo' && chParam) {
        const all = [...(data.productionChapters || []), ...(chapters || [])];
        const found = all.find((c: any) => c.id === chParam || c.chapters?.id === chParam || c.target_chapter_id === chParam);
        activeWorkspaceChapter = found ? (found.chapters || found) : { id: chParam, chapter_number: 1, chapter_title: 'Capítulo' };
      } else if (tabParam !== 'capitulo' && !chParam && activeWorkspaceChapter) {
        activeWorkspaceChapter = null;
      }
      if (tabParam === 'qc_leitor' && chParam) {
        const all = [...(data.productionChapters || []), ...(chapters || [])];
        const found = all.find((c: any) => c.id === chParam || c.chapters?.id === chParam || c.target_chapter_id === chParam);
        activeQcReaderChapter = found ? (found.chapters || found) : { id: chParam, chapter_number: 1, chapter_title: 'Capítulo' };
      } else if (tabParam !== 'qc_leitor' && !chParam && activeQcReaderChapter) {
        activeQcReaderChapter = null;
      }
    });
  });

  $effect(() => {
    if (typeof document === 'undefined') return;
    const isMobileChat = currentWorkspaceTab === 'chat' && !activeWorkspaceChapter && !activeQcReaderChapter;
    document.body.classList.toggle('nox-mobile-chat-open', isMobileChat);
    return () => {
      document.body.classList.remove('nox-mobile-chat-open');
    };
  });

  onMount(() => {
    let bc: BroadcastChannel | null = null;
    try {
      if (typeof BroadcastChannel !== 'undefined') {
        bc = new BroadcastChannel('nox_notifications');
        bc.onmessage = (ev: MessageEvent) => {
          const msg = ev?.data;
          if (msg?.type === 'SCAN_NOTIF_READ' && (!msg.scanId || msg.scanId === data.currentScan?.id)) {
            applyLocalNotificationsRead(String(msg.target || 'ALL'), typeof msg.unreadCount === 'number' ? msg.unreadCount : undefined);
          } else if (msg?.type === 'SCAN_NOTIF_CLEARED' && (!msg.scanId || msg.scanId === data.currentScan?.id)) {
            applyLocalNotificationsCleared(
              msg.mode || 'all',
              msg.notificationId || null,
              typeof msg.unreadCount === 'number' ? msg.unreadCount : undefined
            );
          }
        };
      }
    } catch {
      // ignore
    }

    const onPopState = () => {
      if (typeof window === 'undefined') return;
      const url = new URL(window.location.href);
      const rawTab = url.searchParams.get('tab');
      const tab = normalizeTab(rawTab);
      const stage = url.searchParams.get('stage') || 'clean_redraw';
      const chParam =
        url.searchParams.get('id') ||
        url.searchParams.get('chapter_id') ||
        url.searchParams.get('chapterId');
      currentWorkspaceTab = tab;
      knowledgeSectionHint = resolveKnowledgeSection(rawTab, url.searchParams.get('categoria'));
      currentPipelineStage = stage;
      if (tab === 'capitulo' && chParam) {
        const all = [...(data.productionChapters || []), ...(chapters || [])];
        const found = all.find((c: any) => c.id === chParam || c.chapters?.id === chParam || c.target_chapter_id === chParam);
        activeWorkspaceChapter = found ? (found.chapters || found) : { id: chParam, chapter_number: 1, chapter_title: 'Capítulo' };
      } else {
        activeWorkspaceChapter = null;
      }
      if (tab === 'qc_leitor' && chParam) {
        const all = [...(data.productionChapters || []), ...(chapters || [])];
        const found = all.find((c: any) => c.id === chParam || c.chapters?.id === chParam || c.target_chapter_id === chParam);
        activeQcReaderChapter = found ? (found.chapters || found) : { id: chParam, chapter_number: 1, chapter_title: 'Capítulo' };
      } else {
        activeQcReaderChapter = null;
      }
      lastNavigatedHref = window.location.href;
      const appParam = url.searchParams.get('app');
      if (appParam) pendingAutoOpenAppId = appParam;
      triggerModuleLoadForTab(tab);
    };
    const onScanNotifsUpdated = (ev: Event) => {
      const detail = (ev as CustomEvent)?.detail;
      if (!detail || (detail.scanId && detail.scanId !== data.currentScan?.id)) return;
      if (detail.mode) {
        applyLocalNotificationsCleared(
          detail.mode,
          detail.notificationId || null,
          typeof detail.unreadCount === 'number' ? detail.unreadCount : undefined
        );
      } else if (typeof detail.unreadCount === 'number') {
        unreadNotificationsCountOverride = detail.unreadCount;
      }
      if (!detail.mode && dynamicModuleData.inbox) {
        ensureModuleLoaded('inbox', true);
      }
    };

    window.addEventListener('popstate', onPopState);
    window.addEventListener('nox:scan-notifications-updated', onScanNotifsUpdated);
    if (
      ['candidaturas', 'recrutamento', 'positions', 'inbox', 'conhecimento', 'fontes'].includes(currentWorkspaceTab) ||
      pendingAutoOpenAppId
    ) {
      triggerModuleLoadForTab(currentWorkspaceTab);
    }

    // Passive touch listeners directly bound to window for 100% Android Chrome/Firefox compatibility
    if (typeof window !== 'undefined') {
      window.addEventListener('touchstart', handleWindowTouchStart, { passive: true });
      window.addEventListener('touchmove', handleWindowTouchMove, { passive: true });
      window.addEventListener('touchend', handleWindowTouchEnd, { passive: true });
      window.addEventListener('touchcancel', handleWindowTouchCancel, { passive: true });
    }

    return () => {
      bc?.close();
      window.removeEventListener('popstate', onPopState);
      window.removeEventListener('nox:scan-notifications-updated', onScanNotifsUpdated);
      if (typeof window !== 'undefined') {
        window.removeEventListener('touchstart', handleWindowTouchStart);
        window.removeEventListener('touchmove', handleWindowTouchMove);
        window.removeEventListener('touchend', handleWindowTouchEnd);
        window.removeEventListener('touchcancel', handleWindowTouchCancel);
      }
    };
  });

  function handleSelectTab(tab: string, stageOrOpts?: string | { stage?: string; appId?: string }) {
    const stage = typeof stageOrOpts === 'string' ? stageOrOpts : stageOrOpts?.stage;
    const appId = typeof stageOrOpts === 'object' ? stageOrOpts?.appId : undefined;
    const rawClean = (tab || '').toLowerCase().trim();
    tab = normalizeTab(tab);
    if (tab === 'conhecimento') {
      knowledgeSectionHint = resolveKnowledgeSection(rawClean);
      knowledgeItemHint = '';
    }
    currentWorkspaceTab = tab;
    activeWorkspaceChapter = null;
    activeQcReaderChapter = null;
    if (stage) {
      currentPipelineStage = stage;
    }
    if (appId) {
      pendingAutoOpenAppId = appId;
    }
    if (typeof window !== 'undefined') {
      const url = new URL(window.location.href);
      url.searchParams.set('tab', tab);
      if (tab === 'pipeline') {
        url.searchParams.set('stage', currentPipelineStage);
      } else {
        url.searchParams.delete('stage');
      }
      if (appId) {
        url.searchParams.set('app', appId);
      } else if (tab !== 'candidaturas') {
        url.searchParams.delete('app');
      }
      url.searchParams.delete('id');
      url.searchParams.delete('from_stage');
      url.searchParams.delete('chapter_id');
      safePushUrl(url, { tab, stage: tab === 'pipeline' ? currentPipelineStage : undefined });
      triggerModuleLoadForTab(tab);
    }
  }

  let activeDashTab = $state<DashTab>('works');
  let showCommandPalette = $state(false);
  let activeWorkspaceChapter = $state<any>(null);
  let activeQcReaderChapter = $state<any>(null);
  let activeQcReaderFromStage = $state<string>(page.url.searchParams.get('from_stage') || 'revisor_qc');

  function handleOpenChapter(ch: any) {
    if (!ch) return;
    if (typeof ch === 'string') {
      const all = [...(data.productionChapters || []), ...(chapters || [])];
      const found = all.find((c: any) => c.id === ch || c.chapters?.id === ch || c.target_chapter_id === ch);
      activeWorkspaceChapter = found ? (found.chapters || found) : { id: ch, chapter_number: 1, chapter_title: 'Capítulo' };
    } else {
      activeWorkspaceChapter = ch.chapters || ch;
    }
    const targetId = activeWorkspaceChapter?.id || activeWorkspaceChapter?.target_chapter_id || (typeof ch === 'string' ? ch : ch?.id);
    if (typeof window !== 'undefined' && targetId) {
      const url = new URL(window.location.href);
      url.searchParams.set('tab', 'capitulo');
      url.searchParams.set('id', String(targetId));
      if (currentPipelineStage) {
        url.searchParams.set('from_stage', currentPipelineStage);
      }
      safePushUrl(url, { tab: 'capitulo', id: targetId });
      currentWorkspaceTab = 'capitulo';
      triggerModuleLoadForTab('capitulo');
    }
  }

  function handleBackFromChapter() {
    const resolvedFromStage =
      activeWorkspaceChapter?.current_stage_slug ||
      currentPipelineStage ||
      'raw';
    activeWorkspaceChapter = null;
    if (typeof window !== 'undefined') {
      const url = new URL(window.location.href);
      const fromStage = url.searchParams.get('from_stage') || resolvedFromStage;
      url.searchParams.set('tab', 'pipeline');
      url.searchParams.set('stage', fromStage);
      url.searchParams.delete('id');
      url.searchParams.delete('from_stage');
      url.searchParams.delete('chapter_id');
      safePushUrl(url, { tab: 'pipeline', stage: fromStage });
      currentWorkspaceTab = 'pipeline';
      currentPipelineStage = fromStage;
    }
  }

  function handleOpenQcReader(ch: any, fromStage = 'revisor_qc') {
    if (!ch) return;
    activeQcReaderFromStage = fromStage;
    if (typeof ch === 'string') {
      const all = [...(data.productionChapters || []), ...(chapters || [])];
      const found = all.find((c: any) => c.id === ch || c.chapters?.id === ch || c.target_chapter_id === ch);
      activeQcReaderChapter = found ? (found.chapters || found) : { id: ch, chapter_number: 1, chapter_title: 'Capítulo' };
    } else {
      activeQcReaderChapter = ch.chapters || ch;
    }
    const targetId = activeQcReaderChapter?.id || activeQcReaderChapter?.target_chapter_id || (typeof ch === 'string' ? ch : ch?.id);
    if (typeof window !== 'undefined' && targetId) {
      const url = new URL(window.location.href);
      url.searchParams.set('tab', 'qc_leitor');
      url.searchParams.set('id', String(targetId));
      url.searchParams.set('from_stage', fromStage);
      safePushUrl(url, { tab: 'qc_leitor', id: targetId });
      currentWorkspaceTab = 'qc_leitor';
    }
  }

  function handleBackFromQcReader() {
    activeQcReaderChapter = null;
    const stageToReturn = activeQcReaderFromStage || (typeof window !== 'undefined' ? new URL(window.location.href).searchParams.get('from_stage') : null) || currentPipelineStage || 'revisor_qc';
    if (typeof window !== 'undefined') {
      const url = new URL(window.location.href);
      url.searchParams.set('tab', 'pipeline');
      url.searchParams.set('stage', stageToReturn);
      url.searchParams.delete('id');
      url.searchParams.delete('from_stage');
      url.searchParams.delete('chapter_id');
      safePushUrl(url, { tab: 'pipeline', stage: stageToReturn });
      currentWorkspaceTab = 'pipeline';
      currentPipelineStage = stageToReturn;
    }
  }

  let newStaffNoteBody = $state('');
  let newStaffNotePinned = $state(false);
  let isPostingStaffNote = $state(false);

  // Application filter (default PENDING so closed apps stay in history tabs without cluttering queue)
  let appFilter = $state<'PENDING' | 'UNDER_REVIEW' | 'APPROVED' | 'REJECTED' | 'ALL'>('PENDING');
  let filteredApplications = $derived(
    appFilter === 'ALL'
      ? applications
      : applications.filter((a: any) => a.status === appFilter)
  );
  let pendingOnlyAppsCount = $derived(
    applications.filter((a: any) => a.status === 'PENDING').length
  );
  let underReviewAppsCount = $derived(
    applications.filter((a: any) => a.status === 'UNDER_REVIEW').length
  );
  let approvedAppsCount = $derived(
    applications.filter((a: any) => a.status === 'APPROVED').length
  );
  let rejectedAppsCount = $derived(
    applications.filter((a: any) => a.status === 'REJECTED').length
  );
  let pendingAppsCount = $derived(
    dynamicModuleData.recruitment || (data.applications && data.applications.length > 0)
      ? applications.filter((a: any) => ['PENDING', 'UNDER_REVIEW'].includes(a.status)).length
      : (data.pendingAppsCount ?? 0)
  );

  let showSuccess = $state(false);

  // Non-member request form state
  let reqScanName = $state('');
  let reqScanSlug = $state('');
  let reqSlugCustomized = $state(false);
  let reqSubmitting = $state(false);

  function handleReqNameChange(val: string) {
    reqScanName = val;
    if (!reqSlugCustomized) {
      reqScanSlug = slugify(val);
    }
  }

  // Active member modals state
  let showInviteModal = $state(false);
  let inviteRole = $state('TRADUTOR');
  let inviteHours = $state(24);
  let inviteExtraPositionIds = $state<string[]>([]);
  let inviteError = $state('');
  let inviteSubmitting = $state(false);
  let copiedCode = $state<string | null>(null);

  let inviteRoleOptions = $derived(getInviteRoleOptionsForCaller(data.userRole));

  function openInviteModal() {
    inviteRole = 'TRADUTOR';
    inviteHours = 24;
    inviteExtraPositionIds = [];
    inviteError = '';
    showInviteModal = true;
    if (!positions || positions.length === 0) {
      ensureModuleLoaded('team_invites');
    }
  }

  function toggleInviteExtraPosition(posId: string) {
    if (inviteExtraPositionIds.includes(posId)) {
      inviteExtraPositionIds = inviteExtraPositionIds.filter((id) => id !== posId);
    } else {
      inviteExtraPositionIds = [...inviteExtraPositionIds, posId];
    }
  }

  let createdInvite = $derived(
    form && typeof form === 'object' && 'createdInvite' in form && form.createdInvite
      ? (form.createdInvite as {
          code: string;
          expires_at: string;
          role: string;
          id: string;
          positions?: Array<{ id: string; name: string }>;
        })
      : null
  );

  let showProjectModal = $state(false);
  let selectedWorkId = $state('');
  let selectedWork = $state<any | null>(null);
  let projectSearchQuery = $state('');
  let projectSearchResults = $state<any[]>([]);
  let projectIsSearching = $state(false);
  let projectSearchError = $state<string | null>(null);
  let projectHasSearched = $state(false);
  let projectMessage = $state('');
  let projectSubmitting = $state(false);
  const failedCoverIds = new SvelteSet<string>();
  let projectSearchAbortController: AbortController | null = null;
  let projectSearchDebounceTimer: ReturnType<typeof setTimeout> | null = null;
  let projectSearchRequestId = 0;

  function markCoverFailed(id: string) {
    failedCoverIds.add(id);
  }

  function handleProjectSearchInput(value: string) {
    projectSearchQuery = value;
    if (projectSearchDebounceTimer) clearTimeout(projectSearchDebounceTimer);

    if (projectSearchAbortController) {
      projectSearchAbortController.abort();
      projectSearchAbortController = null;
    }

    const trimmed = value.trim();
    if (trimmed.length < 1) {
      projectSearchRequestId++;
      projectSearchResults = [];
      projectIsSearching = false;
      projectSearchError = null;
      projectHasSearched = false;
      return;
    }

    projectIsSearching = true;
    projectSearchError = null;

    const currentReqId = ++projectSearchRequestId;

    projectSearchDebounceTimer = setTimeout(async () => {
      const controller = new AbortController();
      projectSearchAbortController = controller;

      try {
        const scanId = data.currentScan?.id || '';
        const res = await fetch(
          `/api/scan/works/search?scan_id=${encodeURIComponent(scanId)}&q=${encodeURIComponent(trimmed)}&limit=10`,
          { signal: controller.signal }
        );

        if (currentReqId !== projectSearchRequestId) return;

        if (!res.ok) {
          const errData = await res.json().catch(() => ({}));
          throw new Error(errData.error || 'Erro ao buscar obras.');
        }

        const resData = await res.json();
        if (currentReqId !== projectSearchRequestId) return;

        projectSearchResults = resData.results || [];
        projectHasSearched = true;
      } catch (err: any) {
        if (err.name === 'AbortError' || currentReqId !== projectSearchRequestId) return;
        projectSearchError = err.message || 'Erro de conexão na busca.';
      } finally {
        if (currentReqId === projectSearchRequestId) {
          projectIsSearching = false;
        }
      }
    }, 280);
  }

  function selectProjectWork(w: any) {
    if (w.link_status !== 'AVAILABLE') return;
    selectedWork = w;
    selectedWorkId = w.id;
  }

  function clearSelectedProjectWork() {
    selectedWork = null;
    selectedWorkId = '';
  }

  function closeProjectModal() {
    showProjectModal = false;
    selectedWork = null;
    selectedWorkId = '';
    projectSearchQuery = '';
    projectSearchResults = [];
    projectIsSearching = false;
    projectSearchError = null;
    projectHasSearched = false;
    projectMessage = '';
    failedCoverIds.clear();
    if (projectSearchAbortController) {
      projectSearchAbortController.abort();
      projectSearchAbortController = null;
    }
  }

  let transferTarget = $state<any>(null);
  let transferSubmitting = $state(false);

  let removeTarget = $state<any>(null);
  let removeSubmitting = $state(false);

  // Opening modal state
  let showOpeningModal = $state(false);
  let editingOpening = $state<any>(null);
  let openingSubmitting = $state(false);
  let openingPosId = $state('');
  let openingTitle = $state('');
  let openingDesc = $state('');
  let openingReqs = $state('');
  let openingExpLevel = $state('QUALQUER');
  let openingAvail = $state('');
  let openingSlots = $state<number | null>(null);
  let openingStatus = $state('OPEN');

  function openCreateOpeningModal() {
    editingOpening = null;
    openingPosId = positions[0]?.id || '';
    openingTitle = '';
    openingDesc = '';
    openingReqs = '';
    openingExpLevel = 'QUALQUER';
    openingAvail = '';
    openingSlots = null;
    openingStatus = 'OPEN';
    showOpeningModal = true;
  }

  function openEditOpeningModal(op: any) {
    editingOpening = op;
    openingPosId = op.position_id;
    openingTitle = op.title || '';
    openingDesc = op.description || '';
    openingReqs = op.requirements || '';
    openingExpLevel = op.experience_level || 'QUALQUER';
    openingAvail = op.availability || '';
    openingSlots = op.slots || null;
    openingStatus = op.status || 'OPEN';
    showOpeningModal = true;
  }

  // Position modal state
  let showPositionModal = $state(false);
  let editingPosition = $state<any>(null);
  let positionSubmitting = $state(false);
  let posName = $state('');
  let posDesc = $state('');
  let posDisplayOrder = $state(0);

  function openCreatePositionModal() {
    editingPosition = null;
    posName = '';
    posDesc = '';
    posDisplayOrder = positions.length + 1;
    showPositionModal = true;
  }

  function openEditPositionModal(pos: any) {
    editingPosition = pos;
    posName = pos.name;
    posDesc = pos.description || '';
    posDisplayOrder = pos.display_order || 0;
    showPositionModal = true;
  }

  // Application Review modal state
  let reviewingApp = $state<any>(null);
  let reviewSubmitting = $state(false);
  let reviewAction = $state<'APPROVE' | 'REJECT' | 'UNDER_REVIEW'>('APPROVE');
  let reviewNotes = $state('');
  let reviewAddToTeam = $state(true);
  let reviewInitialRole = $state('MEMBER');
  let reviewError = $state('');

  function mapStatusToReviewAction(status: string | undefined): 'APPROVE' | 'REJECT' | 'UNDER_REVIEW' {
    switch (status) {
      case 'UNDER_REVIEW':
        return 'UNDER_REVIEW';
      case 'REJECTED':
        return 'REJECT';
      case 'APPROVED':
      case 'PENDING':
      default:
        return 'APPROVE';
    }
  }

  function openReviewModal(app: any) {
    reviewingApp = app;
    reviewAction = mapStatusToReviewAction(app?.status);
    reviewNotes = app.internal_notes || '';
    reviewAddToTeam = true;
    reviewInitialRole = 'MEMBER';
    reviewError = '';
  }

  $effect(() => {
    const targetAppId = pendingAutoOpenAppId;
    if (!targetAppId || currentWorkspaceTab !== 'candidaturas') return;
    const found = applications.find((a: any) => a.id === targetAppId);
    if (found) {
      untrack(() => {
        if (['PENDING', 'UNDER_REVIEW', 'APPROVED', 'REJECTED'].includes(found.status)) {
          appFilter = found.status;
        }
        openReviewModal(found);
        pendingAutoOpenAppId = null;
      });
    }
  });

  function getPositionIcon(name: string): string {
    const n = normalizePositionName(name);
    if (n === 'raw_provider') return '📦';
    if (n === 'tradutor') return '🌐';
    if (n === 'clean_redraw') return '🎨';
    if (n === 'typer') return '✒️';
    if (n === 'revisor_qc') return '🔎';
    return '📝';
  }

  // Unified Member Management Modal State
  let editingMember = $state<any>(null);
  let editingRole = $state<string>('MEMBER');
  let editingPositionIds = $state<string[]>([]);
  let manageMemberSubmitting = $state(false);
  let manageMemberError = $state<string | null>(null);
  let manageMemberWarning = $state<string | null>(null);

  function openManageMemberModal(member: any) {
    editingMember = member;
    editingRole = member.role === 'ADMIN' ? 'ADMIN' : (member.role === 'OWNER' ? 'OWNER' : 'MEMBER');
    editingPositionIds = (member.positions || []).map((p: any) => p.position_id).filter(Boolean);
    manageMemberError = null;
    manageMemberWarning = null;
  }

  function togglePosition(posId: string) {
    if (editingPositionIds.includes(posId)) {
      editingPositionIds = editingPositionIds.filter(id => id !== posId);
    } else {
      editingPositionIds = [...editingPositionIds, posId];
    }
  }

  // Settings preposition state
  let settingsPreposition = $state(data.currentScan?.display_preposition || 'de');
  $effect(() => {
    if (data.currentScan?.display_preposition) {
      settingsPreposition = data.currentScan.display_preposition;
    }
  });

  function copyInviteLink(code: string) {
    const origin = typeof window !== 'undefined' ? window.location.origin : 'https://noxscans.com';
    navigator.clipboard.writeText(`${origin}/convite/${code}`);
    copiedCode = code;
    setTimeout(() => {
      if (copiedCode === code) copiedCode = null;
    }, 3000);
  }

  $effect(() => {
    if (form?.success) {
      showSuccess = true;
      const t = setTimeout(() => {
        showSuccess = false;
      }, 4000);
      return () => clearTimeout(t);
    }
  });

  function dismissBackdrop(event: MouseEvent, dismiss: () => void) {
    if (event.target === event.currentTarget) dismiss();
  }

  function dismissOnEscape(event: KeyboardEvent, dismiss: () => void) {
    if (event.key === 'Escape') dismiss();
  }

  // Mobile Sidebar Swipe Gesture Implementation (Rodada 21 V7.2 - Refined Single Engine)
  let touchStartX = 0;
  let touchStartY = 0;
  let touchDeltaX = 0;
  let touchDeltaY = 0;
  let swipeStartTime = 0;
  let isTrackingSwipe: 'OPEN' | 'CLOSE' | null = null;

  function handleWindowTouchStart(e: TouchEvent) {
    if (typeof window === 'undefined' || window.innerWidth > 1024) return;
    if (e.touches.length !== 1) {
      isTrackingSwipe = null;
      return;
    }

    const target = e.target;
    const element = target instanceof Element ? target : (target instanceof Node ? target.parentElement : null);
    // Ignore touches starting inside topbar, text inputs, selects, textareas, explicit no-swipe areas, or open modals
    if (
      element?.closest(
        '.workspace-mobile-topbar, input, select, textarea, [data-no-swipe], .modal-dialog, .modal-sheet-drawer'
      )
    ) {
      isTrackingSwipe = null;
      return;
    }

    const touch = e.touches[0];
    const x = touch.clientX;
    const y = touch.clientY;

    if (!sidebarMobileOpen) {
      // COMFORTABLE ACTIVATION ZONE:
      // Start anywhere in the comfortable left/middle region (x between 10px and min(75% width, 300px)).
      // Leaves 0-10px for extreme edge guards if desired, but allows natural thumb placement.
      const maxStartX = Math.min(window.innerWidth * 0.75, 300);
      if (x >= 10 && x <= maxStartX) {
        touchStartX = x;
        touchStartY = y;
        touchDeltaX = 0;
        touchDeltaY = 0;
        swipeStartTime = performance.now();
        isTrackingSwipe = 'OPEN';
      } else {
        isTrackingSwipe = null;
      }
    } else {
      // Sidebar is already open: allow swipe-left anywhere on the open sidebar or its backdrop to close
      touchStartX = x;
      touchStartY = y;
      touchDeltaX = 0;
      touchDeltaY = 0;
      swipeStartTime = performance.now();
      isTrackingSwipe = 'CLOSE';
    }
  }

  function handleWindowTouchMove(e: TouchEvent) {
    if (!isTrackingSwipe || e.touches.length !== 1) return;

    const touch = e.touches[0];
    touchDeltaX = touch.clientX - touchStartX;
    touchDeltaY = touch.clientY - touchStartY;

    const absX = Math.abs(touchDeltaX);
    const absY = Math.abs(touchDeltaY);

    // VERTICAL SCROLL LOCK: Natural thumb arcs on mobile screens have initial vertical wobble.
    // Only cancel tracking if vertical motion clearly dominates after initial movement (> 16px).
    if (absY > absX * 1.4 && absY > 16) {
      isTrackingSwipe = null;
      return;
    }

    // Direction validation: if dragging in wrong direction, abort
    if (isTrackingSwipe === 'OPEN' && touchDeltaX < -15) {
      isTrackingSwipe = null;
      return;
    }
    if (isTrackingSwipe === 'CLOSE' && touchDeltaX > 15) {
      isTrackingSwipe = null;
      return;
    }

    // LIVE TRIGGER: As soon as swipe exceeds threshold during the drag, activate immediately!
    // This provides instantaneous visual response without waiting for finger lift (touchend),
    // and completely prevents Chrome Android from aborting via touchcancel.
    if (isTrackingSwipe === 'OPEN' && touchDeltaX >= 40 && absX > absY * 1.05) {
      sidebarMobileOpen = true;
      isTrackingSwipe = null;
      return;
    }

    if (isTrackingSwipe === 'CLOSE' && touchDeltaX <= -35 && absX > absY * 1.05) {
      sidebarMobileOpen = false;
      isTrackingSwipe = null;
      return;
    }
  }

  function handleWindowTouchEnd(e: TouchEvent) {
    if (!isTrackingSwipe) return;

    if (touchDeltaX === 0 && e.changedTouches && e.changedTouches.length > 0) {
      touchDeltaX = e.changedTouches[0].clientX - touchStartX;
      touchDeltaY = e.changedTouches[0].clientY - touchStartY;
    }

    const absX = Math.abs(touchDeltaX);
    const absY = Math.abs(touchDeltaY);
    const duration = Math.max(performance.now() - swipeStartTime, 1);
    const velocityX = absX / duration;

    if (isTrackingSwipe === 'OPEN') {
      // Open criteria on release:
      // 1. Dragged right >= 35px with horizontal dominance
      // 2. OR flick with deltaX >= 22px and velocity > 0.25 px/ms
      if ((touchDeltaX >= 35 && absX > absY) || (touchDeltaX >= 22 && velocityX > 0.25 && absX > absY)) {
        sidebarMobileOpen = true;
      }
    } else if (isTrackingSwipe === 'CLOSE') {
      // Close criteria on release:
      // 1. Dragged left <= -30px with horizontal dominance
      // 2. OR flick with deltaX <= -18px and velocity > 0.25 px/ms
      if ((touchDeltaX <= -30 && absX > absY) || (touchDeltaX <= -18 && velocityX > 0.25 && absX > absY)) {
        sidebarMobileOpen = false;
      }
    }

    isTrackingSwipe = null;
  }

  function handleWindowTouchCancel() {
    // If opening threshold was already reached or close before cancel, honor it
    if (isTrackingSwipe === 'OPEN' && touchDeltaX >= 28) {
      sidebarMobileOpen = true;
    }
    isTrackingSwipe = null;
  }
</script>

<svelte:head>
  <title>{data.currentScan ? `Painel — ${data.currentScan.name} | Project Nox` : 'Painel de Scan Parceira | Project Nox'}</title>
</svelte:head>

{#if !data.authenticated || !data.isMember}
  <div class="scan-workspace-root scan-dashboard-page">
    <div class="dashboard-container">
      {#if data.incomingTransfer}
        <div class="transfer-alert-card">
          <div class="transfer-alert-left">
            <div class="transfer-icon-ring">
              <Crown size={24} />
            </div>
            <div class="transfer-alert-text">
              <h3>Proposta de Liderança Recebida</h3>
              <p>
                <strong>{data.incomingTransfer.from_user?.display_name || data.incomingTransfer.from_user?.username || 'O líder atual'}</strong>
                propôs transferir a liderança da scan <strong>{data.incomingTransfer.scans?.name}</strong> para você.
              </p>
            </div>
          </div>
          <div class="transfer-alert-actions">
            <form method="POST" action="?/respondOwnershipTransfer" use:enhance>
              <input type="hidden" name="request_id" value={data.incomingTransfer.id} />
              <input type="hidden" name="accept" value="true" />
              <button type="submit" class="btn-transfer-accept">
                <Check size={16} />
                <span>Aceitar Liderança</span>
              </button>
            </form>
            <form method="POST" action="?/respondOwnershipTransfer" use:enhance>
              <input type="hidden" name="request_id" value={data.incomingTransfer.id} />
              <input type="hidden" name="accept" value="false" />
              <button type="submit" class="btn-transfer-reject">
                <X size={16} />
                <span>Recusar</span>
              </button>
            </form>
          </div>
        </div>
      {/if}

      {#if !data.authenticated}
        <!-- Unauthenticated State -->
        <section class="onboarding-hero">
          <div class="hero-icon-ring">
            <ShieldCheck size={48} />
          </div>
          <h1 class="onboarding-title">Painel de Scan Parceira</h1>
          <p class="onboarding-sub">
            Faça login ou crie sua conta no Project Nox para acessar seu painel editorial e gerenciar suas obras.
          </p>
          <div class="onboarding-actions">
            <a href="/entrar" class="btn-primary">Entrar na Conta</a>
            <a href="/cadastrar" class="btn-secondary">Criar Conta</a>
          </div>
        </section>
      {:else if data.infraError}
        <!-- State 3: Infrastructure / Database temporary error (NEVER false diagnosis of no scan) -->
        <section class="infra-error-state">
          <div class="infra-error-icon-ring">
            <AlertTriangle size={42} class="text-amber-400" />
          </div>
          <h1 class="infra-error-title">Instabilidade Temporária de Conexão</h1>
          <p class="infra-error-sub">
            {data.errorMessage || 'Não foi possível carregar os dados da sua scan devido a uma instabilidade momentânea no banco de dados. Sua participação na scan e permissões continuam ativas e seguras.'}
          </p>
          <div class="infra-error-actions">
            <button type="button" class="btn-primary btn-retry-infra" onclick={() => window.location.reload()}>
              <RefreshCw size={16} />
              <span>Tentar novamente</span>
            </button>
          </div>
        </section>
      {:else}
        <!-- State 1: Genuine Not a Scan Member State -->
        <section class="partnership-portal">
        <header class="portal-header">
          <div class="badge-partnership">
            <Sparkles size={15} />
            <span>Programa de Parcerias</span>
          </div>
          <h1 class="portal-title">Torne-se uma Scan Parceira no Project Nox</h1>
          <p class="portal-sub">
            Traga sua equipe para uma plataforma focada na melhor experiência de leitura, com respeito integral aos
            tradutores e visibilidade para a sua comunidade.
          </p>
        </header>

        {#if data.partnerRequests && data.partnerRequests.length > 0}
          <div class="my-partner-requests-card">
            <div class="requests-card-header">
              <Clock size={18} />
              <h2>Suas Solicitações de Parceria ({data.partnerRequests.length})</h2>
            </div>
            <div class="requests-track-list">
              {#each data.partnerRequests as req (req.id)}
                <div class="track-item status-{req.status.toLowerCase()}">
                  <div class="track-header">
                    <div class="track-scan-info">
                      <strong class="track-scan-name">{req.scan_name}</strong>
                      <span class="track-scan-slug font-mono">/{req.scan_slug}</span>
                    </div>
                    <div class="track-status-cell">
                      <span class="status-pill status-{req.status.toLowerCase()}">
                        {req.status === 'PENDING' ? 'Em Análise' : req.status === 'APPROVED' ? 'Aprovada' : req.status === 'CANCELLED' ? 'Cancelada' : 'Recusada'}
                      </span>
                      {#if req.status === 'PENDING'}
                        <form method="POST" action="?/cancelPartnerRequest" use:enhance>
                          <input type="hidden" name="request_id" value={req.id} />
                          <button type="submit" class="btn-cancel-req">Cancelar Solicitação</button>
                        </form>
                      {/if}
                    </div>
                  </div>

                  {#if req.description}
                    <p class="track-desc">{req.description}</p>
                  {/if}

                  {#if req.status === 'REJECTED' && req.rejection_reason}
                    <div class="track-rejection-msg">
                      <AlertTriangle size={14} />
                      <span>Motivo da recusa: {req.rejection_reason}</span>
                    </div>
                  {:else if req.status === 'APPROVED'}
                    <div class="track-approved-msg">
                      <CheckCircle2 size={14} />
                      <span>Parceria aprovada! Você foi nomeado líder. Recarregue a página para acessar seu painel.</span>
                    </div>
                  {:else if req.status === 'CANCELLED'}
                    <div class="track-cancelled-msg">
                      <X size={14} />
                      <span>Solicitação cancelada por você.</span>
                    </div>
                  {:else}
                    <div class="track-pending-msg">
                      <Clock size={14} />
                      <span>Sua solicitação está sendo revisada por nossa equipe editorial.</span>
                    </div>
                  {/if}
                  <span class="track-date">Enviado em {new Date(req.created_at).toLocaleDateString('pt-BR')}</span>
                </div>
              {/each}
            </div>
          </div>
        {/if}

        <div class="perks-grid">
          <div class="perk-card">
            <div class="perk-icon">
              <ShieldCheck size={22} />
            </div>
            <h3>Atribuição Oficial Garantida</h3>
            <p>Seu nome e logotipo aparecem no topo de cada capítulo e na página da obra com selo de verificação.</p>
          </div>

          <div class="perk-card">
            <div class="perk-icon">
              <MessageSquare size={22} />
            </div>
            <h3>Tráfego Direto para seu Discord</h3>
            <p>Botões de atalho integrados levam os leitores diretamente para o servidor ou site da sua scan.</p>
          </div>

          <div class="perk-card">
            <div class="perk-icon">
              <Eye size={22} />
            </div>
            <h3>Métricas Reais de Audiência</h3>
            <p>Acompanhe em tempo real leituras totais, obras mais lidas e retenção de público com proteção anti-bots.</p>
          </div>

          <div class="perk-card">
            <div class="perk-icon">
              <Settings size={22} />
            </div>
            <h3>Painel Dedicado e Equipe</h3>
            <p>Gerencie membros da sua scan (Dono, Gerentes e Equipe) e personalize a bio e redes do seu grupo.</p>
          </div>
        </div>

        <!-- In-Platform Partnership Request Form -->
        <div class="partner-form-card">
          <div class="partner-form-header">
            <Sparkles size={20} class="accent-icon" />
            <div>
              <h2>Solicitar Parceria Direta</h2>
              <p>Envie os dados do seu grupo para cadastro e validação pela equipe Project Nox.</p>
            </div>
          </div>

          {#if showSuccess && form?.partnerRequested}
            <div class="success-banner">
              <CheckCircle2 size={16} />
              <span>Solicitação enviada com sucesso! Nossa equipe analisará sua solicitação em breve.</span>
            </div>
          {/if}

          {#if form?.message}
            <div class="error-banner">
              <AlertCircle size={16} />
              <span>{form.message}</span>
            </div>
          {/if}

          <form
            method="POST"
            action="?/requestPartner"
            use:enhance={() => {
              reqSubmitting = true;
              return async ({ update }) => {
                reqSubmitting = false;
                await update();
              };
            }}
            class="partner-request-form"
          >
            <div class="form-row">
              <div class="form-field flex-1">
                <label for="req-name">Nome da Scan *</label>
                <input
                  id="req-name"
                  name="scan_name"
                  type="text"
                  required
                  placeholder="Ex: Hanami Scans, Moonlight Traduções"
                  value={reqScanName}
                  oninput={(e) => handleReqNameChange((e.currentTarget as HTMLInputElement).value)}
                />
              </div>

              <div class="form-field flex-1">
                <label for="req-slug">Slug da Scan (URL única) *</label>
                <input
                  id="req-slug"
                  name="scan_slug"
                  type="text"
                  required
                  class="font-mono"
                  placeholder="ex: hanami-scans"
                  value={reqScanSlug}
                  oninput={(e) => {
                    reqSlugCustomized = true;
                    reqScanSlug = (e.currentTarget as HTMLInputElement).value;
                  }}
                />
              </div>
            </div>

            <div class="form-field">
              <label for="req-desc">Descrição / Apresentação do Grupo</label>
              <textarea
                id="req-desc"
                name="description"
                rows={3}
                placeholder="Conte um pouco sobre sua scan, gêneros favoritos, histórico de projetos..."
              ></textarea>
            </div>

            <div class="form-row">
              <div class="form-field flex-1">
                <label for="req-discord">Link do Discord *</label>
                <input
                  id="req-discord"
                  name="discord"
                  type="url"
                  required
                  placeholder="https://discord.gg/seugrupo"
                />
              </div>

              <div class="form-field flex-1">
                <label for="req-fluxer">Comunidade Fluxer (opcional)</label>
                <input
                  id="req-fluxer"
                  name="fluxer"
                  type="text"
                  placeholder="Nome ou link no Fluxer"
                />
              </div>

              <div class="form-field flex-1">
                <label for="req-website">Website Oficial (opcional)</label>
                <input
                  id="req-website"
                  name="website"
                  type="url"
                  placeholder="https://suascan.com"
                />
              </div>
            </div>

            <div class="form-field">
              <label for="req-samples">Amostras de Tradução / Obras Lançadas</label>
              <textarea
                id="req-samples"
                name="sample_links"
                rows={2}
                placeholder="Links de leitores online, Mangadex, ou drive com amostras do trabalho da scan..."
              ></textarea>
            </div>

            <div class="form-actions-bar">
              <button type="submit" class="btn-submit-request" disabled={reqSubmitting}>
                {#if reqSubmitting}
                  <span>Enviando solicitação...</span>
                {:else}
                  <Send size={16} />
                  <span>Enviar Solicitação de Parceria</span>
                {/if}
              </button>
            </div>
          </form>
        </div>

        <div class="cta-box">
          <h2>Dúvidas antes de solicitar?</h2>
          <p>Entre no nosso Discord oficial e converse diretamente com a moderação na aba <strong>#parcerias-scan</strong>.</p>
          <a href="https://discord.gg/projectnox" target="_blank" rel="noopener noreferrer" class="btn-discord-cta">
            <MessageSquare size={18} />
            <span>Falar no Discord Oficial</span>
          </a>
        </div>
      </section>
      {/if}
    </div>
  </div>
{:else}
  <!-- Active Member Modern Workspace Shell -->
  <div class="scan-workspace-root workspace-app-shell">
        <ScanSidebar
          currentScan={data.currentScan}
          myScans={data.myScans}
          userRole={data.userRole}
          activeTab={currentWorkspaceTab}
          activeStage={currentPipelineStage}
          chapterStages={data.chapterStages}
          chapters={data.productionChapters}
          userPositions={data.userPositions || []}
          seenStages={data.seenStages || []}
          currentUserId={data.userId}
          onSelectTab={handleSelectTab}
          unreadNotifications={unreadNotificationsCount}
          unreadMessages={0}
          pendingAppsCount={pendingAppsCount}
          openTasksCount={sidebarOpenQueueCount}
          mobileOpen={sidebarMobileOpen}
          onCloseMobile={() => (sidebarMobileOpen = false)}
          onOpenCommandPalette={() => (showCommandPalette = true)}
        />

        <div class="workspace-main-area" class:is-mobile-chat-mode={currentWorkspaceTab === 'chat' && !activeWorkspaceChapter && !activeQcReaderChapter}>
          <div class="desktop-workspace-utility-bar">
            <a href="/" class="desktop-utility-site-link" title="Sair da área da Scan e voltar ao site principal">
              <ArrowLeft size={14} />
              <span>Voltar ao site</span>
            </a>
            <div class="desktop-utility-right">
              <button
                type="button"
                class="desktop-utility-bell-btn"
                onclick={() => { showQuickInbox = !showQuickInbox; ensureModuleLoaded('inbox'); }}
                title="Notificações rápidas (sem sair da página atual)"
                aria-expanded={showQuickInbox}
              >
                <Bell size={14} />
                <span>Notificações</span>
                {#if unreadNotificationsCount > 0}
                  <span class="utility-bell-badge">{unreadNotificationsCount}</span>
                {/if}
              </button>
              <a
                href="/scans/{data.currentScan?.slug || ''}"
                target="_blank"
                rel="noopener noreferrer"
                class="desktop-utility-public-link"
              >
                <span>Página pública</span>
                <ExternalLink size={13} />
              </a>
            </div>
          </div>

          <header class="workspace-mobile-topbar">
            <button
              type="button"
              class="btn-hamburger"
              aria-label="Abrir menu de navegação"
              onclick={() => (sidebarMobileOpen = true)}
            >
              <Menu size={18} />
            </button>
            <a
              href="/"
              class="btn-mobile-site-exit"
              aria-label="Voltar ao site principal"
              title="Voltar ao site principal"
            >
              <ArrowLeft size={15} />
              <span>Site</span>
            </a>
            <div class="mobile-scan-brand">
              <span class="mobile-context-prefix">Área da Scan</span>
              <span class="mobile-context-sep">·</span>
              <span class="mobile-scan-title">{data.currentScan?.name}</span>
            </div>
            <button
              type="button"
              class="btn-quick-inbox-mobile"
              aria-label="Abrir notificações rápidas"
              onclick={() => { showQuickInbox = !showQuickInbox; ensureModuleLoaded('inbox'); }}
            >
              <Bell size={16} />
              {#if unreadNotificationsCount > 0}
                <span class="mobile-bell-badge">{unreadNotificationsCount}</span>
              {/if}
            </button>
            <button
              type="button"
              class="btn-search-mobile"
              aria-label="Busca rápida"
              onclick={() => (showCommandPalette = true)}
            >
              <Search size={16} />
            </button>
          </header>

          {#if showQuickInbox}
            <div class="quick-inbox-overlay-backdrop" role="presentation" onclick={(e) => { if (e.target === e.currentTarget) showQuickInbox = false; }}>
              <div class="quick-inbox-drawer" role="dialog" aria-modal="true" aria-label="Notificações rápidas da Scan">
                <header class="quick-inbox-header">
                  <div class="quick-inbox-title-wrap">
                    <Bell size={16} />
                    <strong>Notificações da Scan ({unreadNotificationsCount} não lidas)</strong>
                  </div>
                  <div class="quick-inbox-head-actions">
                    {#if unreadNotificationsCount > 0}
                      <button
                        type="button"
                        class="btn-quick-mark-all"
                        disabled={quickInboxMarkingAll || Boolean(quickInboxClearingMode)}
                        onclick={() => markQuickNotificationRead()}
                      >
                        <CheckCheck size={13} />
                        <span>{quickInboxMarkingAll ? 'Marcando...' : 'Marcar todas'}</span>
                      </button>
                    {/if}
                    <button type="button" class="btn-quick-close" aria-label="Fechar notificações rápidas" onclick={() => (showQuickInbox = false)}>
                      <X size={16} />
                    </button>
                  </div>
                </header>
                {#if (notifications || []).length > 0}
                  <div class="quick-inbox-bulk-bar">
                    {#if readNotificationsCount > 0}
                      <button
                        type="button"
                        class="btn-quick-clear"
                        disabled={Boolean(quickInboxClearingMode)}
                        onclick={() => clearQuickNotifications('read')}
                      >
                        <Trash2 size={12} />
                        <span>{quickInboxClearingMode === 'read' ? 'Limpando...' : 'Limpar lidas'}</span>
                      </button>
                    {/if}
                    {#if unreadNotificationsCount > 0}
                      <button
                        type="button"
                        class="btn-quick-clear"
                        disabled={Boolean(quickInboxClearingMode)}
                        onclick={() => clearQuickNotifications('unread')}
                      >
                        <Trash2 size={12} />
                        <span>{quickInboxClearingMode === 'unread' ? 'Limpando...' : 'Limpar não lidas'}</span>
                      </button>
                    {/if}
                    <button
                      type="button"
                      class="btn-quick-clear danger"
                      disabled={Boolean(quickInboxClearingMode)}
                      onclick={() => clearQuickNotifications('all')}
                    >
                      <Trash2 size={12} />
                      <span>{quickInboxClearingMode === 'all' ? 'Limpando...' : 'Limpar todas'}</span>
                    </button>
                  </div>
                {/if}
                {#if quickInboxError}
                  <div class="quick-inbox-error" role="alert">{quickInboxError}</div>
                {/if}
                <div class="quick-inbox-list">
                  {#if (notifications || []).length === 0}
                    <p class="quick-inbox-empty">Nenhuma notificação recente nesta Scan.</p>
                  {:else}
                    {#each (notifications || []).slice(0, 15) as qn (qn.id)}
                      <div class="quick-notif-row" class:is-unread={!qn.is_read}>
                        <div class="quick-notif-body">
                          <div class="quick-notif-top">
                            <span class="quick-notif-title">{qn.title}</span>
                            <span class="quick-notif-state">{qn.is_read ? 'Lida' : 'Não lida'}</span>
                          </div>
                          <p class="quick-notif-desc">{qn.body}</p>
                        </div>
                        <div class="quick-notif-actions">
                          {#if !qn.is_read}
                            <button
                              type="button"
                              class="btn-quick-mark-one"
                              disabled={quickInboxBusyId === qn.id || quickInboxMarkingAll || Boolean(quickInboxClearingMode)}
                              onclick={() => markQuickNotificationRead(qn.id)}
                            >
                              <Check size={12} />
                              <span>{quickInboxBusyId === qn.id ? 'Salvando...' : 'Marcar como lida'}</span>
                            </button>
                          {/if}
                          {#if qn.deep_link}
                            <a href={qn.deep_link} class="btn-quick-open-link" onclick={() => (showQuickInbox = false)}>
                              <span>Abrir</span>
                              <ExternalLink size={12} />
                            </a>
                          {/if}
                          <button
                            type="button"
                            class="btn-quick-delete-one"
                            title="Excluir notificação"
                            aria-label="Excluir notificação"
                            disabled={quickInboxClearingMode === `one:${qn.id}` || quickInboxBusyId === qn.id}
                            onclick={() => clearQuickNotifications('one', qn.id)}
                          >
                            <Trash2 size={12} />
                            <span>{quickInboxClearingMode === `one:${qn.id}` ? 'Excluindo...' : 'Excluir'}</span>
                          </button>
                        </div>
                      </div>
                    {/each}
                  {/if}
                </div>
              </div>
            </div>
          {/if}

          {#if data.currentScan?.emergency_mode}
            <div class="emergency-banner-alert">
              <AlertTriangle size={20} class="text-rose-500" />
              <div class="banner-text">
                <strong>MODO DE EMERGÊNCIA ATIVO NA SCAN</strong>
                <p>{data.currentScan?.emergency_reason || 'Operações e envios congelados temporariamente pela administração.'}</p>
              </div>
            </div>
          {:else if data.currentScan?.pause_uploads}
            <div class="pause-banner-alert">
              <PauseCircle size={18} class="text-amber-500" />
              <span>Uploads de capítulos estão temporariamente pausados pela administração da scan.</span>
            </div>
          {/if}

          <div class="workspace-view-content">
            {#if currentWorkspaceTab === 'qc_leitor' || activeQcReaderChapter}
              {@const urlChId = page.url.searchParams.get('id') || page.url.searchParams.get('chapter_id') || page.url.searchParams.get('chapterId') || ''}
              {@const activeCh = activeQcReaderChapter || (data.productionChapters || []).find((c: any) => c.id === urlChId || c.target_chapter_id === urlChId) || (chapters || []).find((c: any) => c.id === urlChId) || null}
              {@const activeChId = activeCh?.id || activeCh?.target_chapter_id || activeCh?.chapters?.id || urlChId}
              <QcReaderView
                chapterId={activeChId}
                chapter={activeCh}
                scan={data.currentScan}
                qcIssues={qcIssues}
                chapterStages={data.chapterStages || []}
                currentUserId={data.userId}
                userRole={data.userRole}
                fromStage={activeQcReaderFromStage || page.url.searchParams.get('from_stage') || 'revisor_qc'}
                onBack={handleBackFromQcReader}
                onRefreshIssues={() => ensureModuleLoaded('pipeline_files', true)}
              />
            {:else if activeWorkspaceChapter || currentWorkspaceTab === 'capitulo'}
              {@const urlChId = page.url.searchParams.get('id') || page.url.searchParams.get('chapter_id') || page.url.searchParams.get('chapterId') || ''}
              {@const activeCh = activeWorkspaceChapter || (data.productionChapters || []).find((c: any) => c.id === urlChId || c.target_chapter_id === urlChId) || (chapters || []).find((c: any) => c.id === urlChId) || null}
              {@const activeChId = activeCh?.id || activeCh?.target_chapter_id || activeCh?.chapters?.id || urlChId}
              <ChapterDetailsView
                chapterId={activeChId}
                chapter={activeCh}
                scan={data.currentScan}
                chapters={[...(activeCh ? [activeCh] : []), ...(data.productionChapters || []), ...(chapters || [])].filter(Boolean)}
                stages={data.stages || []}
                chapterStages={data.chapterStages || []}
                productionFiles={productionFiles}
                chapterTimeline={data.chapterTimeline || []}
                chapterNotes={chapterNotes}
                team={team}
                currentUserId={data.userId}
                userRole={data.userRole}
                userPositions={data.userPositions || []}
                scanId={data.currentScan.id}
                qcIssues={qcIssues.filter((q: any) => q.chapter_id === activeChId || (activeCh && (q.chapter_id === activeCh.id || q.chapter_id === activeCh.target_chapter_id)))}
                fromStage={page.url.searchParams.get('from_stage') || activeCh?.current_stage_slug || currentPipelineStage || 'raw'}
                onBackToPipeline={handleBackFromChapter}
              />
            {:else if currentWorkspaceTab === 'home'}
              <ScanHome
                userProfile={{
                  id: data.userId,
                  display_name: currentMember?.display_name || currentMember?.username || 'Membro',
                  avatar_id: currentMember?.avatar_id,
                  role: data.userRole
                }}
                userRole={data.userRole}
                userPositions={data.userPositions || []}
                tasks={data.tasks || []}
                stages={data.stages || []}
                chapters={data.productionChapters || chapters || []}
                chapterStages={data.chapterStages || []}
                works={works}
                muralPosts={muralPosts}
                notifications={notifications}
                qcIssues={qcIssues}
                onNavigateTab={handleSelectTab}
                onOpenChapter={handleOpenChapter}
              />
            {:else if currentWorkspaceTab === 'mural'}
              <MuralTab
                scanId={data.currentScan.id}
                userProfile={{ id: data.userId }}
                userRole={data.userRole}
                isMuralPrivileged={isMuralPrivileged}
                muralPosts={muralPosts}
                positions={positions}
                team={team}
              />
            {:else if currentWorkspaceTab === 'minha_fila'}
              <TasksTab
                tasks={data.tasks || []}
                stages={data.stages || []}
                chapterStages={data.chapterStages || []}
                productionChapters={data.productionChapters || chapters || []}
                productionFiles={productionFiles}
                chapterTimeline={data.chapterTimeline || []}
                team={team}
                positions={positions}
                userPositions={data.userPositions || []}
                works={works}
                currentUserId={data.userId}
                currentScanId={data.currentScan?.id || ''}
                userRole={data.userRole}
                isOwnerOrAdmin={['OWNER', 'ADMIN', 'MANAGER'].includes(data.userRole)}
                onOpenChapter={handleOpenChapter}
                onOpenQcReader={handleOpenQcReader}
                initialView="MINE"
              />
            {:else if currentWorkspaceTab === 'pipeline'}
              <PipelineStageView
                currentStageSlug={currentPipelineStage}
                stages={data.stages || []}
                chapterStages={data.chapterStages || []}
                chapters={data.productionChapters || []}
                catalogChapters={data.chapters || []}
                works={works}
                workReferences={references}
                productionFiles={productionFiles}
                tasks={data.tasks || []}
                qcIssues={qcIssues}
                chapterTimeline={data.chapterTimeline || []}
                currentUserId={data.userId}
                userRole={data.userRole}
                userPositions={data.userPositions || []}
                seenStages={data.seenStages || []}
                isOwnerOrAdmin={['OWNER', 'ADMIN', 'MANAGER'].includes(data.userRole)}
                scanId={data.currentScan?.id || ''}
                scanName={data.currentScan?.name || 'Project Nox'}
                isProductionSite={data.isProductionSite ?? false}
                onSelectStage={(slug: string) => handleSelectTab('pipeline', slug)}
                onOpenChapter={handleOpenChapter}
                onOpenQcReader={handleOpenQcReader}
              />
            {:else if currentWorkspaceTab === 'pipeline_config'}
              <PipelineConfigTab
                stages={data.stages || []}
                scanId={data.currentScan.id}
                pipelineTemplates={data.pipelineTemplates || []}
                userRole={data.userRole}
              />
            {:else if currentWorkspaceTab === 'capitulos' || currentWorkspaceTab === 'works' || currentWorkspaceTab === 'obras'}
              <ObrasDaScanView
                works={works}
                chapters={chapters}
                productionChapters={data.productionChapters || []}
                projectRequests={projectRequests}
                catalogWorks={data.catalogWorks || []}
                userRole={data.userRole}
                scanId={data.currentScan?.id || ''}
                scanName={data.currentScan?.name || 'Project Nox'}
                isProductionSite={data.isProductionSite ?? false}
                onSelectStage={(slug: string) => handleSelectTab('pipeline', slug)}
                onRequestWork={() => (showProjectModal = true)}
              />

      <!-- TAB PANE: EQUIPE & CARGOS -->
      {:else if currentWorkspaceTab === 'membros' || activeDashTab === 'team'}
        <section class="card-section">
          <div class="section-top space-between">
            <div class="section-title-wrap">
              <Users size={18} />
              <h2>Membros da Equipe ({team.length})</h2>
            </div>
            {#if ['OWNER', 'ADMIN'].includes(data.userRole)}
              <button type="button" class="btn-sm-action" onclick={openInviteModal}>
                <Plus size={14} />
                <span>Gerar Convite</span>
              </button>
            {/if}
          </div>

          {#if createdInvite}
            <div class="created-invite-banner">
              <div class="invite-banner-header">
                <CheckCircle2 size={16} />
                <span>
                  Convite gerado com sucesso!
                  <strong>({formatInviteGrantedSummary(createdInvite.role, createdInvite.positions || [])})</strong>
                </span>
              </div>
              <div class="invite-copy-group">
                <input
                  type="text"
                  readonly
                  value={typeof window !== 'undefined' ? `${window.location.origin}/convite/${createdInvite.code}` : `/convite/${createdInvite.code}`}
                  class="invite-copy-input font-mono"
                />
                <button
                  type="button"
                  class="btn-copy-action"
                  onclick={() => copyInviteLink(createdInvite.code)}
                >
                  {#if copiedCode === createdInvite.code}
                    <Check size={14} />
                    <span>Copiado</span>
                  {:else}
                    <Copy size={14} />
                    <span>Copiar Link</span>
                  {/if}
                </button>
              </div>
              <span class="invite-hint-txt">Link de uso único válido até {createdInvite.expires_at ? new Date(createdInvite.expires_at).toLocaleString('pt-BR') : 'expirar'}.</span>
            </div>
          {/if}

          {#if invites && invites.length > 0}
            <div class="active-invites-block">
              <span class="sub-section-title">Convites Ativos ({invites.length})</span>
              <div class="invites-list">
                {#each invites as inv (inv.id)}
                  <div class="active-invite-item">
                    <div class="invite-info-left">
                      <span class="invite-role-tag">{formatInviteGrantedSummary(inv.role, inv.positions || [])}</span>
                      <span class="invite-exp-tag">
                        <Clock size={11} />
                        <span>Expira {relativeTime(inv.expires_at)}</span>
                      </span>
                    </div>
                    <div class="invite-actions-right">
                      <button
                        type="button"
                        class="btn-icon-sq"
                        title="Copiar Link"
                        onclick={() => copyInviteLink(inv.code)}
                      >
                        {#if copiedCode === inv.code}
                          <Check size={13} class="text-green" />
                        {:else}
                          <Copy size={13} />
                        {/if}
                      </button>
                      <form method="POST" action="?/revokeInvite" use:enhance>
                        <input type="hidden" name="scan_id" value={data.currentScan?.id} />
                        <input type="hidden" name="invite_id" value={inv.id} />
                        <button type="submit" class="btn-revoke-sq" title="Revogar Convite">
                          <X size={13} />
                        </button>
                      </form>
                    </div>
                  </div>
                {/each}
              </div>
            </div>
          {/if}

          {#if transferRequests && transferRequests.some((t: any) => t.status === 'PENDING')}
            <div class="pending-transfers-block">
              <span class="sub-section-title"><Crown size={14} class="inline mr-1" /> Transferência Pendente</span>
              {#each transferRequests.filter((t: any) => t.status === 'PENDING') as tr (tr.id)}
                <div class="pending-transfer-item">
                  <div class="transfer-to-info">
                    <span class="transfer-to-name">Proposta para <strong>{tr.to_user?.display_name || tr.to_user?.username}</strong></span>
                    <span class="transfer-to-sub">Aguardando aceite do membro</span>
                  </div>
                  {#if data.userRole === 'OWNER'}
                    <form method="POST" action="?/cancelOwnershipTransfer" use:enhance>
                      <input type="hidden" name="request_id" value={tr.id} />
                      <button type="submit" class="btn-cancel-req">Cancelar Proposta</button>
                    </form>
                  {/if}
                </div>
              {/each}
            </div>
          {/if}

          <div class="team-detailed-grid">
            {#each team as member (member.id)}
              <div class="member-card">
                <div class="member-card-header">
                  <UserAvatar
                    avatarId={member.avatar_id}
                    crop={member.avatar_crop}
                    displayName={member.display_name || member.username}
                    size={46}
                  />
                  <div class="member-card-info">
                    <div class="member-name-row">
                      <strong class="member-display">{member.display_name || member.username}</strong>
                      {#if member.role === 'OWNER'}
                        <span class="role-pill is-owner" title="Dono e Líder da Scan">
                          <Crown size={12} class="mr-1 inline text-amber" />
                          Dono
                        </span>
                      {:else if member.role === 'ADMIN'}
                        <span class="role-pill is-manager" title="Gerente da Scan">
                          <Shield size={12} class="mr-1 inline text-blue" />
                          Gerente
                        </span>
                      {:else}
                        <span class="role-pill is-staff" title="Membro da Staff">
                          <User size={12} class="mr-1 inline text-slate" />
                          Staff
                        </span>
                      {/if}
                    </div>
                    <span class="member-user">@{member.username}</span>
                  </div>
                </div>

                <!-- Editorial Positions Assigned -->
                <div class="member-card-positions">
                  <div class="member-pos-label-row">
                    <span class="pos-row-label">Cargos Editoriais:</span>
                  </div>
                  <div class="member-positions-tags">
                    {#if member.positions && member.positions.length > 0}
                      {#each member.positions as pos (pos.position_id)}
                        <span class="pos-badge" class:primary={pos.is_primary}>
                          <span class="pos-emoji">{getPositionIcon(pos.name)}</span>
                          {#if pos.is_primary}★ {/if}{formatInvitePositionDisplayName(pos.name)}
                        </span>
                      {/each}
                    {:else}
                      <span class="pos-none-text">Nenhum cargo editorial atribuído</span>
                    {/if}
                  </div>
                </div>

                <!-- Member Visibility Controls -->
                <div class="member-card-visibility">
                  <div class="vis-status-row">
                    <span class="vis-label">Visibilidade no Perfil:</span>
                    {#if member.hidden_by_admin}
                      <span class="badge-vis-status hidden-admin" title="Ocultado pela administração global">
                        Oculto por Admin Global
                      </span>
                    {:else if !member.is_public}
                      <span class="badge-vis-status private" title="Oculto pela equipe">
                        Oculto na Equipe
                      </span>
                    {:else}
                      <span class="badge-vis-status public" title="Visível publicamente no perfil e equipe">
                        Público
                      </span>
                    {/if}
                  </div>

                  {#if canManageMembers(data.userRole) || member.id === data.userId}
                    <form method="POST" action="?/updateMemberVisibility" use:enhance class="vis-toggle-form">
                      <input type="hidden" name="scan_id" value={data.currentScan?.id} />
                      <input type="hidden" name="user_id" value={member.id} />
                      <input type="hidden" name="is_public" value={member.is_public ? 'false' : 'true'} />
                      <button
                        type="submit"
                        class="btn-vis-toggle"
                        title={member.is_public ? 'Tornar oculto' : 'Tornar público'}
                      >
                        {member.is_public ? 'Ocultar da Equipe' : 'Exibir na Equipe'}
                      </button>
                    </form>
                  {/if}
                </div>

                <!-- Member Actions -->
                {#if canManageMembers(data.userRole)}
                  <div class="member-card-actions">
                    <button
                      type="button"
                      class="btn-action-manage-member"
                      onclick={() => openManageMemberModal(member)}
                      title="Gerenciar função administrativa e cargos editoriais"
                    >
                      <Sliders size={13} />
                      <span>Gerenciar</span>
                    </button>

                    {#if data.userRole === 'OWNER' && member.id !== data.userId}
                      <button
                        type="button"
                        class="btn-icon-member crown"
                        title="Transferir Liderança da Scan"
                        onclick={() => (transferTarget = member)}
                      >
                        <Crown size={14} />
                      </button>
                    {/if}

                    {#if canRemoveMember(data.userRole, member.role)}
                      <button
                        type="button"
                        class="btn-icon-member remove"
                        title="Remover da Scan"
                        onclick={() => (removeTarget = member)}
                      >
                        <UserMinus size={14} />
                      </button>
                    {/if}
                  </div>
                {/if}
              </div>
            {/each}
          </div>
        </section>

      <!-- TAB PANE: VAGAS & RECRUTAMENTO -->
      {:else if currentWorkspaceTab === 'recrutamento' || activeDashTab === 'openings'}
        <section class="card-section">
          <div class="section-top space-between">
            <div class="section-title-wrap">
              <Briefcase size={18} />
              <h2>Vagas de Recrutamento ({openings.length})</h2>
            </div>
            {#if ['OWNER', 'ADMIN'].includes(data.userRole)}
              <button type="button" class="btn-sm-action primary" onclick={openCreateOpeningModal}>
                <Plus size={14} />
                <span>Nova Vaga</span>
              </button>
            {/if}
          </div>

          {#if openings.length > 0}
            <div class="openings-dash-grid">
              {#each openings as op (op.id)}
                <div class="opening-dash-card status-{op.status.toLowerCase()}">
                  <div class="op-card-top">
                    <div class="op-badge-cluster">
                      <span class="op-pos-tag">{op.scan_positions?.name || 'Cargo'}</span>
                      <span class="status-pill status-{op.status.toLowerCase()}">
                        {op.status === 'OPEN' ? 'Aberta' : op.status === 'PAUSED' ? 'Pausada' : 'Fechada'}
                      </span>
                    </div>
                    <div class="op-card-metrics">
                      <span class="op-candidatos-count" title="Total de candidaturas">
                        <Users size={12} /> {op.applications_count || 0}
                      </span>
                      {#if op.pending_count > 0}
                        <span class="op-pending-alert-pill" title="Candidaturas pendentes">
                          {op.pending_count} pendente{op.pending_count === 1 ? '' : 's'}
                        </span>
                      {/if}
                    </div>
                  </div>

                  <h3 class="op-card-title">{op.title}</h3>

                  {#if op.description}
                    <p class="op-card-desc">{op.description}</p>
                  {/if}

                  <div class="op-meta-specs">
                    {#if op.language}
                      <span class="op-spec-item">🌐 {op.language}</span>
                    {/if}
                    <span class="op-spec-item">🎯 Nível: {op.experience_level}</span>
                    {#if op.slots}
                      <span class="op-spec-item">👥 {op.slots} vaga{op.slots === 1 ? '' : 's'}</span>
                    {:else}
                      <span class="op-spec-item">👥 Vagas contínuas</span>
                    {/if}
                    {#if op.availability}
                      <span class="op-spec-item">⏳ {op.availability}</span>
                    {/if}
                  </div>

                  {#if op.requirements}
                    <div class="op-requirements-box">
                      <strong>Requisitos:</strong>
                      <p>{op.requirements}</p>
                    </div>
                  {/if}

                  {#if ['OWNER', 'ADMIN', 'MANAGER'].includes(data.userRole)}
                    <div class="op-card-actions-bar">
                      <button
                        type="button"
                        class="btn-op-action"
                        onclick={() => {
                          appFilter = 'PENDING';
                          handleSelectTab('candidaturas');
                        }}
                      >
                        <FileText size={13} />
                        <span>Ver Candidaturas ({op.applications_count || 0})</span>
                      </button>

                      <button
                        type="button"
                        class="btn-op-action secondary"
                        onclick={() => openEditOpeningModal(op)}
                      >
                        <Edit2 size={13} />
                        <span>Editar</span>
                      </button>

                      <!-- Quick pause/resume form -->
                      <form
                        method="POST"
                        action="?/manageOpening"
                        use:enhance={() => {
                          return async ({ update }) => {
                            await update();
                          };
                        }}
                        class="inline-form"
                      >
                        <input type="hidden" name="scan_id" value={data.currentScan?.id} />
                        <input type="hidden" name="opening_id" value={op.id} />
                        <input type="hidden" name="position_id" value={op.position_id} />
                        <input type="hidden" name="title" value={op.title} />
                        <input type="hidden" name="description" value={op.description || ''} />
                        <input type="hidden" name="requirements" value={op.requirements || ''} />
                        <input type="hidden" name="language" value={op.language || 'pt-BR'} />
                        <input type="hidden" name="experience_level" value={op.experience_level || 'QUALQUER'} />
                        <input type="hidden" name="availability" value={op.availability || ''} />
                        <input type="hidden" name="slots" value={op.slots || ''} />
                        <input type="hidden" name="notes" value={op.notes || ''} />
                        <input type="hidden" name="status" value={op.status === 'OPEN' ? 'PAUSED' : 'OPEN'} />
                        <button type="submit" class="btn-op-action toggle">
                          {#if op.status === 'OPEN'}
                            <PauseCircle size={13} />
                            <span>Pausar</span>
                          {:else}
                            <PlayCircle size={13} />
                            <span>Reabrir</span>
                          {/if}
                        </button>
                      </form>

                      <!-- Delete opening form -->
                      <form
                        method="POST"
                        action="?/deleteOpening"
                        use:enhance={({ cancel }) => {
                          if (!confirm(`Tem certeza que deseja excluir a vaga "${op.title}"? Esta ação removerá a vaga permanentemente.`)) {
                            cancel();
                            return;
                          }
                          return async ({ update }) => {
                            await update();
                          };
                        }}
                        class="inline-form"
                      >
                        <input type="hidden" name="scan_id" value={data.currentScan?.id} />
                        <input type="hidden" name="opening_id" value={op.id} />
                        <button type="submit" class="btn-op-action danger" title="Excluir vaga">
                          <Trash2 size={13} />
                          <span>Excluir</span>
                        </button>
                      </form>
                    </div>
                  {/if}
                </div>
              {/each}
            </div>
          {:else}
            <div class="empty-tab-state">
              <Briefcase size={36} />
              <h4>Nenhuma Vaga Aberta</h4>
              <p>Sua scan ainda não publicou nenhuma vaga de recrutamento. Abra vagas para encontrar tradutores, revisores e typesetters.</p>
              {#if ['OWNER', 'ADMIN', 'MANAGER'].includes(data.userRole)}
                <button type="button" class="btn-primary mt-4" onclick={openCreateOpeningModal}>
                  <Plus size={15} />
                  <span>Criar Primeira Vaga</span>
                </button>
              {/if}
            </div>
          {/if}
        </section>

      <!-- TAB PANE: CANDIDATURAS -->
      {:else if currentWorkspaceTab === 'candidaturas' || activeDashTab === 'applications'}
        <section class="card-section">
          <div class="section-top space-between">
            <div class="section-title-wrap">
              <FileText size={18} />
              <h2>Candidaturas Recebidas ({applications.length})</h2>
            </div>
            <!-- Status Filter Tabs (Pendentes padrão) -->
            <div class="filter-pills-row">
              <button
                type="button"
                class="filter-pill"
                class:active={appFilter === 'PENDING'}
                onclick={() => (appFilter = 'PENDING')}
              >
                Pendentes ({pendingOnlyAppsCount})
              </button>
              <button
                type="button"
                class="filter-pill"
                class:active={appFilter === 'UNDER_REVIEW'}
                onclick={() => (appFilter = 'UNDER_REVIEW')}
              >
                Em Análise ({underReviewAppsCount})
              </button>
              <button
                type="button"
                class="filter-pill"
                class:active={appFilter === 'APPROVED'}
                onclick={() => (appFilter = 'APPROVED')}
              >
                Aprovadas ({approvedAppsCount})
              </button>
              <button
                type="button"
                class="filter-pill"
                class:active={appFilter === 'REJECTED'}
                onclick={() => (appFilter = 'REJECTED')}
              >
                Recusadas ({rejectedAppsCount})
              </button>
              <button
                type="button"
                class="filter-pill"
                class:active={appFilter === 'ALL'}
                onclick={() => (appFilter = 'ALL')}
              >
                Todas ({applications.length})
              </button>
            </div>
          </div>

          {#if filteredApplications.length > 0}
            <div class="applications-grid">
              {#each filteredApplications as app (app.id)}
                {@const appAnswers = (applicationAnswers || []).filter((a: any) => a.application_id === app.id)}
                <div class="app-card status-{app.status.toLowerCase()}">
                  <div class="app-card-header">
                    <div class="applicant-profile-row">
                      <UserAvatar
                        avatarId={app.members?.avatar_id}
                        crop={app.members?.avatar_crop}
                        displayName={app.members?.display_name || app.members?.username}
                        size={42}
                      />
                      <div class="applicant-names">
                        <a href="/u/{app.members?.username}" target="_blank" class="applicant-link">
                          <strong>{app.members?.display_name || app.members?.username}</strong>
                          <span class="applicant-user">@{app.members?.username}</span>
                        </a>
                        <span class="app-timestamp">{relativeTime(app.created_at)}</span>
                      </div>
                    </div>

                    <div class="app-status-badge-wrap">
                      <span class="app-pos-tag">{app.scan_positions?.name || 'Cargo'}</span>
                      <span class="status-pill status-{app.status.toLowerCase()}">
                        {app.status === 'PENDING' ? 'Pendente' : app.status === 'UNDER_REVIEW' ? 'Em Análise' : app.status === 'APPROVED' ? 'Aprovado' : 'Recusado'}
                      </span>
                    </div>
                  </div>

                  <div class="app-opening-ref">
                    <span>Vaga vinculada: <strong>{app.scan_recruitment_openings?.title || app.scan_positions?.name}</strong></span>
                  </div>

                  <div class="app-card-body">
                    {#if app.presentation}
                      <div class="app-field-item">
                        <span class="app-field-label">Apresentação:</span>
                        <p class="app-field-val">{app.presentation}</p>
                      </div>
                    {/if}

                    {#if app.experience}
                      <div class="app-field-item">
                        <span class="app-field-label">Experiência:</span>
                        <p class="app-field-val">{app.experience}</p>
                      </div>
                    {/if}

                    {#if app.availability}
                      <div class="app-field-item">
                        <span class="app-field-label">Disponibilidade:</span>
                        <p class="app-field-val">{app.availability}</p>
                      </div>
                    {/if}

                    {#if app.contact_info}
                      <div class="app-field-item">
                        <span class="app-field-label">Contato / Discord:</span>
                        <p class="app-field-val font-mono">{app.contact_info}</p>
                      </div>
                    {/if}

                    {#if app.portfolio_url}
                      <div class="app-field-item">
                        <a
                          href={app.portfolio_url}
                          target="_blank"
                          rel="noopener noreferrer"
                          class="portfolio-link-btn"
                        >
                          <ExternalLink size={13} />
                          <span>Ver Portfólio / Amostra de Trabalho ↗</span>
                        </a>
                      </div>
                    {/if}

                    {#if appAnswers.length > 0}
                      <div class="app-qa-answers-box">
                        <strong class="app-qa-title">Respostas ao Questionário da Vaga:</strong>
                        <div class="app-qa-list">
                          {#each appAnswers as ans (ans.id ?? `${ans.application_id}:${ans.question_id}`)}
                            <div class="app-qa-entry">
                              <span class="app-qa-question">{ans.question?.question || 'Pergunta'}:</span>
                              <span class="app-qa-answer">{ans.answer}</span>
                            </div>
                          {/each}
                        </div>
                      </div>
                    {/if}

                    {#if app.internal_notes}
                      <div class="app-internal-notes-box">
                        <strong>Anotação da Avaliação:</strong>
                        <p>{app.internal_notes}</p>
                      </div>
                    {/if}
                  </div>

                  {#if ['OWNER', 'ADMIN', 'MANAGER'].includes(data.userRole)}
                    <div class="app-card-footer">
                      <button
                        type="button"
                        class="btn-review-action"
                        onclick={() => openReviewModal(app)}
                      >
                        <UserCheck size={14} />
                        <span>{app.status === 'PENDING' ? 'Avaliar Candidatura' : 'Alterar Avaliação'}</span>
                      </button>
                    </div>
                  {/if}
                </div>
              {/each}
            </div>
          {:else}
            <div class="empty-tab-state" data-testid="applications-empty-state">
              <FileText size={36} />
              <h4>
                {#if appFilter === 'PENDING'}
                  Nenhuma candidatura pendente no momento
                {:else if appFilter === 'UNDER_REVIEW'}
                  Nenhuma candidatura em análise no momento
                {:else if appFilter === 'APPROVED'}
                  Nenhuma candidatura aprovada ainda
                {:else if appFilter === 'REJECTED'}
                  Nenhuma candidatura recusada ainda
                {:else}
                  Nenhuma Candidatura Encontrada
                {/if}
              </h4>
              <p>
                {#if appFilter === 'PENDING' && applications.length > 0}
                  Todas as candidaturas atuais já foram triadas. Consulte <strong>Em Análise</strong>, <strong>Aprovadas</strong> ou <strong>Recusadas</strong> para ver o histórico.
                {:else}
                  Não há nenhuma candidatura nesta categoria no momento.
                {/if}
              </p>
            </div>
          {/if}
        </section>

      <!-- TAB PANE: CARGOS DA SCAN -->
      {:else if currentWorkspaceTab === 'positions' || activeDashTab === 'positions'}
        <section class="card-section">
          <div class="section-top space-between">
            <div class="section-title-wrap">
              <Tag size={18} />
              <h2>Cargos Editoriais da Scan ({positions.length})</h2>
            </div>
            {#if ['OWNER', 'ADMIN'].includes(data.userRole)}
              <button type="button" class="btn-sm-action primary" onclick={openCreatePositionModal}>
                <Plus size={14} />
                <span>Novo Cargo</span>
              </button>
            {/if}
          </div>

          <div class="callout-info-box">
            <ShieldCheck size={20} class="text-purple flex-shrink-0" />
            <div>
              <strong>Cargos Editoriais vs Permissões do Sistema</strong>
              <p>
                Os cargos editoriais (ex: <em>RAW Provider</em>, <em>Tradutor</em>, <em>Clean/Redraw</em>, <em>Typeset</em>, <em>Revisor (QC)</em>) definem as funções públicas dos membros e são exibidos nos perfis dos usuários como "Tradutor {settingsPreposition} {data.currentScan?.name}" e nos créditos das obras. A permissão técnica de acesso (Dono, Gerente, Staff) é gerenciada separadamente na aba <strong>Equipe</strong>.
              </p>
            </div>
          </div>

          <div class="positions-grid">
            {#each positions as pos (pos.id)}
              {@const membersInPos = team.filter((m: any) => m.positions?.some((p: any) => p.position_id === pos.id || p.name === pos.name)).length}
              <div class="pos-management-card">
                <div class="pos-card-header">
                  <div class="pos-card-title-group">
                    <span class="pos-name-tag">{pos.name}</span>
                    <span class="pos-preset-pill">
                      {pos.is_preset ? 'Padrão Nox' : 'Personalizado'}
                    </span>
                  </div>
                  {#if ['OWNER', 'ADMIN'].includes(data.userRole)}
                    <button
                      type="button"
                      class="btn-icon-sq"
                      title="Editar Cargo"
                      onclick={() => openEditPositionModal(pos)}
                    >
                      <Edit2 size={13} />
                    </button>
                  {/if}
                </div>

                {#if pos.description}
                  <p class="pos-card-desc">{pos.description}</p>
                {/if}

                <div class="pos-card-footer">
                  <span class="pos-members-count">
                    <Users size={12} />
                    <span>{membersInPos} membro{membersInPos === 1 ? '' : 's'} atribuído{membersInPos === 1 ? '' : 's'}</span>
                  </span>
                </div>
              </div>
            {/each}
          </div>
        </section>

      <!-- TAB PANE: MURAL DA STAFF (INTERNAL PRIVATE NOTES) -->
      {:else if currentWorkspaceTab === 'staff_notes' || activeDashTab === 'staff_notes'}
        <section class="card-section staff-notes-section">
          <div class="section-top space-between">
            <div class="section-title-wrap">
              <MessageSquare size={18} />
              <h2>Mural da Staff ({staffNotes.length})</h2>
            </div>
            <span class="staff-isolation-pill" title="Isolamento estrito: visível apenas para membros desta scan e administradores globais">
              <ShieldCheck size={13} />
              <span>Canal Interno Privado</span>
            </span>
          </div>

          <p class="section-sub-desc">
            Área de alinhamento e notas internas exclusivas para a equipe de <strong>{data.currentScan?.name}</strong>. Compartilhe orientações de tradução, avisos de capítulos, links de RAWs e recados internos.
          </p>

          <!-- Composer Card -->
          <form
            method="POST"
            action="?/postStaffNote"
            use:enhance={() => {
              isPostingStaffNote = true;
              return async ({ update }) => {
                isPostingStaffNote = false;
                newStaffNoteBody = '';
                newStaffNotePinned = false;
                await update();
              };
            }}
            class="staff-note-composer"
          >
            <input type="hidden" name="scan_id" value={data.currentScan?.id} />
            <div class="composer-body-area">
              <textarea
                name="body"
                rows="3"
                maxlength="4000"
                bind:value={newStaffNoteBody}
                placeholder="Escreva um comunicado, aviso ou nota para a equipe..."
                required
                class="dash-form-textarea"
              ></textarea>
            </div>
            <div class="composer-controls-row">
              {#if ['OWNER', 'ADMIN'].includes(data.userRole)}
                <label class="pin-checkbox-label">
                  <input
                    type="checkbox"
                    name="is_pinned"
                    value="true"
                    bind:checked={newStaffNotePinned}
                  />
                  <span>Fixar aviso no topo do mural</span>
                </label>
              {:else}
                <span class="composer-note-hint">Visível apenas para a staff de {data.currentScan?.name}</span>
              {/if}

              <button
                type="submit"
                class="btn-primary-action"
                disabled={isPostingStaffNote || !newStaffNoteBody.trim()}
              >
                <Send size={14} />
                <span>{isPostingStaffNote ? 'Publicando...' : 'Publicar no Mural'}</span>
              </button>
            </div>
          </form>

          <!-- Notes List -->
          {#if staffNotes.length > 0}
            <div class="staff-notes-list">
              {#each staffNotes as note (note.id)}
                <div class="staff-note-card" class:is-pinned={note.is_pinned}>
                  {#if note.is_pinned}
                    <div class="staff-pinned-badge">
                      <Pin size={12} />
                      <span>Comunicado Fixado</span>
                    </div>
                  {/if}

                  <div class="staff-note-header">
                    <div class="note-author-group">
                      <UserAvatar
                        avatarId={note.author?.avatar_id}
                        crop={note.author?.avatar_crop}
                        displayName={note.author?.display_name || note.author?.username || 'Membro'}
                        frameId={note.author?.avatar_frame_id}
                        size={36}
                      />
                      <div class="note-author-info">
                        <strong class="note-author-name">
                          {note.author?.display_name || note.author?.username || 'Membro da Staff'}
                        </strong>
                        <span class="note-meta-line">
                          @{note.author?.username || 'membro'} · {relativeTime(note.created_at)}
                        </span>
                      </div>
                    </div>

                    {#if note.canDelete}
                      <form
                        method="POST"
                        action="?/deleteStaffNote"
                        use:enhance={() => {
                          if (!confirm('Excluir esta nota do mural da staff?')) return () => {};
                          return async ({ update }) => { await update(); };
                        }}
                      >
                        <input type="hidden" name="note_id" value={note.id} />
                        <button
                          type="submit"
                          class="btn-delete-note"
                          title="Excluir nota"
                        >
                          <Trash2 size={14} />
                        </button>
                      </form>
                    {/if}
                  </div>

                  <p class="staff-note-content">{note.body}</p>
                </div>
              {/each}
            </div>
          {:else}
            <div class="empty-state-card">
              <MessageSquare size={36} />
              <h3>Nenhuma nota no mural</h3>
              <p>O mural está limpo! Use o formulário acima para compartilhar avisos, prazos ou recados com os colegas de equipe.</p>
            </div>
          {/if}
        </section>

      <!-- TAB PANE: HISTÓRICO DE ATIVIDADE -->
      {:else if currentWorkspaceTab === 'activity' || activeDashTab === 'activity'}
        <section class="card-section">
          <div class="section-top">
            <Activity size={18} />
            <h2>Histórico de Atividade & Auditoria ({activity.length})</h2>
          </div>

          {#if activity.length > 0}
            <div class="activity-timeline">
              {#each activity as act (act.id)}
                <div class="timeline-entry">
                  <div class="timeline-icon-wrap action-{act.action.toLowerCase()}">
                    {#if act.action === 'OPENING_CREATED'}
                      <Briefcase size={16} />
                    {:else if act.action === 'APPLICATION_RECEIVED'}
                      <FileText size={16} />
                    {:else if act.action === 'APPLICATION_STATUS'}
                      <CheckCircle2 size={16} />
                    {:else if act.action === 'MEMBER_ADDED'}
                      <UserCheck size={16} />
                    {:else}
                      <Activity size={16} />
                    {/if}
                  </div>
                  <div class="timeline-content">
                    <div class="timeline-msg-row">
                      {#if act.action === 'OPENING_CREATED'}
                        <p class="timeline-text">
                          Nova vaga aberta: <strong>{act.details?.title || act.details?.position_name}</strong>
                        </p>
                      {:else if act.action === 'APPLICATION_RECEIVED'}
                        <p class="timeline-text">
                          Nova candidatura recebida de <strong>{act.details?.applicant_name}</strong> para <strong>{act.details?.position_name}</strong>
                        </p>
                      {:else if act.action === 'APPLICATION_STATUS'}
                        <p class="timeline-text">
                          Candidatura de <strong>{act.details?.applicant_name}</strong> foi marcada como <span class="status-inline status-{(act.details?.status || '').toLowerCase()}">{act.details?.status}</span> por <strong>{act.details?.reviewed_by}</strong>
                        </p>
                      {:else if act.action === 'MEMBER_ADDED'}
                        <p class="timeline-text">
                          <strong>{act.details?.user_name}</strong> ingressou na equipe como <strong>{act.details?.position_name}</strong> (Aprovado por {act.details?.approved_by})
                        </p>
                      {:else}
                        <p class="timeline-text">{act.action}</p>
                      {/if}
                    </div>
                    <span class="timeline-time">{relativeTime(act.created_at)}</span>
                  </div>
                </div>
              {/each}
            </div>
          {:else}
            <div class="empty-tab-state">
              <Activity size={36} />
              <h4>Nenhuma Atividade Registrada</h4>
              <p>As ações da equipe, aberturas de vagas e candidaturas serão registradas aqui em tempo real.</p>
            </div>
          {/if}
        </section>

      <!-- TAB PANE: CANAIS DE CHAT -->
      {:else if currentWorkspaceTab === 'canais_config' && ['OWNER', 'ADMIN', 'MANAGER'].includes(data.userRole)}
        <ChatChannelsConfigTab
          currentScan={data.currentScan}
          channels={adminChannels}
          categories={adminCategories}
          positions={positions}
          members={adminMembers}
          loading={!dynamicModuleData.channels_admin && (!data.adminChannels || data.adminChannels.length === 0)}
          onRefresh={() => ensureModuleLoaded('channels_admin', true)}
          onOpenChat={() => handleSelectTab('chat')}
        />

      <!-- TAB PANE: CONFIGURAÇÕES -->
      {:else if (currentWorkspaceTab === 'settings' || activeDashTab === 'settings') && ['OWNER', 'ADMIN', 'MANAGER'].includes(data.userRole)}
        <div class="settings-workspace-stack">
          <div class="settings-page-header">
            <Settings size={18} />
            <div>
              <h2>Configurações da Scan</h2>
              <p>Identidade pública, manutenção, webhooks e exportação de dados da equipe.</p>
            </div>
          </div>

          <SettingsTab
            currentScan={data.currentScan}
            integrations={integrations}
            team={data.team}
            works={data.works}
            chapters={data.chapters}
            currentUserId={data.userId}
            userRole={data.userRole}
            isOwner={data.userRole === 'OWNER'}
            isOwnerOrAdmin={['OWNER', 'ADMIN', 'MANAGER'].includes(data.userRole)}
          />
        </div>

      <!-- TAB PANE: PIPELINE -->
      {:else if activeDashTab === 'pipeline'}
        <PipelineTab
          stages={data.stages || []}
          chapterStages={data.chapterStages || []}
          chapters={data.productionChapters || []}
          works={works}
          tasks={data.tasks || []}
          qcIssues={qcIssues}
          onOpenChapter={handleOpenChapter}
        />

      <!-- TAB PANE: TAREFAS -->
      {:else if currentWorkspaceTab === 'tarefas' || activeDashTab === 'tasks'}
        <TasksTab
          tasks={data.tasks || []}
          stages={data.stages || []}
          chapterStages={data.chapterStages || []}
          productionChapters={data.productionChapters || chapters || []}
          productionFiles={productionFiles}
          chapterTimeline={data.chapterTimeline || []}
          team={team}
          positions={positions}
          userPositions={data.userPositions || []}
          works={works}
          currentUserId={data.userId}
          currentScanId={data.currentScan?.id || ''}
          userRole={data.userRole}
          isOwnerOrAdmin={['OWNER', 'ADMIN', 'MANAGER'].includes(data.userRole)}
          onOpenChapter={handleOpenChapter}
          onOpenQcReader={handleOpenQcReader}
          initialView="ALL"
        />

      <!-- TAB PANE: CALENDÁRIO -->
      {:else if currentWorkspaceTab === 'calendario' || activeDashTab === 'calendar'}
        <CalendarTab
          tasks={data.tasks || []}
          chapters={data.chapters || []}
          productionChapters={data.productionChapters || chapters || []}
          chapterStages={data.chapterStages || []}
          stages={data.stages || []}
          works={works}
          team={team}
          chapterTimeline={data.chapterTimeline || []}
          onOpenChapter={handleOpenChapter}
        />

      <!-- TAB PANE: ONBOARDING -->
      {:else if currentWorkspaceTab === 'onboarding' || activeDashTab === 'onboarding'}
        <OnboardingTab
          team={data.team}
        />

      <!-- TAB PANE: CENTRAL DE CONHECIMENTO (UNIFICADO: TUTORIAIS + WIKI + GLOSSÁRIO) -->
      {:else if currentWorkspaceTab === 'conhecimento'}
        <KnowledgeHubTab
          tutorials={tutorials}
          attachments={knowledgeAttachments}
          positions={positions}
          wikiPages={wikiPages}
          glossary={glossary}
          works={data.works}
          scanName={data.currentScan?.name || 'Scan'}
          scanId={data.currentScan?.id || ''}
          isOwnerOrAdmin={['OWNER', 'ADMIN', 'MANAGER'].includes(data.userRole)}
          canEditGlossary={['OWNER', 'ADMIN', 'MANAGER', 'MEMBER', 'UPLOADER'].includes(data.userRole)}
          initialSection={knowledgeSectionHint}
          initialItemId={knowledgeItemHint}
        />

      <!-- TAB PANE: FONTES -->
      {:else if currentWorkspaceTab === 'fontes'}
        <SourcesTab
          references={references}
          works={data.works}
          team={team}
          scanId={data.currentScan?.id}
          isOwnerOrAdmin={['OWNER', 'ADMIN', 'MANAGER'].includes(data.userRole)}
          isUploader={['OWNER', 'ADMIN', 'MANAGER', 'MEMBER', 'UPLOADER'].includes(data.userRole)}
        />

      <!-- TAB PANE: CHAT -->
      {:else if currentWorkspaceTab === 'chat' || activeDashTab === 'chat'}
        <ChatTab
          channels={data.channels || []}
          categories={adminCategories}
          messages={data.messages || []}
          team={team}
          adminMembers={adminMembers}
          positions={positions}
          channelReadStates={data.channelReadStates || []}
          currentUserId={data.userId}
          currentScanId={data.currentScan?.id}
          isOwnerOrAdmin={['OWNER', 'ADMIN', 'MANAGER'].includes(data.userRole)}
          userRole={data.userRole}
          initialChannelId={page.url.searchParams.get('channelId') || ''}
          initialMessageId={page.url.searchParams.get('messageId') || ''}
        />

      <!-- TAB PANE: INBOX -->
      {:else if currentWorkspaceTab === 'inbox' || activeDashTab === 'inbox'}
        <InboxTab
          notifications={notifications}
          tasks={data.tasks || []}
          applications={applications}
          qcIssues={qcIssues}
          currentUserId={data.userId}
          scanId={data.currentScan?.id || ''}
          isOwnerOrAdmin={['OWNER', 'ADMIN', 'MANAGER'].includes(data.userRole)}
          onSelectTab={handleSelectTab}
          onUnreadCountChange={(count: number) => {
            unreadNotificationsCountOverride = count;
          }}
          onNotificationsRead={(target: string) => {
            applyLocalNotificationsRead(target);
          }}
        />

      <!-- TAB PANE: QC -->
      {:else if currentWorkspaceTab === 'qc' || activeDashTab === 'qc'}
        <QCTab
          qcIssues={qcIssues}
          chapters={chapters}
          works={works}
          team={team}
          currentUserId={data.userId}
          isOwnerOrAdmin={['OWNER', 'ADMIN'].includes(data.userRole)}
        />

      <!-- TAB PANE: WORKLOAD -->
      {:else if currentWorkspaceTab === 'workload' || activeDashTab === 'workload'}
        <WorkloadTab
          team={team}
          tasks={data.tasks || []}
          chapterStages={data.chapterStages || []}
          productionChapters={data.productionChapters || []}
          works={works}
          memberPositions={data.memberPositions || []}
          currentUserId={data.userId}
          isOwnerOrAdmin={['OWNER', 'ADMIN'].includes(data.userRole)}
          onOpenChapter={handleOpenChapter}
        />

      <!-- TAB PANE: ANALYTICS -->
      {:else if currentWorkspaceTab === 'analytics' || activeDashTab === 'analytics'}
        <AnalyticsTab
          works={data.works}
          chapters={data.chapters}
          team={data.team}
          totalViews={data.totalViews}
          currentScan={data.currentScan}
        />
      {/if}

      <WorkspaceCommandPalette
        isOpen={showCommandPalette}
        works={works}
        chapters={chapters}
        tasks={data.tasks || []}
        tutorials={tutorials}
        wikiPages={wikiPages}
        glossary={glossary}
        references={references}
        channels={data.channels || []}
        team={team}
        onSelect={(type: string, id: string) => {
          if (type === 'OPEN_PALETTE') {
            showCommandPalette = true;
          } else if (type === 'action') {
            if (id === 'tab-inbox') handleSelectTab('inbox');
            else if (id === 'tab-chat') handleSelectTab('chat');
            else if (id === 'tab-pipeline') handleSelectTab('pipeline');
            else if (id === 'tab-tasks') handleSelectTab('tarefas');
            else if (id === 'tab-team') handleSelectTab('membros');
            else if (id === 'tab-conhecimento' || id === 'tab-academia') handleSelectTab('conhecimento');
            else if (id === 'tab-fontes') handleSelectTab('fontes');
            else if (id === 'tab-mural') handleSelectTab('mural');
            else if (id === 'tab-home') handleSelectTab('home');
            showCommandPalette = false;
          } else if (type === 'tutorial') {
            handleSelectTab('conhecimento');
            knowledgeSectionHint = 'tutoriais';
            knowledgeItemHint = id;
            showCommandPalette = false;
          } else if (type === 'wiki') {
            handleSelectTab('conhecimento');
            knowledgeSectionHint = 'wiki';
            knowledgeItemHint = id;
            showCommandPalette = false;
          } else if (type === 'glossary') {
            handleSelectTab('conhecimento');
            knowledgeSectionHint = 'glossario';
            knowledgeItemHint = '';
            showCommandPalette = false;
          } else if (type === 'reference') {
            handleSelectTab('fontes');
            showCommandPalette = false;
          } else if (type === 'chapter') {
            const ch = (data.productionChapters || []).find((c: any) => c.id === id || c.target_chapter_id === id) || chapters.find((c: any) => c.id === id);
            if (ch) activeWorkspaceChapter = ch;
            showCommandPalette = false;
          }
        }}
        onClose={() => (showCommandPalette = false)}
      />
    </div>

    <!-- Dedicated Contextual Mobile Bottom Nav -->
    <nav class="scan-mobile-bottom-bar" aria-label="Navegação rápida móvel">
      <button
        type="button"
        class="scan-nav-item"
        class:active={currentWorkspaceTab === 'home'}
        onclick={() => handleSelectTab('home')}
      >
        <div class="nav-item-icon-wrap">
          <Home size={18} />
          {#if currentWorkspaceTab === 'home'}
            <span class="active-nav-dot"></span>
          {/if}
        </div>
        <span>Início</span>
      </button>

      <button
        type="button"
        class="scan-nav-item"
        class:active={currentWorkspaceTab === 'minha_fila'}
        onclick={() => handleSelectTab('minha_fila')}
      >
        <div class="nav-item-icon-wrap">
          <CheckSquare size={18} />
          {#if sidebarOpenQueueCount > 0}
            <span class="nav-item-badge amber">
              {sidebarOpenQueueCount}
            </span>
          {/if}
          {#if currentWorkspaceTab === 'minha_fila'}
            <span class="active-nav-dot"></span>
          {/if}
        </div>
        <span>Minha Fila</span>
      </button>

      <button
        type="button"
        class="scan-nav-item"
        class:active={currentWorkspaceTab === 'pipeline'}
        onclick={() => handleSelectTab('pipeline')}
      >
        <div class="nav-item-icon-wrap">
          <Layers size={18} />
          {#if currentWorkspaceTab === 'pipeline'}
            <span class="active-nav-dot"></span>
          {/if}
        </div>
        <span>Produção</span>
      </button>

      <button
        type="button"
        class="scan-nav-item"
        class:active={currentWorkspaceTab === 'chat'}
        onclick={() => handleSelectTab('chat')}
      >
        <div class="nav-item-icon-wrap">
          <MessageSquare size={18} />
          {#if currentWorkspaceTab === 'chat'}
            <span class="active-nav-dot"></span>
          {/if}
        </div>
        <span>Chat</span>
      </button>

      <button
        type="button"
        class="scan-nav-item"
        onclick={() => (sidebarMobileOpen = true)}
      >
        <div class="nav-item-icon-wrap">
          <MoreHorizontal size={18} />
        </div>
        <span>Mais</span>
      </button>
    </nav>
  </div>
</div>
{/if}

  <!-- Modals -->
  {#if showInviteModal}
    <div class="modal-backdrop" role="dialog" aria-modal="true" tabindex="-1" onclick={(event) => dismissBackdrop(event, () => (showInviteModal = false))} onkeydown={(event) => dismissOnEscape(event, () => (showInviteModal = false))}>
      <div class="modal-card mini-modal">
        <div class="modal-header">
          <h2 class="modal-title">Gerar Convite de Equipe</h2>
          <button type="button" class="btn-close-modal" onclick={() => (showInviteModal = false)}><X size={18} /></button>
        </div>
        <form
          method="POST"
          action="?/createInvite"
          use:enhance={() => {
            inviteSubmitting = true;
            inviteError = '';
            return async ({ result, update }) => {
              inviteSubmitting = false;
              if (result.type === 'failure') {
                inviteError = String((result.data as any)?.message || 'Não foi possível gerar o convite.');
                await update();
              } else if (result.type === 'error') {
                inviteError = 'Erro ao comunicar com o servidor. Tente novamente.';
              } else {
                showInviteModal = false;
                inviteExtraPositionIds = [];
                await update();
                await ensureModuleLoaded('team_invites', true);
              }
            };
          }}
          class="modal-form"
        >
          <input type="hidden" name="scan_id" value={data.currentScan?.id} />
          {#if inviteError}
            <div class="modal-alert-error" role="alert">
              <AlertCircle size={15} />
              <span>{inviteError}</span>
            </div>
          {/if}
          <div class="form-field">
            <label for="inv-role">Cargo Concedido:</label>
            <select id="inv-role" name="role" bind:value={inviteRole} class="form-select">
              {#each inviteRoleOptions as opt (opt.code)}
                <option value={opt.code}>{opt.label}</option>
              {/each}
            </select>
          </div>
          {#if inviteRole !== 'MANAGER' && positions.length > 0}
            <div class="form-field">
              <span class="invite-extra-label">Áreas editoriais adicionais (opcional):</span>
              <div class="invite-extra-grid">
                {#each positions as pos (pos.id)}
                  {@const checked = inviteExtraPositionIds.includes(pos.id)}
                  <label class="invite-extra-chip" class:is-checked={checked}>
                    <input
                      type="checkbox"
                      name="position_ids"
                      value={pos.id}
                      checked={checked}
                      onchange={() => toggleInviteExtraPosition(pos.id)}
                    />
                    <span>{formatInvitePositionDisplayName(pos.name)}</span>
                  </label>
                {/each}
              </div>
            </div>
          {/if}
          <div class="form-field">
            <label for="inv-hours">Validade do Link:</label>
            <select id="inv-hours" name="hours" bind:value={inviteHours} class="form-select">
              <option value={24}>24 Horas (1 dia)</option>
              <option value={48}>48 Horas (2 dias)</option>
              <option value={168}>7 Dias</option>
              <option value={720}>30 Dias</option>
            </select>
          </div>
          <div class="modal-actions">
            <button type="button" class="btn-secondary" onclick={() => (showInviteModal = false)}>Cancelar</button>
            <button type="submit" class="btn-primary" disabled={inviteSubmitting}>
              <Plus size={15} />
              <span>{inviteSubmitting ? 'Gerando...' : 'Gerar Convite'}</span>
            </button>
          </div>
        </form>
      </div>
    </div>
  {/if}

  {#if showProjectModal}
    <div
      class="modal-backdrop"
      role="dialog"
      aria-modal="true"
      tabindex="-1"
      onclick={(event) => dismissBackdrop(event, closeProjectModal)}
      onkeydown={(event) => dismissOnEscape(event, closeProjectModal)}
    >
      <div class="modal-card project-search-modal">
        <div class="modal-header">
          <div class="modal-title-wrap">
            <BookOpen size={18} class="text-cyan" />
            <h2 class="modal-title">Solicitar Obra do Catálogo</h2>
          </div>
          <button type="button" class="btn-close-modal" onclick={closeProjectModal}><X size={18} /></button>
        </div>

        <p class="modal-subtitle">
          Encontre uma obra do catálogo do Project Nox e solicite sua vinculação à sua scan.
        </p>

        <form
          method="POST"
          action="?/requestProject"
          use:enhance={() => {
            projectSubmitting = true;
            return async ({ update, result }) => {
              projectSubmitting = false;
              if (result.type === 'success') {
                closeProjectModal();
              }
              await update();
            };
          }}
          class="modal-form"
        >
          <input type="hidden" name="scan_id" value={data.currentScan?.id} />
          <input type="hidden" name="work_id" value={selectedWorkId} />

          <!-- Smart Search Section -->
          <div class="form-field">
            <label for="proj-search-input" class="form-label">
              <span>Pesquisar obra</span>
              <span class="required-star">*</span>
            </label>

            {#if !selectedWork}
              <div class="search-input-wrap">
                <Search size={16} class="search-icon text-muted" aria-hidden="true" />
                <input
                  id="proj-search-input"
                  type="text"
                  class="smart-search-input"
                  placeholder="Digite o título ou nome alternativo da obra..."
                  value={projectSearchQuery}
                  oninput={(e) => handleProjectSearchInput(e.currentTarget.value)}
                  autocomplete="off"
                />
                {#if projectIsSearching}
                  <span class="search-spinner-pill">Buscando...</span>
                {/if}
              </div>

              <!-- Search Feedback & Results List -->
              {#if projectSearchError}
                <div class="search-feedback-box error">
                  <span>{projectSearchError}</span>
                </div>
              {:else if projectIsSearching}
                <div class="search-feedback-box loading">
                  <span>Pesquisando no catálogo...</span>
                </div>
              {:else if projectHasSearched && projectSearchResults.length === 0}
                <div class="search-feedback-box empty">
                  <span>Nenhuma obra encontrada para "{projectSearchQuery}". Verifique o título ou tente um nome alternativo.</span>
                </div>
              {:else if projectSearchResults.length > 0}
                <div class="search-results-list" role="listbox">
                  {#each projectSearchResults as w (w.id)}
                    <button
                      type="button"
                      class="search-result-item"
                      class:is-linked={w.link_status === 'LINKED'}
                      class:is-pending={w.link_status === 'PENDING'}
                      disabled={w.link_status !== 'AVAILABLE'}
                      onclick={() => selectProjectWork(w)}
                    >
                      <div class="result-cover-box">
                        {#if w.cover_id && !failedCoverIds.has(w.id)}
                          <img
                            src="/media/{w.cover_id}?size=thumb&v=3"
                            alt="Capa de {w.title}"
                            class="result-cover-img"
                            loading="lazy"
                            decoding="async"
                            onerror={() => markCoverFailed(w.id)}
                          />
                        {:else}
                          <div class="result-cover-fallback" role="img" aria-label="Capa indisponível para {w.title}">
                            <BookOpen size={16} class="fallback-icon" aria-hidden="true" />
                            <span class="fallback-brand" aria-hidden="true">NOX</span>
                          </div>
                        {/if}
                      </div>

                      <div class="result-info-box">
                        <div class="result-top-line">
                          <strong class="result-title">{w.title}</strong>
                          <span class="result-badge {w.link_status.toLowerCase()}">
                            {w.link_label}
                          </span>
                        </div>

                        {#if w.matched_alias}
                          <div class="result-matched-pill">
                            <span class="match-tag">Correspondência:</span>
                            <span class="match-value">título alternativo "{w.matched_alias}"</span>
                          </div>
                        {:else if w.aliases && w.aliases.length > 0}
                          <span class="result-aliases">Alt: {w.aliases.slice(0, 2).join(', ')}</span>
                        {/if}

                        <div class="result-meta-line">
                          <span class="result-kind">{w.kind || 'Mangá'}</span>
                          <span class="result-dot">•</span>
                          <span class="result-caps">{w.chapters_count} {w.chapters_count === 1 ? 'capítulo' : 'capítulos'} no catálogo</span>
                          {#if w.author}
                            <span class="result-dot">•</span>
                            <span class="result-author">{w.author}</span>
                          {/if}
                        </div>
                      </div>
                    </button>
                  {/each}
                </div>
              {/if}
            {:else}
              <!-- Selected Work Highlight Card -->
              <div class="selected-work-highlight">
                <div class="selected-work-left">
                  <div class="selected-work-cover-box">
                    {#if selectedWork.cover_id && !failedCoverIds.has(selectedWork.id)}
                      <img
                        src="/media/{selectedWork.cover_id}?size=thumb&v=3"
                        alt="Capa de {selectedWork.title}"
                        class="selected-work-cover"
                        loading="lazy"
                        decoding="async"
                        onerror={() => markCoverFailed(selectedWork.id)}
                      />
                    {:else}
                      <div class="result-cover-fallback" role="img" aria-label="Capa indisponível para {selectedWork.title}">
                        <BookOpen size={18} class="fallback-icon" aria-hidden="true" />
                        <span class="fallback-brand" aria-hidden="true">NOX</span>
                      </div>
                    {/if}
                  </div>
                  <div class="selected-work-details">
                    <span class="selected-work-label text-emerald">
                      <CheckCircle2 size={13} /> Obra selecionada para solicitação
                    </span>
                    <strong class="selected-work-title">{selectedWork.title}</strong>
                    <div class="selected-work-meta">
                      <span>{selectedWork.kind || 'Mangá'}</span>
                      <span>•</span>
                      <span>{selectedWork.chapters_count} {selectedWork.chapters_count === 1 ? 'capítulo' : 'capítulos'} no catálogo</span>
                    </div>
                  </div>
                </div>

                <button type="button" class="btn-change-work" onclick={clearSelectedProjectWork} title="Escolher outra obra">
                  Trocar obra
                </button>
              </div>
            {/if}
          </div>

          <!-- Message / Justification Section -->
          <div class="form-field">
            <label for="proj-msg" class="form-label">
              <span>Mensagem / Justificativa (Opcional)</span>
            </label>
            <textarea
              id="proj-msg"
              name="message"
              rows={3}
              bind:value={projectMessage}
              placeholder="Nossa equipe já trabalha nesta obra e deseja vinculá-la à scan no Project Nox."
              class="form-textarea"
            ></textarea>
          </div>

          <div class="modal-actions">
            <button type="button" class="btn-secondary" onclick={closeProjectModal} disabled={projectSubmitting}>
              Cancelar
            </button>
            <button
              type="submit"
              class="btn-primary"
              disabled={projectSubmitting || !selectedWorkId}
            >
              <Send size={15} />
              <span>{projectSubmitting ? 'Enviando...' : 'Enviar solicitação'}</span>
            </button>
          </div>
        </form>
      </div>
    </div>
  {/if}

  {#if transferTarget}
    <div class="modal-backdrop" role="dialog" aria-modal="true" tabindex="-1" onclick={(event) => dismissBackdrop(event, () => (transferTarget = null))} onkeydown={(event) => dismissOnEscape(event, () => (transferTarget = null))}>
      <div class="modal-card mini-modal">
        <div class="modal-header">
          <h2 class="modal-title">Transferir Liderança</h2>
          <button class="btn-close-modal" onclick={() => (transferTarget = null)}><X size={18} /></button>
        </div>
        <form
          method="POST"
          action="?/transferOwnership"
          use:enhance={() => {
            transferSubmitting = true;
            return async ({ update }) => {
              transferSubmitting = false;
              transferTarget = null;
              await update();
            };
          }}
          class="modal-form"
        >
          <input type="hidden" name="scan_id" value={data.currentScan?.id} />
          <input type="hidden" name="target_user_id" value={transferTarget.id} />
          <div class="warning-alert-box">
            <AlertTriangle size={24} class="warning-alert-icon" />
            <div>
              <strong>Atenção: Confirmação em duas etapas</strong>
              <p>
                Você está prestes a propor a transferência de liderança da scan <strong>{data.currentScan?.name}</strong> para
                <strong>{transferTarget.display_name || transferTarget.username}</strong> (@{transferTarget.username}).
                O membro receberá um alerta e precisará aceitar a transferência para se tornar o novo Dono.
              </p>
            </div>
          </div>
          <div class="modal-actions">
            <button type="button" class="btn-secondary" onclick={() => (transferTarget = null)}>Cancelar</button>
            <button type="submit" class="btn-primary" disabled={transferSubmitting}>
              <Crown size={15} />
              <span>{transferSubmitting ? 'Enviando Proposta...' : 'Enviar Proposta de Transferência'}</span>
            </button>
          </div>
        </form>
      </div>
    </div>
  {/if}

  {#if removeTarget}
    <div class="modal-backdrop" role="dialog" aria-modal="true" tabindex="-1" onclick={(event) => dismissBackdrop(event, () => (removeTarget = null))} onkeydown={(event) => dismissOnEscape(event, () => (removeTarget = null))}>
      <div class="modal-card mini-modal">
        <div class="modal-header">
          <h2 class="modal-title">Remover Membro da Scan</h2>
          <button class="btn-close-modal" onclick={() => (removeTarget = null)}><X size={18} /></button>
        </div>
        <form
          method="POST"
          action="?/removeMember"
          use:enhance={() => {
            removeSubmitting = true;
            return async ({ update }) => {
              removeSubmitting = false;
              removeTarget = null;
              await update();
            };
          }}
          class="modal-form"
        >
          <input type="hidden" name="scan_id" value={data.currentScan?.id} />
          <input type="hidden" name="user_id" value={removeTarget.id} />
          <input type="hidden" name="resolution" value="RETURN_TO_QUEUE" />
          <div class="warning-alert-box danger">
            <UserMinus size={24} class="warning-alert-icon text-red" />
            <div>
              <strong>Remover {removeTarget.display_name || removeTarget.username}?</strong>
              <p>
                Tem certeza que deseja remover <strong>{removeTarget.display_name || removeTarget.username}</strong> (@{removeTarget.username}) desta Scan?
              </p>
              <p class="mt-2 text-xs text-slate-400">
                • A conta global do usuário, histórico e créditos permanecem 100% preservados.<br/>
                • Quaisquer tarefas ativas atribuídas a ele retornarão automaticamente para a fila da Scan como <strong>Disponível</strong>, para que outro membro possa continuá-las sem perda de progresso.
              </p>
            </div>
          </div>
          <div class="modal-actions">
            <button type="button" class="btn-secondary" onclick={() => (removeTarget = null)}>Cancelar</button>
            <button type="submit" class="btn-danger-action" disabled={removeSubmitting}>
              <UserMinus size={15} />
              <span>{removeSubmitting ? 'Removendo...' : 'Confirmar Remoção'}</span>
            </button>
          </div>
        </form>
      </div>
    </div>
  {/if}

  {#if showOpeningModal}
    <div class="modal-backdrop" role="dialog" aria-modal="true" tabindex="-1" onclick={(event) => dismissBackdrop(event, () => (showOpeningModal = false))} onkeydown={(event) => dismissOnEscape(event, () => (showOpeningModal = false))}>
      <div class="modal-card mini-modal">
        <div class="modal-header">
          <h2 class="modal-title">{editingOpening ? 'Editar Vaga de Recrutamento' : 'Nova Vaga de Recrutamento'}</h2>
          <button class="btn-close-modal" onclick={() => (showOpeningModal = false)}><X size={18} /></button>
        </div>
        <form
          method="POST"
          action="?/manageOpening"
          use:enhance={() => {
            openingSubmitting = true;
            return async ({ update }) => {
              openingSubmitting = false;
              showOpeningModal = false;
              await update();
            };
          }}
          class="modal-form"
        >
          <input type="hidden" name="scan_id" value={data.currentScan?.id} />
          {#if editingOpening}
            <input type="hidden" name="opening_id" value={editingOpening.id} />
          {/if}

          <div class="form-field">
            <label for="op-pos">Cargo da Vaga *:</label>
            <select id="op-pos" name="position_id" bind:value={openingPosId} required class="form-select">
              {#each positions as pos (pos.id)}
                <option value={pos.id}>{pos.name}</option>
              {/each}
            </select>
          </div>

          <div class="form-field">
            <label for="op-title">Título da Vaga (opcional):</label>
            <input
              id="op-title"
              name="title"
              type="text"
              bind:value={openingTitle}
              placeholder="Ex: Tradutor Japonês/Inglês -> PT-BR"
            />
          </div>

          <div class="form-row">
            <div class="form-field flex-1">
              <label for="op-exp">Nível de Experiência:</label>
              <select id="op-exp" name="experience_level" bind:value={openingExpLevel} class="form-select">
                <option value="QUALQUER">Qualquer Nível</option>
                <option value="INICIANTE">Iniciante (Treinamos)</option>
                <option value="INTERMEDIARIO">Intermediário</option>
                <option value="AVANCADO">Avançado / Veterano</option>
              </select>
            </div>

            <div class="form-field flex-1">
              <label for="op-slots">Número de Vagas:</label>
              <input
                id="op-slots"
                name="slots"
                type="number"
                min="1"
                bind:value={openingSlots}
                placeholder="Ex: 2 (deixe vazio para contínuas)"
              />
            </div>
          </div>

          <div class="form-row">
            <div class="form-field flex-1">
              <label for="op-avail">Disponibilidade Esperada:</label>
              <input
                id="op-avail"
                name="availability"
                type="text"
                bind:value={openingAvail}
                placeholder="Ex: 2 a 3 capítulos por semana"
              />
            </div>

            <div class="form-field flex-1">
              <label for="op-status">Status da Vaga:</label>
              <select id="op-status" name="status" bind:value={openingStatus} class="form-select">
                <option value="OPEN">Aberta (Recebendo)</option>
                <option value="PAUSED">Pausada</option>
                <option value="CLOSED">Encerrada</option>
              </select>
            </div>
          </div>

          <div class="form-field">
            <label for="op-reqs">Requisitos Mínimos & Ferramentas:</label>
            <textarea
              id="op-reqs"
              name="requirements"
              rows={3}
              bind:value={openingReqs}
              placeholder="Ex: Domínio de gramática PT-BR, noções básicas de Photoshop, pontualidade..."
              class="form-textarea"
            ></textarea>
          </div>

          <div class="form-field">
            <label for="op-desc">Descrição / Atividades:</label>
            <textarea
              id="op-desc"
              name="description"
              rows={2}
              bind:value={openingDesc}
              placeholder="Descreva as responsabilidades e como a equipe trabalha..."
              class="form-textarea"
            ></textarea>
          </div>

          <div class="modal-actions">
            <button type="button" class="btn-secondary" onclick={() => (showOpeningModal = false)}>Cancelar</button>
            <button type="submit" class="btn-primary" disabled={openingSubmitting || !openingPosId}>
              <Plus size={15} />
              <span>{openingSubmitting ? 'Salvando...' : (editingOpening ? 'Salvar Vaga' : 'Publicar Vaga')}</span>
            </button>
          </div>
        </form>
      </div>
    </div>
  {/if}

  {#if reviewingApp}
    {@const appAnswers = (applicationAnswers || []).filter((a: any) => a.application_id === reviewingApp.id)}
    {@const isFinalizedApp = ['APPROVED', 'REJECTED', 'WITHDRAWN'].includes(reviewingApp.status)}
    {@const statusLabel = reviewingApp.status === 'PENDING' ? 'Pendente' : reviewingApp.status === 'UNDER_REVIEW' ? 'Em Análise' : reviewingApp.status === 'APPROVED' ? 'Aprovada' : reviewingApp.status === 'REJECTED' ? 'Recusada' : 'Retirada'}
    <div class="modal-backdrop" role="dialog" aria-modal="true" tabindex="-1" onclick={(event) => dismissBackdrop(event, () => (reviewingApp = null))} onkeydown={(event) => dismissOnEscape(event, () => (reviewingApp = null))}>
      <div class="modal-card">
        <div class="modal-header">
          <div style="display: flex; align-items: center; gap: 0.6rem; flex-wrap: wrap;">
            <h2 class="modal-title">Avaliar Candidatura</h2>
            <span class="status-pill status-{String(reviewingApp.status || 'PENDING').toLowerCase()}">{statusLabel}</span>
          </div>
          <button class="btn-close-modal" onclick={() => (reviewingApp = null)}><X size={18} /></button>
        </div>

        <div class="review-candidate-summary">
          <div class="review-candidate-profile">
            <UserAvatar
              avatarId={reviewingApp.members?.avatar_id}
              crop={reviewingApp.members?.avatar_crop}
              displayName={reviewingApp.members?.display_name || reviewingApp.members?.username}
              size={44}
            />
            <div>
              <strong>{reviewingApp.members?.display_name || reviewingApp.members?.username}</strong>
              <span class="user-handle">@{reviewingApp.members?.username}</span>
            </div>
          </div>
          <div class="review-vac-badge">
            <span>Vaga:</span>
            <strong>{reviewingApp.scan_recruitment_openings?.title || reviewingApp.scan_positions?.name}</strong>
          </div>
        </div>

        <div class="review-app-body">
          {#if reviewingApp.presentation}
            <div class="review-info-item">
              <span class="item-label">Apresentação:</span>
              <p>{reviewingApp.presentation}</p>
            </div>
          {/if}

          {#if reviewingApp.experience}
            <div class="review-info-item">
              <span class="item-label">Experiência:</span>
              <p>{reviewingApp.experience}</p>
            </div>
          {/if}

          {#if reviewingApp.availability}
            <div class="review-info-item">
              <span class="item-label">Disponibilidade:</span>
              <p>{reviewingApp.availability}</p>
            </div>
          {/if}

          {#if reviewingApp.contact_info}
            <div class="review-info-item">
              <span class="item-label">Contato / Discord:</span>
              <p class="font-mono">{reviewingApp.contact_info}</p>
            </div>
          {/if}

          {#if reviewingApp.portfolio_url}
            <div class="review-info-item">
              <a
                href={reviewingApp.portfolio_url}
                target="_blank"
                rel="noopener noreferrer"
                class="portfolio-link-btn"
              >
                <ExternalLink size={13} />
                <span>Abrir Link do Portfólio / Teste ↗</span>
              </a>
            </div>
          {/if}

          {#if appAnswers.length > 0}
            <div class="review-info-item">
              <span class="item-label">Respostas ao Questionário da Vaga:</span>
              <div class="review-qa-list">
                {#each appAnswers as ans (ans.id ?? `${ans.application_id}:${ans.question_id}`)}
                  <div class="review-qa-entry">
                    <span class="qa-q-text">{ans.question?.question || 'Pergunta'}:</span>
                    <p class="qa-a-text">{ans.answer}</p>
                  </div>
                {/each}
              </div>
            </div>
          {/if}
        </div>

        <form
          method="POST"
          action="?/reviewApplication"
          use:enhance={() => {
            reviewSubmitting = true;
            reviewError = '';
            return async ({ result, update }) => {
              reviewSubmitting = false;
              if (result.type === 'failure') {
                const msg = (result.data as { message?: string } | undefined)?.message;
                reviewError = msg || 'Não foi possível concluir a avaliação desta candidatura.';
                return;
              }
              if (result.type === 'error') {
                reviewError =
                  (result.error as { message?: string } | undefined)?.message ||
                  'Ocorreu uma instabilidade no servidor ao avaliar a candidatura.';
                return;
              }
              reviewingApp = null;
              await update();
              await invalidateAll();
              await ensureModuleLoaded('recruitment', true);
            };
          }}
          class="modal-form review-form"
        >
          <input type="hidden" name="application_id" value={reviewingApp.id} />

          {#if reviewError}
            <div class="modal-alert-error" role="alert">
              <AlertTriangle size={16} />
              <span>{reviewError}</span>
            </div>
          {/if}

          {#if isFinalizedApp}
            <div class="modal-alert-warning">
              <AlertCircle size={16} />
              <span>
                Esta candidatura já foi finalizada como <strong>{statusLabel}</strong>. As decisões finais (Aprovada/Recusada) não podem ser alteradas após confirmação.
              </span>
            </div>
          {:else}
            <div class="form-field">
              <label for="rev-action">Decisão da Avaliação *:</label>
              <div class="decision-radios">
                <label class="decision-radio-label approve" class:active={reviewAction === 'APPROVE'}>
                  <input type="radio" name="action" value="APPROVE" bind:group={reviewAction} />
                  <span>✓ Aprovar Candidato</span>
                </label>
                <label class="decision-radio-label under-review" class:active={reviewAction === 'UNDER_REVIEW'}>
                  <input type="radio" name="action" value="UNDER_REVIEW" bind:group={reviewAction} />
                  <span>⌛ Em Análise / Teste</span>
                </label>
                <label class="decision-radio-label reject" class:active={reviewAction === 'REJECT'}>
                  <input type="radio" name="action" value="REJECT" bind:group={reviewAction} />
                  <span>✗ Recusar</span>
                </label>
              </div>
            </div>

            {#if reviewAction === 'APPROVE'}
              <div class="approve-options-box">
                <label class="checkbox-container">
                  <input type="checkbox" name="add_to_team" value="true" bind:checked={reviewAddToTeam} />
                  <span class="checkbox-label">
                    Adicionar automaticamente à equipe da scan com o cargo <strong>{reviewingApp.scan_positions?.name}</strong>
                  </span>
                </label>

                {#if reviewAddToTeam}
                  <div class="form-field mt-2">
                    <label for="rev-role">Nível de Acesso na Scan:</label>
                    <select id="rev-role" name="initial_role" bind:value={reviewInitialRole} class="form-select">
                      <option value="MEMBER">Staff da Scan (Padrão editorial)</option>
                      {#if data.userRole === 'OWNER'}
                        <option value="ADMIN">Gerente da Scan (Gestão da equipe)</option>
                      {/if}
                    </select>
                  </div>
                {/if}
              </div>
            {/if}

            <div class="form-field">
              <label for="rev-notes">Feedback / Anotação Interna:</label>
              <textarea
                id="rev-notes"
                name="notes"
                rows={2}
                bind:value={reviewNotes}
                placeholder="Ex: Aprovado no teste de edição. Contato realizado pelo Discord..."
                class="form-textarea"
              ></textarea>
            </div>
          {/if}

          <div class="modal-actions">
            <button type="button" class="btn-secondary" onclick={() => (reviewingApp = null)}>
              {isFinalizedApp ? 'Fechar' : 'Cancelar'}
            </button>
            {#if !isFinalizedApp}
              <button type="submit" class="btn-primary" disabled={reviewSubmitting}>
                <UserCheck size={15} />
                <span>{reviewSubmitting ? 'Salvando...' : 'Confirmar Avaliação'}</span>
              </button>
            {/if}
          </div>
        </form>
      </div>
    </div>
  {/if}

  {#if showPositionModal}
    <div class="modal-backdrop" role="dialog" aria-modal="true" tabindex="-1" onclick={(event) => dismissBackdrop(event, () => (showPositionModal = false))} onkeydown={(event) => dismissOnEscape(event, () => (showPositionModal = false))}>
      <div class="modal-card mini-modal">
        <div class="modal-header">
          <h2 class="modal-title">{editingPosition ? 'Editar Cargo Editorial' : 'Criar Novo Cargo Editorial'}</h2>
          <button class="btn-close-modal" onclick={() => (showPositionModal = false)}><X size={18} /></button>
        </div>
        <form
          method="POST"
          action="?/managePosition"
          use:enhance={() => {
            positionSubmitting = true;
            return async ({ update }) => {
              positionSubmitting = false;
              showPositionModal = false;
              await update();
            };
          }}
          class="modal-form"
        >
          <input type="hidden" name="scan_id" value={data.currentScan?.id} />
          {#if editingPosition}
            <input type="hidden" name="position_id" value={editingPosition.id} />
          {/if}

          <div class="form-field">
            <label for="pos-name">Nome do Cargo *:</label>
            <input
              id="pos-name"
              name="name"
              type="text"
              required
              bind:value={posName}
              placeholder="Ex: Revisor (QC), Typer, Clean/Redraw"
            />
          </div>

          <div class="form-field">
            <label for="pos-desc">Descrição das Funções:</label>
            <textarea
              id="pos-desc"
              name="description"
              rows={3}
              bind:value={posDesc}
              placeholder="Descreva o que este membro faz na equipe..."
              class="form-textarea"
            ></textarea>
          </div>

          <div class="form-field">
            <label for="pos-order">Ordem de Exibição:</label>
            <input
              id="pos-order"
              name="display_order"
              type="number"
              bind:value={posDisplayOrder}
            />
          </div>

          <div class="modal-actions">
            <button type="button" class="btn-secondary" onclick={() => (showPositionModal = false)}>Cancelar</button>
            <button type="submit" class="btn-primary" disabled={positionSubmitting || !posName}>
              <Plus size={15} />
              <span>{positionSubmitting ? 'Salvando...' : (editingPosition ? 'Salvar Alterações' : 'Criar Cargo')}</span>
            </button>
          </div>
        </form>
      </div>
    </div>
  {/if}

  {#if editingMember}
    <div class="modal-backdrop" role="dialog" aria-modal="true" tabindex="-1" onclick={(event) => dismissBackdrop(event, () => (editingMember = null))} onkeydown={(event) => dismissOnEscape(event, () => (editingMember = null))}>
      <div class="modal-card member-management-modal">
        <div class="modal-header">
          <div class="modal-header-profile">
            <UserAvatar
              avatarId={editingMember.avatar_id}
              crop={editingMember.avatar_crop}
              displayName={editingMember.display_name || editingMember.username}
              size={42}
            />
            <div class="modal-header-titles">
              <h2 class="modal-title">Gerenciar Membro</h2>
              <span class="modal-subtitle">{editingMember.display_name || editingMember.username} (@{editingMember.username})</span>
            </div>
          </div>
          <button class="btn-close-modal" onclick={() => (editingMember = null)}><X size={18} /></button>
        </div>

        <form
          method="POST"
          action="?/manageScanMember"
          use:enhance={() => {
            manageMemberSubmitting = true;
            manageMemberError = null;
            return async ({ result, update }) => {
              manageMemberSubmitting = false;
              if (result.type === 'failure') {
                manageMemberError = String(result.data?.message || 'Erro ao atualizar membro.');
              } else if (result.type === 'success') {
                if (result.data?.requiresConfirmation) {
                  manageMemberWarning = result.data.warning ? String(result.data.warning) : null;
                } else {
                  editingMember = null;
                  await update();
                }
              }
            };
          }}
          class="modal-form-body"
        >
          <input type="hidden" name="scan_id" value={data.currentScan?.id} />
          <input type="hidden" name="user_id" value={editingMember.id} />
          <input type="hidden" name="role" value={editingRole} />
          <input type="hidden" name="position_ids" value={JSON.stringify(editingPositionIds)} />
          {#if manageMemberWarning}
            <input type="hidden" name="confirm_last_manager" value="true" />
          {/if}

          {#if manageMemberError}
            <div class="modal-alert-error">
              <AlertCircle size={16} />
              <span>{manageMemberError}</span>
            </div>
          {/if}

          {#if manageMemberWarning}
            <div class="modal-alert-warning">
              <AlertTriangle size={18} class="text-amber-400" />
              <div>
                <strong>Atenção: Último Gerente da Scan</strong>
                <p>{manageMemberWarning}</p>
                <p class="text-xs text-amber-300/80 mt-1">Clique em "Salvar Alterações" novamente para confirmar o rebaixamento.</p>
              </div>
            </div>
          {/if}

          <!-- SECTION 1: FUNÇÃO ADMINISTRATIVA -->
          <div class="manage-section">
            <div class="section-label-row">
              <span class="section-num-tag">1</span>
              <div>
                <h3 class="manage-section-heading">Função na Scan (Nível Administrativo)</h3>
                <p class="manage-section-hint">Define os privilégios operacionais e administrativos da pessoa dentro da Scan.</p>
              </div>
            </div>

            {#if editingMember.role === 'OWNER' || editingMember.id === data.currentScan?.owner_id}
              <div class="func-status-card owner-mode">
                <div class="func-status-icon">👑</div>
                <div class="func-status-details">
                  <div class="func-status-title-row">
                    <strong>Dono</strong>
                    <span class="badge-role-fixed">Líder Supremo</span>
                  </div>
                  <p>Criador e líder supremo da Scan. Possui autoridade máxima, permissões totais e bypass administrativo permanente. Esta função é exclusiva e imutável.</p>
                </div>
              </div>
            {:else if data.userRole === 'OWNER'}
              <!-- Owner can promote/demote between Staff and Gerente -->
              <div class="function-selection-grid">
                <label class="function-choice-card" class:selected={editingRole === 'MEMBER'}>
                  <input
                    type="radio"
                    name="admin_role_radio"
                    value="MEMBER"
                    checked={editingRole === 'MEMBER'}
                    onchange={() => (editingRole = 'MEMBER')}
                  />
                  <div class="choice-content">
                    <div class="choice-title-row">
                      <span class="choice-emoji">👤</span>
                      <strong class="choice-title">Staff</strong>
                      {#if editingRole === 'MEMBER'}<Check size={14} class="choice-check" />{/if}
                    </div>
                    <p class="choice-desc">Membro regular da equipe. Assume e executa etapas da Pipeline estritamente de acordo com seus cargos editoriais.</p>
                  </div>
                </label>

                <label class="function-choice-card" class:selected={editingRole === 'ADMIN'}>
                  <input
                    type="radio"
                    name="admin_role_radio"
                    value="ADMIN"
                    checked={editingRole === 'ADMIN'}
                    onchange={() => (editingRole = 'ADMIN')}
                  />
                  <div class="choice-content">
                    <div class="choice-title-row">
                      <span class="choice-emoji">🛡️</span>
                      <strong class="choice-title">Gerente</strong>
                      {#if editingRole === 'ADMIN'}<Check size={14} class="choice-check" />{/if}
                    </div>
                    <p class="choice-desc">Acesso administrativo. Gerencia equipe, recrutamento, distribuição de tarefas, intervenções e aprovação de capítulos.</p>
                  </div>
                </label>
              </div>
            {:else}
              <!-- Gerente viewing Staff/Gerente (read-only for administrative function) -->
              <div class="func-status-card readonly-mode">
                <div class="func-status-icon">
                  {editingMember.role === 'ADMIN' ? '🛡️' : '👤'}
                </div>
                <div class="func-status-details">
                  <div class="func-status-title-row">
                    <strong>{editingMember.role === 'ADMIN' ? 'Gerente' : 'Staff'}</strong>
                    <span class="badge-role-readonly">Função Atual</span>
                  </div>
                  <p>Apenas o Dono da Scan possui autorização para promover membros a Gerente ou rebaixá-los para Staff.</p>
                </div>
              </div>
            {/if}
          </div>

          <!-- SECTION 2: CARGOS EDITORIAIS OFICIAIS -->
          <div class="manage-section">
            <div class="section-label-row">
              <span class="section-num-tag">2</span>
              <div>
                <h3 class="manage-section-heading">Cargos Editoriais (Trabalhos no Pipeline)</h3>
                <p class="manage-section-hint">Selecione quais trabalhos este membro pode assumir no pipeline da Scan. As permissões se somam:</p>
              </div>
            </div>

            <div class="positions-selection-list">
              {#each positions as pos (pos.id)}
                {@const isChecked = editingPositionIds.includes(pos.id)}
                <label class="position-checkbox-item" class:checked={isChecked}>
                  <input
                    type="checkbox"
                    checked={isChecked}
                    onchange={() => togglePosition(pos.id)}
                  />
                  <div class="custom-checkbox" class:active={isChecked}>
                    {#if isChecked}<Check size={13} strokeWidth={3} />{/if}
                  </div>
                  <span class="pos-item-emoji">{getPositionIcon(pos.name)}</span>
                  <div class="pos-item-text">
                    <strong class="pos-item-name">{pos.name}</strong>
                    {#if pos.description}
                      <span class="pos-item-desc">{pos.description}</span>
                    {/if}
                  </div>
                </label>
              {/each}
            </div>
          </div>

          <!-- FOOTER ACTIONS -->
          <div class="manage-modal-footer">
            <div class="footer-left">
              {#if canRemoveMember(data.userRole, editingMember.role)}
                <button
                  type="button"
                  class="btn-modal-remove-member"
                  onclick={() => {
                    const target = editingMember;
                    editingMember = null;
                    removeTarget = target;
                  }}
                  title="Remover membro da equipe"
                >
                  <UserMinus size={14} />
                  <span>Remover da Scan</span>
                </button>
              {/if}
            </div>

            <div class="footer-right">
              <button
                type="button"
                class="btn-secondary"
                onclick={() => (editingMember = null)}
              >
                Cancelar
              </button>
              <button
                type="submit"
                class="btn-primary"
                disabled={manageMemberSubmitting}
              >
                {#if manageMemberSubmitting}
                  <span class="spinner-xs"></span>
                  <span>Salvando...</span>
                {:else}
                  <Check size={15} />
                  <span>Salvar Alterações</span>
                {/if}
              </button>
            </div>
          </div>
        </form>
      </div>
    </div>
  {/if}

<style>
  .scan-dashboard-page {
    min-height: 100vh;
    padding: 2.5rem 1.5rem 5rem;
    color: #e2e8f0;
  }

  .dashboard-container {
    max-width: 1440px;
    margin: 0 auto;
  }

  /* Modern Workspace App Shell */
  .workspace-app-shell {
    display: flex;
    min-height: 100dvh;
    background: var(--scan-bg, #090d14);
    color: var(--scan-text-primary, #f8fafc);
    overflow-x: clip;
  }

  .workspace-main-area {
    flex: 1;
    min-width: 0;
    display: flex;
    flex-direction: column;
    min-height: 100dvh;
    overflow-x: clip;
  }

  .workspace-mobile-topbar {
    display: none;
    align-items: center;
    justify-content: space-between;
    min-height: 52px;
    padding: 4px 10px;
    background: rgba(10, 11, 18, 0.96);
    backdrop-filter: blur(12px);
    -webkit-backdrop-filter: blur(12px);
    border-bottom: 1px solid rgba(255, 255, 255, 0.08);
    position: sticky;
    top: 0;
    z-index: 30;
    gap: 8px;
    box-sizing: border-box;
  }

  @media (max-width: 767px) {
    .workspace-app-shell,
    .workspace-main-area {
      touch-action: manipulation;
      -webkit-overflow-scrolling: touch;
    }

    .workspace-mobile-topbar {
      display: flex;
    }

    .btn-hamburger,
    .btn-search-mobile {
      width: 44px;
      height: 44px;
      min-width: 44px;
      min-height: 44px;
    }
  }

  .btn-hamburger,
  .btn-search-mobile {
    width: 34px;
    height: 34px;
    flex-shrink: 0;
    display: flex;
    align-items: center;
    justify-content: center;
    background: rgba(255, 255, 255, 0.04);
    border: 1px solid rgba(255, 255, 255, 0.07);
    border-radius: 7px;
    color: #cbd5e1;
    cursor: pointer;
    transition: all 0.15s ease;
  }

  .btn-hamburger:hover,
  .btn-search-mobile:hover {
    background: rgba(255, 255, 255, 0.08);
    color: #ffffff;
  }

  /* Explicit Desktop Utility Bar ("Voltar ao site" + Quick Notifications + Public Scan Link) */
  .desktop-workspace-utility-bar {
    display: flex;
    align-items: center;
    justify-content: space-between;
    gap: 12px;
    padding: 8px 28px;
    min-height: 44px;
    background: rgba(9, 13, 20, 0.92);
    border-bottom: 1px solid rgba(255, 255, 255, 0.06);
    position: sticky;
    top: 0;
    z-index: 25;
    backdrop-filter: blur(10px);
    -webkit-backdrop-filter: blur(10px);
  }

  .desktop-utility-site-link,
  .desktop-utility-public-link,
  .desktop-utility-bell-btn {
    display: inline-flex;
    align-items: center;
    gap: 7px;
    padding: 6px 11px;
    border-radius: 8px;
    font-size: 0.78rem;
    font-weight: 600;
    text-decoration: none;
    color: #cbd5e1;
    background: rgba(255, 255, 255, 0.04);
    border: 1px solid rgba(255, 255, 255, 0.08);
    cursor: pointer;
    transition: background 0.15s ease, color 0.15s ease, border-color 0.15s ease;
    white-space: nowrap;
  }

  .desktop-utility-site-link:hover,
  .desktop-utility-public-link:hover,
  .desktop-utility-bell-btn:hover {
    background: rgba(139, 92, 246, 0.14);
    border-color: rgba(167, 139, 250, 0.35);
    color: #ffffff;
  }

  .desktop-utility-right {
    display: inline-flex;
    align-items: center;
    gap: 8px;
  }

  .utility-bell-badge {
    display: inline-flex;
    align-items: center;
    justify-content: center;
    min-width: 18px;
    height: 18px;
    padding: 0 5px;
    border-radius: 999px;
    background: #8b5cf6;
    color: #ffffff;
    font-size: 0.68rem;
    font-weight: 700;
    line-height: 1;
  }

  .btn-mobile-site-exit,
  .btn-quick-inbox-mobile {
    position: relative;
    display: inline-flex;
    align-items: center;
    justify-content: center;
    gap: 5px;
    height: 36px;
    min-width: 36px;
    padding: 0 8px;
    border-radius: 8px;
    background: rgba(255, 255, 255, 0.04);
    border: 1px solid rgba(255, 255, 255, 0.08);
    color: #cbd5e1;
    font-size: 0.74rem;
    font-weight: 600;
    text-decoration: none;
    cursor: pointer;
    flex-shrink: 0;
    white-space: nowrap;
  }

  .btn-mobile-site-exit:hover,
  .btn-quick-inbox-mobile:hover {
    background: rgba(255, 255, 255, 0.08);
    color: #ffffff;
  }

  .mobile-bell-badge {
    position: absolute;
    top: -4px;
    right: -4px;
    min-width: 16px;
    height: 16px;
    padding: 0 4px;
    border-radius: 999px;
    background: #8b5cf6;
    color: #ffffff;
    font-size: 0.62rem;
    font-weight: 700;
    display: inline-flex;
    align-items: center;
    justify-content: center;
    border: 1.5px solid #0a0b12;
  }

  /* Quick Inbox Overlay Drawer (never redirects or scrolls underlying workspace) */
  .quick-inbox-overlay-backdrop {
    position: fixed;
    inset: 0;
    z-index: 90;
    background: rgba(2, 6, 23, 0.68);
    backdrop-filter: blur(4px);
    display: flex;
    justify-content: flex-end;
    align-items: flex-start;
    padding: 56px 18px 18px;
  }

  .quick-inbox-drawer {
    width: min(440px, 100%);
    max-height: min(76dvh, 620px);
    background: #0f1420;
    border: 1px solid rgba(148, 163, 184, 0.22);
    border-radius: 14px;
    box-shadow: 0 24px 60px rgba(0, 0, 0, 0.65);
    display: flex;
    flex-direction: column;
    overflow: hidden;
  }

  .quick-inbox-header {
    display: flex;
    align-items: center;
    justify-content: space-between;
    gap: 10px;
    padding: 13px 16px;
    border-bottom: 1px solid rgba(255, 255, 255, 0.08);
    background: rgba(255, 255, 255, 0.02);
  }

  .quick-inbox-title-wrap {
    display: inline-flex;
    align-items: center;
    gap: 8px;
    color: #f8fafc;
    font-size: 0.86rem;
    min-width: 0;
  }

  .quick-inbox-head-actions {
    display: inline-flex;
    align-items: center;
    gap: 8px;
    flex-shrink: 0;
  }

  .btn-quick-mark-all,
  .btn-quick-mark-one,
  .btn-quick-open-link {
    display: inline-flex;
    align-items: center;
    gap: 5px;
    padding: 5px 10px;
    border-radius: 7px;
    font-size: 0.74rem;
    font-weight: 600;
    cursor: pointer;
    text-decoration: none;
    border: 1px solid rgba(139, 92, 246, 0.35);
    background: rgba(139, 92, 246, 0.14);
    color: #ddd6fe;
  }

  .btn-quick-open-link {
    border-color: rgba(148, 163, 184, 0.24);
    background: rgba(255, 255, 255, 0.05);
    color: #e2e8f0;
  }

  .quick-inbox-bulk-bar {
    display: flex;
    align-items: center;
    flex-wrap: wrap;
    gap: 6px;
    padding: 8px 12px;
    border-bottom: 1px solid rgba(255, 255, 255, 0.06);
    background: rgba(255, 255, 255, 0.015);
  }

  .btn-quick-clear,
  .btn-quick-delete-one {
    display: inline-flex;
    align-items: center;
    gap: 4px;
    padding: 4px 9px;
    border-radius: 6px;
    font-size: 0.72rem;
    font-weight: 600;
    cursor: pointer;
    border: 1px solid rgba(148, 163, 184, 0.24);
    background: rgba(255, 255, 255, 0.04);
    color: #cbd5e1;
  }

  .btn-quick-clear:hover,
  .btn-quick-delete-one:hover {
    background: rgba(239, 68, 68, 0.14);
    border-color: rgba(239, 68, 68, 0.35);
    color: #fecaca;
  }

  .btn-quick-clear.danger {
    border-color: rgba(239, 68, 68, 0.35);
    color: #fca5a5;
  }

  .btn-quick-clear:disabled,
  .btn-quick-delete-one:disabled {
    opacity: 0.55;
    cursor: wait;
  }

  .btn-quick-mark-all:disabled,
  .btn-quick-mark-one:disabled {
    opacity: 0.6;
    cursor: wait;
  }

  .btn-quick-close {
    width: 30px;
    height: 30px;
    border-radius: 7px;
    border: 1px solid rgba(255, 255, 255, 0.1);
    background: rgba(255, 255, 255, 0.04);
    color: #94a3b8;
    display: inline-flex;
    align-items: center;
    justify-content: center;
    cursor: pointer;
  }

  .quick-inbox-error {
    padding: 9px 14px;
    background: rgba(239, 68, 68, 0.14);
    border-bottom: 1px solid rgba(239, 68, 68, 0.3);
    color: #fecaca;
    font-size: 0.78rem;
  }

  .quick-inbox-list {
    overflow-y: auto;
    padding: 10px;
    display: flex;
    flex-direction: column;
    gap: 8px;
  }

  .quick-inbox-empty {
    padding: 28px 16px;
    text-align: center;
    color: #94a3b8;
    font-size: 0.84rem;
    margin: 0;
  }

  .quick-notif-row {
    padding: 11px 12px;
    border-radius: 10px;
    background: rgba(255, 255, 255, 0.025);
    border: 1px solid rgba(255, 255, 255, 0.06);
    display: flex;
    flex-direction: column;
    gap: 8px;
  }

  .quick-notif-row.is-unread {
    background: rgba(139, 92, 246, 0.08);
    border-color: rgba(139, 92, 246, 0.28);
  }

  .quick-notif-top {
    display: flex;
    align-items: flex-start;
    justify-content: space-between;
    gap: 8px;
  }

  .quick-notif-title {
    font-size: 0.82rem;
    font-weight: 700;
    color: #f8fafc;
  }

  .quick-notif-state {
    font-size: 0.68rem;
    font-weight: 600;
    color: #a5b4fc;
    white-space: nowrap;
  }

  .quick-notif-desc {
    margin: 4px 0 0;
    font-size: 0.76rem;
    color: #cbd5e1;
    line-height: 1.4;
  }

  .quick-notif-actions {
    display: flex;
    align-items: center;
    gap: 8px;
    flex-wrap: wrap;
  }

  @media (max-width: 1024px) and (min-width: 768px) {
    .desktop-workspace-utility-bar {
      padding: 8px 20px;
    }
  }

  @media (max-width: 767px) {
    .desktop-workspace-utility-bar {
      display: none;
    }

    .btn-mobile-site-exit,
    .btn-quick-inbox-mobile {
      height: 40px;
      min-width: 40px;
    }

    .quick-inbox-overlay-backdrop {
      padding: 58px 10px 70px;
      align-items: stretch;
    }

    .quick-inbox-drawer {
      max-height: 100%;
    }

    .workspace-main-area.is-mobile-chat-mode {
      height: 100dvh;
      max-height: 100dvh;
      overflow: hidden;
    }

    .workspace-main-area.is-mobile-chat-mode .workspace-view-content {
      flex: 1;
      min-height: 0;
      display: flex;
      flex-direction: column;
      padding: 0 0 calc(56px + env(safe-area-inset-bottom, 0px)) 0;
      overflow: hidden;
    }

    :global(body.nox-mobile-chat-open) {
      overflow: hidden !important;
      overscroll-behavior: none;
    }

    :global(body.nox-mobile-chat-open footer.site-footer) {
      display: none !important;
    }

    :global(body.nox-mobile-keyboard-open .scan-mobile-bottom-bar) {
      display: none !important;
    }

    :global(body.nox-mobile-keyboard-open .workspace-main-area.is-mobile-chat-mode .workspace-view-content) {
      padding-bottom: 0 !important;
    }
  }

  .mobile-scan-brand {
    display: flex;
    align-items: center;
    justify-content: center;
    gap: 6px;
    font-size: 0.84rem;
    font-weight: 600;
    min-width: 0;
    flex: 1;
    overflow: hidden;
  }

  .mobile-context-prefix {
    color: #94a3b8;
    font-weight: 500;
    white-space: nowrap;
    flex-shrink: 0;
  }

  .mobile-context-sep {
    color: rgba(255, 255, 255, 0.25);
    flex-shrink: 0;
  }

  .mobile-scan-title {
    color: #f8fafc;
    font-weight: 700;
    letter-spacing: -0.01em;
    white-space: nowrap;
    overflow: hidden;
    text-overflow: ellipsis;
    min-width: 0;
  }

  @media (max-width: 340px) {
    .mobile-context-prefix,
    .mobile-context-sep {
      display: none;
    }
  }

  .mobile-scan-role {
    display: none;
  }

  .workspace-view-content {
    flex: 1;
    width: 100%;
    max-width: 1360px;
    margin: 0 auto;
    min-width: 0;
    padding: 24px 28px 36px;
  }

  @media (max-width: 1024px) and (min-width: 768px) {
    .workspace-view-content {
      padding: 18px 20px 28px;
    }
  }

  @media (max-width: 767px) {
    .workspace-view-content {
      padding: 12px 14px calc(96px + env(safe-area-inset-bottom, 20px)) 14px;
    }
  }

  /* Dedicated Contextual Mobile Bottom Nav */
  .scan-mobile-bottom-bar {
    display: none;
    position: fixed;
    bottom: 0;
    left: 0;
    right: 0;
    height: calc(56px + env(safe-area-inset-bottom, 0px));
    padding-bottom: env(safe-area-inset-bottom, 0px);
    background: #08090f;
    border-top: 1px solid rgba(255, 255, 255, 0.08);
    z-index: 45;
    justify-content: space-around;
    align-items: center;
    box-shadow: 0 -4px 20px rgba(0, 0, 0, 0.5);
  }

  @media (max-width: 767px) {
    .scan-mobile-bottom-bar {
      display: flex;
    }
  }

  .scan-nav-item {
    all: unset;
    display: flex;
    flex-direction: column;
    align-items: center;
    justify-content: center;
    gap: 6px;
    color: #94a3b8;
    font-size: 0.68rem;
    font-weight: 500;
    cursor: pointer;
    padding: 6px 6px;
    border-radius: 8px;
    transition: color 0.15s ease, transform 0.1s ease;
    min-width: 48px;
    position: relative;
  }

  .scan-nav-item > span {
    white-space: nowrap;
  }

  @media (max-width: 360px) {
    .scan-nav-item {
      min-width: 0;
      padding: 6px 3px;
      font-size: 0.6rem;
    }
  }

  .scan-nav-item:active {
    transform: scale(0.92);
  }

  .scan-nav-item.active {
    color: #c084fc;
    font-weight: 700;
  }

  .nav-item-icon-wrap {
    position: relative;
    display: inline-flex;
    align-items: center;
    justify-content: center;
  }

  .active-nav-dot {
    position: absolute;
    bottom: -4px;
    left: 50%;
    transform: translateX(-50%);
    width: 4px;
    height: 4px;
    border-radius: 9999px;
    background: #c084fc;
    box-shadow: 0 0 6px rgba(192, 132, 252, 0.8);
  }

  .nav-item-badge {
    position: absolute;
    top: -4px;
    right: -8px;
    min-width: 14px;
    height: 14px;
    padding: 0 3px;
    font-size: 0.58rem;
    font-weight: 700;
    background: #f59e0b;
    color: #000000;
    border-radius: 9999px;
    display: flex;
    align-items: center;
    justify-content: center;
    line-height: 1;
  }

  /* Unauthenticated */
  .onboarding-hero {
    display: flex;
    flex-direction: column;
    align-items: center;
    text-align: center;
    padding: 6rem 2rem;
    background: radial-gradient(circle at top, rgba(139, 92, 246, 0.15), transparent 70%), #0e111d;
    border: 1px solid rgba(255, 255, 255, 0.08);
    border-radius: 24px;
  }

  .hero-icon-ring {
    width: 90px;
    height: 90px;
    border-radius: 50%;
    background: rgba(139, 92, 246, 0.15);
    border: 1px solid rgba(139, 92, 246, 0.3);
    display: flex;
    align-items: center;
    justify-content: center;
    color: #c4b5fd;
    margin-bottom: 1.5rem;
  }

  .onboarding-title {
    font-family: 'Manrope', -apple-system, BlinkMacSystemFont, sans-serif;
    font-size: 2.4rem;
    font-weight: 800;
    color: #ffffff;
    margin: 0 0 0.75rem;
  }

  .onboarding-sub {
    font-size: 1.05rem;
    color: #94a3b8;
    max-width: 580px;
    line-height: 1.6;
    margin: 0 0 2rem;
  }

  .onboarding-actions {
    display: flex;
    gap: 1rem;
  }

  /* Infrastructure temporary error (State 3) */
  .infra-error-state {
    display: flex;
    flex-direction: column;
    align-items: center;
    text-align: center;
    padding: 5rem 2rem;
    background: radial-gradient(circle at top, rgba(245, 158, 11, 0.12), transparent 70%), #0e111d;
    border: 1px solid rgba(245, 158, 11, 0.25);
    border-radius: 20px;
    margin: 2rem 0;
  }

  .infra-error-icon-ring {
    width: 80px;
    height: 80px;
    border-radius: 50%;
    background: rgba(245, 158, 11, 0.12);
    border: 1px solid rgba(245, 158, 11, 0.3);
    display: flex;
    align-items: center;
    justify-content: center;
    margin-bottom: 1.5rem;
  }

  .infra-error-title {
    font-family: 'Manrope', -apple-system, BlinkMacSystemFont, sans-serif;
    font-size: 2rem;
    font-weight: 800;
    color: #f1f5f9;
    margin: 0 0 0.75rem;
  }

  .infra-error-sub {
    font-size: 1.05rem;
    color: #94a3b8;
    max-width: 540px;
    line-height: 1.6;
    margin: 0 0 2rem;
  }

  .infra-error-actions {
    display: flex;
    gap: 1rem;
  }

  .btn-retry-infra {
    display: inline-flex;
    align-items: center;
    gap: 8px;
    background: linear-gradient(135deg, #d97706 0%, #b45309 100%);
    border: 1px solid rgba(245, 158, 11, 0.5);
    color: #ffffff;
    font-weight: 700;
    cursor: pointer;
    box-shadow: 0 4px 14px rgba(245, 158, 11, 0.25);
    transition: all 0.15s ease;
  }

  .btn-retry-infra:hover {
    background: linear-gradient(135deg, #f59e0b 0%, #d97706 100%);
    box-shadow: 0 6px 20px rgba(245, 158, 11, 0.35);
    transform: translateY(-1px);
  }

  .btn-primary {
    padding: 0.85rem 2rem;
    background: #8b5cf6;
    color: #ffffff;
    border-radius: 12px;
    font-weight: 700;
    text-decoration: none;
    transition: all 0.2s ease;
  }

  .btn-primary:hover {
    background: #7c3aed;
    box-shadow: 0 4px 20px rgba(139, 92, 246, 0.4);
  }

  .btn-secondary {
    padding: 0.85rem 2rem;
    background: rgba(255, 255, 255, 0.06);
    border: 1px solid rgba(255, 255, 255, 0.1);
    color: #e2e8f0;
    border-radius: 12px;
    font-weight: 600;
    text-decoration: none;
    transition: all 0.2s ease;
  }

  .btn-secondary:hover {
    background: rgba(255, 255, 255, 0.1);
    color: #ffffff;
  }

  /* Partnership Portal */
  .partnership-portal {
    display: flex;
    flex-direction: column;
    gap: 2.5rem;
  }

  .portal-header {
    text-align: center;
    max-width: 800px;
    margin: 0 auto;
  }

  .badge-partnership {
    display: inline-flex;
    align-items: center;
    gap: 0.4rem;
    padding: 0.35rem 0.85rem;
    background: rgba(223, 194, 141, 0.15);
    border: 1px solid rgba(223, 194, 141, 0.35);
    border-radius: 9999px;
    color: #dfc28d;
    font-size: 0.82rem;
    font-weight: 700;
    margin-bottom: 1rem;
  }

  .portal-title {
    font-family: 'Manrope', -apple-system, BlinkMacSystemFont, sans-serif;
    font-size: 2.4rem;
    font-weight: 800;
    color: #ffffff;
    margin: 0 0 1rem;
    letter-spacing: -0.02em;
  }

  .portal-sub {
    font-size: 1.05rem;
    color: #94a3b8;
    line-height: 1.6;
    margin: 0;
  }

  .perks-grid {
    display: grid;
    grid-template-columns: repeat(auto-fit, minmax(280px, 1fr));
    gap: 1.5rem;
  }

  .perk-card {
    background: #0e111d;
    border: 1px solid rgba(255, 255, 255, 0.07);
    border-radius: 16px;
    padding: 1.75rem;
    display: flex;
    flex-direction: column;
    gap: 0.75rem;
  }

  .perk-icon {
    width: 44px;
    height: 44px;
    border-radius: 12px;
    background: rgba(139, 92, 246, 0.15);
    display: flex;
    align-items: center;
    justify-content: center;
    color: #c4b5fd;
    margin-bottom: 0.25rem;
  }

  .perk-card h3 {
    font-size: 1.15rem;
    font-weight: 700;
    color: #ffffff;
    margin: 0;
  }

  .perk-card p {
    font-size: 0.9rem;
    color: #94a3b8;
    line-height: 1.5;
    margin: 0;
  }

  .cta-box {
    background: radial-gradient(circle at top center, rgba(139, 92, 246, 0.2), transparent 70%), #0e111d;
    border: 1px solid rgba(139, 92, 246, 0.3);
    border-radius: 20px;
    padding: 3rem 2rem;
    text-align: center;
    display: flex;
    flex-direction: column;
    align-items: center;
    gap: 1rem;
  }

  .cta-box h2 {
    font-size: 1.8rem;
    font-weight: 800;
    color: #ffffff;
    margin: 0;
  }

  .cta-box p {
    font-size: 1rem;
    color: #cbd5e1;
    max-width: 600px;
    line-height: 1.6;
    margin: 0 0 0.5rem;
  }

  .btn-discord-cta {
    display: inline-flex;
    align-items: center;
    gap: 0.6rem;
    padding: 0.9rem 2.2rem;
    background: #5865f2;
    color: #ffffff;
    border-radius: 12px;
    font-weight: 700;
    font-size: 0.95rem;
    text-decoration: none;
    transition: all 0.2s ease;
  }

  .btn-discord-cta:hover {
    background: #4752c4;
    box-shadow: 0 6px 24px rgba(88, 101, 242, 0.45);
    transform: translateY(-2px);
  }

  /* Active Dashboard */
  .dash-header {
    display: flex;
    align-items: flex-end;
    justify-content: space-between;
    gap: 1.5rem;
    margin-bottom: 2rem;
    padding-bottom: 1.5rem;
    border-bottom: 1px solid rgba(255, 255, 255, 0.08);
    flex-wrap: wrap;
  }

  .header-tag {
    display: inline-flex;
    align-items: center;
    gap: 0.35rem;
    color: #dfc28d;
    font-size: 0.8rem;
    font-weight: 700;
    text-transform: uppercase;
    letter-spacing: 0.05em;
    margin-bottom: 0.4rem;
  }

  .dash-main-title {
    font-family: 'Manrope', -apple-system, BlinkMacSystemFont, sans-serif;
    font-size: 2.2rem;
    font-weight: 800;
    color: #ffffff;
    margin: 0 0 0.5rem;
  }

  .dash-role-row {
    display: flex;
    align-items: center;
    gap: 1rem;
  }

  .role-badge {
    padding: 0.25rem 0.65rem;
    background: rgba(139, 92, 246, 0.2);
    border: 1px solid rgba(139, 92, 246, 0.35);
    border-radius: 6px;
    color: #c4b5fd;
    font-size: 0.8rem;
    font-weight: 700;
  }

  .link-public-profile {
    font-size: 0.85rem;
    color: #94a3b8;
    text-decoration: none;
    transition: color 0.2s ease;
  }

  .link-public-profile:hover {
    color: #dfc28d;
  }

  .scan-switcher {
    display: flex;
    align-items: center;
    gap: 0.6rem;
  }

  .scan-switcher select {
    padding: 0.5rem 1rem;
    background: #0e111d;
    border: 1px solid rgba(255, 255, 255, 0.15);
    border-radius: 8px;
    color: #ffffff;
    font-size: 0.88rem;
    outline: none;
  }

  /* Stats overview */
  .stats-overview {
    display: grid;
    grid-template-columns: repeat(auto-fit, minmax(220px, 1fr));
    gap: 1.25rem;
    margin-bottom: 2.5rem;
  }

  .stat-card {
    background: #0e111d;
    border: 1px solid rgba(255, 255, 255, 0.07);
    border-radius: 14px;
    padding: 1.25rem 1.5rem;
    display: flex;
    align-items: center;
    gap: 1.25rem;
  }

  :global(.stat-icon) {
    color: #dfc28d;
  }

  .stat-meta {
    display: flex;
    flex-direction: column;
  }

  .stat-num {
    font-size: 1.6rem;
    font-weight: 800;
    color: #ffffff;
    line-height: 1.1;
  }

  .stat-desc {
    font-size: 0.8rem;
    color: #94a3b8;
    margin-top: 0.2rem;
  }

  /* Columns */
  .dash-columns {
    display: grid;
    grid-template-columns: 1fr 1.25fr;
    gap: 2rem;
  }

  .dash-col-left,
  .dash-col-right {
    display: flex;
    flex-direction: column;
    gap: 2rem;
  }

  .card-section {
    background: #0e111d;
    border: 1px solid rgba(255, 255, 255, 0.07);
    border-radius: 16px;
    padding: 1.5rem;
  }

  .section-top {
    display: flex;
    align-items: center;
    flex-wrap: wrap;
    gap: 0.75rem;
    margin-bottom: 1.25rem;
    color: #dfc28d;
  }

  .section-top h2 {
    font-size: 1.15rem;
    font-weight: 700;
    color: #ffffff;
    margin: 0;
  }

  .settings-workspace-stack {
    display: flex;
    flex-direction: column;
    gap: 1.5rem;
    max-width: 960px;
    width: 100%;
  }

  .settings-page-header {
    display: flex;
    align-items: flex-start;
    gap: 0.75rem;
    padding-bottom: 0.25rem;
    color: #c4b5fd;
  }

  .settings-page-header h2 {
    margin: 0;
    font-size: 1.25rem;
    font-weight: 700;
    color: #f8fafc;
  }

  .settings-page-header p {
    margin: 0.2rem 0 0;
    font-size: 0.85rem;
    color: #94a3b8;
  }

  .settings-section-card {
    background: #10121b;
    border: 1px solid rgba(255, 255, 255, 0.08);
    border-radius: 14px;
    padding: 1.35rem;
    display: flex;
    flex-direction: column;
    gap: 1.15rem;
  }

  .settings-card-heading h3 {
    margin: 0;
    font-size: 1.05rem;
    font-weight: 600;
    color: #f1f5f9;
  }

  .settings-card-heading p {
    margin: 0.2rem 0 0;
    font-size: 0.82rem;
    color: #94a3b8;
  }

  .settings-form {
    display: flex;
    flex-direction: column;
    gap: 1rem;
    max-width: 680px;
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

  .form-field input:not(.smart-search-input),
  .form-field textarea {
    padding: 0.75rem 1rem;
    background: rgba(255, 255, 255, 0.04);
    border: 1px solid rgba(255, 255, 255, 0.1);
    border-radius: 10px;
    color: #ffffff;
    font-size: 0.9rem;
    outline: none;
    transition: border-color 0.2s ease;
  }

  .form-field input:not(.smart-search-input):focus,
  .form-field textarea:focus {
    border-color: #8b5cf6;
  }

  .btn-save {
    padding: 0.75rem 1.5rem;
    background: #8b5cf6;
    color: #ffffff;
    border: none;
    border-radius: 10px;
    font-weight: 700;
    font-size: 0.9rem;
    cursor: pointer;
    transition: all 0.2s ease;
    align-self: flex-start;
    margin-top: 0.5rem;
  }

  .btn-save:hover {
    background: #7c3aed;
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
    margin-bottom: 1rem;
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
    margin-bottom: 1rem;
  }

  /* Team */
  .team-list {
    display: flex;
    flex-direction: column;
    gap: 0.75rem;
  }

  .team-member-item {
    display: flex;
    align-items: center;
    gap: 0.75rem;
    padding: 0.65rem 0.85rem;
    background: rgba(255, 255, 255, 0.03);
    border-radius: 10px;
  }

  .member-text {
    display: flex;
    flex-direction: column;
    flex: 1;
  }

  .member-display {
    font-size: 0.9rem;
    font-weight: 700;
    color: #ffffff;
  }

  .member-user {
    font-size: 0.75rem;
    color: #64748b;
    overflow-wrap: anywhere;
    word-break: break-word;
  }

  .role-pill {
    padding: 0.2rem 0.5rem;
    background: rgba(255, 255, 255, 0.06);
    border-radius: 4px;
    font-size: 0.72rem;
    color: #cbd5e1;
  }

  /* Works List */
  .works-list {
    display: flex;
    flex-direction: column;
    gap: 0.6rem;
  }

  .dash-work-item {
    display: flex;
    align-items: center;
    gap: 0.85rem;
    padding: 0.6rem 0.85rem;
    background: rgba(255, 255, 255, 0.03);
    border-radius: 10px;
    text-decoration: none;
    color: inherit;
    transition: all 0.2s ease;
  }

  .dash-work-item:hover {
    background: rgba(255, 255, 255, 0.07);
    transform: translateX(3px);
  }

  .work-mini-cover {
    width: 36px;
    height: 50px;
    border-radius: 6px;
    object-fit: cover;
  }

  .work-mini-placeholder {
    width: 36px;
    height: 50px;
    border-radius: 6px;
    background: #1e1b4b;
    display: flex;
    align-items: center;
    justify-content: center;
    font-size: 0.7rem;
    font-weight: 700;
    color: #c4b5fd;
  }

  .work-mini-info {
    display: flex;
    flex-direction: column;
    flex: 1;
    min-width: 0;
    gap: 0.2rem;
  }

  .work-mini-title {
    font-size: 0.92rem;
    font-weight: 700;
    color: #ffffff;
    white-space: nowrap;
    overflow: hidden;
    text-overflow: ellipsis;
  }

  .work-mini-views {
    display: inline-flex;
    align-items: center;
    gap: 0.35rem;
    font-size: 0.75rem;
    color: #94a3b8;
  }

  :global(.work-arrow) {
    color: #64748b;
  }

  /* Recent Chapters */
  .recent-chapters-list {
    display: flex;
    flex-direction: column;
    gap: 0.5rem;
  }

  .dash-ch-item {
    display: flex;
    align-items: center;
    justify-content: space-between;
    padding: 0.75rem 1rem;
    background: rgba(255, 255, 255, 0.03);
    border-radius: 8px;
    text-decoration: none;
    color: inherit;
    transition: background 0.2s ease;
  }

  .dash-ch-item:hover {
    background: rgba(255, 255, 255, 0.07);
  }

  .ch-left {
    display: flex;
    align-items: center;
    gap: 0.75rem;
  }

  .ch-work {
    font-weight: 700;
    color: #ffffff;
    font-size: 0.9rem;
  }

  .ch-num {
    padding: 0.15rem 0.45rem;
    background: rgba(139, 92, 246, 0.15);
    border-radius: 4px;
    font-size: 0.75rem;
    font-weight: 700;
    color: #c4b5fd;
  }

  .ch-right {
    display: flex;
    align-items: center;
    gap: 1rem;
    font-size: 0.78rem;
    color: #64748b;
  }

  .ch-views-count {
    display: inline-flex;
    align-items: center;
    gap: 0.3rem;
  }

  .empty-text {
    font-size: 0.88rem;
    color: #64748b;
    margin: 0;
  }

  .font-mono {
    font-family: monospace;
  }

  .text-green {
    color: #34d399 !important;
  }

  .text-red {
    color: #f87171 !important;
  }

  /* Non-member Request Tracking */
  .my-partner-requests-card {
    background: #0e111d;
    border: 1px solid rgba(255, 255, 255, 0.08);
    border-radius: 18px;
    padding: 1.75rem;
    display: flex;
    flex-direction: column;
    gap: 1.25rem;
  }

  .requests-card-header {
    display: flex;
    align-items: center;
    gap: 0.6rem;
    color: #dfc28d;
  }

  .requests-card-header h2 {
    font-size: 1.2rem;
    font-weight: 700;
    color: #ffffff;
    margin: 0;
  }

  .requests-track-list {
    display: flex;
    flex-direction: column;
    gap: 0.85rem;
  }

  .track-item {
    display: flex;
    flex-direction: column;
    gap: 0.5rem;
    padding: 1rem 1.25rem;
    background: rgba(255, 255, 255, 0.03);
    border: 1px solid rgba(255, 255, 255, 0.06);
    border-radius: 12px;
  }

  .track-item.status-pending {
    border-color: rgba(139, 92, 246, 0.3);
  }

  .track-item.status-approved {
    border-color: rgba(16, 185, 129, 0.3);
  }

  .track-item.status-rejected {
    border-color: rgba(239, 68, 68, 0.25);
  }

  .track-header {
    display: flex;
    justify-content: space-between;
    align-items: center;
  }

  .track-scan-info {
    display: flex;
    align-items: baseline;
    gap: 0.5rem;
  }

  .track-scan-name {
    font-size: 1.05rem;
    font-weight: 800;
    color: #ffffff;
  }

  .track-scan-slug {
    font-size: 0.82rem;
    color: #8c899e;
  }

  .track-desc {
    font-size: 0.85rem;
    color: #94a3b8;
    margin: 0;
  }

  .track-rejection-msg {
    display: flex;
    align-items: center;
    gap: 0.5rem;
    padding: 0.5rem 0.75rem;
    background: rgba(239, 68, 68, 0.1);
    border: 1px solid rgba(239, 68, 68, 0.25);
    border-radius: 8px;
    color: #fca5a5;
    font-size: 0.82rem;
  }

  .track-approved-msg {
    display: flex;
    align-items: center;
    gap: 0.5rem;
    padding: 0.5rem 0.75rem;
    background: rgba(16, 185, 129, 0.1);
    border: 1px solid rgba(16, 185, 129, 0.25);
    border-radius: 8px;
    color: #6ee7b7;
    font-size: 0.82rem;
  }

  .track-pending-msg {
    display: flex;
    align-items: center;
    gap: 0.5rem;
    padding: 0.5rem 0.75rem;
    background: rgba(139, 92, 246, 0.1);
    border: 1px solid rgba(139, 92, 246, 0.25);
    border-radius: 8px;
    color: #c4b5fd;
    font-size: 0.82rem;
  }

  .track-date {
    font-size: 0.75rem;
    color: #64748b;
    align-self: flex-end;
  }

  /* In-Platform Application Form Card */
  .partner-form-card {
    background: radial-gradient(circle at top right, rgba(139, 92, 246, 0.1), transparent 60%), #0e111d;
    border: 1px solid rgba(255, 255, 255, 0.08);
    border-radius: 20px;
    padding: 2.2rem;
  }

  .partner-form-header {
    display: flex;
    align-items: flex-start;
    gap: 1rem;
    margin-bottom: 1.5rem;
  }

  .partner-form-header h2 {
    font-size: 1.4rem;
    font-weight: 800;
    color: #ffffff;
    margin: 0 0 0.25rem;
  }

  .partner-form-header p {
    font-size: 0.9rem;
    color: #94a3b8;
    margin: 0;
  }

  .accent-icon {
    color: #dfc28d;
    margin-top: 3px;
  }

  .partner-request-form {
    display: flex;
    flex-direction: column;
    gap: 1.2rem;
  }

  .form-row {
    display: flex;
    gap: 1rem;
    flex-wrap: wrap;
  }

  .flex-1 {
    flex: 1;
    min-width: 220px;
  }

  .form-actions-bar {
    display: flex;
    justify-content: flex-end;
    margin-top: 0.5rem;
  }

  .btn-submit-request {
    display: inline-flex;
    align-items: center;
    gap: 0.6rem;
    padding: 0.85rem 2rem;
    background: linear-gradient(135deg, #8b5cf6, #7c3aed);
    color: #ffffff;
    border: none;
    border-radius: 12px;
    font-weight: 700;
    font-size: 0.92rem;
    cursor: pointer;
    transition: all 0.2s ease;
  }

  .btn-submit-request:hover:not(:disabled) {
    background: linear-gradient(135deg, #9333ea, #8b5cf6);
    transform: translateY(-1px);
    box-shadow: 0 6px 20px rgba(139, 92, 246, 0.4);
  }

  .btn-submit-request:disabled {
    opacity: 0.6;
    cursor: not-allowed;
  }

  /* Member Team Section Controls & Invites */
  .space-between {
    justify-content: space-between;
  }

  .section-title-wrap {
    display: flex;
    align-items: center;
    gap: 0.6rem;
  }

  .btn-sm-action {
    display: inline-flex;
    align-items: center;
    gap: 0.4rem;
    padding: 0.48rem 0.95rem;
    background: rgba(139, 92, 246, 0.16);
    border: 1px solid rgba(139, 92, 246, 0.38);
    color: #ddd6fe;
    border-radius: 8px;
    font-size: 0.8rem;
    font-weight: 700;
    white-space: nowrap;
    flex-shrink: 0;
    cursor: pointer;
    transition: all 0.15s ease;
  }

  .btn-sm-action:hover {
    background: rgba(139, 92, 246, 0.25);
    color: #ffffff;
  }

  .created-invite-banner {
    background: rgba(16, 185, 129, 0.1);
    border: 1px solid rgba(16, 185, 129, 0.3);
    border-radius: 12px;
    padding: 1rem 1.25rem;
    margin-bottom: 1.25rem;
    display: flex;
    flex-direction: column;
    gap: 0.6rem;
  }

  .invite-banner-header {
    display: flex;
    align-items: center;
    gap: 0.5rem;
    color: #6ee7b7;
    font-weight: 700;
    font-size: 0.88rem;
  }

  .invite-copy-group {
    display: flex;
    gap: 0.5rem;
  }

  .invite-copy-input {
    flex: 1;
    background: rgba(0, 0, 0, 0.4);
    border: 1px solid rgba(255, 255, 255, 0.1);
    border-radius: 8px;
    padding: 0.5rem 0.8rem;
    color: #ffffff;
    font-size: 0.85rem;
    outline: none;
  }

  .btn-copy-action {
    display: inline-flex;
    align-items: center;
    gap: 0.4rem;
    padding: 0.5rem 1rem;
    background: #10b981;
    color: #ffffff;
    border: none;
    border-radius: 8px;
    font-size: 0.82rem;
    font-weight: 700;
    cursor: pointer;
    transition: background 0.15s ease;
  }

  .btn-copy-action:hover {
    background: #059669;
  }

  .invite-hint-txt {
    font-size: 0.75rem;
    color: #94a3b8;
  }

  .active-invites-block {
    margin-bottom: 1.25rem;
    padding-bottom: 1.25rem;
    border-bottom: 1px solid rgba(255, 255, 255, 0.06);
  }

  .sub-section-title {
    display: block;
    font-size: 0.8rem;
    font-weight: 700;
    text-transform: uppercase;
    letter-spacing: 0.05em;
    color: #8c899e;
    margin-bottom: 0.75rem;
  }

  .invites-list {
    display: flex;
    flex-direction: column;
    gap: 0.5rem;
  }

  .active-invite-item {
    display: flex;
    justify-content: space-between;
    align-items: center;
    flex-wrap: wrap;
    gap: 0.5rem;
    padding: 0.6rem 0.85rem;
    background: rgba(255, 255, 255, 0.025);
    border: 1px solid rgba(255, 255, 255, 0.05);
    border-radius: 8px;
  }

  .invite-extra-label {
    font-size: 0.8rem;
    font-weight: 600;
    color: #cbd5e1;
  }

  .invite-extra-grid {
    display: flex;
    flex-wrap: wrap;
    gap: 0.45rem;
    margin-top: 0.25rem;
  }

  .invite-extra-chip {
    display: inline-flex;
    align-items: center;
    gap: 0.35rem;
    padding: 0.32rem 0.6rem;
    border-radius: 8px;
    background: rgba(255, 255, 255, 0.04);
    border: 1px solid rgba(255, 255, 255, 0.12);
    color: #cbd5e1;
    font-size: 0.78rem;
    font-weight: 600;
    cursor: pointer;
  }

  .invite-extra-chip.is-checked {
    background: rgba(139, 92, 246, 0.2);
    border-color: rgba(167, 139, 250, 0.5);
    color: #ede9fe;
  }

  .invite-extra-chip input {
    accent-color: #8b5cf6;
  }

  .invite-info-left {
    display: flex;
    align-items: center;
    gap: 0.6rem;
  }

  .invite-role-tag {
    font-size: 0.75rem;
    font-weight: 700;
    color: #c4b5fd;
    background: rgba(139, 92, 246, 0.15);
    padding: 2px 6px;
    border-radius: 4px;
  }

  .invite-exp-tag {
    display: inline-flex;
    align-items: center;
    gap: 0.3rem;
    font-size: 0.75rem;
    color: #94a3b8;
  }

  .invite-actions-right {
    display: flex;
    align-items: center;
    gap: 0.4rem;
  }

  .btn-icon-sq {
    display: flex;
    align-items: center;
    justify-content: center;
    width: 28px;
    height: 28px;
    border-radius: 6px;
    background: rgba(255, 255, 255, 0.06);
    border: none;
    color: #cbd5e1;
    cursor: pointer;
    transition: all 0.15s ease;
  }

  .btn-icon-sq:hover {
    background: rgba(255, 255, 255, 0.1);
    color: #ffffff;
  }

  .btn-revoke-sq {
    display: flex;
    align-items: center;
    justify-content: center;
    width: 28px;
    height: 28px;
    border-radius: 6px;
    background: rgba(239, 68, 68, 0.12);
    border: 1px solid rgba(239, 68, 68, 0.25);
    color: #f87171;
    cursor: pointer;
    transition: all 0.15s ease;
  }

  .btn-revoke-sq:hover {
    background: rgba(239, 68, 68, 0.22);
  }

  .member-controls {
    display: flex;
    align-items: center;
    gap: 0.5rem;
  }

  .role-form {
    margin: 0;
  }

  .role-select {
    background: rgba(0, 0, 0, 0.4);
    border: 1px solid rgba(255, 255, 255, 0.12);
    border-radius: 6px;
    color: #cbd5e1;
    font-size: 0.75rem;
    padding: 3px 6px;
    outline: none;
  }

  .btn-icon-member {
    display: flex;
    align-items: center;
    justify-content: center;
    width: 30px;
    height: 30px;
    border-radius: 6px;
    background: rgba(255, 255, 255, 0.04);
    border: 1px solid rgba(255, 255, 255, 0.08);
    cursor: pointer;
    transition: all 0.15s ease;
  }

  .btn-icon-member.crown {
    color: #dfc28d;
  }

  .btn-icon-member.crown:hover {
    background: rgba(223, 194, 141, 0.15);
    border-color: rgba(223, 194, 141, 0.35);
  }

  .btn-icon-member.remove {
    color: #f87171;
  }

  .btn-icon-member.remove:hover {
    background: rgba(239, 68, 68, 0.15);
    border-color: rgba(239, 68, 68, 0.35);
  }

  .role-pill.is-owner {
    background: rgba(223, 194, 141, 0.15);
    border: 1px solid rgba(223, 194, 141, 0.35);
    color: #dfc28d;
    font-weight: 700;
  }

  /* Project Requests Tracker */
  .project-requests-block {
    margin-top: 1.5rem;
    padding-top: 1.25rem;
    border-top: 1px solid rgba(255, 255, 255, 0.06);
  }

  .proj-requests-list {
    display: flex;
    flex-direction: column;
    gap: 0.6rem;
  }

  .proj-req-item {
    display: flex;
    align-items: center;
    gap: 0.85rem;
    padding: 0.75rem 1rem;
    background: rgba(255, 255, 255, 0.03);
    border: 1px solid rgba(255, 255, 255, 0.05);
    border-radius: 10px;
  }

  .proj-cover-mini {
    width: 36px;
    height: 50px;
    border-radius: 6px;
    object-fit: cover;
  }

  .proj-cover-fallback {
    width: 36px;
    height: 50px;
    border-radius: 6px;
    background: #1a1d2e;
    display: flex;
    align-items: center;
    justify-content: center;
    font-size: 0.7rem;
    font-weight: 700;
    color: #8c899e;
  }

  .proj-info {
    display: flex;
    flex-direction: column;
    flex: 1;
    gap: 0.2rem;
  }

  .proj-title {
    font-size: 0.9rem;
    font-weight: 700;
    color: #ffffff;
  }

  .proj-msg {
    font-size: 0.78rem;
    color: #94a3b8;
    font-style: italic;
  }

  .proj-rejection-note {
    display: inline-flex;
    align-items: center;
    gap: 0.3rem;
    font-size: 0.75rem;
    color: #fca5a5;
  }

  .status-pill {
    font-size: 0.72rem;
    font-weight: 700;
    padding: 2px 8px;
    border-radius: 4px;
  }

  .status-pill.status-pending {
    background: rgba(139, 92, 246, 0.15);
    color: #c4b5fd;
    border: 1px solid rgba(139, 92, 246, 0.3);
  }

  .status-pill.status-approved {
    background: rgba(16, 185, 129, 0.15);
    color: #34d399;
    border: 1px solid rgba(16, 185, 129, 0.3);
  }

  .status-pill.status-rejected {
    background: rgba(239, 68, 68, 0.15);
    color: #f87171;
    border: 1px solid rgba(239, 68, 68, 0.3);
  }

  /* Modals */
  .modal-backdrop {
    position: fixed;
    inset: 0;
    background: rgba(0, 0, 0, 0.75);
    backdrop-filter: blur(8px);
    display: flex;
    align-items: flex-start;
    justify-content: center;
    overflow-y: auto;
    z-index: 1200;
    padding: 90px 16px 24px;
    box-sizing: border-box;
  }

  .modal-card {
    background: #0f121d;
    border: 1px solid rgba(255, 255, 255, 0.1);
    border-radius: 18px;
    width: 100%;
    max-width: 560px;
    max-height: calc(100dvh - 116px);
    overflow-y: auto;
    margin: auto;
    padding: 24px;
    box-sizing: border-box;
    box-shadow: 0 20px 50px rgba(0, 0, 0, 0.8);
  }

  .mini-modal {
    max-width: 480px;
  }

  .modal-header {
    display: flex;
    justify-content: space-between;
    align-items: center;
    margin-bottom: 1.25rem;
  }

  .modal-title {
    font-size: 1.2rem;
    font-weight: 800;
    color: #ffffff;
    margin: 0;
  }

  .btn-close-modal {
    background: transparent;
    border: none;
    color: #8c899e;
    cursor: pointer;
    padding: 4px;
  }

  .btn-close-modal:hover {
    color: #ffffff;
  }

  .modal-form {
    display: flex;
    flex-direction: column;
    gap: 1rem;
  }

  /* ========================================================
     SMART WORK SEARCH MODAL (RODADA 22)
     ======================================================== */
  .project-search-modal {
    max-width: 580px;
    width: 94%;
    max-height: min(90vh, 720px);
    display: flex;
    flex-direction: column;
    overflow: hidden;
    border: 1px solid rgba(139, 92, 246, 0.35);
    box-shadow: 0 20px 50px rgba(0, 0, 0, 0.7), 0 0 30px rgba(139, 92, 246, 0.15);
    background: #0b0f17;
    border-radius: 14px;
    padding: 0;
  }
  .project-search-modal .modal-header {
    padding: 1.25rem 1.25rem 0.75rem;
    border-bottom: 1px solid rgba(255, 255, 255, 0.06);
    flex-shrink: 0;
  }
  .modal-subtitle {
    margin: 0;
    padding: 0.5rem 1.25rem 0;
    font-size: 13px;
    color: #94a3b8;
    line-height: 1.45;
    flex-shrink: 0;
  }
  .modal-title-wrap {
    display: flex;
    align-items: center;
    gap: 8px;
  }
  .project-search-modal .modal-form {
    display: flex;
    flex-direction: column;
    flex: 1;
    min-height: 0;
    overflow-y: auto;
    -webkit-overflow-scrolling: touch;
    padding: 1rem 1.25rem 1.25rem;
    gap: 1.1rem;
  }
  .project-search-modal .modal-actions {
    position: sticky;
    bottom: 0;
    background: #0b0f17;
    padding: 0.75rem 1.25rem calc(0.75rem + env(safe-area-inset-bottom, 0px));
    border-top: 1px solid rgba(255, 255, 255, 0.08);
    display: flex;
    justify-content: flex-end;
    gap: 0.75rem;
    z-index: 10;
    flex-shrink: 0;
  }
  .project-search-modal .modal-actions .btn-secondary,
  .project-search-modal .modal-actions .btn-primary {
    padding: 0.65rem 1.25rem;
    font-size: 0.85rem;
    border-radius: 9px;
    white-space: nowrap;
    display: inline-flex;
    align-items: center;
    justify-content: center;
    gap: 0.4rem;
  }

  .project-search-modal .form-textarea {
    width: 100%;
    min-height: 86px;
    padding: 0.75rem 0.95rem;
    background: #0f1420;
    border: 1px solid rgba(255, 255, 255, 0.12);
    border-radius: 9px;
    color: #ffffff;
    font-size: 13.5px;
    line-height: 1.5;
    outline: none;
    resize: vertical;
    box-sizing: border-box;
    transition: border-color 0.15s ease, box-shadow 0.15s ease;
  }
  .project-search-modal .form-textarea::placeholder {
    color: #64748b;
    opacity: 0.95;
    font-size: 13px;
    line-height: 1.45;
  }
  .project-search-modal .form-textarea:focus {
    border-color: #8b5cf6;
    box-shadow: 0 0 0 3px rgba(139, 92, 246, 0.25);
  }

  /* Robust Specificity & Search Field Architecture */
  .form-field .search-input-wrap,
  .search-input-wrap {
    position: relative;
    display: flex;
    align-items: center;
    width: 100%;
  }

  .form-field .search-input-wrap .search-icon,
  .search-input-wrap .search-icon {
    position: absolute;
    left: 14px;
    top: 50%;
    transform: translateY(-50%);
    pointer-events: none;
    z-index: 2;
    color: #8c899e;
    width: 16px;
    height: 16px;
    display: flex;
    align-items: center;
    justify-content: center;
  }

  .form-field .search-input-wrap .smart-search-input {
    width: 100%;
    height: 44px;
    box-sizing: border-box;
    padding: 0 44px 0 44px;
    border-radius: 9px;
    background: #0f1420;
    border: 1px solid rgba(255, 255, 255, 0.12);
    color: #ffffff;
    font-size: 14px;
    line-height: 44px;
    outline: none;
    transition: border-color 0.15s ease, box-shadow 0.15s ease;
  }

  .form-field .search-input-wrap .smart-search-input:focus {
    border-color: #8b5cf6;
    box-shadow: 0 0 0 3px rgba(139, 92, 246, 0.25);
    outline: none;
  }

  .search-spinner-pill {
    position: absolute;
    right: 12px;
    font-size: 11px;
    color: #c084fc;
    background: rgba(139, 92, 246, 0.15);
    border: 1px solid rgba(139, 92, 246, 0.25);
    padding: 2px 8px;
    border-radius: 999px;
    pointer-events: none;
  }

  .search-feedback-box {
    margin-top: 8px;
    padding: 10px 14px;
    border-radius: 8px;
    font-size: 12.5px;
  }
  .search-feedback-box.loading {
    background: rgba(255, 255, 255, 0.04);
    color: #94a3b8;
  }
  .search-feedback-box.error {
    background: rgba(239, 68, 68, 0.1);
    color: #f87171;
    border: 1px solid rgba(239, 68, 68, 0.25);
  }
  .search-feedback-box.empty {
    background: rgba(255, 255, 255, 0.03);
    color: #94a3b8;
    border: 1px dashed rgba(255, 255, 255, 0.1);
  }

  .search-results-list {
    margin-top: 8px;
    max-height: 240px;
    overflow-y: auto;
    overscroll-behavior: contain;
    -webkit-overflow-scrolling: touch;
    display: flex;
    flex-direction: column;
    gap: 6px;
    border-radius: 10px;
    background: rgba(10, 14, 22, 0.85);
    border: 1px solid rgba(255, 255, 255, 0.08);
    padding: 6px 6px 12px;
  }
  .search-result-item {
    display: flex;
    align-items: center;
    gap: 12px;
    padding: 8px 10px;
    border-radius: 8px;
    background: transparent;
    border: 1px solid transparent;
    text-align: left;
    cursor: pointer;
    transition: all 0.14s ease;
    width: 100%;
  }
  .search-result-item:hover:not(:disabled) {
    background: rgba(139, 92, 246, 0.08);
    border-color: rgba(139, 92, 246, 0.3);
  }
  .search-result-item:disabled {
    opacity: 0.6;
    cursor: not-allowed;
  }
  .result-cover-box {
    width: 44px;
    aspect-ratio: 3 / 4;
    border-radius: 6px;
    overflow: hidden;
    flex-shrink: 0;
    background: #090c13;
    position: relative;
  }
  .result-cover-img {
    width: 100%;
    height: 100%;
    object-fit: cover;
    display: block;
    font-size: 0;
    color: transparent;
  }
  .result-cover-fallback {
    width: 100%;
    height: 100%;
    display: flex;
    flex-direction: column;
    align-items: center;
    justify-content: center;
    background: linear-gradient(135deg, #111827 0%, #1e1b4b 100%);
    border: 1px solid rgba(139, 92, 246, 0.2);
    gap: 2px;
  }
  .result-cover-fallback .fallback-icon {
    color: #a5b4fc;
  }
  .result-cover-fallback .fallback-brand {
    font-size: 7.5px;
    font-weight: 800;
    letter-spacing: 0.08em;
    color: #818cf8;
  }
  .result-info-box {
    flex: 1;
    min-width: 0;
    display: flex;
    flex-direction: column;
    gap: 3px;
  }
  .result-top-line {
    display: flex;
    align-items: flex-start;
    justify-content: space-between;
    gap: 8px;
    width: 100%;
  }
  .result-title {
    font-size: 13.5px;
    font-weight: 700;
    color: #f1f5f9;
    line-height: 1.35;
    display: -webkit-box;
    -webkit-line-clamp: 2;
    -webkit-box-orient: vertical;
    overflow: hidden;
    word-break: break-word;
    flex: 1;
    min-width: 0;
  }
  .result-badge {
    font-size: 10px;
    font-weight: 700;
    padding: 2px 7px;
    border-radius: 4px;
    white-space: nowrap;
    flex-shrink: 0;
  }
  .result-badge.available {
    background: rgba(34, 197, 94, 0.15);
    color: #4ade80;
    border: 1px solid rgba(34, 197, 94, 0.3);
  }
  .result-badge.linked {
    background: rgba(245, 158, 11, 0.15);
    color: #fbbf24;
    border: 1px solid rgba(245, 158, 11, 0.3);
  }
  .result-badge.pending {
    background: rgba(6, 182, 212, 0.15);
    color: #22d3ee;
    border: 1px solid rgba(6, 182, 212, 0.3);
  }
  .result-aliases {
    font-size: 11px;
    color: #64748b;
    white-space: nowrap;
    overflow: hidden;
    text-overflow: ellipsis;
  }
  .result-matched-pill {
    display: inline-flex;
    align-items: center;
    gap: 4px;
    font-size: 11px;
    color: #c084fc;
    background: rgba(139, 92, 246, 0.12);
    border: 1px solid rgba(139, 92, 246, 0.25);
    padding: 2px 7px;
    border-radius: 4px;
    margin-top: 1px;
    max-width: 100%;
    overflow: hidden;
    text-overflow: ellipsis;
    white-space: nowrap;
  }
  .result-matched-pill .match-tag {
    font-weight: 700;
    color: #a855f7;
    flex-shrink: 0;
  }
  .result-matched-pill .match-value {
    overflow: hidden;
    text-overflow: ellipsis;
    white-space: nowrap;
  }
  .result-meta-line {
    display: flex;
    align-items: center;
    gap: 6px;
    font-size: 11.5px;
    color: #94a3b8;
  }
  .result-dot {
    color: #475569;
  }

  @media (max-width: 520px) {
    .result-top-line {
      flex-direction: column;
      align-items: flex-start;
      gap: 3px;
    }
    .result-badge {
      font-size: 9.5px;
      padding: 1px 6px;
    }
    .project-search-modal {
      width: 96%;
      max-height: calc(100dvh - 20px);
      border-radius: 12px;
    }
    .project-search-modal .modal-form {
      padding: 0.85rem 1rem 1rem;
      gap: 0.9rem;
    }
    .project-search-modal .form-textarea {
      min-height: 82px;
      font-size: 13px;
      padding: 0.7rem 0.85rem;
    }
    .search-results-list {
      max-height: 215px;
      padding-bottom: 14px;
    }
    .form-field .search-input-wrap .smart-search-input {
      font-size: 13.5px;
    }
    .project-search-modal .modal-actions {
      padding: 0.65rem 1rem calc(0.65rem + env(safe-area-inset-bottom, 0px));
      gap: 0.5rem;
    }
    .project-search-modal .modal-actions .btn-secondary,
    .project-search-modal .modal-actions .btn-primary {
      flex: 1;
      justify-content: center;
      padding: 0.6rem 0.65rem;
      font-size: 0.8rem;
      min-height: 42px;
    }
  }

  @media (max-width: 360px) {
    .project-search-modal .modal-actions {
      flex-direction: column-reverse;
      gap: 0.5rem;
    }
    .project-search-modal .modal-actions .btn-secondary,
    .project-search-modal .modal-actions .btn-primary {
      width: 100%;
      min-height: 44px;
    }
  }

  .selected-work-highlight {
    display: flex;
    align-items: center;
    justify-content: space-between;
    gap: 12px;
    padding: 12px 14px;
    border-radius: 10px;
    background: rgba(34, 197, 94, 0.08);
    border: 1px solid rgba(34, 197, 94, 0.35);
  }
  .selected-work-left {
    display: flex;
    align-items: center;
    gap: 12px;
    min-width: 0;
  }
  .selected-work-cover-box {
    width: 48px;
    aspect-ratio: 3 / 4;
    border-radius: 6px;
    overflow: hidden;
    flex-shrink: 0;
    background: #090c13;
  }
  .selected-work-cover {
    width: 100%;
    height: 100%;
    object-fit: cover;
    display: block;
    font-size: 0;
    color: transparent;
  }
  .selected-work-details {
    display: flex;
    flex-direction: column;
    gap: 2px;
    min-width: 0;
  }
  .selected-work-label {
    font-size: 11px;
    font-weight: 700;
    display: inline-flex;
    align-items: center;
    gap: 4px;
  }
  .selected-work-title {
    font-size: 14px;
    font-weight: 750;
    color: #f8fafc;
    line-height: 1.35;
    display: -webkit-box;
    -webkit-line-clamp: 2;
    -webkit-box-orient: vertical;
    overflow: hidden;
    word-break: break-word;
  }
  .selected-work-meta {
    display: flex;
    align-items: center;
    gap: 6px;
    font-size: 11.5px;
    color: #94a3b8;
  }
  .btn-change-work {
    padding: 6px 12px;
    min-height: 36px;
    border-radius: 6px;
    background: rgba(255, 255, 255, 0.06);
    border: 1px solid rgba(255, 255, 255, 0.12);
    color: #cbd5e1;
    font-size: 11.5px;
    font-weight: 650;
    cursor: pointer;
    white-space: nowrap;
    transition: all 0.14s ease;
  }
  .btn-change-work:hover {
    background: rgba(255, 255, 255, 0.12);
    color: #ffffff;
  }

  .form-select {
    background: rgba(0, 0, 0, 0.4);
    border: 1px solid rgba(255, 255, 255, 0.12);
    border-radius: 10px;
    padding: 0.75rem 1rem;
    color: #ffffff;
    font-size: 0.9rem;
    outline: none;
    transition: border-color 0.2s ease;
  }

  .form-select:focus {
    border-color: #8b5cf6;
  }

  .modal-actions {
    display: flex;
    justify-content: flex-end;
    flex-wrap: wrap;
    gap: 0.75rem;
    margin-top: 0.5rem;
    padding-top: 1rem;
    border-top: 1px solid rgba(255, 255, 255, 0.06);
  }

  @media (max-width: 420px) {
    .modal-card {
      padding: 18px 14px;
    }
    .modal-actions {
      flex-direction: column-reverse;
      align-items: stretch;
    }
    .modal-actions > button {
      width: 100%;
      justify-content: center;
    }
  }

  .btn-danger-action {
    display: inline-flex;
    align-items: center;
    gap: 0.5rem;
    padding: 0.75rem 1.5rem;
    background: #ef4444;
    color: #ffffff;
    border: none;
    border-radius: 10px;
    font-weight: 700;
    font-size: 0.88rem;
    cursor: pointer;
    transition: background 0.2s ease;
  }

  .btn-danger-action:hover:not(:disabled) {
    background: #dc2626;
  }

  .btn-danger-action:disabled {
    opacity: 0.6;
    cursor: not-allowed;
  }

  .warning-alert-box {
    display: flex;
    gap: 1rem;
    padding: 1rem;
    background: rgba(245, 158, 11, 0.1);
    border: 1px solid rgba(245, 158, 11, 0.3);
    border-radius: 12px;
    color: #fde68a;
    font-size: 0.85rem;
    line-height: 1.5;
  }

  .warning-alert-box strong {
    display: block;
    font-size: 0.9rem;
    margin-bottom: 0.25rem;
    color: #fbbf24;
  }

  .warning-alert-box p {
    margin: 0;
    color: #fde68a;
  }

  .warning-alert-box.danger {
    background: rgba(239, 68, 68, 0.1);
    border-color: rgba(239, 68, 68, 0.3);
  }

  .warning-alert-box.danger strong {
    color: #f87171;
  }

  .warning-alert-box.danger p {
    color: #fca5a5;
  }

  /* Transfer Alert Card */
  .transfer-alert-card {
    display: flex;
    align-items: center;
    justify-content: space-between;
    gap: 1.5rem;
    background: linear-gradient(135deg, rgba(223, 194, 141, 0.15) 0%, rgba(18, 20, 32, 0.95) 100%);
    border: 1px solid rgba(223, 194, 141, 0.4);
    box-shadow: 0 8px 32px rgba(223, 194, 141, 0.1);
    border-radius: 16px;
    padding: 1.25rem 1.5rem;
    margin-bottom: 2rem;
  }

  .transfer-alert-left {
    display: flex;
    align-items: center;
    gap: 1.25rem;
  }

  .transfer-icon-ring {
    width: 48px;
    height: 48px;
    border-radius: 50%;
    background: rgba(223, 194, 141, 0.2);
    border: 1px solid rgba(223, 194, 141, 0.4);
    color: #dfc28d;
    display: flex;
    align-items: center;
    justify-content: center;
    flex-shrink: 0;
  }

  .transfer-alert-text h3 {
    font-size: 1.05rem;
    font-weight: 800;
    color: #fef08a;
    margin: 0 0 0.25rem 0;
  }

  .transfer-alert-text p {
    font-size: 0.88rem;
    color: #cbd5e1;
    margin: 0;
  }

  .transfer-alert-actions {
    display: flex;
    align-items: center;
    gap: 0.75rem;
    flex-shrink: 0;
  }

  .btn-transfer-accept {
    display: inline-flex;
    align-items: center;
    gap: 0.4rem;
    background: #10b981;
    color: #ffffff;
    font-size: 0.85rem;
    font-weight: 700;
    padding: 0.6rem 1.1rem;
    border-radius: 8px;
    border: none;
    cursor: pointer;
    transition: background 0.15s ease;
  }

  .btn-transfer-accept:hover {
    background: #059669;
  }

  .btn-transfer-reject {
    display: inline-flex;
    align-items: center;
    gap: 0.4rem;
    background: rgba(239, 68, 68, 0.12);
    border: 1px solid rgba(239, 68, 68, 0.3);
    color: #fca5a5;
    font-size: 0.85rem;
    font-weight: 700;
    padding: 0.6rem 1.1rem;
    border-radius: 8px;
    cursor: pointer;
    transition: all 0.15s ease;
  }

  .btn-transfer-reject:hover {
    background: rgba(239, 68, 68, 0.25);
    color: #ffffff;
  }

  /* Status and Action Buttons */
  .track-status-cell,
  .proj-actions-cell {
    display: flex;
    align-items: center;
    gap: 0.5rem;
  }

  .btn-cancel-req {
    font-size: 0.72rem;
    font-weight: 600;
    padding: 0.25rem 0.6rem;
    background: rgba(239, 68, 68, 0.1);
    border: 1px solid rgba(239, 68, 68, 0.25);
    color: #fca5a5;
    border-radius: 6px;
    cursor: pointer;
    transition: all 0.15s ease;
  }

  .btn-cancel-req:hover {
    background: rgba(239, 68, 68, 0.2);
    border-color: rgba(239, 68, 68, 0.4);
    color: #ffffff;
  }

  /* Pending Transfers Block */
  .pending-transfers-block {
    margin-bottom: 1.25rem;
    padding-bottom: 1.25rem;
    border-bottom: 1px solid rgba(255, 255, 255, 0.06);
  }

  .pending-transfer-item {
    display: flex;
    align-items: center;
    justify-content: space-between;
    gap: 0.75rem;
    padding: 0.65rem 0.85rem;
    background: rgba(223, 194, 141, 0.06);
    border: 1px solid rgba(223, 194, 141, 0.15);
    border-radius: 8px;
  }

  .transfer-to-info {
    display: flex;
    flex-direction: column;
    gap: 0.15rem;
    font-size: 0.82rem;
    color: #ffffff;
  }

  .transfer-to-sub {
    font-size: 0.72rem;
    color: #dfc28d;
  }

  /* Work Rows and Project Status Selector */
  .dash-work-row {
    display: flex;
    align-items: center;
    justify-content: space-between;
    gap: 0.75rem;
    padding: 0.65rem 0.85rem;
    background: rgba(255, 255, 255, 0.03);
    border-radius: 10px;
    border: 1px solid rgba(255, 255, 255, 0.05);
  }

  .dash-work-row .dash-work-item {
    flex: 1;
    min-width: 0;
    display: flex;
    align-items: center;
    gap: 0.75rem;
    text-decoration: none;
    background: transparent;
    padding: 0;
  }

  .dash-work-row .dash-work-item:hover {
    background: transparent;
    transform: none;
  }

  .dash-work-status-cell {
    display: flex;
    align-items: center;
    gap: 0.65rem;
    flex-shrink: 0;
  }

  .work-arrow-link {
    display: inline-flex;
    align-items: center;
    justify-content: center;
    color: #64748b;
    padding: 0.25rem;
    border-radius: 4px;
    transition: color 0.15s ease;
  }

  .work-arrow-link:hover {
    color: #dfc28d;
  }

  @media (max-width: 640px) {
    .dash-work-row {
      flex-direction: column;
      align-items: stretch;
      gap: 0.65rem;
    }
    .dash-work-status-cell {
      justify-content: space-between;
      width: 100%;
    }
  }

  .project-status-select {
    font-size: 0.75rem;
    font-weight: 700;
    padding: 0.35rem 0.65rem;
    border-radius: 6px;
    background: #141828;
    border: 1px solid rgba(255, 255, 255, 0.12);
    color: #e2e8f0;
    cursor: pointer;
    outline: none;
    transition: all 0.15s ease;
  }

  .project-status-select:hover {
    border-color: rgba(223, 194, 141, 0.5);
  }

  .project-status-select.status-active {
    color: #6ee7b7;
    border-color: rgba(16, 185, 129, 0.3);
    background: rgba(16, 185, 129, 0.1);
  }

  .project-status-select.status-paused {
    color: #fcd34d;
    border-color: rgba(245, 158, 11, 0.3);
    background: rgba(245, 158, 11, 0.1);
  }

  .project-status-select.status-completed {
    color: #93c5fd;
    border-color: rgba(59, 130, 246, 0.3);
    background: rgba(59, 130, 246, 0.1);
  }

  .project-status-select.status-abandoned {
    color: #fca5a5;
    border-color: rgba(239, 68, 68, 0.3);
    background: rgba(239, 68, 68, 0.1);
  }

  .status-pill.status-cancelled {
    background: rgba(100, 116, 139, 0.15);
    color: #94a3b8;
    border: 1px solid rgba(100, 116, 139, 0.3);
  }

  /* Scans 2.0 Tabs & Dashboard Elements */
  .text-purple {
    color: #c4b5fd;
  }

  .text-amber {
    color: #fbbf24;
  }

  .dash-tabs-bar {
    display: flex;
    align-items: center;
    gap: 0.5rem;
    margin-bottom: 2rem;
    padding-bottom: 0.5rem;
    border-bottom: 1px solid rgba(255, 255, 255, 0.08);
    overflow-x: auto;
    scrollbar-width: none;
  }

  .dash-tabs-bar::-webkit-scrollbar {
    display: none;
  }

  .dash-tab-btn {
    display: inline-flex;
    align-items: center;
    gap: 0.6rem;
    padding: 0.75rem 1.25rem;
    background: transparent;
    border: 1px solid transparent;
    border-radius: 12px;
    color: #94a3b8;
    font-size: 0.88rem;
    font-weight: 600;
    cursor: pointer;
    white-space: nowrap;
    transition: all 0.2s ease;
  }

  .dash-tab-btn:hover {
    color: #f1f5f9;
    background: rgba(255, 255, 255, 0.04);
  }

  .dash-tab-btn.active {
    color: #f8fafc;
    background: rgba(139, 92, 246, 0.15);
    border-color: rgba(139, 92, 246, 0.35);
  }

  .dash-tab-pill {
    font-size: 0.72rem;
    font-weight: 700;
    padding: 0.15rem 0.5rem;
    border-radius: 20px;
    background: rgba(255, 255, 255, 0.08);
    color: #cbd5e1;
  }

  .dash-tab-pill.highlight {
    background: rgba(139, 92, 246, 0.3);
    color: #e9d5ff;
  }

  .dash-tab-pill.pending-alert {
    background: #ea580c;
    color: #ffffff;
    animation: pulse 2s infinite;
  }

  /* Team Detailed Grid — balanced 2-col desktop grid with aligned card footers */
  .team-detailed-grid {
    display: grid;
    grid-template-columns: repeat(2, minmax(0, 1fr));
    gap: 1rem;
    margin-top: 1rem;
    align-items: stretch;
  }

  .member-card {
    background: #10121b;
    border: 1px solid rgba(255, 255, 255, 0.08);
    border-radius: 12px;
    padding: 1.15rem;
    display: flex;
    flex-direction: column;
    gap: 0.9rem;
    height: 100%;
    min-width: 0;
    max-width: 100%;
    box-sizing: border-box;
    overflow: hidden;
    transition: border-color 0.16s ease, background-color 0.16s ease;
  }

  .member-card:hover {
    border-color: rgba(139, 92, 246, 0.35);
    background: #141724;
  }

  .member-card-header {
    display: flex;
    align-items: center;
    gap: 0.85rem;
  }

  .member-card-info {
    display: flex;
    flex-direction: column;
    gap: 0.2rem;
    min-width: 0;
  }

  .member-name-row {
    display: flex;
    align-items: center;
    gap: 0.5rem;
    flex-wrap: wrap;
  }

  .member-card-positions {
    background: rgba(0, 0, 0, 0.2);
    border-radius: 10px;
    padding: 0.75rem 1rem;
    border: 1px solid rgba(255, 255, 255, 0.04);
  }

  .member-pos-label-row {
    display: flex;
    align-items: center;
    justify-content: space-between;
    margin-bottom: 0.5rem;
  }

  .pos-row-label {
    font-size: 0.72rem;
    font-weight: 700;
    text-transform: uppercase;
    letter-spacing: 0.05em;
    color: #64748b;
  }

  .btn-link-edit-pos {
    background: transparent;
    border: none;
    color: #dfc28d;
    font-size: 0.76rem;
    font-weight: 600;
    cursor: pointer;
    display: inline-flex;
    align-items: center;
    gap: 0.25rem;
    padding: 0;
  }

  .btn-link-edit-pos:hover {
    text-decoration: underline;
  }

  .member-positions-tags {
    display: flex;
    flex-wrap: wrap;
    gap: 0.4rem;
  }

  .pos-badge {
    font-size: 0.75rem;
    font-weight: 600;
    padding: 0.2rem 0.55rem;
    border-radius: 6px;
    background: rgba(255, 255, 255, 0.06);
    color: #cbd5e1;
    border: 1px solid rgba(255, 255, 255, 0.1);
  }

  .pos-badge.primary {
    background: rgba(139, 92, 246, 0.18);
    color: #c4b5fd;
    border-color: rgba(139, 92, 246, 0.35);
  }

  .pos-none-text {
    font-size: 0.8rem;
    color: #64748b;
    font-style: italic;
  }

  .member-card-actions {
    display: flex;
    align-items: center;
    justify-content: flex-end;
    gap: 0.5rem;
    padding-top: 0.5rem;
    border-top: 1px solid rgba(255, 255, 255, 0.04);
  }

  /* Openings Grid */
  .openings-dash-grid {
    display: grid;
    grid-template-columns: repeat(auto-fill, minmax(min(100%, 360px), 1fr));
    gap: 1.25rem;
    margin-top: 1rem;
  }

  .opening-dash-card {
    background: #10121b;
    border: 1px solid rgba(255, 255, 255, 0.08);
    border-radius: 14px;
    padding: 1.35rem;
    display: flex;
    flex-direction: column;
    gap: 0.9rem;
    transition: border-color 0.2s ease, background 0.2s ease;
  }

  .opening-dash-card:hover {
    border-color: rgba(139, 92, 246, 0.35);
    background: #141724;
  }

  .op-card-top {
    display: flex;
    align-items: center;
    justify-content: space-between;
    gap: 0.5rem;
  }

  .op-badge-cluster {
    display: flex;
    align-items: center;
    gap: 0.5rem;
  }

  .op-pos-tag {
    font-size: 0.78rem;
    font-weight: 700;
    padding: 0.25rem 0.65rem;
    border-radius: 6px;
    background: rgba(139, 92, 246, 0.15);
    color: #c4b5fd;
    border: 1px solid rgba(139, 92, 246, 0.3);
  }

  .op-card-metrics {
    display: flex;
    align-items: center;
    gap: 0.5rem;
  }

  .op-candidatos-count {
    display: inline-flex;
    align-items: center;
    gap: 0.3rem;
    font-size: 0.8rem;
    font-weight: 600;
    color: #94a3b8;
  }

  .op-pending-alert-pill {
    font-size: 0.72rem;
    font-weight: 700;
    background: rgba(234, 88, 12, 0.2);
    color: #fb923c;
    border: 1px solid rgba(234, 88, 12, 0.4);
    padding: 0.15rem 0.5rem;
    border-radius: 12px;
  }

  .op-card-title {
    font-size: 1.15rem;
    font-weight: 800;
    color: #f8fafc;
    margin: 0;
  }

  .op-card-desc {
    font-size: 0.88rem;
    color: #94a3b8;
    line-height: 1.5;
    margin: 0;
  }

  .op-meta-specs {
    display: flex;
    flex-wrap: wrap;
    gap: 0.5rem;
  }

  .op-spec-item {
    font-size: 0.78rem;
    font-weight: 600;
    color: #cbd5e1;
    background: rgba(255, 255, 255, 0.04);
    padding: 0.25rem 0.6rem;
    border-radius: 6px;
    border: 1px solid rgba(255, 255, 255, 0.06);
  }

  .op-requirements-box {
    background: rgba(0, 0, 0, 0.25);
    border-radius: 10px;
    padding: 0.85rem 1rem;
    border: 1px solid rgba(255, 255, 255, 0.04);
  }

  .op-requirements-box strong {
    display: block;
    font-size: 0.75rem;
    text-transform: uppercase;
    letter-spacing: 0.05em;
    color: #64748b;
    margin-bottom: 0.35rem;
  }

  .op-requirements-box p {
    font-size: 0.85rem;
    color: #cbd5e1;
    line-height: 1.5;
    margin: 0;
  }

  .op-card-actions-bar {
    display: flex;
    align-items: center;
    gap: 0.5rem;
    padding-top: 0.85rem;
    border-top: 1px solid rgba(255, 255, 255, 0.06);
    margin-top: auto;
    flex-wrap: wrap;
  }

  .op-card-actions-bar .btn-op-action:first-child {
    background: linear-gradient(135deg, #8b5cf6 0%, #7c3aed 100%);
    border-color: rgba(167, 139, 250, 0.45);
    color: #ffffff;
  }

  .op-card-actions-bar .btn-op-action:first-child:hover {
    filter: brightness(1.08);
    color: #ffffff;
  }

  .btn-op-action {
    display: inline-flex;
    align-items: center;
    justify-content: center;
    gap: 0.35rem;
    padding: 0.48rem 0.85rem;
    font-size: 0.8125rem;
    font-weight: 600;
    border-radius: 8px;
    border: 1px solid rgba(139, 92, 246, 0.3);
    background: rgba(139, 92, 246, 0.1);
    color: #c4b5fd;
    cursor: pointer;
    transition: all 0.2s ease;
  }

  .btn-op-action:hover {
    background: rgba(139, 92, 246, 0.2);
    color: #ffffff;
  }

  .btn-op-action.secondary {
    border-color: rgba(255, 255, 255, 0.1);
    background: rgba(255, 255, 255, 0.04);
    color: #cbd5e1;
  }

  .btn-op-action.secondary:hover {
    background: rgba(255, 255, 255, 0.08);
    color: #ffffff;
  }

  .btn-op-action.toggle {
    border-color: rgba(245, 158, 11, 0.3);
    background: rgba(245, 158, 11, 0.1);
    color: #fcd34d;
    margin-left: auto;
  }

  .btn-op-action.danger {
    border-color: rgba(239, 68, 68, 0.3);
    background: rgba(239, 68, 68, 0.1);
    color: #f87171;
  }

  .btn-op-action.danger:hover {
    background: rgba(239, 68, 68, 0.2);
    color: #ffffff;
  }

  @media (max-width: 639px) {
    .op-card-actions-bar {
      display: grid;
      grid-template-columns: repeat(3, minmax(0, 1fr));
      gap: 0.35rem;
    }

    .op-card-actions-bar > .btn-op-action:first-child {
      grid-column: 1 / -1;
      width: 100%;
    }

    .op-card-actions-bar .inline-form,
    .op-card-actions-bar .btn-op-action {
      width: 100%;
      min-width: 0;
      margin-left: 0;
      padding: 0.45rem 0.35rem;
      font-size: 0.74rem;
      white-space: nowrap;
      box-sizing: border-box;
    }
  }

  @media (max-width: 389px) {
    .opening-dash-card {
      padding: 1rem;
      min-width: 0;
      max-width: 100%;
      overflow: hidden;
    }

    .op-card-actions-bar {
      grid-template-columns: repeat(2, minmax(0, 1fr));
      gap: 0.4rem;
    }

    .op-card-actions-bar > .inline-form:last-child {
      grid-column: 1 / -1;
    }
  }

  /* Filter Pills */
  .filter-pills-row {
    display: flex;
    align-items: center;
    gap: 0.4rem;
    flex-wrap: wrap;
  }

  .filter-pill {
    padding: 0.35rem 0.75rem;
    font-size: 0.8rem;
    font-weight: 600;
    border-radius: 8px;
    background: rgba(255, 255, 255, 0.04);
    border: 1px solid rgba(255, 255, 255, 0.08);
    color: #94a3b8;
    cursor: pointer;
    transition: all 0.2s ease;
  }

  .filter-pill:hover {
    background: rgba(255, 255, 255, 0.08);
    color: #f1f5f9;
  }

  .filter-pill.active {
    background: rgba(139, 92, 246, 0.2);
    border-color: rgba(139, 92, 246, 0.4);
    color: #f8fafc;
  }

  /* Applications Grid */
  .applications-grid {
    display: grid;
    grid-template-columns: repeat(auto-fill, minmax(min(100%, 360px), 1fr));
    gap: 1.25rem;
    margin-top: 1.25rem;
    align-items: stretch;
  }

  .app-card {
    background: #10121b;
    border: 1px solid rgba(255, 255, 255, 0.08);
    border-radius: 14px;
    padding: 1.25rem;
    display: flex;
    flex-direction: column;
    gap: 0.9rem;
    min-width: 0;
    max-width: 100%;
    overflow: hidden;
    transition: border-color 0.2s ease, background 0.2s ease;
  }

  .app-card:hover {
    border-color: rgba(139, 92, 246, 0.35);
    background: #141724;
  }

  .app-card-header {
    display: flex;
    align-items: flex-start;
    justify-content: space-between;
    flex-wrap: wrap;
    gap: 0.75rem;
  }

  .applicant-profile-row {
    display: flex;
    align-items: center;
    gap: 0.75rem;
    min-width: 0;
    flex: 1 1 200px;
  }

  .applicant-names {
    display: flex;
    flex-direction: column;
    gap: 0.15rem;
    min-width: 0;
    overflow-wrap: anywhere;
  }

  .applicant-link {
    text-decoration: none;
    color: inherit;
  }

  .applicant-link strong {
    font-size: 0.95rem;
    color: #f8fafc;
  }

  .applicant-user {
    font-size: 0.8rem;
    color: #64748b;
    display: block;
  }

  .app-timestamp {
    font-size: 0.72rem;
    color: #475569;
  }

  .app-status-badge-wrap {
    display: flex;
    flex-direction: column;
    align-items: flex-end;
    gap: 0.35rem;
  }

  .app-pos-tag {
    font-size: 0.75rem;
    font-weight: 700;
    padding: 0.2rem 0.55rem;
    border-radius: 6px;
    background: rgba(139, 92, 246, 0.15);
    color: #c4b5fd;
    border: 1px solid rgba(139, 92, 246, 0.3);
  }

  .app-opening-ref {
    font-size: 0.8rem;
    color: #94a3b8;
    padding-bottom: 0.5rem;
    border-bottom: 1px solid rgba(255, 255, 255, 0.04);
  }

  .app-opening-ref strong {
    color: #cbd5e1;
  }

  .app-card-body {
    display: flex;
    flex-direction: column;
    gap: 0.75rem;
  }

  .app-field-item {
    display: flex;
    flex-direction: column;
    gap: 0.2rem;
  }

  .app-field-label {
    font-size: 0.72rem;
    font-weight: 700;
    text-transform: uppercase;
    letter-spacing: 0.05em;
    color: #64748b;
  }

  .app-field-val {
    font-size: 0.86rem;
    color: #cbd5e1;
    line-height: 1.5;
    margin: 0;
    overflow-wrap: anywhere;
  }

  .portfolio-link-btn {
    display: inline-flex;
    align-items: center;
    gap: 0.4rem;
    padding: 0.4rem 0.8rem;
    font-size: 0.82rem;
    font-weight: 600;
    color: #dfc28d;
    background: rgba(223, 194, 141, 0.1);
    border: 1px solid rgba(223, 194, 141, 0.25);
    border-radius: 8px;
    text-decoration: none;
    transition: all 0.2s ease;
  }

  .portfolio-link-btn:hover {
    background: rgba(223, 194, 141, 0.2);
    color: #ffffff;
  }

  .app-internal-notes-box {
    background: rgba(0, 0, 0, 0.25);
    border-radius: 10px;
    padding: 0.75rem 1rem;
    border: 1px solid rgba(255, 255, 255, 0.05);
  }

  .app-internal-notes-box strong {
    display: block;
    font-size: 0.72rem;
    color: #94a3b8;
    text-transform: uppercase;
    letter-spacing: 0.05em;
    margin-bottom: 0.25rem;
  }

  .app-internal-notes-box p {
    font-size: 0.84rem;
    color: #e2e8f0;
    margin: 0;
  }

  .app-qa-answers-box,
  .review-qa-answers-box {
    background: rgba(139, 92, 246, 0.06);
    border: 1px solid rgba(139, 92, 246, 0.2);
    border-radius: 8px;
    padding: 0.75rem 0.9rem;
    display: flex;
    flex-direction: column;
    gap: 0.4rem;
  }

  .app-qa-title {
    font-size: 0.75rem;
    font-weight: 700;
    color: #c084fc;
    letter-spacing: 0.03em;
    text-transform: uppercase;
  }

  .app-qa-list,
  .review-qa-list {
    display: flex;
    flex-direction: column;
    gap: 0.4rem;
  }

  .app-qa-entry,
  .review-qa-entry {
    display: flex;
    flex-direction: column;
    gap: 0.15rem;
  }

  .app-qa-question,
  .qa-q-text {
    font-size: 0.75rem;
    font-weight: 600;
    color: #94a3b8;
  }

  .app-qa-answer,
  .qa-a-text {
    font-size: 0.84rem;
    color: #f1f5f9;
    background: rgba(0, 0, 0, 0.25);
    padding: 0.3rem 0.6rem;
    border-radius: 4px;
  }

  .app-card-footer {
    padding-top: 0.75rem;
    border-top: 1px solid rgba(255, 255, 255, 0.05);
    margin-top: auto;
  }

  .btn-review-action {
    width: 100%;
    display: inline-flex;
    align-items: center;
    justify-content: center;
    gap: 0.4rem;
    padding: 0.6rem 1rem;
    font-size: 0.86rem;
    font-weight: 700;
    border-radius: 8px;
    background: linear-gradient(135deg, rgba(139, 92, 246, 0.25), rgba(99, 102, 241, 0.25));
    border: 1px solid rgba(139, 92, 246, 0.4);
    color: #e9d5ff;
    cursor: pointer;
    transition: all 0.2s ease;
  }

  .btn-review-action:hover {
    background: linear-gradient(135deg, rgba(139, 92, 246, 0.4), rgba(99, 102, 241, 0.4));
    color: #ffffff;
  }

  /* Positions Management Grid */
  .callout-info-box {
    display: flex;
    align-items: flex-start;
    gap: 0.85rem;
    padding: 1rem 1.25rem;
    background: rgba(139, 92, 246, 0.08);
    border: 1px solid rgba(139, 92, 246, 0.25);
    border-radius: 12px;
    margin-bottom: 1.5rem;
    font-size: 0.88rem;
    line-height: 1.5;
    color: #cbd5e1;
  }

  .callout-info-box > div > strong {
    display: block;
    color: #f1f5f9;
    font-size: 0.95rem;
    margin-bottom: 0.25rem;
  }

  .callout-info-box p strong {
    display: inline;
    font-size: inherit;
    margin-bottom: 0;
    color: #f1f5f9;
  }

  .positions-grid {
    display: grid;
    grid-template-columns: repeat(auto-fill, minmax(280px, 1fr));
    gap: 1.25rem;
  }

  .pos-management-card {
    background: rgba(255, 255, 255, 0.02);
    border: 1px solid rgba(255, 255, 255, 0.06);
    border-radius: 14px;
    padding: 1.25rem;
    display: flex;
    flex-direction: column;
    gap: 0.75rem;
    transition: all 0.2s ease;
  }

  .pos-management-card:hover {
    border-color: rgba(255, 255, 255, 0.12);
    background: rgba(255, 255, 255, 0.035);
  }

  .pos-card-header {
    display: flex;
    align-items: center;
    justify-content: space-between;
    gap: 0.5rem;
  }

  .pos-card-title-group {
    display: flex;
    align-items: center;
    gap: 0.5rem;
    flex-wrap: wrap;
  }

  .pos-name-tag {
    font-size: 0.95rem;
    font-weight: 700;
    color: #f8fafc;
  }

  .pos-preset-pill {
    font-size: 0.7rem;
    font-weight: 600;
    padding: 0.15rem 0.45rem;
    border-radius: 6px;
    background: rgba(255, 255, 255, 0.06);
    color: #94a3b8;
  }

  .pos-card-desc {
    font-size: 0.84rem;
    color: #94a3b8;
    line-height: 1.5;
    margin: 0;
  }

  .pos-card-footer {
    display: flex;
    align-items: center;
    padding-top: 0.5rem;
    border-top: 1px solid rgba(255, 255, 255, 0.04);
    margin-top: auto;
  }

  .pos-members-count {
    display: inline-flex;
    align-items: center;
    gap: 0.35rem;
    font-size: 0.76rem;
    color: #64748b;
  }

  /* Activity Timeline */
  .activity-timeline {
    display: flex;
    flex-direction: column;
    gap: 1rem;
    margin-top: 1rem;
  }

  .timeline-entry {
    display: flex;
    align-items: flex-start;
    gap: 1rem;
    padding: 1rem 1.25rem;
    background: rgba(255, 255, 255, 0.02);
    border: 1px solid rgba(255, 255, 255, 0.05);
    border-radius: 12px;
  }

  .timeline-icon-wrap {
    width: 36px;
    height: 36px;
    border-radius: 10px;
    display: flex;
    align-items: center;
    justify-content: center;
    flex-shrink: 0;
    background: rgba(139, 92, 246, 0.15);
    color: #c4b5fd;
    border: 1px solid rgba(139, 92, 246, 0.25);
  }

  .timeline-icon-wrap.action-application_received {
    background: rgba(245, 158, 11, 0.15);
    color: #fcd34d;
    border-color: rgba(245, 158, 11, 0.3);
  }

  .timeline-icon-wrap.action-member_added {
    background: rgba(16, 185, 129, 0.15);
    color: #6ee7b7;
    border-color: rgba(16, 185, 129, 0.3);
  }

  .timeline-content {
    flex: 1;
    min-width: 0;
  }

  .timeline-text {
    font-size: 0.88rem;
    color: #cbd5e1;
    line-height: 1.5;
    margin: 0 0 0.25rem;
  }

  .timeline-text strong {
    color: #f8fafc;
  }

  .timeline-time {
    font-size: 0.74rem;
    color: #64748b;
  }

  .status-inline {
    font-weight: 700;
    padding: 0.1rem 0.35rem;
    border-radius: 4px;
  }

  .status-inline.status-approved {
    background: rgba(16, 185, 129, 0.2);
    color: #6ee7b7;
  }

  .status-inline.status-rejected {
    background: rgba(239, 68, 68, 0.2);
    color: #fca5a5;
  }

  /* Preposition Live Preview */
  .prep-live-preview {
    display: flex;
    align-items: center;
    gap: 0.5rem;
    margin-top: 0.5rem;
    padding: 0.6rem 0.85rem;
    background: rgba(223, 194, 141, 0.08);
    border: 1px solid rgba(223, 194, 141, 0.2);
    border-radius: 8px;
    font-size: 0.82rem;
    color: #cbd5e1;
  }

  .prep-live-preview strong {
    color: #dfc28d;
    font-weight: 700;
  }

  /* Modals: Decision Radios & Review */
  .decision-radios {
    display: grid;
    grid-template-columns: repeat(3, 1fr);
    gap: 0.6rem;
    margin-top: 0.4rem;
  }

  .decision-radio-label {
    display: flex;
    align-items: center;
    justify-content: center;
    gap: 0.4rem;
    padding: 0.75rem 0.5rem;
    border-radius: 10px;
    font-size: 0.82rem;
    font-weight: 700;
    border: 1px solid rgba(255, 255, 255, 0.1);
    background: rgba(255, 255, 255, 0.03);
    color: #94a3b8;
    cursor: pointer;
    transition: all 0.2s ease;
  }

  .decision-radio-label input {
    display: none;
  }

  .decision-radio-label.approve.active {
    background: rgba(16, 185, 129, 0.15);
    border-color: rgba(16, 185, 129, 0.4);
    color: #6ee7b7;
  }

  .decision-radio-label.under-review.active {
    background: rgba(245, 158, 11, 0.15);
    border-color: rgba(245, 158, 11, 0.4);
    color: #fcd34d;
  }

  .decision-radio-label.reject.active {
    background: rgba(239, 68, 68, 0.15);
    border-color: rgba(239, 68, 68, 0.4);
    color: #fca5a5;
  }

  .approve-options-box {
    background: rgba(16, 185, 129, 0.06);
    border: 1px solid rgba(16, 185, 129, 0.2);
    border-radius: 10px;
    padding: 1rem;
  }

  .review-candidate-summary {
    display: flex;
    align-items: center;
    justify-content: space-between;
    flex-wrap: wrap;
    gap: 0.75rem;
    padding: 1rem 1.25rem;
    background: rgba(255, 255, 255, 0.03);
    border: 1px solid rgba(255, 255, 255, 0.06);
    border-radius: 12px;
    margin-bottom: 1.25rem;
  }

  .review-candidate-profile {
    display: flex;
    align-items: center;
    gap: 0.75rem;
    min-width: 0;
    flex: 1 1 180px;
  }

  .review-candidate-profile > div {
    min-width: 0;
    overflow-wrap: anywhere;
  }

  .review-candidate-profile strong {
    display: block;
    color: #f8fafc;
    font-size: 0.95rem;
  }

  .review-candidate-profile .user-handle {
    font-size: 0.8rem;
    color: #64748b;
  }

  .review-vac-badge {
    text-align: right;
    min-width: 0;
    max-width: 100%;
    overflow-wrap: anywhere;
  }

  @media (max-width: 520px) {
    .review-vac-badge {
      text-align: left;
      flex: 1 1 100%;
    }
    .app-status-badge-wrap {
      flex-direction: row;
      align-items: center;
      flex-wrap: wrap;
      width: 100%;
    }
  }

  .review-vac-badge span {
    font-size: 0.72rem;
    color: #64748b;
    display: block;
  }

  .review-vac-badge strong {
    color: #c4b5fd;
    font-size: 0.9rem;
  }

  .review-app-body {
    display: flex;
    flex-direction: column;
    gap: 0.75rem;
    max-height: 250px;
    overflow-y: auto;
    padding: 1rem;
    background: rgba(0, 0, 0, 0.25);
    border-radius: 10px;
    border: 1px solid rgba(255, 255, 255, 0.04);
    margin-bottom: 1.25rem;
  }

  .review-info-item {
    display: flex;
    flex-direction: column;
    gap: 0.2rem;
  }

  .review-info-item .item-label {
    font-size: 0.72rem;
    font-weight: 700;
    text-transform: uppercase;
    color: #64748b;
    letter-spacing: 0.05em;
  }

  .review-info-item p {
    font-size: 0.85rem;
    color: #cbd5e1;
    line-height: 1.45;
    margin: 0;
  }

  /* Assign Member Modal */
  .current-pos-list {
    display: flex;
    flex-direction: column;
    gap: 0.4rem;
    margin-top: 0.5rem;
  }

  .current-pos-item {
    display: flex;
    align-items: center;
    justify-content: space-between;
    padding: 0.5rem 0.75rem;
    background: rgba(255, 255, 255, 0.03);
    border: 1px solid rgba(255, 255, 255, 0.06);
    border-radius: 8px;
  }

  .pos-item-actions {
    display: flex;
    align-items: center;
    gap: 0.5rem;
  }

  .btn-text-action {
    background: transparent;
    border: none;
    color: #dfc28d;
    font-size: 0.76rem;
    font-weight: 600;
    cursor: pointer;
    padding: 0.2rem 0.4rem;
  }

  .btn-text-action:hover {
    text-decoration: underline;
  }

  .btn-icon-del-pos {
    background: transparent;
    border: none;
    color: #ef4444;
    cursor: pointer;
    display: inline-flex;
    align-items: center;
    justify-content: center;
    padding: 0.25rem;
    border-radius: 4px;
  }

  .btn-icon-del-pos:hover {
    background: rgba(239, 68, 68, 0.15);
  }

  .empty-mini-text {
    font-size: 0.82rem;
    color: #64748b;
    font-style: italic;
    margin: 0.5rem 0 0;
  }

  .checkbox-container {
    display: flex;
    align-items: center;
    gap: 0.5rem;
    cursor: pointer;
    margin: 0.75rem 0;
  }

  .checkbox-label {
    font-size: 0.84rem;
    color: #cbd5e1;
  }

  /* Staff Notes / Mural */
  .staff-isolation-pill {
    display: inline-flex;
    align-items: center;
    gap: 0.4rem;
    padding: 0.35rem 0.85rem;
    background: rgba(16, 185, 129, 0.12);
    border: 1px solid rgba(16, 185, 129, 0.35);
    color: #34d399;
    border-radius: 999px;
    font-size: 0.8rem;
    font-weight: 700;
  }

  .section-sub-desc {
    font-size: 0.88rem;
    color: #94a3b8;
    margin: 0.35rem 0 1.5rem;
    line-height: 1.5;
  }

  .staff-note-composer {
    background: rgba(13, 16, 26, 0.85);
    border: 1px solid rgba(181, 154, 245, 0.2);
    border-radius: 16px;
    padding: 1.25rem;
    margin-bottom: 2rem;
  }

  .composer-body-area {
    margin-bottom: 0.85rem;
    width: 100%;
  }

  .composer-body-area .dash-form-textarea {
    width: 100%;
    min-width: 0;
    box-sizing: border-box;
    padding: 0.75rem 0.9rem;
    border-radius: 10px;
    background: rgba(9, 11, 20, 0.85);
    border: 1px solid rgba(255, 255, 255, 0.12);
    color: #f1f5f9;
    font-size: 0.875rem;
    line-height: 1.5;
    resize: vertical;
  }

  .composer-controls-row {
    display: flex;
    justify-content: space-between;
    align-items: center;
    flex-wrap: wrap;
    gap: 0.75rem;
    padding-top: 0.85rem;
    border-top: 1px solid rgba(255, 255, 255, 0.06);
  }

  .pin-checkbox-label {
    display: inline-flex;
    align-items: center;
    gap: 0.5rem;
    font-size: 0.85rem;
    color: #dfc28d;
    font-weight: 600;
    cursor: pointer;
  }

  .composer-note-hint {
    font-size: 0.8rem;
    color: #64748b;
  }

  .staff-notes-list {
    display: flex;
    flex-direction: column;
    gap: 1.25rem;
  }

  .staff-note-card {
    background: rgba(18, 22, 34, 0.75);
    border: 1px solid rgba(255, 255, 255, 0.08);
    border-radius: 14px;
    padding: 1.25rem;
    transition: border-color 0.2s ease;
  }

  .staff-note-card.is-pinned {
    border-color: rgba(223, 194, 141, 0.5);
    background: rgba(223, 194, 141, 0.04);
  }

  .staff-pinned-badge {
    display: inline-flex;
    align-items: center;
    gap: 0.35rem;
    font-size: 0.74rem;
    font-weight: 800;
    color: #dfc28d;
    background: rgba(223, 194, 141, 0.15);
    padding: 0.2rem 0.6rem;
    border-radius: 6px;
    margin-bottom: 0.85rem;
    text-transform: uppercase;
    letter-spacing: 0.04em;
  }

  .staff-note-header {
    display: flex;
    justify-content: space-between;
    align-items: flex-start;
    margin-bottom: 0.75rem;
    gap: 0.75rem;
  }

  .note-author-group {
    display: flex;
    align-items: center;
    gap: 0.75rem;
  }

  .note-author-info {
    display: flex;
    flex-direction: column;
  }

  .note-author-name {
    font-size: 0.92rem;
    color: #f1f5f9;
    font-weight: 700;
  }

  .note-meta-line {
    font-size: 0.78rem;
    color: #64748b;
  }

  .btn-delete-note {
    background: transparent;
    border: none;
    color: #64748b;
    padding: 0.35rem;
    border-radius: 6px;
    cursor: pointer;
    transition: all 0.15s ease;
  }

  .btn-delete-note:hover {
    color: #ef4444;
    background: rgba(239, 68, 68, 0.12);
  }

  .staff-note-content {
    margin: 0;
    font-size: 0.92rem;
    color: #cbd5e1;
    line-height: 1.6;
    white-space: pre-wrap;
    word-break: break-word;
  }

  /* Member Visibility in Team Tab */
  .member-card-visibility {
    display: flex;
    align-items: center;
    justify-content: space-between;
    gap: 0.5rem;
    padding-top: 0.7rem;
    margin-top: auto;
    border-top: 1px solid rgba(255, 255, 255, 0.06);
    flex-wrap: wrap;
  }

  .vis-status-row {
    display: inline-flex;
    align-items: center;
    gap: 0.4rem;
  }

  .vis-label {
    font-size: 0.78rem;
    color: #64748b;
    font-weight: 600;
  }

  .badge-vis-status {
    font-size: 0.72rem;
    font-weight: 700;
    padding: 0.15rem 0.5rem;
    border-radius: 4px;
    text-transform: uppercase;
    letter-spacing: 0.03em;
  }

  .badge-vis-status.public {
    background: rgba(16, 185, 129, 0.12);
    color: #34d399;
    border: 1px solid rgba(16, 185, 129, 0.3);
  }

  .badge-vis-status.private {
    background: rgba(245, 158, 11, 0.12);
    color: #fbbf24;
    border: 1px solid rgba(245, 158, 11, 0.3);
  }

  .badge-vis-status.hidden-admin {
    background: rgba(239, 68, 68, 0.12);
    color: #f87171;
    border: 1px solid rgba(239, 68, 68, 0.3);
  }

  .vis-toggle-form {
    display: inline-flex;
    margin: 0;
  }

  .btn-vis-toggle {
    background: rgba(255, 255, 255, 0.06);
    border: 1px solid rgba(255, 255, 255, 0.12);
    color: #cbd5e1;
    padding: 0.25rem 0.65rem;
    border-radius: 6px;
    font-size: 0.74rem;
    font-weight: 600;
    cursor: pointer;
    transition: all 0.15s ease;
  }

  .btn-vis-toggle:hover {
    background: rgba(255, 255, 255, 0.12);
    color: #fff;
  }

  @media (max-width: 900px) {
    .dash-columns {
      grid-template-columns: 1fr;
    }
    .transfer-alert-card {
      flex-direction: column;
      align-items: flex-start;
    }
    .decision-radios {
      grid-template-columns: 1fr;
    }
    .openings-dash-grid,
    .applications-grid,
    .team-detailed-grid {
      grid-template-columns: 1fr;
    }
  }

  .emergency-banner-alert {
    display: flex;
    align-items: flex-start;
    gap: 12px;
    background: rgba(244, 63, 94, 0.12);
    border: 1px solid rgba(244, 63, 94, 0.3);
    border-radius: 12px;
    padding: 14px 18px;
    margin-bottom: 1.5rem;
    color: #fecdd3;
  }

  .emergency-banner-alert strong {
    display: block;
    color: #fda4af;
    font-size: 0.93rem;
  }

  .emergency-banner-alert p {
    margin: 4px 0 0;
    font-size: 0.85rem;
    color: #cbd5e1;
  }

  .pause-banner-alert {
    display: flex;
    align-items: center;
    gap: 10px;
    background: rgba(245, 158, 11, 0.12);
    border: 1px solid rgba(245, 158, 11, 0.3);
    border-radius: 12px;
    padding: 12px 16px;
    margin-bottom: 1.5rem;
    color: #fde68a;
    font-size: 0.88rem;
    font-weight: 500;
  }

  .dash-category-selector {
    display: flex;
    align-items: center;
    gap: 8px;
    background: rgba(15, 23, 42, 0.6);
    border: 1px solid rgba(255, 255, 255, 0.08);
    border-radius: 14px;
    padding: 6px;
    margin-bottom: 1rem;
    overflow-x: auto;
    scrollbar-width: none;
  }

  .dash-category-selector::-webkit-scrollbar {
    display: none;
  }

  .category-btn {
    display: inline-flex;
    align-items: center;
    gap: 8px;
    padding: 8px 16px;
    border-radius: 10px;
    background: transparent;
    border: 1px solid transparent;
    color: #94a3b8;
    font-size: 0.85rem;
    font-weight: 600;
    cursor: pointer;
    white-space: nowrap;
    transition: all 0.2s ease;
  }

  .category-btn:hover {
    color: #f1f5f9;
    background: rgba(255, 255, 255, 0.05);
  }

  .category-btn.active {
    background: rgba(99, 102, 241, 0.2);
    border-color: rgba(99, 102, 241, 0.4);
    color: #c7d2fe;
    box-shadow: 0 2px 10px rgba(99, 102, 241, 0.15);
  }

  .cat-pill {
    font-size: 0.72rem;
    font-weight: 700;
    padding: 1px 6px;
    border-radius: 999px;
    background: rgba(255, 255, 255, 0.1);
    color: #cbd5e1;
  }

  .cat-pill.alert {
    background: #ef4444;
    color: #ffffff;
  }

  .settings-divider {
    height: 1px;
    background: rgba(255, 255, 255, 0.08);
    margin: 2rem 0;
  }

  /* Team Card Member Function Badges */
  .role-pill.is-manager {
    background: rgba(59, 130, 246, 0.15);
    color: #60a5fa;
    border: 1px solid rgba(59, 130, 246, 0.35);
  }

  .role-pill.is-staff {
    background: rgba(148, 163, 184, 0.12);
    color: #94a3b8;
    border: 1px solid rgba(148, 163, 184, 0.25);
  }

  .pos-badge .pos-emoji {
    font-size: 0.8rem;
    line-height: 1;
    margin-right: 2px;
  }

  .btn-action-manage-member {
    display: inline-flex;
    align-items: center;
    gap: 6px;
    background: rgba(139, 92, 246, 0.12);
    border: 1px solid rgba(139, 92, 246, 0.3);
    color: #c4b5fd;
    padding: 0.35rem 0.75rem;
    border-radius: 6px;
    font-size: 0.78rem;
    font-weight: 600;
    cursor: pointer;
    transition: all 0.15s ease;
  }

  .btn-action-manage-member:hover {
    background: rgba(139, 92, 246, 0.22);
    color: #ffffff;
    border-color: rgba(139, 92, 246, 0.5);
  }

  /* Member Management Modal */
  .member-management-modal {
    max-width: 580px;
    width: 100%;
    background: #0f0d19;
    border: 1px solid rgba(139, 92, 246, 0.25);
    border-radius: 14px;
    overflow: hidden;
    box-shadow: 0 20px 40px rgba(0, 0, 0, 0.6);
  }

  .modal-header-profile {
    display: flex;
    align-items: center;
    gap: 12px;
  }

  .modal-header-titles {
    display: flex;
    flex-direction: column;
  }

  .modal-header-titles .modal-title {
    font-size: 1.1rem;
    font-weight: 700;
    color: #ffffff;
    margin: 0;
  }

  .modal-subtitle {
    font-size: 0.8rem;
    color: #94a3b8;
  }

  .modal-form-body {
    display: flex;
    flex-direction: column;
    gap: 1.25rem;
    padding: 1.25rem 1.5rem 1.5rem;
  }

  .manage-section {
    display: flex;
    flex-direction: column;
    gap: 0.75rem;
  }

  .section-label-row {
    display: flex;
    align-items: flex-start;
    gap: 10px;
  }

  .section-num-tag {
    display: flex;
    align-items: center;
    justify-content: center;
    width: 22px;
    height: 22px;
    border-radius: 50%;
    background: rgba(139, 92, 246, 0.2);
    border: 1px solid rgba(139, 92, 246, 0.4);
    color: #c4b5fd;
    font-size: 0.75rem;
    font-weight: 700;
    flex-shrink: 0;
    margin-top: 1px;
  }

  .manage-section-heading {
    font-size: 0.92rem;
    font-weight: 700;
    color: #f1f5f9;
    margin: 0 0 2px;
  }

  .manage-section-hint {
    font-size: 0.78rem;
    color: #94a3b8;
    margin: 0;
    line-height: 1.35;
  }

  /* Function Box / Cards */
  .func-status-card {
    display: flex;
    align-items: flex-start;
    gap: 12px;
    padding: 0.875rem 1rem;
    border-radius: 10px;
    background: rgba(255, 255, 255, 0.03);
    border: 1px solid rgba(255, 255, 255, 0.08);
  }

  .func-status-card.owner-mode {
    background: rgba(245, 158, 11, 0.08);
    border-color: rgba(245, 158, 11, 0.25);
  }

  .func-status-card.readonly-mode {
    background: rgba(255, 255, 255, 0.02);
    border-color: rgba(255, 255, 255, 0.06);
  }

  .func-status-icon {
    font-size: 1.5rem;
    line-height: 1;
    flex-shrink: 0;
    margin-top: 2px;
  }

  .func-status-details {
    display: flex;
    flex-direction: column;
    gap: 4px;
    flex: 1;
  }

  .func-status-title-row {
    display: flex;
    align-items: center;
    gap: 8px;
  }

  .func-status-title-row strong {
    font-size: 0.95rem;
    color: #ffffff;
  }

  .badge-role-fixed,
  .badge-role-readonly {
    font-size: 0.7rem;
    font-weight: 700;
    padding: 1px 6px;
    border-radius: 4px;
    text-transform: uppercase;
  }

  .badge-role-fixed {
    background: rgba(245, 158, 11, 0.2);
    color: #fbbf24;
    border: 1px solid rgba(245, 158, 11, 0.4);
  }

  .badge-role-readonly {
    background: rgba(148, 163, 184, 0.15);
    color: #cbd5e1;
    border: 1px solid rgba(148, 163, 184, 0.3);
  }

  .func-status-details p {
    font-size: 0.78rem;
    color: #94a3b8;
    margin: 0;
    line-height: 1.4;
  }

  /* Function Selection Grid (Radio Cards) */
  .function-selection-grid {
    display: grid;
    grid-template-columns: 1fr 1fr;
    gap: 10px;
  }

  .function-choice-card {
    display: flex;
    flex-direction: column;
    padding: 0.875rem;
    border-radius: 10px;
    background: rgba(255, 255, 255, 0.02);
    border: 1px solid rgba(255, 255, 255, 0.08);
    cursor: pointer;
    transition: all 0.15s ease;
    position: relative;
  }

  .function-choice-card input[type="radio"] {
    position: absolute;
    opacity: 0;
    pointer-events: none;
  }

  .function-choice-card:hover {
    background: rgba(255, 255, 255, 0.05);
    border-color: rgba(255, 255, 255, 0.15);
  }

  .function-choice-card.selected {
    background: rgba(139, 92, 246, 0.12);
    border-color: rgba(139, 92, 246, 0.5);
    box-shadow: 0 0 14px rgba(139, 92, 246, 0.18);
  }

  .choice-content {
    display: flex;
    flex-direction: column;
    gap: 4px;
  }

  .choice-title-row {
    display: flex;
    align-items: center;
    gap: 6px;
  }

  .choice-emoji {
    font-size: 1.1rem;
    line-height: 1;
  }

  .choice-title {
    font-size: 0.9rem;
    font-weight: 700;
    color: #ffffff;
  }

  .choice-check {
    margin-left: auto;
    color: #a78bfa;
  }

  .choice-desc {
    font-size: 0.74rem;
    color: #94a3b8;
    margin: 0;
    line-height: 1.35;
  }

  /* Editorial Positions Checkbox List */
  .positions-selection-list {
    display: flex;
    flex-direction: column;
    gap: 6px;
  }

  .position-checkbox-item {
    display: flex;
    align-items: center;
    gap: 10px;
    padding: 0.65rem 0.85rem;
    border-radius: 8px;
    background: rgba(255, 255, 255, 0.02);
    border: 1px solid rgba(255, 255, 255, 0.06);
    cursor: pointer;
    transition: all 0.15s ease;
  }

  .position-checkbox-item input[type="checkbox"] {
    position: absolute;
    opacity: 0;
    pointer-events: none;
  }

  .position-checkbox-item:hover {
    background: rgba(255, 255, 255, 0.04);
    border-color: rgba(255, 255, 255, 0.12);
  }

  .position-checkbox-item.checked {
    background: rgba(139, 92, 246, 0.08);
    border-color: rgba(139, 92, 246, 0.35);
  }

  .custom-checkbox {
    width: 18px;
    height: 18px;
    border-radius: 4px;
    background: rgba(255, 255, 255, 0.05);
    border: 1px solid rgba(255, 255, 255, 0.2);
    display: flex;
    align-items: center;
    justify-content: center;
    flex-shrink: 0;
    transition: all 0.12s ease;
  }

  .custom-checkbox.active {
    background: #8b5cf6;
    border-color: #8b5cf6;
    color: #ffffff;
  }

  .pos-item-emoji {
    font-size: 1.1rem;
    line-height: 1;
    flex-shrink: 0;
  }

  .pos-item-text {
    display: flex;
    flex-direction: column;
    gap: 1px;
    min-width: 0;
  }

  .pos-item-name {
    font-size: 0.85rem;
    font-weight: 700;
    color: #e2e8f0;
  }

  .pos-item-desc {
    font-size: 0.72rem;
    color: #94a3b8;
    line-height: 1.25;
  }

  /* Modal Footer */
  .manage-modal-footer {
    display: flex;
    align-items: center;
    justify-content: space-between;
    padding-top: 1rem;
    border-top: 1px solid rgba(255, 255, 255, 0.08);
    margin-top: 0.5rem;
  }

  .manage-modal-footer .footer-right {
    display: flex;
    align-items: center;
    gap: 8px;
  }

  .btn-modal-remove-member {
    display: inline-flex;
    align-items: center;
    gap: 6px;
    background: rgba(239, 68, 68, 0.1);
    border: 1px solid rgba(239, 68, 68, 0.25);
    color: #f87171;
    padding: 0.5rem 0.85rem;
    border-radius: 7px;
    font-size: 0.8rem;
    font-weight: 600;
    cursor: pointer;
    transition: all 0.15s ease;
  }

  .btn-modal-remove-member:hover {
    background: rgba(239, 68, 68, 0.2);
    color: #ffffff;
    border-color: rgba(239, 68, 68, 0.5);
  }

  .modal-alert-error,
  .modal-alert-warning {
    display: flex;
    align-items: flex-start;
    gap: 10px;
    padding: 0.75rem 1rem;
    border-radius: 8px;
    font-size: 0.8rem;
    line-height: 1.4;
  }

  .modal-alert-error {
    background: rgba(239, 68, 68, 0.15);
    border: 1px solid rgba(239, 68, 68, 0.35);
    color: #fca5a5;
  }

  .modal-alert-warning {
    background: rgba(245, 158, 11, 0.12);
    border: 1px solid rgba(245, 158, 11, 0.3);
    color: #fde68a;
  }

  /* Desktop-only centering, edge breathing room & QHD proportion restoration (>= 1025px; mobile untouched) */
  @media (min-width: 1025px) {
    .workspace-app-shell {
      max-width: 1380px;
      width: 100%;
      margin: 0 auto;
      padding: 0 20px;
      min-height: calc((100dvh - 78px) / var(--scan-desk-zoom, 1));
    }

    .workspace-main-area {
      min-height: calc((100dvh - 78px) / var(--scan-desk-zoom, 1));
    }

    .desktop-workspace-utility-bar {
      padding: 10px 36px;
      min-height: 48px;
      top: calc(78px / var(--scan-desk-zoom, 1));
    }

    .desktop-utility-site-link,
    .desktop-utility-public-link,
    .desktop-utility-bell-btn {
      padding: 7px 14px;
      font-size: 0.875rem;
      gap: 7px;
      border-radius: 8px;
    }

    .utility-bell-badge {
      font-size: 0.72rem;
      min-width: 18px;
      height: 18px;
    }

    .workspace-view-content {
      max-width: 1320px;
      width: 100%;
      margin: 0 auto;
      padding: 24px 36px 52px;
    }

    .settings-workspace-stack {
      max-width: 1080px;
      gap: 1.35rem;
    }

    .settings-page-header h2,
    .section-top h2,
    .requests-card-header h2 {
      font-size: 1.35rem;
    }

    .settings-page-header p,
    .settings-card-heading p,
    .form-field label,
    .member-display,
    .dash-ch-item,
    .track-desc {
      font-size: 0.9rem;
    }

    .settings-card-heading h3 {
      font-size: 1.08rem;
    }

    .btn-save {
      min-height: 38px;
      padding: 0.5rem 1.15rem;
      font-size: 0.9rem;
    }
  }

  @media (min-width: 1600px) {
    .workspace-app-shell {
      max-width: 1500px;
      padding: 0 24px;
    }

    .workspace-view-content {
      max-width: 1320px;
      padding: 26px 38px 56px;
    }
  }

  @media (min-width: 2200px) {
    .workspace-app-shell {
      max-width: 1680px;
      padding: 0 28px;
      border-left: 1px solid rgba(255, 255, 255, 0.06);
      border-right: 1px solid rgba(255, 255, 255, 0.06);
    }

    .workspace-view-content {
      max-width: 1360px;
      padding: 28px 40px 60px;
    }
  }

</style>
