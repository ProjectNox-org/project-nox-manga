<script lang="ts">
  import {
    MessageSquare,
    Hash,
    Megaphone,
    Plus,
    Send,
    Smile,
    Pin,
    CornerDownRight,
    AtSign,
    MoreVertical,
    X,
    Shield,
    Paperclip,
    GripVertical,
    Edit2,
    Trash2,
    Copy,
    ChevronDown,
    ChevronRight,
    FolderPlus,
    Lock,
    Archive,
    Menu,
    ArrowUp,
    ArrowDown,
    Download,
    ExternalLink,
    FileText,
    Crown
  } from '@lucide/svelte';
  import { onMount, onDestroy, tick } from 'svelte';
  import { SvelteMap, SvelteSet } from 'svelte/reactivity';
  import { enhance, deserialize } from '$app/forms';
  import UserAvatar from '$lib/components/UserAvatar.svelte';
  import EmojiPicker from '$lib/components/EmojiPicker.svelte';
  import GifPicker, { type SelectedGif } from '$lib/components/GifPicker.svelte';
  import ChatPermissionsEditor from './ChatPermissionsEditor.svelte';
  import { portalToBody } from '$lib/actions/portal';
  import '$lib/styles/cosmetic-banner.css';
  import {
    appendGranularPermissionsToFormData,
    createPermissionStateFromRecord,
    type GranularPermissionState
  } from '$lib/scan-chat-permissions-form';
  import {
    parseChatAttachmentLink,
    type ParsedChatAttachment
  } from '$lib/scan-chat-attachments';
  import { resolveEquippedCommentBannerVisual } from '$lib/comment-banner';
  import { getCosmeticImageStyle } from '$lib/cosmetic-framing';
  import { getNameColorInfo } from '$lib/name-colors';
  import { getTitleById } from '$lib/levels';
  import { gifPerf, isGifUrl } from '$lib/actions/gif-perf';
  import { resolveMediaResizeUrl } from '$lib/covers';

  let {
    channels = [],
    categories = [],
    messages = [],
    team = [],
    adminMembers = [],
    positions = [],
    channelReadStates = [],
    currentUserId = '',
    currentScanId = '',
    isOwnerOrAdmin: isOwnerOrAdminProp = false,
    userRole = 'MEMBER',
    initialChannelId = '',
    initialMessageId = ''
  } = $props();

  let isOwnerOrAdmin = $derived(isOwnerOrAdminProp || ['OWNER', 'ADMIN', 'MANAGER'].includes(userRole));
  let chatChannels = $state<any[]>(channels);
  let chatCategories = $state<any[]>(categories);
  let chatMessages = $state<any[]>(messages);
  let chatReadStates = $state<any[]>(channelReadStates);
  let chatLoading = $state(false);
  let chatError = $state('');
  let collapsedCategories = $state<Record<string, boolean>>({});

  // The server is the source of truth. This small local order is only kept
  // while an owner receives feedback from a channel-reorder request.
  let localChannelOrder = $state<string[] | null>(null);
  let localChannels = $derived.by(() => {
    const serverOrder = [...chatChannels].sort((a: any, b: any) => (a.display_order ?? 0) - (b.display_order ?? 0));
    if (!localChannelOrder) return serverOrder;
    const byId = new Map(serverOrder.map((channel: any) => [channel.id, channel]));
    const optimistic = localChannelOrder.map((id) => byId.get(id)).filter(Boolean);
    return optimistic.length === serverOrder.length ? optimistic : serverOrder;
  });

  let activeChannelId = $state<string>('');

  $effect(() => {
    if (localChannels.length === 0) return;
    if (!activeChannelId || !localChannels.some((c: any) => c.id === activeChannelId)) {
      if (initialChannelId && localChannels.some((c: any) => c.id === initialChannelId)) {
        activeChannelId = initialChannelId;
      } else {
        const preferred = !isOwnerOrAdmin
          ? localChannels.find((c: any) => c.can_post !== false && c.type !== 'ANNOUNCEMENT')
          : null;
        activeChannelId = preferred ? preferred.id : localChannels[0].id;
      }
    }
  });

  let activeChannel = $derived(localChannels.find((c: any) => c.id === activeChannelId) || localChannels[0]);

  let channelMessages = $derived(
    chatMessages.filter((m: any) => m.channel_id === activeChannelId)
  );

  let messageInput = $state('');
  let isSubmitting = $state(false);
  let isUploadingChatFile = $state(false);
  let textareaEl = $state<HTMLTextAreaElement | null>(null);
  let messagesFeedEl = $state<HTMLDivElement | null>(null);

  // Reply state
  let replyingTo = $state<any | null>(null);

  // Edit message state
  let editingMessageId = $state<string | null>(null);
  let editingContent = $state('');

  // Dropdown & Picker states
  let activeMenuMsgId = $state<string | null>(null);
  let activeEmojiPickerMsgId = $state<string | null>(null);
  let showComposerEmojiPicker = $state(false);
  let showComposerGifPicker = $state(false);
  let isMobilePickerViewport = $state(false);
  let pickerTriggerEl = $state<HTMLElement | null>(null);
  let pickerPortalEl = $state<HTMLElement | null>(null);
  let desktopPickerStyle = $state<string>('position: fixed; top: 0; left: 0; visibility: hidden;');
  let pickerPreferAbove = $state(false);
  let pickerAlignRight = $state(false);
  let chatFileInputEl = $state<HTMLInputElement | null>(null);
  const QUICK_REACTION_EMOJIS = ['👍', '❤️', '🎉', '😂', '🔥', '👀'] as const;

  function closeChatPickers() {
    activeEmojiPickerMsgId = null;
    showComposerEmojiPicker = false;
    showComposerGifPicker = false;
    pickerTriggerEl = null;
  }

  function openMessageReactionPicker(msgId: string, triggerEl: HTMLElement | null) {
    if (activeEmojiPickerMsgId === msgId) {
      closeChatPickers();
      return;
    }
    showComposerEmojiPicker = false;
    showComposerGifPicker = false;
    activeEmojiPickerMsgId = msgId;
    pickerTriggerEl = triggerEl;
    pickerPreferAbove = false;
    pickerAlignRight = true;
  }

  function toggleComposerEmojiPicker(triggerEl: HTMLElement | null) {
    if (showComposerEmojiPicker) {
      closeChatPickers();
      return;
    }
    activeEmojiPickerMsgId = null;
    showComposerGifPicker = false;
    showMentionMenu = false;
    showComposerEmojiPicker = true;
    pickerTriggerEl = triggerEl;
    pickerPreferAbove = true;
    pickerAlignRight = false;
  }

  function toggleComposerGifPicker(triggerEl: HTMLElement | null) {
    if (showComposerGifPicker) {
      closeChatPickers();
      return;
    }
    activeEmojiPickerMsgId = null;
    showComposerEmojiPicker = false;
    showMentionMenu = false;
    showComposerGifPicker = true;
    pickerTriggerEl = triggerEl;
    pickerPreferAbove = true;
    pickerAlignRight = false;
  }

  function updateDesktopChatPickerPosition() {
    if (isMobilePickerViewport || !pickerPortalEl || typeof window === 'undefined') return;
    const anchorEl =
      pickerTriggerEl && pickerTriggerEl.isConnected
        ? pickerTriggerEl
        : activeEmojiPickerMsgId
          ? document.getElementById(`msg-${activeEmojiPickerMsgId}`)
          : textareaEl;
    if (!anchorEl) return;
    const rect = anchorEl.getBoundingClientRect();
    const pw = pickerPortalEl.offsetWidth || 344;
    const ph = pickerPortalEl.offsetHeight || 380;
    const vw = window.innerWidth;
    const vh = window.innerHeight;
    const spaceBelow = vh - rect.bottom;
    const spaceAbove = rect.top;
    const openAbove = pickerPreferAbove
      ? spaceAbove >= ph + 12 || spaceAbove >= spaceBelow
      : spaceBelow < ph + 12 && spaceAbove > spaceBelow;
    const top = openAbove
      ? Math.max(8, rect.top - ph - 8)
      : Math.min(Math.max(8, vh - ph - 8), rect.bottom + 8);
    const rawLeft = pickerAlignRight ? rect.right - pw : rect.left;
    const left = Math.max(12, Math.min(rawLeft, vw - pw - 12));
    desktopPickerStyle = `position: fixed; top: ${Math.round(top)}px; left: ${Math.round(left)}px;`;
  }

  $effect(() => {
    const isOpen = Boolean(activeEmojiPickerMsgId || showComposerEmojiPicker || showComposerGifPicker);
    if (!isOpen || typeof window === 'undefined' || typeof document === 'undefined') return;

    if (isMobilePickerViewport) {
      const prevOverflow = document.body.style.overflow;
      document.body.style.overflow = 'hidden';
      const onKeydown = (e: KeyboardEvent) => {
        if (e.key === 'Escape') closeChatPickers();
      };
      window.addEventListener('keydown', onKeydown);
      return () => {
        document.body.style.overflow = prevOverflow;
        window.removeEventListener('keydown', onKeydown);
      };
    }

    let rafId = 0;
    void tick().then(() => {
      updateDesktopChatPickerPosition();
      rafId = requestAnimationFrame(updateDesktopChatPickerPosition);
    });

    const onAncestorScroll = (e: Event) => {
      const target = e.target as Node | null;
      if (target && pickerPortalEl?.contains(target)) return;
      closeChatPickers();
    };
    const onResize = () => {
      if (window.innerWidth <= 768) {
        isMobilePickerViewport = true;
      } else {
        updateDesktopChatPickerPosition();
      }
    };
    const onKeydown = (e: KeyboardEvent) => {
      if (e.key === 'Escape') closeChatPickers();
    };

    window.addEventListener('scroll', onAncestorScroll, true);
    window.addEventListener('resize', onResize);
    window.addEventListener('keydown', onKeydown);

    return () => {
      if (rafId) cancelAnimationFrame(rafId);
      window.removeEventListener('scroll', onAncestorScroll, true);
      window.removeEventListener('resize', onResize);
      window.removeEventListener('keydown', onKeydown);
    };
  });

  // Desktop right-click & Mobile long-press Discord context menus
  let desktopContextMenu = $state<{ msg: any; x: number; y: number } | null>(null);
  let desktopMenuEl = $state<HTMLDivElement | null>(null);
  let mobileLongPressMsg = $state<any | null>(null);
  let adminContextMenu = $state<{ kind: 'category' | 'channel'; target: any; x: number; y: number } | null>(null);
  let adminMenuEl = $state<HTMLDivElement | null>(null);
  let mobileAdminContext = $state<{ kind: 'category' | 'channel'; target: any } | null>(null);
  let showMobileChannelsDrawer = $state(false);
  let longPressTimer: any = null;
  let longPressStart = { x: 0, y: 0 };
  let longPressOpenedAt = 0;

  async function openDesktopContextMenu(e: MouseEvent, msg: any) {
    if (!msg || msg.deleted_at) return;
    const targetEl = e.target as HTMLElement | null;
    if (targetEl?.closest('input, textarea, select')) return;
    e.preventDefault();
    e.stopPropagation();
    activeMenuMsgId = null;
    activeEmojiPickerMsgId = null;
    showComposerEmojiPicker = false;
    showComposerGifPicker = false;
    adminContextMenu = null;
    closeMobileMsgMenu();

    const menuWidth = 224;
    const menuHeight = 264;
    const vw = typeof window !== 'undefined' ? window.innerWidth : 1280;
    const vh = typeof window !== 'undefined' ? window.innerHeight : 800;
    const x = Math.min(Math.max(8, e.clientX), Math.max(8, vw - menuWidth - 8));
    const y = Math.min(Math.max(8, e.clientY), Math.max(8, vh - menuHeight - 8));
    desktopContextMenu = { msg, x, y };
    await tick();
    const firstBtn = desktopMenuEl?.querySelector('[role="menuitem"]') as HTMLButtonElement | null;
    firstBtn?.focus();
  }

  function closeDesktopContextMenu() {
    desktopContextMenu = null;
  }

  function handleDesktopMenuKeydown(e: KeyboardEvent) {
    if (!desktopContextMenu) return;
    if (e.key === 'Escape') {
      e.preventDefault();
      closeDesktopContextMenu();
      return;
    }
    if (e.key !== 'ArrowDown' && e.key !== 'ArrowUp') return;
    const items = Array.from(desktopMenuEl?.querySelectorAll('[role="menuitem"]') || []) as HTMLButtonElement[];
    if (items.length === 0) return;
    e.preventDefault();
    const curIdx = items.indexOf(document.activeElement as HTMLButtonElement);
    const delta = e.key === 'ArrowDown' ? 1 : -1;
    const nextIdx = curIdx === -1 ? 0 : (curIdx + delta + items.length) % items.length;
    items[nextIdx]?.focus();
  }

  function startLongPress(e: TouchEvent, msg: any) {
    if (!msg || msg.deleted_at) return;
    cancelLongPress();
    const touch = e.touches?.[0];
    longPressStart = touch ? { x: touch.clientX, y: touch.clientY } : { x: 0, y: 0 };
    longPressTimer = setTimeout(() => {
      longPressTimer = null;
      longPressOpenedAt = Date.now();
      desktopContextMenu = null;
      mobileLongPressMsg = msg;
    }, 450);
  }

  function handleLongPressMove(e: TouchEvent) {
    if (!longPressTimer) return;
    const touch = e.touches?.[0];
    if (!touch) {
      cancelLongPress();
      return;
    }
    const dist = Math.hypot(touch.clientX - longPressStart.x, touch.clientY - longPressStart.y);
    if (dist > 10) {
      cancelLongPress();
    }
  }

  function cancelLongPress() {
    if (longPressTimer) {
      clearTimeout(longPressTimer);
      longPressTimer = null;
    }
  }

  function closeMobileMsgMenu() {
    mobileLongPressMsg = null;
  }

  async function openAdminContextMenu(e: MouseEvent, kind: 'category' | 'channel', target: any) {
    if (!isOwnerOrAdmin || !target) return;
    if (kind === 'category' && target.id === 'NONE') return;
    e.preventDefault();
    e.stopPropagation();
    desktopContextMenu = null;
    mobileLongPressMsg = null;
    mobileAdminContext = null;

    const menuWidth = 236;
    const menuHeight = 250;
    const vw = typeof window !== 'undefined' ? window.innerWidth : 1280;
    const vh = typeof window !== 'undefined' ? window.innerHeight : 800;
    const x = Math.min(Math.max(8, e.clientX), Math.max(8, vw - menuWidth - 8));
    const y = Math.min(Math.max(8, e.clientY), Math.max(8, vh - menuHeight - 8));
    adminContextMenu = { kind, target, x, y };
    await tick();
    const firstBtn = adminMenuEl?.querySelector('[role="menuitem"]') as HTMLButtonElement | null;
    firstBtn?.focus();
  }

  function closeAdminContextMenu() {
    adminContextMenu = null;
  }

  function closeMobileAdminContext() {
    mobileAdminContext = null;
  }

  function startAdminLongPress(e: TouchEvent, kind: 'category' | 'channel', target: any) {
    if (!isOwnerOrAdmin || !target) return;
    if (kind === 'category' && target.id === 'NONE') return;
    cancelLongPress();
    const touch = e.touches?.[0];
    longPressStart = touch ? { x: touch.clientX, y: touch.clientY } : { x: 0, y: 0 };
    longPressTimer = setTimeout(() => {
      longPressTimer = null;
      longPressOpenedAt = Date.now();
      adminContextMenu = null;
      desktopContextMenu = null;
      mobileLongPressMsg = null;
      mobileAdminContext = { kind, target };
    }, 450);
  }

  async function copyMessageText(content: string) {
    const trimmed = String(content || '').trim();
    if (!trimmed) return;
    try {
      await navigator.clipboard.writeText(trimmed);
      showDeepLinkNotice('Texto copiado para a área de transferência.');
    } catch {
      showDeepLinkNotice('Não foi possível copiar automaticamente.');
    }
  }

  // Drag and drop / Reordering channels state
  let draggedChannelId = $state<string | null>(null);
  let dragOverChannelId = $state<string | null>(null);
  let isReordering = $state(false);

  async function handleDropChannel(targetId: string) {
    if (!draggedChannelId || draggedChannelId === targetId || !isOwnerOrAdmin) {
      draggedChannelId = null;
      dragOverChannelId = null;
      return;
    }

    const items = [...localChannels];
    const fromIdx = items.findIndex((c) => c.id === draggedChannelId);
    const toIdx = items.findIndex((c) => c.id === targetId);
    if (fromIdx === -1 || toIdx === -1) {
      draggedChannelId = null;
      dragOverChannelId = null;
      return;
    }

    const targetChannel = items[toIdx];
    const [movedRaw] = items.splice(fromIdx, 1);
    const crossCategory =
      (movedRaw.category_id ?? null) !== (targetChannel.category_id ?? null) ||
      String(movedRaw.category || '') !== String(targetChannel.category || '');
    const moved = crossCategory
      ? {
          ...movedRaw,
          category_id: targetChannel.category_id ?? null,
          category: targetChannel.category ?? 'Sem categoria'
        }
      : movedRaw;
    items.splice(toIdx, 0, moved);

    const updated = items.map((ch, idx) => ({ ...ch, display_order: idx * 10 }));
    localChannelOrder = updated.map((channel) => channel.id);
    draggedChannelId = null;
    dragOverChannelId = null;

    try {
      isReordering = true;
      const payload = updated.map((ch) =>
        ch.id === moved.id && crossCategory
          ? { id: ch.id, display_order: ch.display_order, category_id: moved.category_id ?? null }
          : { id: ch.id, display_order: ch.display_order }
      );
      const fd = new FormData();
      fd.set('scan_id', currentScanId);
      fd.set('orders', JSON.stringify(payload));
      await postChatAction('?/reorderChannels', fd);
      await loadChatSnapshot();
      localChannelOrder = null;
    } catch (e) {
      console.error('Failed to persist channel order:', e);
      localChannelOrder = null;
    } finally {
      isReordering = false;
    }
  }

  async function moveChannel(channelId: string, direction: 'up' | 'down') {
    if (!isOwnerOrAdmin) return;
    const items = [...localChannels];
    const idx = items.findIndex((c) => c.id === channelId);
    if (idx === -1) return;
    const targetIdx = direction === 'up' ? idx - 1 : idx + 1;
    if (targetIdx < 0 || targetIdx >= items.length) return;

    const [moved] = items.splice(idx, 1);
    items.splice(targetIdx, 0, moved);

    const updated = items.map((ch, i) => ({ ...ch, display_order: i * 10 }));
    localChannelOrder = updated.map((channel) => channel.id);

    try {
      isReordering = true;
      const payload = updated.map((ch) => ({ id: ch.id, display_order: ch.display_order }));
      const fd = new FormData();
      fd.set('scan_id', currentScanId);
      fd.set('orders', JSON.stringify(payload));
      await postChatAction('?/reorderChannels', fd);
      await loadChatSnapshot();
      localChannelOrder = null;
    } catch (e) {
      console.error('Failed to move channel:', e);
      localChannelOrder = null;
    } finally {
      isReordering = false;
    }
  }

  // Chat Polling & Typing State
  let chatPollTimer: any = null;
  let typingUsers = $state<Record<string, { username: string; timer: any }>>({});

  function broadcastTyping() {
    // Native chat typing broadcast stub
  }

  let typingText = $derived.by(() => {
    const names = Object.values(typingUsers).map((u) => u.username);
    if (names.length === 0) return '';
    if (names.length === 1) return names[0] + ' está digitando...';
    if (names.length === 2) return names[0] + ' e ' + names[1] + ' estão digitando...';
    return names[0] + ' e outros estão digitando...';
  });

  async function loadChatSnapshot() {
    if (!currentScanId) return;
    chatLoading = true;
    chatError = '';
    try {
      const response = await fetch(`/api/scan/chat?scan_id=${encodeURIComponent(currentScanId)}`, {
        headers: { accept: 'application/json' },
        cache: 'no-store'
      });
      const snapshot = await response.json().catch(() => ({}));
      if (!response.ok) throw new Error(snapshot?.error || 'Não foi possível carregar o chat.');
      chatChannels = Array.isArray(snapshot.channels) ? snapshot.channels : [];
      if (Array.isArray(snapshot.categories)) {
        chatCategories = snapshot.categories;
      }
      chatMessages = Array.isArray(snapshot.messages) ? snapshot.messages : [];
      chatReadStates = Array.isArray(snapshot.channelReadStates) ? snapshot.channelReadStates : [];
    } catch (error) {
      chatError = error instanceof Error ? error.message : 'Não foi possível carregar o chat.';
    } finally {
      chatLoading = false;
    }
  }

  let lastChatInteraction = Date.now();
  let handleVisibilityChange: (() => void) | null = null;
  let handleChatActivity: (() => void) | null = null;
  let handleGlobalPointerDown: ((e: PointerEvent) => void) | null = null;
  let handleWindowBlurOrResize: (() => void) | null = null;
  let handleWindowFocus: (() => void) | null = null;
  let pickerMediaQuery: MediaQueryList | null = null;
  let handlePickerMediaChange: ((e: MediaQueryListEvent) => void) | null = null;

  function scheduleNextChatPoll() {
    if (chatPollTimer) {
      clearTimeout(chatPollTimer);
      chatPollTimer = null;
    }
    if (typeof document !== 'undefined' && document.visibilityState !== 'visible') {
      return;
    }
    const isIdle = Date.now() - lastChatInteraction > 60_000;
    const interval = isIdle ? 25_000 : 8_000;
    chatPollTimer = setTimeout(async () => {
      if (typeof document !== 'undefined' && document.visibilityState === 'visible') {
        await loadChatSnapshot();
      }
      scheduleNextChatPoll();
    }, interval);
  }

  onMount(() => {
    try {
      const savedCollapsed = localStorage.getItem(`nox_scan_chat_collapsed_${currentScanId}`);
      if (savedCollapsed) collapsedCategories = JSON.parse(savedCollapsed);
    } catch {
      /* ignore localStorage parse error */
    }

    const initFlow = async () => {
      await loadChatSnapshot();
      const hashTarget =
        typeof window !== 'undefined' && window.location.hash?.startsWith('#msg-')
          ? window.location.hash.replace('#msg-', '')
          : '';
      const targetMsgId = initialMessageId || hashTarget;
      if (targetMsgId) {
        await tick();
        await scrollToMessage(targetMsgId);
      }
    };
    void initFlow();
    scheduleNextChatPoll();

    if (typeof document !== 'undefined') {
      handleVisibilityChange = () => {
        if (document.visibilityState === 'visible') {
          lastChatInteraction = Date.now();
          void loadChatSnapshot();
          scheduleNextChatPoll();
        } else if (chatPollTimer) {
          clearTimeout(chatPollTimer);
          chatPollTimer = null;
        }
      };
      document.addEventListener('visibilitychange', handleVisibilityChange);

      handleChatActivity = () => {
        lastChatInteraction = Date.now();
      };
      if (typeof window !== 'undefined' && typeof window.matchMedia === 'function') {
        pickerMediaQuery = window.matchMedia('(max-width: 768px)');
        isMobilePickerViewport = pickerMediaQuery.matches;
        handlePickerMediaChange = (e: MediaQueryListEvent) => {
          isMobilePickerViewport = e.matches;
        };
        pickerMediaQuery.addEventListener('change', handlePickerMediaChange);
      }

      handleGlobalPointerDown = (e: PointerEvent) => {
        const targetNode = e.target as HTMLElement | null;
        if (desktopContextMenu && desktopMenuEl && !desktopMenuEl.contains(targetNode)) {
          desktopContextMenu = null;
        }
        if (adminContextMenu && adminMenuEl && !adminMenuEl.contains(targetNode)) {
          adminContextMenu = null;
        }
        if (
          activeEmojiPickerMsgId &&
          !pickerPortalEl?.contains(targetNode) &&
          !targetNode?.closest('.emoji-picker-popover, .hover-action-btn, .btn-add-reaction-pill')
        ) {
          activeEmojiPickerMsgId = null;
        }
        if (
          (showComposerEmojiPicker || showComposerGifPicker) &&
          !pickerPortalEl?.contains(targetNode) &&
          !targetNode?.closest('.composer-picker-anchor, .btn-composer-emoji, .btn-composer-gif')
        ) {
          showComposerEmojiPicker = false;
          showComposerGifPicker = false;
        }
      };
      handleWindowBlurOrResize = () => {
        desktopContextMenu = null;
        adminContextMenu = null;
      };
      handleWindowFocus = () => {
        lastChatInteraction = Date.now();
        void loadChatSnapshot();
      };
      window.addEventListener('keydown', handleChatActivity, { passive: true });
      window.addEventListener('click', handleChatActivity, { passive: true });
      window.addEventListener('pointerdown', handleGlobalPointerDown, { passive: true });
      window.addEventListener('resize', handleWindowBlurOrResize, { passive: true });
      window.addEventListener('blur', handleWindowBlurOrResize);
      window.addEventListener('focus', handleWindowFocus);
    }
  });

  onDestroy(() => {
    cancelLongPress();
    if (chatPollTimer) {
      clearTimeout(chatPollTimer);
      chatPollTimer = null;
    }
    if (typeof document !== 'undefined') {
      if (handleVisibilityChange) document.removeEventListener('visibilitychange', handleVisibilityChange);
      if (handleChatActivity) {
        window.removeEventListener('keydown', handleChatActivity);
        window.removeEventListener('click', handleChatActivity);
      }
      if (handleGlobalPointerDown) window.removeEventListener('pointerdown', handleGlobalPointerDown);
      if (handleWindowBlurOrResize) {
        window.removeEventListener('resize', handleWindowBlurOrResize);
        window.removeEventListener('blur', handleWindowBlurOrResize);
      }
      if (handleWindowFocus) {
        window.removeEventListener('focus', handleWindowFocus);
      }
      if (pickerMediaQuery && handlePickerMediaChange) {
        pickerMediaQuery.removeEventListener('change', handlePickerMediaChange);
      }
    }
    for (const item of Object.values(typingUsers)) {
      if (item.timer) clearTimeout(item.timer);
    }
  });

  // Grouped reactions helper
  function getGroupedReactions(reactions: any[] = []) {
    const grouped: Record<string, { emoji: string; count: number; reactedByMe: boolean }> = {};
    for (const r of reactions) {
      const item = (grouped[r.emoji] ??= { emoji: r.emoji, count: 0, reactedByMe: false });
      item.count++;
      if (r.user_id === currentUserId) item.reactedByMe = true;
    }
    return Object.values(grouped);
  }

  async function postChatAction(
    actionUrl: string,
    fd: FormData
  ): Promise<{ ok: boolean; status: number; data: any }> {
    const res = await fetch(actionUrl, {
      method: 'POST',
      body: fd,
      headers: {
        Accept: 'application/json',
        'x-sveltekit-action': 'true'
      }
    });
    const rawText = await res.text();
    let parsed: any;
    try {
      parsed = deserialize(rawText);
    } catch {
      parsed = null;
    }
    const ok = res.ok && parsed?.type === 'success';
    return { ok, status: res.status, data: parsed?.data ?? parsed };
  }

  // Toggle Reaction Action
  async function toggleReaction(messageId: string, emoji: string) {
    activeEmojiPickerMsgId = null;
    try {
      const fd = new FormData();
      fd.set('messageId', messageId);
      fd.set('emoji', emoji);
      await postChatAction('?/toggleReaction', fd);
      await loadChatSnapshot();
    } catch (e) {
      console.error('Failed to toggle reaction:', e);
    }
  }

  // Edit Message Action
  async function saveEditedMessage(messageId: string) {
    if (!editingContent.trim()) return;
    try {
      const fd = new FormData();
      fd.set('messageId', messageId);
      fd.set('content', editingContent.trim());
      const res = await postChatAction('?/editMessage', fd);
      if (!res.ok) {
        showDeepLinkNotice(String(res.data?.message || 'Não foi possível editar a mensagem.'));
        return;
      }
      editingMessageId = null;
      await loadChatSnapshot();
    } catch (e) {
      console.error('Failed to edit message:', e);
    }
  }

  // Delete message confirmation modal state
  let messageToDelete = $state<any | null>(null);
  let isDeletingMessage = $state(false);

  function openDeleteModal(msg: any) {
    activeMenuMsgId = null;
    closeDesktopContextMenu();
    closeMobileMsgMenu();
    messageToDelete = msg;
  }

  async function togglePinMessageDirect(msg: any) {
    if (!msg || !isOwnerOrAdmin || !currentScanId) return;
    closeDesktopContextMenu();
    activeMenuMsgId = null;
    try {
      const fd = new FormData();
      fd.set('messageId', msg.id);
      fd.set('pinned', String(!msg.pinned));
      await postChatAction(`?/togglePinMessage&id=${encodeURIComponent(currentScanId)}&tab=chat`, fd);
      await loadChatSnapshot();
    } catch (e) {
      console.error('Failed to toggle pin:', e);
    }
  }

  async function confirmDeleteMessage() {
    if (!messageToDelete || isDeletingMessage) return;
    const targetId = messageToDelete.id;
    isDeletingMessage = true;
    try {
      const fd = new FormData();
      fd.set('messageId', targetId);
      fd.set('scan_id', currentScanId);
      const res = await postChatAction(`?/deleteMessage&id=${encodeURIComponent(currentScanId)}&tab=chat`, fd);
      if (!res.ok) {
        const msg = res.data?.message || 'Não foi possível excluir esta mensagem.';
        showDeepLinkNotice(String(msg));
        messageToDelete = null;
        return;
      }

      if (replyingTo?.id === targetId) replyingTo = null;
      if (activeThreadMessage?.id === targetId) activeThreadMessage = null;
      const deletedTimestamp = new Date().toISOString();
      chatMessages = chatMessages.map((m: any) => {
        if (m.id === targetId) {
          return { ...m, deleted_at: deletedTimestamp, content: '' };
        }
        if (m.reply_to_id === targetId && m.reply_to) {
          return { ...m, reply_to: { ...m.reply_to, deleted_at: deletedTimestamp, content: null } };
        }
        return m;
      });
      messageToDelete = null;
      await loadChatSnapshot();
    } catch (e) {
      console.error('Failed to delete message:', e);
      showDeepLinkNotice('Falha de rede ao excluir a mensagem.');
    } finally {
      isDeletingMessage = false;
    }
  }

  // Deep Link Notice state
  let deepLinkNotice = $state<string | null>(null);
  function showDeepLinkNotice(text: string) {
    deepLinkNotice = text;
    setTimeout(() => {
      if (deepLinkNotice === text) deepLinkNotice = null;
    }, 4500);
  }

  // Scroll to quoted message with async around_message_id support
  async function scrollToMessage(id: string) {
    if (!id) return;
    let targetMsg = chatMessages.find((m: any) => m.id === id);

    if (!targetMsg && currentScanId) {
      try {
        const res = await fetch(
          `/api/scan/chat?scan_id=${encodeURIComponent(currentScanId)}&around_message_id=${encodeURIComponent(id)}`,
          { headers: { accept: 'application/json' }, cache: 'no-store' }
        );
        if (res.ok) {
          const snap = await res.json().catch(() => ({}));
          if (Array.isArray(snap.channels) && snap.channels.length > 0) chatChannels = snap.channels;
          if (Array.isArray(snap.categories)) chatCategories = snap.categories;
          if (Array.isArray(snap.messages) && snap.messages.length > 0) {
            const byId = new SvelteMap<string, any>();
            for (const m of chatMessages) byId.set(m.id, m);
            for (const m of snap.messages) byId.set(m.id, m);
            chatMessages = Array.from(byId.values()).sort(
              (a, b) => new Date(a.created_at).getTime() - new Date(b.created_at).getTime()
            );
            targetMsg = byId.get(id);
          }
        }
      } catch {
        /* fallback handled below */
      }
    }

    if (!targetMsg) {
      showDeepLinkNotice('Esta mensagem não está mais disponível ou você não tem acesso ao canal.');
      return;
    }

    if (targetMsg.channel_id && targetMsg.channel_id !== activeChannelId) {
      activeChannelId = targetMsg.channel_id;
    }
    if (showOnlyPinned && !targetMsg.pinned) {
      showOnlyPinned = false;
    }
    await tick();

    const el = document.getElementById('msg-' + id);
    if (el) {
      el.scrollIntoView({ behavior: 'smooth', block: 'center' });
      el.classList.remove('highlight-pulse');
      void el.offsetWidth;
      el.classList.add('highlight-pulse');
      setTimeout(() => el.classList.remove('highlight-pulse'), 2500);

      if (targetMsg.deleted_at) {
        showDeepLinkNotice('Esta mensagem foi excluída.');
      }
    } else {
      showDeepLinkNotice('Esta mensagem não está mais disponível.');
    }
  }

  // Tracked mentions for structured submission
  let trackedMentions = $state<Array<{ type: string; id: string; label: string }>>([]);
  let validMentions = $derived(
    trackedMentions.filter(m => messageInput.includes(m.label))
  );

  // Channel Unread Divider State
  let activeChannelReadState = $derived(
    chatReadStates.find((s: any) => s.channel_id === activeChannelId)
  );

  let firstUnreadMsgId = $derived.by(() => {
    if (!activeChannelReadState || !activeChannelReadState.last_read_at) return null;
    const readAt = new Date(activeChannelReadState.last_read_at).getTime();
    const unread = displayedMessages.find(
      (m: any) => new Date(m.created_at).getTime() > readAt && m.user_id !== currentUserId
    );
    return unread ? unread.id : null;
  });

  let lastMarkedMessageByChannel: Record<string, string> = {};

  function getChannelUnreadCount(channelId: string): number {
    if (!channelId || channelId === activeChannelId) return 0;
    const state = chatReadStates.find((s: any) => s.channel_id === channelId);
    const readAt = state?.last_read_at ? new Date(state.last_read_at).getTime() : 0;
    let count = 0;
    for (const m of chatMessages) {
      if (m.channel_id !== channelId || m.deleted_at) continue;
      if (m.user_id === currentUserId || m.user?.id === currentUserId) continue;
      if (!readAt || new Date(m.created_at).getTime() > readAt) count++;
    }
    return count;
  }

  let totalOtherUnread = $derived.by(() => {
    let total = 0;
    for (const ch of chatChannels) {
      total += getChannelUnreadCount(ch.id);
    }
    return total;
  });

  async function markCurrentChannelRead() {
    if (!activeChannelId || displayedMessages.length === 0) return;
    const latest = displayedMessages[displayedMessages.length - 1];
    if (!latest?.id) return;
    if (lastMarkedMessageByChannel[activeChannelId] === latest.id) return;
    lastMarkedMessageByChannel[activeChannelId] = latest.id;
    try {
      const fd = new FormData();
      fd.set('scanId', currentScanId);
      fd.set('channelId', activeChannelId);
      fd.set('messageId', latest.id);
      await postChatAction('?/markChannelRead', fd);
    } catch {
      // ignore
    }
  }

  $effect(() => {
    if (activeChannelId && displayedMessages.length > 0 && (!activeChannelReadState?.last_read_at || firstUnreadMsgId)) {
      markCurrentChannelRead();
    }
  });

  let isNearBottom = $state(true);
  let hasUnseenWhileScrolledUp = $state(false);
  let mobileChatHeightPx = $state<number | null>(null);
  let mobileKeyboardOpen = $state(false);
  const channelScrollCache: Record<string, number> = {};
  let lastScrollChannelId = '';
  const lastMessageCountByChannel: Record<string, number> = {};

  function handleMessagesScroll() {
    desktopContextMenu = null;
    if (!messagesFeedEl) return;
    const distanceFromBottom =
      messagesFeedEl.scrollHeight - messagesFeedEl.scrollTop - messagesFeedEl.clientHeight;
    isNearBottom = distanceFromBottom <= 72;
    if (isNearBottom) {
      hasUnseenWhileScrolledUp = false;
    }
    if (activeChannelId) {
      channelScrollCache[activeChannelId] = messagesFeedEl.scrollTop;
    }
  }

  function jumpToLatestMessages() {
    if (!messagesFeedEl) return;
    messagesFeedEl.scrollTo({ top: messagesFeedEl.scrollHeight, behavior: 'smooth' });
    isNearBottom = true;
    hasUnseenWhileScrolledUp = false;
  }

  function resetMobileWindowDrift() {
    if (typeof window !== 'undefined' && window.innerWidth <= 768) {
      window.scrollTo(0, 0);
    }
  }

  onMount(() => {
    if (typeof window === 'undefined') return;
    let wasKbOpen = false;
    const syncVisualViewport = () => {
      const isMobile = window.innerWidth <= 768;
      if (!isMobile) {
        mobileChatHeightPx = null;
        mobileKeyboardOpen = false;
        document.body.classList.remove('nox-mobile-keyboard-open');
        wasKbOpen = false;
        return;
      }
      const vvHeight = window.visualViewport?.height || window.innerHeight;
      const kbOpen = window.innerHeight - vvHeight > 120;
      mobileKeyboardOpen = kbOpen;
      document.body.classList.toggle('nox-mobile-keyboard-open', kbOpen);
      const chromeOffset = kbOpen ? 52 : 108;
      mobileChatHeightPx = Math.max(240, Math.round(vvHeight - chromeOffset));
      window.scrollTo(0, 0);
      if (kbOpen && !wasKbOpen && isNearBottom && messagesFeedEl) {
        requestAnimationFrame(() => {
          if (messagesFeedEl) messagesFeedEl.scrollTop = messagesFeedEl.scrollHeight;
        });
      }
      wasKbOpen = kbOpen;
    };

    syncVisualViewport();
    const vv = window.visualViewport;
    vv?.addEventListener('resize', syncVisualViewport);
    vv?.addEventListener('scroll', syncVisualViewport);
    window.addEventListener('resize', syncVisualViewport);
    return () => {
      vv?.removeEventListener('resize', syncVisualViewport);
      vv?.removeEventListener('scroll', syncVisualViewport);
      window.removeEventListener('resize', syncVisualViewport);
      document.body.classList.remove('nox-mobile-keyboard-open');
    };
  });

  $effect(() => {
    const channelId = activeChannelId;
    const msgs = displayedMessages;
    const messageCount = msgs.length;
    if (!channelId || !messagesFeedEl) return;

    const channelChanged = channelId !== lastScrollChannelId;
    const prevCount = lastMessageCountByChannel[channelId] ?? 0;
    const lastMsg = msgs[messageCount - 1];
    const lastAuthorIsMe = Boolean(lastMsg && (lastMsg.user_id === currentUserId || lastMsg.user?.id === currentUserId));

    requestAnimationFrame(() => {
      if (!messagesFeedEl) return;
      if (channelChanged) {
        lastScrollChannelId = channelId;
        lastMessageCountByChannel[channelId] = messageCount;
        const saved = channelScrollCache[channelId];
        if (typeof saved === 'number' && saved >= 0) {
          messagesFeedEl.scrollTop = saved;
          const dist = messagesFeedEl.scrollHeight - messagesFeedEl.scrollTop - messagesFeedEl.clientHeight;
          isNearBottom = dist <= 72;
        } else {
          messagesFeedEl.scrollTop = messagesFeedEl.scrollHeight;
          isNearBottom = true;
        }
        hasUnseenWhileScrolledUp = false;
        return;
      }

      if (messageCount > prevCount) {
        lastMessageCountByChannel[channelId] = messageCount;
        if (isNearBottom || lastAuthorIsMe) {
          messagesFeedEl.scrollTop = messagesFeedEl.scrollHeight;
          isNearBottom = true;
          hasUnseenWhileScrolledUp = false;
        } else {
          hasUnseenWhileScrolledUp = true;
        }
      } else {
        lastMessageCountByChannel[channelId] = messageCount;
      }
    });
  });

  async function handleChatFileUpload(e: Event) {
    const input = e.target as HTMLInputElement;
    const file = input.files?.[0];
    if (!file) return;

    isUploadingChatFile = true;
    try {
      const formData = new FormData();
      formData.append('scan_id', currentScanId);
      formData.append('context_type', 'SCAN_CHAT');
      formData.append('context_id', activeChannelId);
      formData.append('file', file);

      const res = await fetch('/api/scan/attachments/upload', {
        method: 'POST',
        headers: { Accept: 'application/json' },
        body: formData
      });
      const data = await res.json().catch(() => null);
      if (!res.ok || !data || data.error) throw new Error(data?.error || 'Falha ao anexar arquivo');

      const fileLink = '📎 [' + data.attachment.original_filename + '](/api/scan/attachments/' + data.attachment.id + '?download=1) (' + Math.round(data.attachment.size / 1024) + ' KB)';
      messageInput = (messageInput ? messageInput + '\n' : '') + fileLink;
      if (textareaEl) textareaEl.focus();
    } catch (err: any) {
      alert(err.message || 'Erro ao enviar anexo');
    } finally {
      isUploadingChatFile = false;
      input.value = '';
    }
  }

  type MessageSegment = {
    type: 'text' | 'mention_user' | 'mention_role' | 'link' | 'image_attachment' | 'file_attachment' | 'gif';
    value: string;
    href?: string;
    username?: string;
    attachment?: ParsedChatAttachment;
  };

  let lightboxAttachment = $state<ParsedChatAttachment | null>(null);
  let brokenChatImageIds = $state<Record<string, boolean>>({});
  let brokenChatGifUrls = $state<Record<string, boolean>>({});

  async function insertEmojiAtCursor(emoji: string) {
    if (!emoji) return;
    const el = textareaEl;
    if (el && typeof el.selectionStart === 'number' && typeof el.selectionEnd === 'number') {
      const start = el.selectionStart;
      const end = el.selectionEnd;
      const before = messageInput.slice(0, start);
      const after = messageInput.slice(end);
      messageInput = `${before}${emoji}${after}`;
      const nextPos = start + emoji.length;
      await tick();
      el.focus();
      el.setSelectionRange(nextPos, nextPos);
    } else {
      messageInput = `${messageInput}${emoji}`;
      await tick();
      textareaEl?.focus();
    }
  }

  async function insertGifIntoComposer(gif: SelectedGif) {
    const gifUrl = String(gif?.gifUrl || '').trim();
    if (!gifUrl) return;
    const cleanTitle = String(gif?.title || 'GIF')
      .replace(/[[\]()\r\n]+/g, ' ')
      .trim() || 'GIF';
    const token = `![${cleanTitle}](${gifUrl})`;
    messageInput = messageInput
      ? `${messageInput}${messageInput.endsWith('\n') ? '' : '\n'}${token}`
      : token;
    showComposerGifPicker = false;
    await tick();
    textareaEl?.focus();
  }

  let teamLookup = $derived.by(() => {
    const byId: Record<string, any> = {};
    const byUsernameLower: Record<string, { username: string; displayName: string }> = {};
    for (const m of team || []) {
      const u = m?.members || m?.member || m;
      const uid = m?.user_id || m?.id || u?.id;
      const username = m?.username || u?.username || '';
      const displayName = m?.display_name || u?.display_name || username || 'Membro';
      const rawTeamCommentBanner = m?.equipped_comment_banner_id ?? u?.equipped_comment_banner_id ?? null;
      const rawTeamProfileBanner = m?.equipped_banner_id ?? u?.equipped_banner_id ?? null;
      const resolvedTeamBanner =
        typeof rawTeamCommentBanner === 'string' && rawTeamCommentBanner.trim() !== ''
          ? rawTeamCommentBanner
          : (typeof rawTeamProfileBanner === 'string' && rawTeamProfileBanner.trim() !== ''
              ? rawTeamProfileBanner
              : null);
      const normalized = {
        id: uid,
        username,
        displayName,
        avatar_id: m?.avatar_id ?? u?.avatar_id ?? null,
        avatar_crop: m?.avatar_crop ?? u?.avatar_crop ?? null,
        avatar_frame_id: m?.avatar_frame_id ?? u?.avatar_frame_id ?? null,
        equipped_comment_banner_id: resolvedTeamBanner,
        equipped_banner_id: rawTeamProfileBanner,
        name_color: m?.name_color ?? u?.name_color ?? null,
        privacy_show_cosmetics: m?.privacy_show_cosmetics ?? u?.privacy_show_cosmetics ?? true
      };
      if (uid) byId[String(uid)] = normalized;
      if (username) {
        byUsernameLower[username.toLowerCase()] = { username, displayName };
      }
    }
    return { byId, byUsernameLower };
  });

  function resolveMessageAuthorProfile(msg: any, fallbackUser?: any) {
    const u = fallbackUser || msg?.user || {};
    const uid = msg?.user_id || u?.id;
    const teamMember = uid ? teamLookup.byId[String(uid)] : null;
    const privacyAllowed =
      'privacy_show_cosmetics' in u
        ? u.privacy_show_cosmetics !== false
        : teamMember?.privacy_show_cosmetics !== false;
    const rawFrame = 'avatar_frame_id' in u ? u.avatar_frame_id : (teamMember?.avatar_frame_id ?? null);
    const explicitCommentBanner =
      'equipped_comment_banner_id' in u
        ? u.equipped_comment_banner_id
        : teamMember?.equipped_comment_banner_id;
    const explicitProfileBanner =
      'equipped_banner_id' in u
        ? u.equipped_banner_id
        : teamMember?.equipped_banner_id;
    const hasExplicitUnequip =
      explicitCommentBanner === 'none' || explicitCommentBanner === 'default';
    const rawBanner = hasExplicitUnequip
      ? explicitCommentBanner
      : typeof explicitCommentBanner === 'string' && explicitCommentBanner.trim() !== ''
        ? explicitCommentBanner
        : typeof explicitProfileBanner === 'string' && explicitProfileBanner.trim() !== ''
          ? explicitProfileBanner
          : null;
    const rawColor = 'name_color' in u ? u.name_color : (teamMember?.name_color ?? null);
    const rawTitleId = 'equipped_title_id' in u ? u.equipped_title_id : (teamMember?.equipped_title_id ?? null);
    const rawTitleName = 'equipped_title_name' in u ? u.equipped_title_name : (teamMember?.equipped_title_name ?? null);
    return {
      id: uid || null,
      username: u?.username || teamMember?.username || null,
      display_name: u?.display_name || teamMember?.displayName || null,
      avatar_id: 'avatar_id' in u ? u.avatar_id : (teamMember?.avatar_id ?? null),
      avatar_crop: 'avatar_crop' in u ? u.avatar_crop : (teamMember?.avatar_crop ?? null),
      avatar_frame_id: privacyAllowed ? rawFrame : null,
      equipped_comment_banner_id: privacyAllowed ? rawBanner : null,
      equipped_banner_id: privacyAllowed ? explicitProfileBanner ?? null : null,
      name_color: privacyAllowed ? rawColor : null,
      equipped_title_id: privacyAllowed ? rawTitleId : null,
      equipped_title_name: privacyAllowed ? rawTitleName : null,
      privacy_show_cosmetics: privacyAllowed
    };
  }

  function resolveChatAuthorTitleName(
    authorProfile: ReturnType<typeof resolveMessageAuthorProfile>
  ): string | null {
    if (!authorProfile || authorProfile.privacy_show_cosmetics === false) return null;
    if (typeof authorProfile.equipped_title_name === 'string' && authorProfile.equipped_title_name.trim() !== '') {
      return authorProfile.equipped_title_name.trim();
    }
    const rawId = authorProfile.equipped_title_id;
    if (!rawId || rawId === 'none' || rawId === 'default') return null;
    const resolved = getTitleById(rawId);
    if (resolved && resolved.id !== 'custom') return resolved.name;
    if (typeof rawId === 'string' && rawId.startsWith('title_')) {
      return rawId
        .replace(/^title_/, '')
        .split('_')
        .filter(Boolean)
        .map((w) => w.charAt(0).toUpperCase() + w.slice(1))
        .join(' ');
    }
    return String(rawId);
  }

  let effectivePositions = $derived.by(() => {
    const merged: Array<{ id: string; name: string }> = [];
    const seen: Record<string, boolean> = {};
    const pushPos = (p: any) => {
      const name = String(p?.name || '').trim();
      const key = name.toLowerCase();
      if (!name || seen[key]) return;
      seen[key] = true;
      merged.push({ id: String(p?.id || key), name });
    };
    for (const p of positions || []) pushPos(p);
    for (const m of team || []) {
      for (const p of m?.positions || []) pushPos(p);
    }
    return merged;
  });

  let roleNamesLower = $derived.by(() => {
    const set: Record<string, boolean> = { todos: true, everyone: true };
    for (const p of effectivePositions) {
      if (p?.name) set[String(p.name).toLowerCase()] = true;
    }
    return set;
  });

  function resolveMessageAuthorUsername(msg: any): string | null {
    if (msg?.user?.username) return String(msg.user.username);
    const uid = msg?.user_id || msg?.user?.id;
    if (uid && teamLookup.byId[String(uid)]?.username) {
      return String(teamLookup.byId[String(uid)].username);
    }
    return null;
  }

  function safeChatHref(value: string): string | null {
    if (value.startsWith('/api/scan/attachments/') || value.startsWith('/media/')) return value;
    try {
      const url = new URL(value);
      return url.protocol === 'https:' || url.protocol === 'http:' ? url.href : null;
    } catch {
      return null;
    }
  }

  function isLikelyGifHref(href: string): boolean {
    return /\.(gif|webp)(?:[?#]|$)/i.test(href) || /tenor\.com|giphy\.com|klipy\.com/i.test(href);
  }

  function formatMessageSegments(text: string): MessageSegment[] {
    if (!text) return [];
    const segments: MessageSegment[] = [];
    const token = /(!?)(?:📎\s*)?\[([^\]]+)\]\(([^)]+)\)(?:\s*\(([^)]+(?:KB|MB|B|bytes))\))?|(@[a-zA-Z0-9_À-ÿ-]+)/g;
    let cursor = 0;
    for (const match of text.matchAll(token)) {
      const offset = match.index ?? 0;
      if (offset > cursor) segments.push({ type: 'text', value: text.slice(cursor, offset) });
      if (match[2] !== undefined) {
        const isMarkdownImage = match[1] === '!';
        const attachment = !isMarkdownImage ? parseChatAttachmentLink(match[2], match[3], match[4]) : null;
        if (attachment) {
          segments.push({
            type: attachment.kind === 'image' ? 'image_attachment' : 'file_attachment',
            value: attachment.filename,
            href: attachment.downloadUrl,
            attachment
          });
        } else {
          const href = safeChatHref(match[3]);
          if (href && (isMarkdownImage || isLikelyGifHref(href))) {
            segments.push({ type: 'gif', value: match[2] || 'GIF', href });
          } else {
            segments.push(href ? { type: 'link', value: match[2], href } : { type: 'text', value: match[0] });
          }
        }
      } else {
        const rawHandle = match[5];
        const cleanLower = rawHandle.slice(1).toLowerCase();
        const userHit = teamLookup.byUsernameLower[cleanLower];
        if (userHit) {
          segments.push({ type: 'mention_user', value: rawHandle, username: userHit.username });
        } else if (roleNamesLower[cleanLower]) {
          segments.push({ type: 'mention_role', value: rawHandle });
        } else {
          segments.push({ type: 'text', value: rawHandle });
        }
      }
      cursor = offset + match[0].length;
    }
    if (cursor < text.length) segments.push({ type: 'text', value: text.slice(cursor) });
    return segments;
  }

  // Mention autocomplete popup state
  let showMentionMenu = $state(false);
  let mentionQuery = $state('');
  let mentionIndex = $state(0);

  // Thread sidebar panel state
  let activeThreadMessage = $state<any>(null);
  let threadReplyInput = $state('');
  let isSendingThread = $state(false);

  // Category & Channel Create / Edit / Delete Modal states
  let showCreateCategoryModal = $state(false);
  let editingCategoryObj = $state<any | null>(null);
  let newCategoryName = $state('');
  let categoryPermState = $state<GranularPermissionState>(createPermissionStateFromRecord());
  let categoryActionError = $state('');
  let isSavingCategory = $state(false);

  let showCreateChannelModal = $state(false);
  let editingChannelObj = $state<any | null>(null);
  let newChannelName = $state('');
  let newChannelCategoryId = $state('NONE');
  let newChannelCustomCategory = $state('');
  let newChannelType = $state<'CHAT' | 'ANNOUNCEMENT'>('CHAT');
  let newChannelDesc = $state('');
  let newChannelInheritCategory = $state(true);
  let channelPermState = $state<GranularPermissionState>(createPermissionStateFromRecord());
  let createChannelError = $state('');
  let isSavingChannel = $state(false);

  let deletingCategoryObj = $state<any | null>(null);
  let categoryDeleteConfirmed = $state(false);
  let categoryDeleteStrategy = $state<'uncategorized' | 'move'>('uncategorized');
  let categoryDeleteTargetId = $state('');
  let categoryDeleteError = $state('');
  let isDeletingCategory = $state(false);

  let deletingChannelObj = $state<any | null>(null);
  let channelDeleteConfirmed = $state(false);
  let channelDeleteHasMessages = $state(false);
  let channelDeleteForceWithMessages = $state(false);
  let channelDeleteMessageCount = $state(0);
  let channelDeleteError = $state('');
  let isDeletingChannel = $state(false);

  let adminMembersList = $derived(
    Array.isArray(adminMembers) && adminMembers.length > 0 ? adminMembers : team || []
  );

  function closeDeleteModal() {
    if (!isDeletingMessage) messageToDelete = null;
  }

  function openCategoryModal(section?: any) {
    categoryActionError = '';
    if (section) {
      editingCategoryObj = section;
      newCategoryName = section.name || '';
      categoryPermState = createPermissionStateFromRecord(section.raw || section);
    } else {
      editingCategoryObj = null;
      newCategoryName = '';
      categoryPermState = createPermissionStateFromRecord();
    }
    showCreateCategoryModal = true;
  }

  function closeCreateCategoryModal() {
    showCreateCategoryModal = false;
    editingCategoryObj = null;
    categoryActionError = '';
  }

  function openCreateChannelForCategory(catId?: string) {
    createChannelError = '';
    editingChannelObj = null;
    newChannelName = '';
    newChannelDesc = '';
    newChannelType = 'CHAT';
    newChannelInheritCategory = true;
    channelPermState = createPermissionStateFromRecord();
    if (catId && (catId === 'NONE' || orderedChatCategories.some((c) => c.id === catId))) {
      newChannelCategoryId = catId;
      newChannelCustomCategory = '';
    } else if (orderedChatCategories.length > 0) {
      newChannelCategoryId = orderedChatCategories[0].id;
      newChannelCustomCategory = '';
    } else {
      newChannelCategoryId = 'NONE';
      newChannelCustomCategory = '';
    }
    showCreateChannelModal = true;
  }

  function openEditChannelModal(ch: any) {
    createChannelError = '';
    editingChannelObj = ch;
    newChannelName = ch.name || '';
    newChannelDesc = ch.description || '';
    newChannelType = ch.type === 'ANNOUNCEMENT' || ch.type === 'ANNOUNCEMENTS' ? 'ANNOUNCEMENT' : 'CHAT';
    if (ch.category_id && orderedChatCategories.some((c) => c.id === String(ch.category_id))) {
      newChannelCategoryId = String(ch.category_id);
    } else {
      const legacyCatName = String(ch.category || '').trim().toLowerCase();
      const matchedCat =
        legacyCatName && legacyCatName !== 'sem categoria'
          ? orderedChatCategories.find((c) => c.name.toLowerCase() === legacyCatName)
          : null;
      newChannelCategoryId = matchedCat ? matchedCat.id : 'NONE';
    }
    newChannelCustomCategory = '';
    newChannelInheritCategory = newChannelCategoryId !== 'NONE' && ch.inherit_category_permissions !== false;
    channelPermState = createPermissionStateFromRecord(ch);
    showCreateChannelModal = true;
  }

  function closeCreateChannelModal() {
    showCreateChannelModal = false;
    editingChannelObj = null;
    createChannelError = '';
  }

  function openDeleteCategoryModal(section: any) {
    deletingCategoryObj = section;
    categoryDeleteConfirmed = false;
    categoryDeleteStrategy = 'uncategorized';
    const altCat = orderedChatCategories.find((c) => c.id !== section.id);
    categoryDeleteTargetId = altCat?.id || '';
    categoryDeleteError = '';
  }

  function closeDeleteCategoryModal() {
    if (!isDeletingCategory) deletingCategoryObj = null;
  }

  function openDeleteChannelModal(ch: any) {
    deletingChannelObj = ch;
    channelDeleteConfirmed = false;
    channelDeleteHasMessages = false;
    channelDeleteForceWithMessages = false;
    channelDeleteMessageCount = 0;
    channelDeleteError = '';
  }

  function closeDeleteChannelModal() {
    if (!isDeletingChannel) deletingChannelObj = null;
  }

  async function submitCategoryForm(event: SubmitEvent) {
    event.preventDefault();
    if (!newCategoryName.trim() || isSavingCategory) return;
    isSavingCategory = true;
    categoryActionError = '';
    try {
      const fd = new FormData();
      fd.set('scan_id', currentScanId);
      fd.set('name', newCategoryName.trim());
      if (editingCategoryObj) {
        if (editingCategoryObj.persisted) {
          fd.set('category_id', editingCategoryObj.id);
        } else if (String(editingCategoryObj.id || '').startsWith('LEGACY:')) {
          fd.set('old_category', editingCategoryObj.name);
        }
      }
      appendGranularPermissionsToFormData(fd, categoryPermState, true);
      if (editingCategoryObj) {
        fd.set('clear_roles', '1');
        fd.set('clear_write_roles', '1');
      }
      const actionName = editingCategoryObj ? 'updateCategory' : 'createCategory';
      const res = await postChatAction(`?/${actionName}&id=${encodeURIComponent(currentScanId)}&tab=chat`, fd);
      if (!res.ok) {
        categoryActionError = String(res.data?.message || 'Não foi possível salvar a categoria.');
        return;
      }
      closeCreateCategoryModal();
      await loadChatSnapshot();
    } catch {
      categoryActionError = 'Erro de rede ao salvar a categoria.';
    } finally {
      isSavingCategory = false;
    }
  }

  async function submitChannelForm(event: SubmitEvent) {
    event.preventDefault();
    if (!newChannelName.trim() || isSavingChannel) return;
    isSavingChannel = true;
    createChannelError = '';
    try {
      const fd = new FormData();
      fd.set('scan_id', currentScanId);
      fd.set('name', newChannelName.trim());
      fd.set('type', newChannelType);
      fd.set('category_id', newChannelCategoryId);
      if (newChannelCategoryId === 'CUSTOM' && newChannelCustomCategory.trim()) {
        fd.set('category', newChannelCustomCategory.trim());
      }
      fd.set('description', newChannelDesc.trim());
      const effectiveInherit = newChannelCategoryId !== 'NONE' && newChannelInheritCategory;
      fd.set('inherit_category_permissions', effectiveInherit ? 'true' : 'false');
      if (editingChannelObj) {
        fd.set('channel_id', editingChannelObj.id);
      }
      if (!effectiveInherit) {
        appendGranularPermissionsToFormData(fd, channelPermState, true);
        if (editingChannelObj) {
          fd.set('clear_roles', '1');
          fd.set('clear_write_roles', '1');
        }
      } else if (editingChannelObj) {
        appendGranularPermissionsToFormData(fd, createPermissionStateFromRecord({ type: newChannelType }), true);
      }
      const actionName = editingChannelObj ? 'updateChannel' : 'createChannel';
      const res = await postChatAction(`?/${actionName}&id=${encodeURIComponent(currentScanId)}&tab=chat`, fd);
      if (!res.ok) {
        createChannelError = String(res.data?.message || 'Não foi possível salvar o canal.');
        return;
      }
      closeCreateChannelModal();
      await loadChatSnapshot();
    } catch {
      createChannelError = 'Erro de rede ao salvar o canal.';
    } finally {
      isSavingChannel = false;
    }
  }

  async function confirmDeleteCategory(event: SubmitEvent) {
    event.preventDefault();
    if (!deletingCategoryObj || !categoryDeleteConfirmed || isDeletingCategory) return;
    isDeletingCategory = true;
    categoryDeleteError = '';
    try {
      const fd = new FormData();
      fd.set('scan_id', currentScanId);
      if (deletingCategoryObj.persisted) {
        fd.set('category_id', deletingCategoryObj.id);
      } else {
        fd.set('old_category', deletingCategoryObj.name);
      }
      fd.set('confirm_delete', 'true');
      fd.set('channel_strategy', categoryDeleteStrategy);
      if (categoryDeleteStrategy === 'move' && categoryDeleteTargetId) {
        fd.set('target_category_id', categoryDeleteTargetId);
      }
      const res = await postChatAction(`?/deleteCategory&id=${encodeURIComponent(currentScanId)}&tab=chat`, fd);
      if (!res.ok) {
        categoryDeleteError = String(res.data?.message || 'Não foi possível excluir a categoria.');
        return;
      }
      deletingCategoryObj = null;
      await loadChatSnapshot();
    } catch {
      categoryDeleteError = 'Erro de rede ao excluir a categoria.';
    } finally {
      isDeletingCategory = false;
    }
  }

  async function archiveChannelFromModal(ch: any) {
    if (!ch || isDeletingChannel) return;
    isDeletingChannel = true;
    channelDeleteError = '';
    try {
      const fd = new FormData();
      fd.set('scan_id', currentScanId);
      fd.set('channel_id', ch.id);
      fd.set('archived', 'true');
      const res = await postChatAction(`?/archiveChannel&id=${encodeURIComponent(currentScanId)}&tab=chat`, fd);
      if (!res.ok) {
        channelDeleteError = String(res.data?.message || 'Não foi possível arquivar o canal.');
        return;
      }
      deletingChannelObj = null;
      showDeepLinkNotice(`Canal #${ch.name} arquivado com histórico preservado.`);
      await loadChatSnapshot();
    } catch {
      channelDeleteError = 'Erro de rede ao arquivar canal.';
    } finally {
      isDeletingChannel = false;
    }
  }

  async function confirmDeleteChannel(event: SubmitEvent) {
    event.preventDefault();
    if (!deletingChannelObj || !channelDeleteConfirmed || isDeletingChannel) return;
    isDeletingChannel = true;
    channelDeleteError = '';
    try {
      const fd = new FormData();
      fd.set('scan_id', currentScanId);
      fd.set('channel_id', deletingChannelObj.id);
      fd.set('confirm_delete', 'true');
      if (channelDeleteForceWithMessages) {
        fd.set('confirm_with_messages', 'true');
      }
      const res = await postChatAction(`?/deleteChannel&id=${encodeURIComponent(currentScanId)}&tab=chat`, fd);
      if (res.data?.hasMessages) {
        channelDeleteHasMessages = true;
        channelDeleteMessageCount = Number(res.data.messageCount || 0);
        channelDeleteError = String(res.data.message || 'Este canal possui mensagens.');
        return;
      }
      if (!res.ok) {
        channelDeleteError = String(res.data?.message || 'Não foi possível excluir o canal.');
        return;
      }
      const removedId = deletingChannelObj.id;
      deletingChannelObj = null;
      if (activeChannelId === removedId) activeChannelId = '';
      await loadChatSnapshot();
    } catch {
      channelDeleteError = 'Erro de rede ao excluir o canal.';
    } finally {
      isDeletingChannel = false;
    }
  }

  async function moveCategory(categoryId: string, direction: 'up' | 'down') {
    if (!isOwnerOrAdmin || isReordering) return;
    const items = [...orderedChatCategories];
    const idx = items.findIndex((c) => c.id === categoryId);
    if (idx === -1) return;
    const targetIdx = direction === 'up' ? idx - 1 : idx + 1;
    if (targetIdx < 0 || targetIdx >= items.length) return;
    const [moved] = items.splice(idx, 1);
    items.splice(targetIdx, 0, moved);
    const orders = items.map((c, i) => ({ id: c.id, display_order: i * 10 }));
    try {
      isReordering = true;
      const fd = new FormData();
      fd.set('scan_id', currentScanId);
      fd.set('orders', JSON.stringify(orders));
      await postChatAction(`?/reorderCategories&id=${encodeURIComponent(currentScanId)}&tab=chat`, fd);
      await loadChatSnapshot();
    } catch (e) {
      console.error('Failed to reorder categories:', e);
    } finally {
      isReordering = false;
    }
  }

  function dismissBackdrop(event: MouseEvent, close: () => void) {
    if (event.target === event.currentTarget) {
      if ((mobileLongPressMsg || mobileAdminContext) && Date.now() - longPressOpenedAt < 450) return;
      close();
    }
  }

  function closeOverlayOnEscape(event: KeyboardEvent) {
    if (event.key !== 'Escape') return;
    if (lightboxAttachment) {
      lightboxAttachment = null;
    } else if (desktopContextMenu) {
      closeDesktopContextMenu();
    } else if (adminContextMenu) {
      closeAdminContextMenu();
    } else if (deletingCategoryObj) {
      closeDeleteCategoryModal();
    } else if (deletingChannelObj) {
      closeDeleteChannelModal();
    } else if (messageToDelete) {
      closeDeleteModal();
    } else if (showCreateCategoryModal) {
      closeCreateCategoryModal();
    } else if (showCreateChannelModal) {
      closeCreateChannelModal();
    } else if (mobileAdminContext) {
      closeMobileAdminContext();
    } else if (showMobileChannelsDrawer) {
      showMobileChannelsDrawer = false;
    } else if (mobileLongPressMsg) {
      closeMobileMsgMenu();
    } else if (replyingTo) {
      replyingTo = null;
    }
  }

  function toggleCategoryCollapsed(catKey: string) {
    const next = { ...collapsedCategories, [catKey]: !collapsedCategories[catKey] };
    collapsedCategories = next;
    try {
      localStorage.setItem(`nox_scan_chat_collapsed_${currentScanId}`, JSON.stringify(next));
    } catch {
      /* ignore */
    }
  }

  // Pinned message filter
  let showOnlyPinned = $state(false);
  let displayedMessages = $derived(
    showOnlyPinned
      ? channelMessages.filter((m: any) => m.pinned)
      : channelMessages
  );

  let displayMessageGroups = $derived.by(() => {
    const groups: Array<{
      key: string;
      userId: string | null;
      deleted: boolean;
      showUnreadDivider: boolean;
      bannerVisual: ReturnType<typeof resolveEquippedCommentBannerVisual>;
      items: Array<{
        msg: any;
        isGrouped: boolean;
        authorUsername: string | null;
        authorDisplay: string;
        authorProfile: ReturnType<typeof resolveMessageAuthorProfile>;
        authorCommentBanner: ReturnType<typeof resolveEquippedCommentBannerVisual>;
        authorColor: ReturnType<typeof getNameColorInfo>;
        authorTitleName: string | null;
        groupedReactions: Array<{ emoji: string; count: number; reactedByMe: boolean }>;
      }>;
    }> = [];

    for (let idx = 0; idx < displayedMessages.length; idx++) {
      const msg = displayedMessages[idx];
      const prevMsg = idx > 0 ? displayedMessages[idx - 1] : null;
      const isGrouped = Boolean(
        prevMsg &&
        !prevMsg.deleted_at &&
        !msg.deleted_at &&
        !msg.reply_to_id &&
        msg.id !== firstUnreadMsgId &&
        prevMsg.user_id === msg.user_id &&
        Math.abs(new Date(msg.created_at).getTime() - new Date(prevMsg.created_at).getTime()) < 5 * 60 * 1000
      );

      if (msg.deleted_at) {
        groups.push({
          key: String(msg.id),
          userId: msg.user_id ? String(msg.user_id) : null,
          deleted: true,
          showUnreadDivider: msg.id === firstUnreadMsgId,
          bannerVisual: null,
          items: [
            {
              msg,
              isGrouped: false,
              authorUsername: null,
              authorDisplay: 'Membro',
              authorProfile: resolveMessageAuthorProfile(msg),
              authorCommentBanner: null,
              authorColor: getNameColorInfo(null),
              authorTitleName: null,
              groupedReactions: []
            }
          ]
        });
        continue;
      }

      const authorProfile = resolveMessageAuthorProfile(msg);
      const authorCommentBanner = resolveEquippedCommentBannerVisual(authorProfile);
      const item = {
        msg,
        isGrouped,
        authorUsername: resolveMessageAuthorUsername(msg),
        authorDisplay: msg.user?.display_name || msg.user?.username || 'Membro',
        authorProfile,
        authorCommentBanner,
        authorColor: getNameColorInfo(authorProfile.name_color),
        authorTitleName: resolveChatAuthorTitleName(authorProfile),
        groupedReactions: getGroupedReactions(msg.reactions || [])
      };

      const currentGroup = groups[groups.length - 1];
      if (
        isGrouped &&
        currentGroup &&
        !currentGroup.deleted &&
        currentGroup.userId === (msg.user_id ? String(msg.user_id) : null)
      ) {
        currentGroup.items.push(item);
        if (!currentGroup.bannerVisual && authorCommentBanner) {
          currentGroup.bannerVisual = authorCommentBanner;
        }
      } else {
        groups.push({
          key: String(msg.id),
          userId: msg.user_id ? String(msg.user_id) : null,
          deleted: false,
          showUnreadDivider: msg.id === firstUnreadMsgId,
          bannerVisual: authorCommentBanner,
          items: [item]
        });
      }
    }
    return groups;
  });

  // Dynamic Discord Categories & Channels grouping
  let orderedChatCategories = $derived.by(() => {
    const sortedCats = [...(chatCategories || [])].sort(
      (a: any, b: any) =>
        (a.display_order ?? 0) - (b.display_order ?? 0) ||
        String(a.name || '').localeCompare(String(b.name || ''), 'pt-BR')
    );
    const seen = new SvelteSet<string>();
    const list: Array<{ id: string; name: string; raw?: any }> = [];
    for (const c of sortedCats) {
      const id = String(c?.id || '');
      const name = String(c?.name || '').trim();
      if (!id || !name || seen.has(id)) continue;
      seen.add(id);
      list.push({ id, name, raw: c });
    }
    return list;
  });

  let groupedChannelSections = $derived.by(() => {
    const buckets = new SvelteMap<string, any[]>();
    for (const c of localChannels) {
      let key = 'NONE';
      if (c.category_id && orderedChatCategories.some((cat) => cat.id === String(c.category_id))) {
        key = String(c.category_id);
      } else {
        const raw = String(c.category || '').trim();
        if (raw && raw.toLowerCase() !== 'sem categoria') {
          const byName = orderedChatCategories.find((cat) => cat.name.toLowerCase() === raw.toLowerCase());
          key = byName ? byName.id : `LEGACY:${raw}`;
        }
      }
      if (!buckets.has(key)) buckets.set(key, []);
      buckets.get(key)!.push(c);
    }

    const sections: Array<{ id: string; name: string; persisted: boolean; raw?: any; channels: any[] }> = [];
    for (const cat of orderedChatCategories) {
      const chs = buckets.get(cat.id) || [];
      if (chs.length > 0 || isOwnerOrAdmin) {
        sections.push({ id: cat.id, name: cat.name, persisted: true, raw: cat.raw, channels: chs });
      }
      buckets.delete(cat.id);
    }
    for (const [key, chs] of buckets.entries()) {
      sections.push({
        id: key,
        name: key === 'NONE' ? 'Sem categoria' : key.startsWith('LEGACY:') ? key.slice(7) : String(chs[0]?.category || 'Sem categoria'),
        persisted: false,
        channels: chs
      });
    }
    return sections;
  });

  // Autocomplete candidate list
  let mentionCandidates = $derived.by(() => {
    if (!showMentionMenu) return [];
    const q = mentionQuery.toLowerCase();
    const res: Array<{
      type: 'user' | 'position' | 'all';
      id: string;
      label: string;
      sub: string;
      avatar_id?: string | null;
      avatar_crop?: any;
      avatar_frame_id?: string | null;
      display_name?: string | null;
      username?: string | null;
    }> = [];

    if (isOwnerOrAdmin && ('todos'.includes(q) || 'everyone'.includes(q))) {
      res.push({ type: 'all', id: 'all', label: '@todos', sub: 'Notifica todos os membros da Scan' });
    }

    for (const p of effectivePositions) {
      if (p.name.toLowerCase().includes(q)) {
        res.push({ type: 'position', id: p.id, label: '@' + p.name, sub: 'Notifica todos os ' + p.name + 's da Scan' });
      }
    }

    for (const m of team) {
      // team items are flat: id, username, display_name, role are direct properties
      // (server spreads ...r.members into the object)
      const username = m.username || m.members?.username || m.member?.username;
      const displayName = m.display_name || m.members?.display_name || m.member?.display_name;
      const memberId = m.id || m.members?.id || m.member?.id;
      const avatarId = m.avatar_id || m.members?.avatar_id || m.member?.avatar_id;
      const avatarCrop = m.avatar_crop ?? m.members?.avatar_crop ?? m.member?.avatar_crop ?? null;
      const avatarFrameId = m.privacy_show_cosmetics === false
        ? null
        : (m.avatar_frame_id || m.members?.avatar_frame_id || m.member?.avatar_frame_id || null);
      if (username) {
        const matchName = (displayName || '').toLowerCase().includes(q) || username.toLowerCase().includes(q);
        if (matchName) {
          res.push({
            type: 'user',
            id: memberId,
            label: '@' + username,
            sub: displayName || m.role || '',
            avatar_id: avatarId,
            avatar_crop: avatarCrop,
            avatar_frame_id: avatarFrameId,
            display_name: displayName,
            username: username
          });
        }
      }
    }

    return res.slice(0, 6);
  });

  function handleInputKeyDown(e: KeyboardEvent) {
    if (showMentionMenu && mentionCandidates.length > 0) {
      if (e.key === 'ArrowDown') {
        e.preventDefault();
        mentionIndex = (mentionIndex + 1) % mentionCandidates.length;
        return;
      }
      if (e.key === 'ArrowUp') {
        e.preventDefault();
        mentionIndex = (mentionIndex - 1 + mentionCandidates.length) % mentionCandidates.length;
        return;
      }
      if (e.key === 'Enter' || e.key === 'Tab') {
        e.preventDefault();
        selectMention(mentionCandidates[mentionIndex]);
        return;
      }
      if (e.key === 'Escape') {
        showMentionMenu = false;
        return;
      }
    }

    if (e.key === 'Enter' && !e.shiftKey) {
      e.preventDefault();
      const form = (e.target as HTMLElement).closest('form');
      if (form && messageInput.trim()) form.requestSubmit();
    }
  }

  function handleInputChange(val: string) {
    messageInput = val;
    broadcastTyping();
    const lastAt = val.lastIndexOf('@');
    if (lastAt !== -1 && (lastAt === 0 || /\s/.test(val[lastAt - 1]))) {
      const query = val.slice(lastAt + 1);
      if (!/\s/.test(query)) {
        showMentionMenu = true;
        mentionQuery = query;
        mentionIndex = 0;
        return;
      }
    }
    showMentionMenu = false;
  }

  function selectMention(item: { type: string; id: string; label: string }) {
    const lastAt = messageInput.lastIndexOf('@');
    if (lastAt !== -1) {
      messageInput = messageInput.slice(0, lastAt) + item.label + ' ';
    }
    if (!trackedMentions.some((m) => m.label === item.label)) {
      trackedMentions = [...trackedMentions, item];
    }
    showMentionMenu = false;
  }
</script>

<svelte:window onkeydown={closeOverlayOnEscape} />

<div
  class="chat-module-root"
  class:is-mobile-keyboard-open={mobileKeyboardOpen}
  style={mobileChatHeightPx ? `--chat-mobile-height: ${mobileChatHeightPx}px;` : ''}
>
  <!-- Left Sidebar: Channels & Categories -->
  <aside class="chat-channels-sidebar">
    <div class="channels-sidebar-header">
      <span class="channels-header-title">CANAIS DA SCAN</span>
      {#if isOwnerOrAdmin}
        <div class="channels-sidebar-admin-btns">
          <button
            type="button"
            class="btn-icon-xs"
            data-testid="chat-btn-new-category"
            title="Criar categoria"
            onclick={() => openCategoryModal()}
          >
            <FolderPlus size={14} />
          </button>
          <button
            type="button"
            class="btn-icon-xs"
            data-testid="chat-btn-new-channel"
            title="Criar novo canal"
            onclick={() => openCreateChannelForCategory()}
          >
            <Plus size={14} />
          </button>
        </div>
      {/if}
    </div>

    <div class="channels-list-scroll">
      {#each groupedChannelSections as section (section.id)}
        {@const isCollapsed = Boolean(collapsedCategories[section.id])}
        <div class="category-block" data-category-id={section.id}>
          <div
            class="category-header-row"
            oncontextmenu={(e) => {
              if (isOwnerOrAdmin && section.id !== 'NONE') openAdminContextMenu(e, 'category', section);
            }}
            ontouchstart={(e) => startAdminLongPress(e, 'category', section)}
            ontouchmove={handleLongPressMove}
            ontouchend={cancelLongPress}
            ontouchcancel={cancelLongPress}
          >
            <button
              type="button"
              class="category-toggle-btn"
              aria-expanded={!isCollapsed}
              onclick={() => toggleCategoryCollapsed(section.id)}
            >
              {#if isCollapsed}
                <ChevronRight size={12} />
              {:else}
                <ChevronDown size={12} />
              {/if}
              <span class="category-name">{section.name}</span>
              {#if section.raw?.is_private}
                <Shield size={11} class="private-badge" title="Categoria restrita" />
              {/if}
            </button>
            {#if isOwnerOrAdmin && section.id !== 'NONE'}
              <button
                type="button"
                class="btn-cat-add-ch"
                title="Permissões e renomear categoria {section.name}"
                aria-label="Permissões e renomear categoria {section.name}"
                onclick={(e) => { e.stopPropagation(); openCategoryModal(section); }}
              >
                <Edit2 size={11} />
              </button>
            {/if}
            {#if isOwnerOrAdmin && section.persisted}
              <button
                type="button"
                class="btn-cat-add-ch"
                title="Novo canal em {section.name}"
                aria-label="Novo canal em {section.name}"
                onclick={() => openCreateChannelForCategory(section.id)}
              >
                <Plus size={12} />
              </button>
            {/if}
          </div>
          {#if !isCollapsed}
            <div class="category-channels">
              {#each section.channels as ch, chIdx (ch.id)}
                {@const unreadCount = getChannelUnreadCount(ch.id)}
                <div
                  class="channel-nav-item-wrapper"
                  class:is-dragged={draggedChannelId === ch.id}
                  class:drag-over={dragOverChannelId === ch.id}
                  draggable={isOwnerOrAdmin}
                  oncontextmenu={(e) => {
                    if (isOwnerOrAdmin) openAdminContextMenu(e, 'channel', ch);
                  }}
                  ontouchstart={(e) => startAdminLongPress(e, 'channel', ch)}
                  ontouchmove={handleLongPressMove}
                  ontouchend={cancelLongPress}
                  ontouchcancel={cancelLongPress}
                  ondragstart={(e) => {
                    if (!isOwnerOrAdmin) return;
                    draggedChannelId = ch.id;
                    e.dataTransfer?.setData('text/plain', ch.id);
                  }}
                  ondragover={(e) => {
                    if (!isOwnerOrAdmin) return;
                    e.preventDefault();
                    dragOverChannelId = ch.id;
                  }}
                  ondragleave={() => {
                    if (dragOverChannelId === ch.id) dragOverChannelId = null;
                  }}
                  ondrop={(e) => {
                    e.preventDefault();
                    handleDropChannel(ch.id);
                  }}
                >
                  {#if isOwnerOrAdmin}
                    <span class="drag-handle" title="Arraste para reordenar canal">
                      <GripVertical size={13} />
                    </span>
                  {/if}

                  <button
                    type="button"
                    class="channel-nav-item"
                    class:active={ch.id === activeChannelId}
                    onclick={() => {
                      activeChannelId = ch.id;
                      showOnlyPinned = false;
                      activeThreadMessage = null;
                      replyingTo = null;
                      editingMessageId = null;
                    }}
                  >
                    {#if ch.type === 'ANNOUNCEMENT'}
                      <Megaphone size={14} class="channel-icon icon-announcement" />
                    {:else}
                      <Hash size={14} class="channel-icon" />
                    {/if}
                    <span class="channel-label">{ch.name}</span>
                    {#if unreadCount > 0}
                      <span class="channel-unread-pill">{unreadCount > 99 ? '99+' : unreadCount}</span>
                    {/if}
                    {#if ch.effective_is_private ?? ch.is_private}
                      <Shield size={11} class="private-badge" title="Canal Privado" />
                    {/if}
                    {#if (ch.effective_write_mode ?? ch.write_mode) === 'READ_ONLY'}
                      <Lock size={11} class="private-badge" title="Somente leitura" />
                    {/if}
                  </button>

                  {#if isOwnerOrAdmin}
                    <div class="channel-order-controls">
                      <button
                        type="button"
                        class="btn-order-arrow"
                        title="Editar canal e permissões"
                        aria-label="Editar canal #{ch.name}"
                        onclick={(e) => { e.stopPropagation(); openEditChannelModal(ch); }}
                      >
                        <Edit2 size={11} />
                      </button>
                      <button
                        type="button"
                        class="btn-order-arrow"
                        title="Mover canal para cima"
                        disabled={chIdx === 0 || isReordering}
                        onclick={(e) => { e.stopPropagation(); moveChannel(ch.id, 'up'); }}
                      >
                        ▲
                      </button>
                      <button
                        type="button"
                        class="btn-order-arrow"
                        title="Mover canal para baixo"
                        disabled={chIdx === section.channels.length - 1 || isReordering}
                        onclick={(e) => { e.stopPropagation(); moveChannel(ch.id, 'down'); }}
                      >
                        ▼
                      </button>
                    </div>
                  {/if}
                </div>
              {/each}
            </div>
          {/if}
        </div>
      {/each}
    </div>
  </aside>

  <!-- Central Chat Area -->
  <main class="chat-main-area">
    {#if chatError}
      <div class="chat-load-state chat-load-error" role="alert">
        <span>{chatError}</span>
        <button type="button" class="btn-control-pill" onclick={loadChatSnapshot}>Tentar novamente</button>
      </div>
    {:else if chatLoading && chatChannels.length === 0}
      <div class="chat-load-state">Carregando mensagens…</div>
    {/if}
    <!-- Channel Header -->
    <header class="channel-header-bar">
      <div class="channel-header-left">
        <button
          type="button"
          class="btn-control-pill btn-mobile-channels"
          data-testid="btn-mobile-channels-drawer"
          title="Categorias e canais"
          aria-label="Abrir categorias e canais"
          onclick={() => (showMobileChannelsDrawer = true)}
        >
          <Menu size={15} />
          <span>Canais</span>
          {#if totalOtherUnread > 0}
            <span class="mobile-unread-dot">{totalOtherUnread > 99 ? '99+' : totalOtherUnread}</span>
          {/if}
        </button>

        <div class="channel-header-info">
          <div class="channel-title-row">
            {#if activeChannel?.type === 'ANNOUNCEMENT'}
              <Megaphone size={17} class="title-icon icon-announcement" />
            {:else}
              <Hash size={17} class="title-icon" />
            {/if}
            <h2 class="channel-heading">{activeChannel?.name || 'geral'}</h2>
            {#if activeChannel?.effective_is_private ?? activeChannel?.is_private}
              <Shield size={12} class="private-badge" title="Canal Privado" />
            {/if}
          </div>
          {#if activeChannel?.description}
            <p class="channel-subdesc">{activeChannel.description}</p>
          {/if}
        </div>
      </div>

      <div class="channel-header-controls">
        <button
          type="button"
          class="btn-control-pill"
          class:active={showOnlyPinned}
          title="Ver mensagens fixadas"
          onclick={() => (showOnlyPinned = !showOnlyPinned)}
        >
          <Pin size={13} />
          <span>Fixadas</span>
        </button>
      </div>
    </header>

    <!-- Messages Scroll Feed -->
    <div class="messages-feed-viewport" bind:this={messagesFeedEl} onscroll={handleMessagesScroll}>
      {#if hasUnseenWhileScrolledUp}
        <button type="button" class="btn-jump-new-messages" onclick={jumpToLatestMessages}>
          <span>Novas mensagens ↓</span>
        </button>
      {/if}
      {#if deepLinkNotice}
        <div class="deep-link-notice-banner">
          <Shield size={14} />
          <span>{deepLinkNotice}</span>
          <button type="button" class="btn-dismiss-notice" onclick={() => (deepLinkNotice = null)}>
            <X size={13} />
          </button>
        </div>
      {/if}

      {#if displayedMessages.length === 0}
        <div class="empty-feed">
          <MessageSquare size={36} class="empty-feed-icon" />
          <p class="empty-feed-title">Nenhuma mensagem neste canal ainda</p>
          <p class="empty-feed-sub">
            {#if activeChannel?.type === 'ANNOUNCEMENT'}
              Avisos oficiais da administração serão exibidos aqui.
            {:else}
              Envie a primeira mensagem para iniciar a conversa da equipe!
            {/if}
          </p>
        </div>
      {:else}
        <div class="messages-list">
          {#each displayMessageGroups as group (group.key)}
            {#if group.showUnreadDivider}
              <div class="unread-divider-line">
                <div class="divider-rule"></div>
                <span class="divider-pill">Novas mensagens</span>
                <div class="divider-rule"></div>
              </div>
            {/if}

            {#if group.deleted}
              {@const msg = group.items[0].msg}
              <div class="message-card deleted-msg-card" id="msg-{msg.id}">
                <div class="deleted-msg-inner">
                  <span class="deleted-msg-icon"><Trash2 size={13} /></span>
                  <span class="deleted-msg-text">Mensagem excluída</span>
                  <span class="deleted-msg-time">{new Date(msg.created_at).toLocaleTimeString('pt-BR', { hour: '2-digit', minute: '2-digit' })}</span>
                </div>
              </div>
            {:else}
              <div
                class="chat-message-group"
                class:has-comment-banner={!!group.bannerVisual}
                class:is-multi-grouped={group.items.length > 1}
              >
                {#if group.bannerVisual}
                  <div
                    class="chat-banner-backdrop-wrap cosmetic-banner-backdrop-wrap"
                    class:is-stack-capped={group.items.length > 1}
                    aria-hidden="true"
                  >
                    {#if group.bannerVisual.assetUrl}
                      {@const groupBannerSrc = group.bannerVisual.assetUrl.startsWith('/media/')
                        ? resolveMediaResizeUrl(group.bannerVisual.assetUrl, 384)
                        : group.bannerVisual.assetUrl}
                      <div class="chat-comment-banner-bg cosmetic-banner-bg">
                        <img
                          src={groupBannerSrc}
                          alt=""
                          loading="lazy"
                          decoding="async"
                          use:gifPerf={{ isAnimated: isGifUrl(group.bannerVisual.assetUrl), pauseOffscreen: true, pauseHidden: true }}
                          class="chat-comment-banner-img cosmetic-banner-img"
                          style={getCosmeticImageStyle(group.bannerVisual.framing, 'cover')}
                        />
                      </div>
                    {:else if group.bannerVisual.background}
                      <div
                        class="chat-comment-banner-bg cosmetic-banner-bg"
                        style="background: {group.bannerVisual.background};"
                      ></div>
                    {/if}
                    <div class="chat-comment-banner-mask cosmetic-banner-mask"></div>
                  </div>
                {/if}

                {#each group.items as item (item.msg.id)}
                  {@const msg = item.msg}
                  {@const isGrouped = item.isGrouped}
                  {@const grouped = item.groupedReactions}
                  {@const authorUsername = item.authorUsername}
                  {@const authorDisplay = item.authorDisplay}
                  {@const authorProfile = item.authorProfile}
                  {@const authorCommentBanner = item.authorCommentBanner || group.bannerVisual}
                  {@const authorColor = item.authorColor}
                  <div
                    class="message-card"
                    id="msg-{msg.id}"
                    class:pinned={msg.pinned}
                    class:is-grouped={isGrouped}
                    class:has-comment-banner={!!authorCommentBanner}
                    oncontextmenu={(e) => openDesktopContextMenu(e, msg)}
                  >
                {#if msg.reply_to_id}
                  <button
                    type="button"
                    class="reply-quote-row"
                    onclick={() => scrollToMessage(msg.reply_to_id)}
                    title="Ir para a mensagem original"
                  >
                    <CornerDownRight size={12} class="reply-curve" />
                    {#if msg.reply_to?.deleted_at || !msg.reply_to}
                      <span class="reply-content-preview reply-unavailable">Mensagem original indisponível</span>
                    {:else}
                      <span class="reply-author">@{msg.reply_to?.user?.display_name || msg.reply_to?.user?.username || 'Membro'}:</span>
                      <span class="reply-content-preview">{msg.reply_to?.content ? (msg.reply_to.content.slice(0, 75) + (msg.reply_to.content.length > 75 ? '...' : '')) : 'Mensagem original indisponível'}</span>
                    {/if}
                  </button>
                {/if}

              <div
                class="message-card-inner"
                ontouchstart={(e) => startLongPress(e, msg)}
                ontouchend={cancelLongPress}
                ontouchcancel={cancelLongPress}
                ontouchmove={handleLongPressMove}
              >
                <div class="message-avatar-col">
                  {#if isGrouped}
                    <span class="grouped-hover-time">{new Date(msg.created_at).toLocaleTimeString('pt-BR', { hour: '2-digit', minute: '2-digit' })}</span>
                  {:else if authorUsername}
                    <a href="/u/{authorUsername}" class="chat-author-avatar-link" title="Ver perfil de {authorDisplay}">
                      <UserAvatar
                        user={authorProfile}
                        displayName={authorDisplay}
                        avatarId={authorProfile.avatar_id}
                        crop={authorProfile.avatar_crop}
                        frameId={authorProfile.avatar_frame_id}
                        size={36}
                        loading="eager"
                      />
                    </a>
                  {:else}
                    <UserAvatar
                      user={authorProfile}
                      displayName={authorDisplay}
                      avatarId={authorProfile.avatar_id}
                      crop={authorProfile.avatar_crop}
                      frameId={authorProfile.avatar_frame_id}
                      size={36}
                      loading="eager"
                    />
                  {/if}
                </div>

                <div class="message-body-col">
                  {#if !isGrouped}
                    <div class="message-meta-row">
                      {#if authorUsername}
                        <a href="/u/{authorUsername}" class="author-name author-name-link {authorColor.className}" style={authorColor.style} title="Abrir perfil de {authorDisplay}">
                          {authorDisplay}
                        </a>
                      {:else}
                        <span class="author-name {authorColor.className}" style={authorColor.style}>{authorDisplay}</span>
                      {/if}
                      {#if item.authorTitleName}
                        <span class="chat-title-badge cosmetic-title-pill" title={item.authorTitleName}>
                          <Crown size={10} />
                          <span>{item.authorTitleName}</span>
                        </span>
                      {/if}
                      <span class="msg-timestamp">{new Date(msg.created_at).toLocaleTimeString('pt-BR', { hour: '2-digit', minute: '2-digit' })}</span>
                      {#if msg.is_edited}
                        <span class="edited-tag" title="Editada">(editado)</span>
                      {/if}
                      {#if msg.pinned}
                        <span class="pin-tag" title="Mensagem Fixada">
                          <Pin size={11} />
                          <span>Fixada</span>
                        </span>
                      {/if}
                    </div>
                  {/if}

                  {#if editingMessageId === msg.id}
                    <div class="inline-msg-editor">
                      <textarea
                        bind:value={editingContent}
                        class="edit-msg-textarea"
                        rows={2}
                        onkeydown={(e) => {
                          if (e.key === 'Enter' && !e.shiftKey) {
                            e.preventDefault();
                            saveEditedMessage(msg.id);
                          } else if (e.key === 'Escape') {
                            e.preventDefault();
                            editingMessageId = null;
                          }
                        }}
                      ></textarea>
                      <div class="edit-actions-row">
                        <span class="edit-hint">Enter para salvar • Shift+Enter quebra linha • Esc cancela</span>
                        <div class="edit-btns">
                          <button
                            type="button"
                            class="btn-edit-cancel"
                            onclick={() => (editingMessageId = null)}
                          >
                            Cancelar
                          </button>
                          <button
                            type="button"
                            class="btn-edit-save"
                            onclick={() => saveEditedMessage(msg.id)}
                          >
                            Salvar
                          </button>
                        </div>
                      </div>
                    </div>
                  {:else}
                    <div class="message-content-text">
                      {#each formatMessageSegments(msg.content) as segment, segmentIndex (`${msg.id}:${segmentIndex}`)}
                        {#if segment.type === 'image_attachment' && segment.attachment}
                          {@const att = segment.attachment}
                          {#if !brokenChatImageIds[att.id]}
                            <div class="chat-image-attachment-card" data-testid="chat-image-preview">
                              <button
                                type="button"
                                class="chat-img-thumb-btn"
                                title="Ampliar {att.filename}"
                                aria-label="Ampliar imagem {att.filename}"
                                onclick={() => (lightboxAttachment = att)}
                              >
                                <img
                                  src={att.previewUrl}
                                  alt={att.filename}
                                  loading="lazy"
                                  decoding="async"
                                  use:gifPerf={{ isAnimated: /\.gif(?:$|[?#])/i.test(att.filename), pauseOffscreen: true, pauseHidden: true }}
                                  class="chat-img-thumb"
                                  onerror={() => {
                                    brokenChatImageIds = { ...brokenChatImageIds, [att.id]: true };
                                  }}
                                />
                              </button>
                              <div class="chat-img-meta-bar">
                                <span class="chat-att-name" title={att.filename}>{att.filename}</span>
                                {#if att.sizeLabel}
                                  <span class="chat-att-size">{att.sizeLabel}</span>
                                {/if}
                                <a
                                  href={att.downloadUrl}
                                  download={att.filename}
                                  class="chat-att-download-link"
                                  title="Baixar {att.filename}"
                                >
                                  <Download size={12} />
                                  <span>Baixar</span>
                                </a>
                              </div>
                            </div>
                          {:else}
                            <div class="chat-file-attachment-card">
                              <FileText size={16} class="chat-file-ico" />
                              <div class="chat-file-info">
                                <span class="chat-att-name">{att.filename}</span>
                                {#if att.sizeLabel}<span class="chat-att-size">{att.sizeLabel}</span>{/if}
                              </div>
                              <a href={att.downloadUrl} download={att.filename} class="chat-att-download-link">
                                <Download size={13} />
                                <span>Baixar</span>
                              </a>
                            </div>
                          {/if}
                        {:else if segment.type === 'file_attachment' && segment.attachment}
                          {@const att = segment.attachment}
                          <div class="chat-file-attachment-card" data-testid="chat-file-attachment">
                            <FileText size={16} class="chat-file-ico" />
                            <div class="chat-file-info">
                              <span class="chat-att-name" title={att.filename}>{att.filename}</span>
                              {#if att.sizeLabel}<span class="chat-att-size">{att.sizeLabel}</span>{/if}
                            </div>
                            <a href={att.downloadUrl} download={att.filename} class="chat-att-download-link">
                              <Download size={13} />
                              <span>Baixar</span>
                            </a>
                          </div>
                        {:else if segment.type === 'gif' && segment.href}
                          {#if !brokenChatGifUrls[segment.href]}
                            <div class="chat-gif-attachment-card" data-testid="chat-gif-preview">
                              <button
                                type="button"
                                class="chat-img-thumb-btn"
                                title="Ampliar {segment.value}"
                                aria-label="Ampliar GIF {segment.value}"
                                onclick={() =>
                                  (lightboxAttachment = {
                                    kind: 'image',
                                    id: segment.href!,
                                    filename: segment.value || 'GIF',
                                    previewUrl: segment.href!,
                                    downloadUrl: segment.href!
                                  })}
                              >
                                <img
                                  src={segment.href.startsWith('/media/') ? resolveMediaResizeUrl(segment.href, 384) : segment.href}
                                  alt={segment.value || 'GIF'}
                                  loading="lazy"
                                  decoding="async"
                                  class="chat-gif-img"
                                  use:gifPerf={{ isAnimated: true, pauseOffscreen: true, pauseHidden: true }}
                                  onerror={() => {
                                    brokenChatGifUrls = { ...brokenChatGifUrls, [segment.href!]: true };
                                  }}
                                />
                              </button>
                            </div>
                          {:else}
                            <a href={segment.href} target="_blank" rel="noopener noreferrer" class="chat-file-link">{segment.value || 'GIF'}</a>
                          {/if}
                        {:else if segment.type === 'link' && segment.href}
                          <a href={segment.href} target="_blank" rel="noopener noreferrer" class="chat-file-link">{segment.value}</a>
                        {:else if segment.type === 'mention_user' && segment.username}
                          <a href="/u/{segment.username}" class="mention-tag mention-user-link" title="Abrir perfil de {segment.value}">{segment.value}</a>
                        {:else if segment.type === 'mention_role'}
                          <span class="mention-tag mention-role-pill">{segment.value}</span>
                        {:else}
                          {segment.value}
                        {/if}
                      {/each}
                    </div>
                  {/if}

                  <!-- Grouped reactions strip -->
                  {#if grouped.length > 0}
                    <div class="grouped-reactions-strip">
                      {#each grouped as g (g.emoji)}
                        <button
                          type="button"
                          class="reaction-pill"
                          class:reacted-by-me={g.reactedByMe}
                          title="{g.reactedByMe ? 'Você reagiu' : 'Reagir'} com {g.emoji}"
                          onclick={() => toggleReaction(msg.id, g.emoji)}
                        >
                          <span class="rx-emoji">{g.emoji}</span>
                          <span class="rx-count">{g.count}</span>
                        </button>
                      {/each}
                      <button
                        type="button"
                        class="btn-add-reaction-pill"
                        title="Adicionar reação"
                        onclick={(e) => openMessageReactionPicker(msg.id, e.currentTarget as HTMLElement)}
                      >
                        <Smile size={12} />
                        <span>+</span>
                      </button>
                    </div>
                  {/if}
                </div>

                <!-- Floating Hover Action Bar -->
                <div class="message-hover-action-bar">
                  <button
                    type="button"
                    class="hover-action-btn"
                    title="Reagir"
                    onclick={(e) => openMessageReactionPicker(msg.id, e.currentTarget as HTMLElement)}
                  >
                    <Smile size={14} />
                  </button>

                  <button
                    type="button"
                    class="hover-action-btn"
                    title="Responder"
                    onclick={() => {
                      replyingTo = msg;
                      if (textareaEl) textareaEl.focus();
                    }}
                  >
                    <CornerDownRight size={14} />
                  </button>

                  <button
                    type="button"
                    class="hover-action-btn"
                    title="Responder em Thread separada"
                    onclick={() => (activeThreadMessage = msg)}
                  >
                    <MessageSquare size={14} />
                  </button>

                  {#if isOwnerOrAdmin}
                    <form method="POST" action="?/togglePinMessage" use:enhance class="inline-form">
                      <input type="hidden" name="messageId" value={msg.id} />
                      <input type="hidden" name="pinned" value={String(!msg.pinned)} />
                      <button
                        type="submit"
                        class="hover-action-btn"
                        class:is-pinned={msg.pinned}
                        title={msg.pinned ? 'Desafixar mensagem' : 'Fixar mensagem'}
                      >
                        <Pin size={14} />
                      </button>
                    </form>
                  {/if}

                  <div class="hover-menu-container">
                    <button
                      type="button"
                      class="hover-action-btn"
                      title="Mais opções"
                      onclick={() => (activeMenuMsgId = activeMenuMsgId === msg.id ? null : msg.id)}
                    >
                      <MoreVertical size={14} />
                    </button>

                    {#if activeMenuMsgId === msg.id}
                      <div class="hover-dropdown-menu">
                        {#if msg.user_id === currentUserId}
                          <button
                            type="button"
                            class="dropdown-item"
                            onclick={() => {
                              editingMessageId = msg.id;
                              editingContent = msg.content;
                              activeMenuMsgId = null;
                            }}
                          >
                            <Edit2 size={13} />
                            <span>Editar mensagem</span>
                          </button>
                        {/if}
                        {#if msg.user_id === currentUserId || isOwnerOrAdmin}
                          <button
                            type="button"
                            class="dropdown-item danger"
                            onclick={() => openDeleteModal(msg)}
                          >
                            <Trash2 size={13} />
                            <span>Excluir mensagem</span>
                          </button>
                        {/if}
                        {#if msg.content?.trim()}
                          <button
                            type="button"
                            class="dropdown-item"
                            onclick={() => {
                              copyMessageText(msg.content);
                              activeMenuMsgId = null;
                            }}
                          >
                            <Copy size={13} />
                            <span>Copiar texto</span>
                          </button>
                        {/if}
                      </div>
                    {/if}
                  </div>
                </div>
              </div>
            </div>
                {/each}
              </div>
            {/if}
          {/each}
        </div>
      {/if}
    </div>

    <!-- Message Composer Bar -->
    <div class="composer-container">
      {#if activeChannel?.can_post === false || (activeChannel?.can_post === undefined && activeChannel?.type === 'ANNOUNCEMENT' && !isOwnerOrAdmin)}
        <div class="announcement-readonly-banner" data-testid="chat-readonly-banner">
          {#if activeChannel?.type === 'ANNOUNCEMENT'}
            <Megaphone size={14} />
            <span>Apenas Gerentes e o Dono da Scan podem postar neste canal de avisos.</span>
          {:else}
            <Lock size={14} />
            <span>Você tem permissão somente de leitura neste canal.</span>
          {/if}
        </div>
      {:else}
        {#if typingText}
          <div class="chat-typing-bar">
            <div class="typing-dots">
              <span></span><span></span><span></span>
            </div>
            <span class="typing-name">{typingText}</span>
          </div>
        {/if}

        {#if replyingTo}
          <div class="composer-reply-banner">
            <div class="reply-banner-left">
              <CornerDownRight size={13} class="text-indigo-400" />
              <span class="replying-to-text">Respondendo a <strong>@{replyingTo.user?.display_name || replyingTo.user?.username || 'Membro'}</strong>:</span>
              <span class="replying-preview">
                {replyingTo.content?.trim()
                  ? `"${replyingTo.content.trim().slice(0, 60)}${replyingTo.content.trim().length > 60 ? '...' : ''}"`
                  : '[Anexo]'}
              </span>
            </div>
            <button type="button" class="btn-cancel-reply" onclick={() => (replyingTo = null)} title="Cancelar resposta">
              <X size={14} />
            </button>
          </div>
        {/if}

        <!-- Autocomplete Dropdown Popup -->
        {#if showMentionMenu && mentionCandidates.length > 0}
          <div class="mention-autocomplete-menu" role="listbox">
            <div class="mention-menu-header">Mencionar na Scan:</div>
            {#each mentionCandidates as cand, idx (`${cand.type}:${cand.id}`)}
              <button
                type="button"
                class="mention-candidate-item"
                class:selected={idx === mentionIndex}
                onclick={() => selectMention(cand)}
              >
                {#if cand.type === 'user'}
                  <UserAvatar
                    avatarId={cand.avatar_id}
                    crop={cand.avatar_crop}
                    frameId={cand.avatar_frame_id}
                    displayName={cand.display_name || cand.label.replace(/^@/, '')}
                    size={28}
                  />
                {:else}
                  <span class="mention-type-dot">{cand.type === 'all' ? '★' : '#'}</span>
                {/if}
                <span class="cand-info">
                  <span class="cand-label">{cand.label}</span>
                  <span class="cand-sub">{cand.sub}</span>
                </span>
              </button>
            {/each}
          </div>
        {/if}

        <form
          method="POST"
          action="?/postMessage&id={currentScanId}&tab=chat"
          use:enhance={() => {
            isSubmitting = true;
            showComposerEmojiPicker = false;
            showComposerGifPicker = false;
            return async ({ result }) => {
              isSubmitting = false;
              if (result.type === 'success') {
                messageInput = '';
                replyingTo = null;
                trackedMentions = [];
              }
              await loadChatSnapshot();
            };
          }}
          class="composer-form"
        >
          <input type="hidden" name="channelId" value={activeChannelId} />
          <input type="hidden" name="replyToId" value={replyingTo?.id || ''} />
          <input type="hidden" name="mentionsData" value={JSON.stringify(validMentions)} />
          <div class="composer-container-card">
            <textarea
              bind:this={textareaEl}
              name="content"
              class="composer-textarea"
              placeholder="Conversar em #{activeChannel?.name || 'geral'}... (Shift+Enter para nova linha, @ para mencionar)"
              bind:value={messageInput}
              onkeydown={handleInputKeyDown}
              onblur={resetMobileWindowDrift}
              oninput={(e) => handleInputChange((e.target as HTMLTextAreaElement).value)}
              disabled={isSubmitting}
              rows={2}
            ></textarea>

            <div class="composer-toolbar-bottom">
              <div class="composer-tools-left">
                <label class="btn-composer-tool" class:disabled={isUploadingChatFile} title="Anexar arquivo">
                  <Paperclip size={14} />
                  <span class="tool-label">{isUploadingChatFile ? 'Enviando...' : 'Anexar'}</span>
                  <input
                    bind:this={chatFileInputEl}
                    type="file"
                    class="hidden-file-input"
                    onchange={handleChatFileUpload}
                    disabled={isUploadingChatFile}
                  />
                </label>

                <button
                  type="button"
                  class="btn-composer-tool"
                  title="Mencionar membro ou cargo (@)"
                  onclick={() => {
                    messageInput += (messageInput.endsWith(' ') || messageInput === '' ? '' : ' ') + '@';
                    showMentionMenu = true;
                    showComposerEmojiPicker = false;
                    showComposerGifPicker = false;
                    mentionQuery = '';
                    mentionIndex = 0;
                    if (textareaEl) textareaEl.focus();
                  }}
                >
                  <AtSign size={14} />
                  <span class="tool-label">Mencionar</span>
                </button>

                <button
                  type="button"
                  class="btn-composer-tool btn-composer-emoji"
                  class:active={showComposerEmojiPicker}
                  title="Inserir emoji"
                  aria-label="Inserir emoji"
                  aria-expanded={showComposerEmojiPicker}
                  onclick={(e) => toggleComposerEmojiPicker(e.currentTarget as HTMLElement)}
                >
                  <Smile size={14} />
                  <span class="tool-label">Emoji</span>
                </button>

                <button
                  type="button"
                  class="btn-composer-tool btn-composer-gif"
                  class:active={showComposerGifPicker}
                  title="Inserir GIF"
                  aria-label="Inserir GIF"
                  aria-expanded={showComposerGifPicker}
                  onclick={(e) => toggleComposerGifPicker(e.currentTarget as HTMLElement)}
                >
                  <span class="gif-tool-badge">GIF</span>
                </button>
              </div>

              <div class="composer-tools-right">
                <span class="shortcut-tip">Enter envia • Shift+Enter nova linha</span>
                <button
                  type="submit"
                  class="btn-composer-send-rich"
                  disabled={!messageInput.trim() || isSubmitting}
                  title="Enviar mensagem (Enter)"
                >
                  <Send size={14} />
                  <span>Enviar</span>
                </button>
              </div>
            </div>
          </div>
        </form>
      {/if}
    </div>
  </main>

  <!-- Desktop right-click context menu -->
  {#if desktopContextMenu}
    {@const ctxMsg = desktopContextMenu.msg}
    <div
      bind:this={desktopMenuEl}
      class="desktop-context-menu"
      data-testid="msg-context-menu"
      role="menu"
      aria-label="Ações da mensagem"
      tabindex="-1"
      style="left: {desktopContextMenu.x}px; top: {desktopContextMenu.y}px;"
      onkeydown={handleDesktopMenuKeydown}
    >
      <button
        type="button"
        role="menuitem"
        class="context-menu-item"
        onclick={() => {
          replyingTo = ctxMsg;
          closeDesktopContextMenu();
          textareaEl?.focus();
        }}
      >
        <CornerDownRight size={14} />
        <span>Responder</span>
      </button>

      {#if ctxMsg.content?.trim()}
        <button
          type="button"
          role="menuitem"
          class="context-menu-item"
          onclick={() => {
            copyMessageText(ctxMsg.content);
            closeDesktopContextMenu();
          }}
        >
          <Copy size={14} />
          <span>Copiar texto</span>
        </button>
      {/if}

      <button
        type="button"
        role="menuitem"
        class="context-menu-item"
        onclick={() => {
          const id = ctxMsg.id;
          closeDesktopContextMenu();
          openMessageReactionPicker(id, document.getElementById(`msg-${id}`));
        }}
      >
        <Smile size={14} />
        <span>Reagir</span>
      </button>

      {#if ctxMsg.user_id === currentUserId}
        <button
          type="button"
          role="menuitem"
          class="context-menu-item"
          onclick={() => {
            editingMessageId = ctxMsg.id;
            editingContent = ctxMsg.content;
            closeDesktopContextMenu();
          }}
        >
          <Edit2 size={14} />
          <span>Editar mensagem</span>
        </button>
      {/if}

      {#if isOwnerOrAdmin}
        <button
          type="button"
          role="menuitem"
          class="context-menu-item"
          onclick={() => togglePinMessageDirect(ctxMsg)}
        >
          <Pin size={14} />
          <span>{ctxMsg.pinned ? 'Desafixar mensagem' : 'Fixar mensagem'}</span>
        </button>
      {/if}

      {#if ctxMsg.user_id === currentUserId || isOwnerOrAdmin}
        <div class="context-menu-divider"></div>
        <button
          type="button"
          role="menuitem"
          class="context-menu-item danger"
          onclick={() => openDeleteModal(ctxMsg)}
        >
          <Trash2 size={14} />
          <span>Excluir mensagem</span>
        </button>
      {/if}
    </div>
  {/if}

  <!-- Mobile long-press context menu -->
  {#if mobileLongPressMsg}
    <div class="mobile-msg-menu-backdrop" role="presentation" onclick={(event) => dismissBackdrop(event, closeMobileMsgMenu)}>
      <div class="mobile-msg-menu" data-testid="mobile-msg-context-menu" role="menu" aria-label="Ações da mensagem" tabindex="-1">
        <div class="mobile-msg-menu-header">
          <span class="mobile-menu-author">{mobileLongPressMsg.user?.display_name || mobileLongPressMsg.user?.username || 'Membro'}</span>
          <span class="mobile-menu-preview">{mobileLongPressMsg.content?.slice(0, 60)}{mobileLongPressMsg.content?.length > 60 ? '...' : ''}</span>
        </div>
        <button type="button" role="menuitem" class="mobile-menu-item" onclick={() => { replyingTo = mobileLongPressMsg; closeMobileMsgMenu(); if (textareaEl) textareaEl.focus(); }}>
          <svg xmlns="http://www.w3.org/2000/svg" width="16" height="16" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2" stroke-linecap="round" stroke-linejoin="round"><polyline points="9 17 4 12 9 7"/><path d="M20 18v-2a4 4 0 0 0-4-4H4"/></svg>
          <span>Responder</span>
        </button>
        {#if mobileLongPressMsg.content?.trim()}
          <button type="button" role="menuitem" class="mobile-menu-item" onclick={() => { copyMessageText(mobileLongPressMsg.content); closeMobileMsgMenu(); }}>
            <svg xmlns="http://www.w3.org/2000/svg" width="16" height="16" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2" stroke-linecap="round" stroke-linejoin="round"><rect x="9" y="9" width="13" height="13" rx="2" ry="2"/><path d="M5 15H4a2 2 0 0 1-2-2V4a2 2 0 0 1 2-2h9a2 2 0 0 1 2 2v1"/></svg>
            <span>Copiar texto</span>
          </button>
        {/if}
        <button type="button" role="menuitem" class="mobile-menu-item" onclick={() => { const id = mobileLongPressMsg.id; closeMobileMsgMenu(); openMessageReactionPicker(id, document.getElementById(`msg-${id}`)); }}>
          <svg xmlns="http://www.w3.org/2000/svg" width="16" height="16" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2" stroke-linecap="round" stroke-linejoin="round"><circle cx="12" cy="12" r="10"/><path d="M8 14s1.5 2 4 2 4-2 4-2"/><line x1="9" y1="9" x2="9.01" y2="9"/><line x1="15" y1="9" x2="15.01" y2="9"/></svg>
          <span>Reagir</span>
        </button>
        {#if mobileLongPressMsg.user_id === currentUserId}
          <button type="button" role="menuitem" class="mobile-menu-item" onclick={() => { editingMessageId = mobileLongPressMsg.id; editingContent = mobileLongPressMsg.content; closeMobileMsgMenu(); }}>
            <svg xmlns="http://www.w3.org/2000/svg" width="16" height="16" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2" stroke-linecap="round" stroke-linejoin="round"><path d="M11 4H4a2 2 0 0 0-2 2v14a2 2 0 0 0 2 2h14a2 2 0 0 0 2-2v-7"/><path d="M18.5 2.5a2.121 2.121 0 0 1 3 3L12 15l-4 1 1-4 9.5-9.5z"/></svg>
            <span>Editar</span>
          </button>
        {/if}
        {#if mobileLongPressMsg.user_id === currentUserId || isOwnerOrAdmin}
          <button type="button" role="menuitem" class="mobile-menu-item danger" onclick={() => { openDeleteModal(mobileLongPressMsg); }}>
            <svg xmlns="http://www.w3.org/2000/svg" width="16" height="16" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2" stroke-linecap="round" stroke-linejoin="round"><polyline points="3 6 5 6 21 6"/><path d="M19 6v14a2 2 0 0 1-2 2H7a2 2 0 0 1-2-2V6m3 0V4a1 1 0 0 1 1-1h4a1 1 0 0 1 1 1v2"/></svg>
            <span>Excluir mensagem</span>
          </button>
        {/if}
      </div>
    </div>
  {/if}

  <!-- Desktop right-click context menu for Categories & Channels -->
  {#if adminContextMenu && isOwnerOrAdmin}
    {@const activeAdminMenu = adminContextMenu}
    {@const targetCatIdx = activeAdminMenu.kind === 'category'
      ? orderedChatCategories.findIndex((c) => c.id === activeAdminMenu.target?.id)
      : -1}
    {@const targetChIdx = activeAdminMenu.kind === 'channel'
      ? localChannels.findIndex((c) => c.id === activeAdminMenu.target?.id)
      : -1}
    <div
      bind:this={adminMenuEl}
      class="desktop-context-menu"
      data-testid={activeAdminMenu.kind === 'category' ? 'cat-context-menu' : 'ch-context-menu'}
      role="menu"
      aria-label={activeAdminMenu.kind === 'category' ? 'Ações da categoria' : 'Ações do canal'}
      tabindex="-1"
      style="left: {activeAdminMenu.x}px; top: {activeAdminMenu.y}px;"
    >
      {#if activeAdminMenu.kind === 'category'}
        {@const sec = activeAdminMenu.target}
        <button type="button" role="menuitem" class="context-menu-item" onclick={() => { const target = sec; closeAdminContextMenu(); if (target) openCategoryModal(target); }}>
          <Edit2 size={14} />
          <span>Renomear / Permissões</span>
        </button>
        <button type="button" role="menuitem" class="context-menu-item" onclick={() => { const target = sec; closeAdminContextMenu(); if (target) openCreateChannelForCategory(target.persisted ? target.id : undefined); }}>
          <Plus size={14} />
          <span>Novo canal nesta categoria</span>
        </button>
        {#if sec.persisted}
          <button type="button" role="menuitem" class="context-menu-item" disabled={targetCatIdx <= 0} onclick={() => { const targetId = sec.id; closeAdminContextMenu(); moveCategory(targetId, 'up'); }}>
            <ArrowUp size={14} />
            <span>Mover categoria para cima</span>
          </button>
          <button type="button" role="menuitem" class="context-menu-item" disabled={targetCatIdx === -1 || targetCatIdx >= orderedChatCategories.length - 1} onclick={() => { const targetId = sec.id; closeAdminContextMenu(); moveCategory(targetId, 'down'); }}>
            <ArrowDown size={14} />
            <span>Mover categoria para baixo</span>
          </button>
        {/if}
        <div class="context-menu-divider" role="separator"></div>
        <button type="button" role="menuitem" class="context-menu-item danger" onclick={() => { const target = sec; closeAdminContextMenu(); if (target) openDeleteCategoryModal(target); }}>
          <Trash2 size={14} />
          <span>Excluir categoria</span>
        </button>
      {:else}
        {@const ch = activeAdminMenu.target}
        <button type="button" role="menuitem" class="context-menu-item" onclick={() => { const target = ch; closeAdminContextMenu(); if (target) openEditChannelModal(target); }}>
          <Edit2 size={14} />
          <span>Editar canal e permissões</span>
        </button>
        <button type="button" role="menuitem" class="context-menu-item" disabled={targetChIdx <= 0} onclick={() => { const targetId = ch.id; closeAdminContextMenu(); moveChannel(targetId, 'up'); }}>
          <ArrowUp size={14} />
          <span>Mover canal para cima</span>
        </button>
        <button type="button" role="menuitem" class="context-menu-item" disabled={targetChIdx === -1 || targetChIdx >= localChannels.length - 1} onclick={() => { const targetId = ch.id; closeAdminContextMenu(); moveChannel(targetId, 'down'); }}>
          <ArrowDown size={14} />
          <span>Mover canal para baixo</span>
        </button>
        <button type="button" role="menuitem" class="context-menu-item" onclick={() => { const target = ch; closeAdminContextMenu(); if (target) archiveChannelFromModal(target); }}>
          <Archive size={14} />
          <span>Arquivar canal</span>
        </button>
        <div class="context-menu-divider" role="separator"></div>
        <button type="button" role="menuitem" class="context-menu-item danger" onclick={() => { const target = ch; closeAdminContextMenu(); if (target) openDeleteChannelModal(target); }}>
          <Trash2 size={14} />
          <span>Excluir canal</span>
        </button>
      {/if}
    </div>
  {/if}

  <!-- Mobile long-press context menu for Categories & Channels -->
  {#if mobileAdminContext && isOwnerOrAdmin}
    {@const activeMobileAdmin = mobileAdminContext}
    <div class="mobile-msg-menu-backdrop" role="presentation" onclick={(event) => dismissBackdrop(event, closeMobileAdminContext)}>
      <div
        class="mobile-msg-menu"
        data-testid={activeMobileAdmin.kind === 'category' ? 'mobile-cat-context-menu' : 'mobile-ch-context-menu'}
        role="menu"
        aria-label={activeMobileAdmin.kind === 'category' ? 'Ações da categoria' : 'Ações do canal'}
        tabindex="-1"
      >
        {#if activeMobileAdmin.kind === 'category'}
          {@const sec = activeMobileAdmin.target}
          {@const targetCatIdx = orderedChatCategories.findIndex((c) => c.id === sec.id)}
          <div class="mobile-msg-menu-header">
            <span class="mobile-menu-author">Categoria: {sec.name}</span>
          </div>
          <button type="button" role="menuitem" class="mobile-menu-item" onclick={() => { const target = sec; closeMobileAdminContext(); showMobileChannelsDrawer = false; if (target) openCategoryModal(target); }}>
            <Edit2 size={16} />
            <span>Renomear / Permissões</span>
          </button>
          <button type="button" role="menuitem" class="mobile-menu-item" onclick={() => { const target = sec; closeMobileAdminContext(); showMobileChannelsDrawer = false; if (target) openCreateChannelForCategory(target.persisted ? target.id : undefined); }}>
            <Plus size={16} />
            <span>Novo canal nesta categoria</span>
          </button>
          {#if sec.persisted}
            <button type="button" role="menuitem" class="mobile-menu-item" disabled={targetCatIdx <= 0} onclick={() => { const targetId = sec.id; closeMobileAdminContext(); moveCategory(targetId, 'up'); }}>
              <ArrowUp size={16} />
              <span>Mover categoria para cima</span>
            </button>
            <button type="button" role="menuitem" class="mobile-menu-item" disabled={targetCatIdx === -1 || targetCatIdx >= orderedChatCategories.length - 1} onclick={() => { const targetId = sec.id; closeMobileAdminContext(); moveCategory(targetId, 'down'); }}>
              <ArrowDown size={16} />
              <span>Mover categoria para baixo</span>
            </button>
          {/if}
          <button type="button" role="menuitem" class="mobile-menu-item danger" onclick={() => { const target = sec; closeMobileAdminContext(); showMobileChannelsDrawer = false; if (target) openDeleteCategoryModal(target); }}>
            <Trash2 size={16} />
            <span>Excluir categoria</span>
          </button>
        {:else}
          {@const ch = activeMobileAdmin.target}
          {@const targetChIdx = localChannels.findIndex((c) => c.id === ch.id)}
          <div class="mobile-msg-menu-header">
            <span class="mobile-menu-author">#{ch.name}</span>
          </div>
          <button type="button" role="menuitem" class="mobile-menu-item" onclick={() => { const target = ch; closeMobileAdminContext(); showMobileChannelsDrawer = false; if (target) openEditChannelModal(target); }}>
            <Edit2 size={16} />
            <span>Editar canal e permissões</span>
          </button>
          <button type="button" role="menuitem" class="mobile-menu-item" disabled={targetChIdx <= 0} onclick={() => { const targetId = ch.id; closeMobileAdminContext(); moveChannel(targetId, 'up'); }}>
            <ArrowUp size={16} />
            <span>Mover canal para cima</span>
          </button>
          <button type="button" role="menuitem" class="mobile-menu-item" disabled={targetChIdx === -1 || targetChIdx >= localChannels.length - 1} onclick={() => { const targetId = ch.id; closeMobileAdminContext(); moveChannel(targetId, 'down'); }}>
            <ArrowDown size={16} />
            <span>Mover canal para baixo</span>
          </button>
          <button type="button" role="menuitem" class="mobile-menu-item" onclick={() => { const target = ch; closeMobileAdminContext(); showMobileChannelsDrawer = false; if (target) archiveChannelFromModal(target); }}>
            <Archive size={16} />
            <span>Arquivar canal</span>
          </button>
          <button type="button" role="menuitem" class="mobile-menu-item danger" onclick={() => { const target = ch; closeMobileAdminContext(); showMobileChannelsDrawer = false; if (target) openDeleteChannelModal(target); }}>
            <Trash2 size={16} />
            <span>Excluir canal</span>
          </button>
        {/if}
      </div>
    </div>
  {/if}

  <!-- Mobile Channels & Categories Slide-In Drawer (Discord-style ergonomics, Nox identity) -->
  {#if showMobileChannelsDrawer}
    <div
      class="modal-backdrop mobile-channels-backdrop"
      role="presentation"
      onclick={(e) => dismissBackdrop(e, () => (showMobileChannelsDrawer = false))}
    >
      <aside
        class="mobile-channels-drawer-card"
        data-testid="mobile-channels-drawer"
        role="dialog"
        aria-modal="true"
        aria-label="Categorias e Canais"
        tabindex="-1"
      >
        <div class="drawer-top-bar">
          <div class="drawer-title-group">
            <span class="drawer-eyebrow">Canais da Scan</span>
            <h3 class="drawer-title">Categorias e Canais</h3>
          </div>
          <div class="drawer-header-actions">
            {#if isOwnerOrAdmin}
              <button type="button" class="btn-icon-xs" title="Nova Categoria" onclick={() => { showMobileChannelsDrawer = false; openCategoryModal(); }}>
                <FolderPlus size={15} />
              </button>
              <button type="button" class="btn-icon-xs" title="Novo Canal" onclick={() => { showMobileChannelsDrawer = false; openCreateChannelForCategory(); }}>
                <Plus size={15} />
              </button>
            {/if}
            <button type="button" class="btn-icon-xs" aria-label="Fechar canais" onclick={() => (showMobileChannelsDrawer = false)}>
              <X size={16} />
            </button>
          </div>
        </div>
        <div class="drawer-sections-scroll">
          {#each groupedChannelSections as sec (sec.id)}
            {@const isSecCollapsed = Boolean(collapsedCategories[sec.id])}
            <div class="drawer-section">
              <div
                class="drawer-section-head"
                ontouchstart={(e) => startAdminLongPress(e, 'category', sec)}
                ontouchmove={handleLongPressMove}
                ontouchend={cancelLongPress}
                ontouchcancel={cancelLongPress}
              >
                <button
                  type="button"
                  class="drawer-cat-toggle"
                  aria-expanded={!isSecCollapsed}
                  onclick={() => toggleCategoryCollapsed(sec.id)}
                >
                  {#if isSecCollapsed}
                    <ChevronRight size={13} />
                  {:else}
                    <ChevronDown size={13} />
                  {/if}
                  <span class="drawer-section-title">{sec.name}</span>
                  {#if sec.raw?.is_private}
                    <Shield size={11} class="private-badge" title="Categoria restrita" />
                  {/if}
                </button>
                {#if isOwnerOrAdmin && sec.id !== 'NONE'}
                  <button
                    type="button"
                    class="btn-icon-xs"
                    aria-label="Ações da categoria {sec.name}"
                    onclick={() => (mobileAdminContext = { kind: 'category', target: sec })}
                  >
                    <Edit2 size={12} />
                  </button>
                {/if}
              </div>
              {#if !isSecCollapsed}
                <div class="drawer-channel-list">
                  {#each sec.channels as ch (ch.id)}
                    {@const unreadCount = getChannelUnreadCount(ch.id)}
                    <div
                      class="drawer-channel-row"
                      ontouchstart={(e) => startAdminLongPress(e, 'channel', ch)}
                      ontouchmove={handleLongPressMove}
                      ontouchend={cancelLongPress}
                      ontouchcancel={cancelLongPress}
                    >
                      <button
                        type="button"
                        class="channel-nav-item drawer-channel-btn"
                        class:active={ch.id === activeChannelId}
                        onclick={() => {
                          activeChannelId = ch.id;
                          showOnlyPinned = false;
                          activeThreadMessage = null;
                          replyingTo = null;
                          editingMessageId = null;
                          showMobileChannelsDrawer = false;
                        }}
                      >
                        {#if ch.type === 'ANNOUNCEMENT'}
                          <Megaphone size={14} class="channel-icon icon-announcement" />
                        {:else}
                          <Hash size={14} class="channel-icon" />
                        {/if}
                        <span class="channel-label">{ch.name}</span>
                        {#if unreadCount > 0}
                          <span class="channel-unread-pill">{unreadCount > 99 ? '99+' : unreadCount}</span>
                        {/if}
                        {#if ch.effective_is_private ?? ch.is_private}
                          <Shield size={11} class="private-badge" title="Canal Privado" />
                        {/if}
                        {#if (ch.effective_write_mode ?? ch.write_mode) === 'READ_ONLY'}
                          <Lock size={11} class="private-badge" title="Somente leitura" />
                        {/if}
                      </button>
                      {#if isOwnerOrAdmin}
                        <button
                          type="button"
                          class="btn-icon-xs"
                          aria-label="Configurar canal {ch.name}"
                          onclick={() => (mobileAdminContext = { kind: 'channel', target: ch })}
                        >
                          <Edit2 size={12} />
                        </button>
                      {/if}
                    </div>
                  {/each}
                </div>
              {/if}
            </div>
          {/each}
        </div>
      </aside>
    </div>
  {/if}

  <!-- Delete Confirmation Modal (Requirement 17: Excluir esta mensagem?) -->
  {#if messageToDelete}
    <div class="delete-modal-backdrop" role="presentation" onclick={(event) => dismissBackdrop(event, closeDeleteModal)}>
      <div class="delete-modal-card" role="dialog" aria-modal="true" aria-labelledby="delete-message-dialog-title" tabindex="-1">
        <div class="delete-modal-header">
          <div class="delete-modal-title-row">
            <Trash2 size={18} class="delete-modal-icon" />
            <h3 id="delete-message-dialog-title" class="delete-modal-title">Excluir esta mensagem?</h3>
          </div>
          <button type="button" class="btn-close-modal" aria-label="Fechar confirmação de exclusão" onclick={closeDeleteModal}>
            <X size={16} />
          </button>
        </div>
        <div class="delete-modal-body">
          <p class="delete-modal-desc">
            Tem certeza de que deseja excluir esta mensagem? Ela não estará mais visível para os membros.
          </p>
          {#if messageToDelete.content}
            <div class="delete-modal-preview">
              "{messageToDelete.content.slice(0, 100)}{messageToDelete.content.length > 100 ? '...' : ''}"
            </div>
          {/if}
        </div>
        <div class="delete-modal-footer">
          <button
            type="button"
            class="btn-modal-cancel"
            onclick={closeDeleteModal}
            disabled={isDeletingMessage}
          >
            Cancelar
          </button>
          <button
            type="button"
            class="btn-modal-delete"
            onclick={confirmDeleteMessage}
            disabled={isDeletingMessage}
          >
            {isDeletingMessage ? 'Excluindo...' : 'Excluir mensagem'}
          </button>
        </div>
      </div>
    </div>
  {/if}

  <!-- Right Drawer: Thread View (if active) -->
  {#if activeThreadMessage}
    {@const threadAuthorUsername = resolveMessageAuthorUsername(activeThreadMessage)}
    {@const threadAuthorDisplay = activeThreadMessage.user?.display_name || activeThreadMessage.user?.username || 'Membro'}
    {@const threadAuthorProfile = resolveMessageAuthorProfile(activeThreadMessage)}
    {@const threadAuthorBanner = resolveEquippedCommentBannerVisual(threadAuthorProfile)}
    {@const threadAuthorColor = getNameColorInfo(threadAuthorProfile.name_color)}
    {@const threadAuthorTitle = resolveChatAuthorTitleName(threadAuthorProfile)}
    <aside class="chat-thread-drawer">
      <div class="thread-header">
        <div class="thread-header-title">
          <CornerDownRight size={16} />
          <h3>Thread da Mensagem</h3>
        </div>
        <button
          type="button"
          class="btn-icon-xs"
          title="Fechar Thread"
          onclick={() => (activeThreadMessage = null)}
        >
          <X size={16} />
        </button>
      </div>

      <div class="thread-parent-card" class:has-comment-banner={!!threadAuthorBanner}>
        {#if threadAuthorBanner}
          <div class="chat-banner-backdrop-wrap cosmetic-banner-backdrop-wrap" aria-hidden="true">
            {#if threadAuthorBanner.assetUrl}
              {@const threadBannerSrc = threadAuthorBanner.assetUrl.startsWith('/media/')
                ? resolveMediaResizeUrl(threadAuthorBanner.assetUrl, 384)
                : threadAuthorBanner.assetUrl}
              <div class="chat-comment-banner-bg cosmetic-banner-bg">
                <img
                  src={threadBannerSrc}
                  alt=""
                  loading="lazy"
                  decoding="async"
                  use:gifPerf={{ isAnimated: isGifUrl(threadAuthorBanner.assetUrl), pauseOffscreen: true, pauseHidden: true }}
                  class="chat-comment-banner-img cosmetic-banner-img"
                  style={getCosmeticImageStyle(threadAuthorBanner.framing, 'cover')}
                />
              </div>
            {:else if threadAuthorBanner.background}
              <div
                class="chat-comment-banner-bg cosmetic-banner-bg"
                style="background: {threadAuthorBanner.background};"
              ></div>
            {/if}
            <div class="chat-comment-banner-mask cosmetic-banner-mask"></div>
          </div>
        {/if}
        {#if threadAuthorUsername}
          <a href="/u/{threadAuthorUsername}" class="chat-author-avatar-link">
            <UserAvatar
              user={threadAuthorProfile}
              displayName={threadAuthorDisplay}
              avatarId={threadAuthorProfile.avatar_id}
              crop={threadAuthorProfile.avatar_crop}
              frameId={threadAuthorProfile.avatar_frame_id}
              size={30}
            />
          </a>
          <div class="thread-parent-body">
            <div class="thread-author-row">
              <a href="/u/{threadAuthorUsername}" class="thread-author author-name-link {threadAuthorColor.className}" style={threadAuthorColor.style}>{threadAuthorDisplay}</a>
              {#if threadAuthorTitle}
                <span class="chat-title-badge cosmetic-title-pill" title={threadAuthorTitle}>
                  <Crown size={10} />
                  <span>{threadAuthorTitle}</span>
                </span>
              {/if}
            </div>
            <p class="thread-parent-text">{activeThreadMessage.content}</p>
          </div>
        {:else}
          <UserAvatar
            user={threadAuthorProfile}
            displayName={threadAuthorDisplay}
            avatarId={threadAuthorProfile.avatar_id}
            crop={threadAuthorProfile.avatar_crop}
            frameId={threadAuthorProfile.avatar_frame_id}
            size={30}
          />
          <div class="thread-parent-body">
            <div class="thread-author-row">
              <span class="thread-author {threadAuthorColor.className}" style={threadAuthorColor.style}>{threadAuthorDisplay}</span>
              {#if threadAuthorTitle}
                <span class="chat-title-badge cosmetic-title-pill" title={threadAuthorTitle}>
                  <Crown size={10} />
                  <span>{threadAuthorTitle}</span>
                </span>
              {/if}
            </div>
            <p class="thread-parent-text">{activeThreadMessage.content}</p>
          </div>
        {/if}
      </div>

      <div class="thread-replies-viewport">
        <p class="thread-empty-sub">Responda diretamente a este tópico para manter a organização da equipe.</p>
      </div>

      <form
        method="POST"
        action="?/postThreadReply"
        use:enhance={() => {
          isSendingThread = true;
          return async ({ update }) => {
            threadReplyInput = '';
            isSendingThread = false;
            await update();
          };
        }}
        class="thread-composer-form"
      >
        <input type="hidden" name="parentMessageId" value={activeThreadMessage.id} />
        <input
          type="text"
          name="content"
          class="form-input-sm"
          placeholder="Responder nesta thread..."
          bind:value={threadReplyInput}
        />
        <button type="submit" class="btn-primary-xs" disabled={!threadReplyInput.trim() || isSendingThread}>
          Responder
        </button>
      </form>
    </aside>
  {/if}
</div>

<!-- Modal: Criar / Editar Categoria -->
{#if showCreateCategoryModal}
  <div class="modal-backdrop" role="presentation" onclick={(event) => dismissBackdrop(event, closeCreateCategoryModal)}>
    <div class="modal-card-sm modal-card-wide" role="dialog" aria-modal="true" aria-labelledby="create-category-dialog-title" tabindex="-1">
      <div class="modal-header">
        <h3 id="create-category-dialog-title" class="modal-title">
          {editingCategoryObj ? `Editar Categoria: ${editingCategoryObj.name}` : 'Nova Categoria'}
        </h3>
        <button type="button" class="btn-icon-xs" aria-label="Fechar modal de categoria" onclick={closeCreateCategoryModal}>
          <X size={16} />
        </button>
      </div>

      <form onsubmit={submitCategoryForm} class="modal-body-form modal-scroll-body">
        {#if categoryActionError}
          <p class="form-error-inline" role="alert">{categoryActionError}</p>
        {/if}
        <div class="form-group">
          <label for="cat-name" class="form-label">Nome da Categoria</label>
          <input
            id="cat-name"
            type="text"
            name="name"
            required
            maxlength="60"
            class="form-input"
            placeholder="ex: Equipe de Tradução, Projetos Especiais"
            bind:value={newCategoryName}
          />
        </div>
        <ChatPermissionsEditor
          bind:value={categoryPermState}
          positions={effectivePositions}
          members={adminMembersList}
          subjectLabel="categoria"
          idPrefix="chat-cat"
        />
        <div class="modal-footer-actions">
          <button type="button" class="btn-secondary" onclick={closeCreateCategoryModal}>
            Cancelar
          </button>
          <button type="submit" class="btn-primary" disabled={!newCategoryName.trim() || isSavingCategory}>
            {isSavingCategory ? 'Salvando...' : editingCategoryObj ? 'Salvar Alterações' : 'Criar Categoria'}
          </button>
        </div>
      </form>
    </div>
  </div>
{/if}

<!-- Modal: Criar / Editar Canal -->
{#if showCreateChannelModal}
  <div class="modal-backdrop" role="presentation" onclick={(event) => dismissBackdrop(event, closeCreateChannelModal)}>
    <div class="modal-card-sm modal-card-wide" role="dialog" aria-modal="true" aria-labelledby="create-channel-dialog-title" tabindex="-1">
      <div class="modal-header">
        <h3 id="create-channel-dialog-title" class="modal-title">
          {editingChannelObj ? `Editar Canal: #${editingChannelObj.name}` : 'Novo Canal de Equipe'}
        </h3>
        <button type="button" class="btn-icon-xs" aria-label="Fechar modal de canal" onclick={closeCreateChannelModal}>
          <X size={16} />
        </button>
      </div>

      <form onsubmit={submitChannelForm} class="modal-body-form modal-scroll-body">
        {#if createChannelError}
          <p class="form-error-inline" role="alert">{createChannelError}</p>
        {/if}
        <div class="form-group">
          <label for="ch-name" class="form-label">Nome do Canal</label>
          <input
            id="ch-name"
            type="text"
            name="name"
            required
            maxlength="60"
            class="form-input"
            placeholder="ex: revisao-urgente"
            bind:value={newChannelName}
          />
        </div>

        <div class="form-group">
          <label for="ch-type" class="form-label">Tipo de Canal</label>
          <select id="ch-type" name="type" class="form-select" bind:value={newChannelType}>
            <option value="CHAT">Chat de Equipe (Permissões personalizadas ou aberto)</option>
            <option value="ANNOUNCEMENT">Canal de Avisos (Apenas Líderes postam)</option>
          </select>
        </div>

        <div class="form-group">
          <label for="ch-cat" class="form-label">Categoria</label>
          <select id="ch-cat" name="category_id" class="form-select" bind:value={newChannelCategoryId}>
            {#each orderedChatCategories as cat (cat.id)}
              <option value={cat.id}>{cat.name}</option>
            {/each}
            <option value="NONE">Sem categoria</option>
            <option value="CUSTOM">+ Nova Categoria...</option>
          </select>
        </div>

        {#if newChannelCategoryId === 'CUSTOM'}
          <div class="form-group">
            <label for="ch-cat-custom" class="form-label">Nome da Nova Categoria</label>
            <input
              id="ch-cat-custom"
              type="text"
              name="category"
              required
              maxlength="60"
              class="form-input"
              placeholder="ex: Projetos Especiais"
              bind:value={newChannelCustomCategory}
            />
          </div>
        {/if}

        <div class="form-group">
          <label for="ch-desc" class="form-label">Descrição (Opcional)</label>
          <input
            id="ch-desc"
            type="text"
            name="description"
            class="form-input"
            placeholder="Objetivo deste canal..."
            bind:value={newChannelDesc}
          />
        </div>

        {#if newChannelCategoryId !== 'NONE'}
          <label class="inherit-toggle-row">
            <input type="checkbox" bind:checked={newChannelInheritCategory} />
            <span>Herdar permissões da categoria pai automaticamente</span>
          </label>
        {/if}

        {#if !newChannelInheritCategory || newChannelCategoryId === 'NONE'}
          <ChatPermissionsEditor
            bind:value={channelPermState}
            positions={effectivePositions}
            members={adminMembersList}
            subjectLabel="canal"
            idPrefix="chat-ch"
          />
        {/if}

        <div class="modal-footer-actions">
          <button type="button" class="btn-secondary" onclick={closeCreateChannelModal}>
            Cancelar
          </button>
          <button
            type="submit"
            class="btn-primary"
            disabled={!newChannelName.trim() || isSavingChannel || (newChannelCategoryId === 'CUSTOM' && !newChannelCustomCategory.trim())}
          >
            {isSavingChannel ? 'Salvando...' : editingChannelObj ? 'Salvar Canal' : 'Criar Canal'}
          </button>
        </div>
      </form>
    </div>
  </div>
{/if}

<!-- Modal: Confirmar Exclusão de Categoria -->
{#if deletingCategoryObj}
  <div class="modal-backdrop" role="presentation" onclick={(event) => dismissBackdrop(event, closeDeleteCategoryModal)}>
    <div class="modal-card-sm" data-testid="delete-category-modal" role="dialog" aria-modal="true" aria-label="Excluir categoria" tabindex="-1">
      <div class="modal-header">
        <h3 class="modal-title">Excluir categoria "{deletingCategoryObj.name}"</h3>
        <button type="button" class="btn-icon-xs" aria-label="Fechar exclusão de categoria" onclick={closeDeleteCategoryModal}>
          <X size={16} />
        </button>
      </div>
      <form onsubmit={confirmDeleteCategory} class="modal-body-form">
        {#if categoryDeleteError}
          <p class="form-error-inline" role="alert">{categoryDeleteError}</p>
        {/if}
        {#if deletingCategoryObj.channels?.length > 0}
          <p class="delete-warning-text">
            Esta categoria contém <strong>{deletingCategoryObj.channels.length}</strong> canal(is). O histórico será preservado conforme sua escolha:
          </p>
          <label class="inherit-toggle-row">
            <input type="radio" name="cat-del-strategy" value="uncategorized" bind:group={categoryDeleteStrategy} />
            <span>Mover canais para "Sem categoria"</span>
          </label>
          {#if orderedChatCategories.some((c) => c.id !== deletingCategoryObj.id)}
            <label class="inherit-toggle-row">
              <input type="radio" name="cat-del-strategy" value="move" bind:group={categoryDeleteStrategy} />
              <span>Mover canais para outra categoria</span>
            </label>
            {#if categoryDeleteStrategy === 'move'}
              <select class="form-select" bind:value={categoryDeleteTargetId}>
                {#each orderedChatCategories.filter((c) => c.id !== deletingCategoryObj.id) as cat (cat.id)}
                  <option value={cat.id}>{cat.name}</option>
                {/each}
              </select>
            {/if}
          {/if}
        {:else}
          <p class="delete-warning-text">Esta categoria está vazia e será removida permanentemente.</p>
        {/if}
        <label class="inherit-toggle-row">
          <input type="checkbox" bind:checked={categoryDeleteConfirmed} />
          <span>Confirmo que desejo excluir esta categoria</span>
        </label>
        <div class="modal-footer-actions">
          <button type="button" class="btn-secondary" onclick={closeDeleteCategoryModal}>Cancelar</button>
          <button type="submit" class="btn-danger" disabled={!categoryDeleteConfirmed || isDeletingCategory}>
            {isDeletingCategory ? 'Excluindo...' : 'Excluir Categoria'}
          </button>
        </div>
      </form>
    </div>
  </div>
{/if}

<!-- Modal: Confirmar Exclusão Segura de Canal -->
{#if deletingChannelObj}
  <div class="modal-backdrop" role="presentation" onclick={(event) => dismissBackdrop(event, closeDeleteChannelModal)}>
    <div class="modal-card-sm" data-testid="delete-channel-modal" role="dialog" aria-modal="true" aria-label="Excluir canal" tabindex="-1">
      <div class="modal-header">
        <h3 class="modal-title">Excluir canal #{deletingChannelObj.name}</h3>
        <button type="button" class="btn-icon-xs" aria-label="Fechar exclusão de canal" onclick={closeDeleteChannelModal}>
          <X size={16} />
        </button>
      </div>
      <form onsubmit={confirmDeleteChannel} class="modal-body-form">
        {#if channelDeleteError}
          <p class="form-error-inline" role="alert">{channelDeleteError}</p>
        {/if}
        <p class="delete-warning-text">
          Para proteger o histórico contra perda acidental, recomendamos <strong>arquivar</strong> o canal em vez de excluí-lo.
        </p>
        {#if channelDeleteHasMessages}
          <p class="form-error-inline">
            Este canal possui {channelDeleteMessageCount} mensagem(ns) no histórico.
          </p>
          <label class="inherit-toggle-row">
            <input type="checkbox" bind:checked={channelDeleteForceWithMessages} />
            <span>Entendo que o histórico de {channelDeleteMessageCount} mensagem(ns) será apagado permanentemente</span>
          </label>
        {/if}
        <label class="inherit-toggle-row">
          <input type="checkbox" bind:checked={channelDeleteConfirmed} />
          <span>Confirmo que desejo excluir o canal #{deletingChannelObj.name}</span>
        </label>
        <div class="modal-footer-actions">
          <button type="button" class="btn-secondary" onclick={() => archiveChannelFromModal(deletingChannelObj)} disabled={isDeletingChannel}>
            Arquivar Canal
          </button>
          <button
            type="submit"
            class="btn-danger"
            disabled={!channelDeleteConfirmed || (channelDeleteHasMessages && !channelDeleteForceWithMessages) || isDeletingChannel}
          >
            {isDeletingChannel ? 'Excluindo...' : 'Excluir Definitivamente'}
          </button>
        </div>
      </form>
    </div>
  </div>
{/if}

<!-- Modal: Lightbox de Imagem do Chat -->
{#if lightboxAttachment}
  <div
    class="chat-lightbox-backdrop"
    data-testid="chat-image-lightbox"
    role="presentation"
    onclick={(event) => dismissBackdrop(event, () => (lightboxAttachment = null))}
  >
    <div class="chat-lightbox-dialog" role="dialog" aria-modal="true" aria-label={lightboxAttachment.filename} tabindex="-1">
      <div class="chat-lightbox-header">
        <div class="chat-lightbox-title-wrap">
          <span class="chat-lightbox-title">{lightboxAttachment.filename}</span>
          {#if lightboxAttachment.sizeLabel}
            <span class="chat-lightbox-size">{lightboxAttachment.sizeLabel}</span>
          {/if}
        </div>
        <div class="chat-lightbox-actions">
          <a
            href={lightboxAttachment.previewUrl}
            target="_blank"
            rel="noopener noreferrer"
            class="chat-lightbox-btn"
          >
            <ExternalLink size={14} />
            <span>Original</span>
          </a>
          <a
            href={lightboxAttachment.downloadUrl}
            download={lightboxAttachment.filename}
            class="chat-lightbox-btn primary"
          >
            <Download size={14} />
            <span>Baixar</span>
          </a>
          <button
            type="button"
            class="btn-icon-xs"
            aria-label="Fechar visualização"
            onclick={() => (lightboxAttachment = null)}
          >
            <X size={18} />
          </button>
        </div>
      </div>
      <div class="chat-lightbox-body">
        <img
          src={lightboxAttachment.previewUrl}
          alt={lightboxAttachment.filename}
          class="chat-lightbox-img"
        />
      </div>
    </div>
  </div>
{/if}

<!-- Portaled Emoji & GIF Pickers (Desktop popover + Mobile bottom sheet) -->
{#if activeEmojiPickerMsgId || showComposerEmojiPicker || showComposerGifPicker}
  {#snippet chatPickerContent()}
    {#if activeEmojiPickerMsgId}
      {@const targetMsgId = activeEmojiPickerMsgId}
      <div class="emoji-picker-popover nox-chat-reaction-popover-inner">
        <div class="quick-reactions-bar" aria-label="Reações rápidas">
          {#each QUICK_REACTION_EMOJIS as em (em)}
            <button
              type="button"
              class="emoji-picker-btn"
              onclick={() => toggleReaction(targetMsgId, em)}
            >
              {em}
            </button>
          {/each}
        </div>
        <EmojiPicker
          mode="reaction"
          align="right"
          onselect={(em) => toggleReaction(targetMsgId, em)}
          onclose={closeChatPickers}
        />
      </div>
    {:else if showComposerEmojiPicker}
      <div class="composer-picker-anchor nox-chat-composer-picker-inner" data-testid="chat-composer-emoji-picker">
        <EmojiPicker
          mode="insert"
          align="left"
          onselect={(em) => {
            void insertEmojiAtCursor(em);
          }}
          onclose={closeChatPickers}
        />
      </div>
    {:else if showComposerGifPicker}
      <div class="composer-picker-anchor nox-chat-composer-picker-inner" data-testid="chat-composer-gif-picker">
        <GifPicker
          onselect={(gif) => {
            void insertGifIntoComposer(gif);
          }}
          onclose={closeChatPickers}
          onuploadclick={() => {
            closeChatPickers();
            chatFileInputEl?.click();
          }}
        />
      </div>
    {/if}
  {/snippet}

  {#if isMobilePickerViewport}
    <div
      class="nox-chat-picker-sheet-backdrop"
      use:portalToBody
      onclick={(e) => {
        if (e.target === e.currentTarget) closeChatPickers();
      }}
      role="presentation"
    >
      <div
        bind:this={pickerPortalEl}
        class="nox-chat-picker-sheet-panel"
        role="dialog"
        aria-modal="true"
        tabindex="-1"
        aria-label={showComposerGifPicker ? 'Seletor de GIF' : 'Seletor de emojis'}
      >
        <div class="nox-chat-picker-sheet-handle" aria-hidden="true"></div>
        {@render chatPickerContent()}
      </div>
    </div>
  {:else}
    <div
      bind:this={pickerPortalEl}
      class="nox-chat-picker-desktop-portal"
      style={desktopPickerStyle}
      use:portalToBody
    >
      {@render chatPickerContent()}
    </div>
  {/if}
{/if}

<style>
  .chat-module-root {
    display: flex;
    height: 720px;
    max-height: 80vh;
    background: #09090b;
    border: 1px solid #27272a;
    border-radius: 12px;
    overflow: hidden;
    position: relative;
  }

  /* Left Channels Sidebar */
  .chat-channels-sidebar {
    width: 240px;
    background: #111115;
    border-right: 1px solid #27272a;
    display: flex;
    flex-direction: column;
    flex-shrink: 0;
  }

  .channels-sidebar-header {
    display: flex;
    align-items: center;
    justify-content: space-between;
    padding: 1rem;
    border-bottom: 1px solid #1f1f23;
  }

  .channels-header-title {
    font-size: 0.75rem;
    font-weight: 700;
    letter-spacing: 0.05em;
    color: #a1a1aa;
  }

  .channels-list-scroll {
    flex: 1;
    overflow-y: auto;
    padding: 0.75rem 0.5rem;
    display: flex;
    flex-direction: column;
    gap: 1rem;
  }

  .category-block {
    display: flex;
    flex-direction: column;
    gap: 0.25rem;
  }

  .category-header-row {
    display: flex;
    align-items: center;
    gap: 0.25rem;
    padding: 0 0.25rem 0.25rem;
  }

  .category-toggle-btn {
    flex: 1;
    min-width: 0;
    display: inline-flex;
    align-items: center;
    gap: 0.35rem;
    background: transparent;
    border: none;
    color: #71717a;
    cursor: pointer;
    padding: 0.2rem 0.25rem;
    text-align: left;
  }

  .category-toggle-btn:hover {
    color: #d4d4d8;
  }

  .category-name {
    font-size: 0.6875rem;
    font-weight: 700;
    text-transform: uppercase;
    letter-spacing: 0.05em;
    color: inherit;
    overflow: hidden;
    text-overflow: ellipsis;
    white-space: nowrap;
  }

  .btn-cat-add-ch {
    flex-shrink: 0;
    background: transparent;
    border: none;
    color: #71717a;
    cursor: pointer;
    padding: 0.2rem;
    border-radius: 4px;
    display: inline-flex;
    align-items: center;
    justify-content: center;
  }

  .btn-cat-add-ch:hover {
    background: #18181b;
    color: #e4e4e7;
  }

  :global(.private-badge) {
    color: #a78bfa;
    flex-shrink: 0;
    margin-left: 2px;
  }

  .channel-unread-pill {
    flex-shrink: 0;
    min-width: 18px;
    height: 18px;
    padding: 0 5px;
    border-radius: 999px;
    background: #ef4444;
    color: #ffffff;
    font-size: 0.65rem;
    font-weight: 700;
    display: inline-flex;
    align-items: center;
    justify-content: center;
  }

  .category-channels {
    display: flex;
    flex-direction: column;
    gap: 2px;
  }

  .channel-nav-item-wrapper {
    display: flex;
    align-items: center;
    border-radius: 6px;
    transition: background 0.15s ease, border 0.15s ease;
    position: relative;
  }

  .channel-nav-item-wrapper.drag-over {
    border-top: 2px solid #6366f1;
    background: rgba(99, 102, 241, 0.15);
  }

  .channel-nav-item-wrapper.is-dragged {
    opacity: 0.35;
  }

  .drag-handle {
    display: none;
  }

  .channel-nav-item {
    flex: 1;
    display: flex;
    align-items: center;
    gap: 0.5rem;
    padding: 0.4rem 0.5rem;
    border-radius: 6px;
    border: none;
    background: transparent;
    color: #a1a1aa;
    font-size: 0.8125rem;
    text-align: left;
    cursor: pointer;
    min-width: 0;
  }

  .channel-nav-item:hover {
    background: #18181b;
    color: #e4e4e7;
  }

  .channel-nav-item.active {
    background: #27272a;
    color: #ffffff;
    font-weight: 600;
  }

  .channel-icon {
    color: #71717a;
    flex-shrink: 0;
  }

  .channel-nav-item.active .channel-icon {
    color: #818cf8;
  }

  .icon-announcement {
    color: #f59e0b !important;
  }

  .channel-label {
    flex: 0 1 auto;
    overflow: hidden;
    text-overflow: ellipsis;
    white-space: nowrap;
  }

  .channel-order-controls {
    display: inline-flex;
    align-items: center;
    gap: 1px;
    opacity: 0;
    transition: opacity 0.15s ease;
    flex-shrink: 0;
  }

  .channel-nav-item-wrapper:hover .channel-order-controls,
  .channel-nav-item-wrapper:focus-within .channel-order-controls {
    opacity: 1;
  }

  .btn-order-arrow {
    background: transparent;
    border: none;
    color: #71717a;
    font-size: 9px;
    cursor: pointer;
    padding: 2px;
  }

  .btn-order-arrow:hover:not(:disabled) {
    color: #f4f4f5;
  }

  .btn-order-arrow:disabled {
    opacity: 0.2;
    cursor: default;
  }

  /* Central Main Area */
  .chat-main-area {
    flex: 1;
    display: flex;
    flex-direction: column;
    background: #09090b;
    min-width: 0;
    position: relative;
    height: 100%;
    min-height: 0;
    overflow: hidden;
  }

  .chat-load-state {
    display: flex;
    align-items: center;
    justify-content: center;
    gap: 0.75rem;
    min-height: 3rem;
    padding: 0.75rem 1rem;
    color: var(--text-muted, #9ca3af);
    background: rgba(15, 23, 42, 0.55);
    border-bottom: 1px solid rgba(148, 163, 184, 0.12);
    font-size: 0.85rem;
  }

  .chat-load-error {
    justify-content: space-between;
    color: #fecaca;
  }

  .channel-header-bar {
    display: flex;
    align-items: center;
    justify-content: space-between;
    gap: 0.65rem;
    padding: 0.875rem 1.25rem;
    border-bottom: 1px solid #27272a;
    background: #0c0c0e;
  }

  .channel-header-left {
    display: flex;
    align-items: center;
    gap: 0.65rem;
    min-width: 0;
    flex: 1;
  }

  .channel-header-info {
    min-width: 0;
    flex: 1;
  }

  .channel-title-row {
    display: flex;
    align-items: center;
    gap: 0.45rem;
    min-width: 0;
  }

  .title-icon {
    color: #818cf8;
    flex-shrink: 0;
  }

  .channel-heading {
    font-size: 1rem;
    font-weight: 700;
    color: #f4f4f5;
    margin: 0;
    overflow: hidden;
    text-overflow: ellipsis;
    white-space: nowrap;
  }

  .mobile-unread-dot {
    min-width: 16px;
    height: 16px;
    padding: 0 4px;
    border-radius: 999px;
    background: #ef4444;
    color: #ffffff;
    font-size: 0.625rem;
    font-weight: 700;
    display: inline-flex;
    align-items: center;
    justify-content: center;
  }

  .channel-subdesc {
    font-size: 0.75rem;
    color: #71717a;
    margin-top: 2px;
  }

  .btn-control-pill {
    display: inline-flex;
    align-items: center;
    gap: 0.35rem;
    padding: 0.35rem 0.65rem;
    border-radius: 9999px;
    border: 1px solid #27272a;
    background: #18181b;
    color: #a1a1aa;
    font-size: 0.75rem;
    cursor: pointer;
  }

  .btn-control-pill.active {
    background: #4f46e5;
    border-color: #6366f1;
    color: #ffffff;
  }

  /* Messages Viewport */
  .messages-feed-viewport {
    flex: 1 1 auto;
    min-height: 0;
    overflow-y: auto;
    padding: 1rem 1.25rem 1.75rem;
    scroll-padding-bottom: 1.5rem;
    display: flex;
    flex-direction: column;
    gap: 0.65rem;
  }

  .empty-feed {
    margin: auto;
    text-align: center;
    padding: 2rem;
  }

  .empty-feed-icon {
    color: #3f3f46;
    margin-bottom: 0.75rem;
  }

  .empty-feed-title {
    font-size: 0.9375rem;
    font-weight: 600;
    color: #e4e4e7;
  }

  .empty-feed-sub {
    font-size: 0.8125rem;
    color: #71717a;
    margin-top: 0.25rem;
  }

  /* Unread Divider */
  .unread-divider-line {
    display: flex;
    align-items: center;
    gap: 0.75rem;
    margin: 0.75rem 0 0.25rem;
  }

  .divider-rule {
    flex: 1;
    height: 1px;
    background: #ef4444;
  }

  .divider-pill {
    font-size: 0.6875rem;
    font-weight: 700;
    text-transform: uppercase;
    color: #ef4444;
    letter-spacing: 0.05em;
    background: rgba(239, 68, 68, 0.12);
    padding: 2px 10px;
    border-radius: 9999px;
    border: 1px solid rgba(239, 68, 68, 0.35);
  }

  /* Message Group & Card */
  .chat-message-group {
    position: relative;
    display: flex;
    flex-direction: column;
  }

  .chat-message-group.has-comment-banner {
    border: 1px solid var(--cosmetic-banner-surface-border, rgba(139, 92, 246, 0.32));
    border-radius: 10px;
    margin: 4px 0;
    padding: 0.25rem 0.15rem;
    background: var(--cosmetic-banner-surface-bg, #0d101c);
    overflow: hidden;
    box-shadow: 0 4px 16px rgba(0, 0, 0, 0.35), 0 0 14px rgba(139, 92, 246, 0.12);
  }

  .chat-message-group.has-comment-banner:hover {
    border-color: rgba(168, 85, 247, 0.48);
  }

  .message-card {
    position: relative;
    display: flex;
    flex-direction: column;
    padding: 0.45rem 0.7rem;
    border-radius: 10px;
    transition: background 0.15s ease;
    user-select: text;
    -webkit-user-select: text;
    border: 1px solid transparent;
    z-index: 1;
  }

  .message-card:not(.is-grouped) {
    padding-top: 0.55rem;
    padding-bottom: 0.55rem;
  }

  .message-card.has-comment-banner {
    border-color: transparent;
    margin: 0;
    padding: 0.5rem 0.75rem;
  }

  .chat-banner-backdrop-wrap {
    position: absolute;
    inset: 0;
    border-radius: 10px;
    overflow: hidden;
    pointer-events: none;
    z-index: 0;
  }

  .chat-comment-banner-bg {
    position: absolute;
    inset: 0;
    background-size: cover;
    background-position: center;
    background-repeat: no-repeat;
    opacity: 1;
    overflow: hidden;
    pointer-events: none;
  }

  .chat-comment-banner-img {
    width: 100%;
    height: 100%;
    display: block;
    object-fit: cover;
    pointer-events: none;
  }

  .chat-comment-banner-mask {
    position: absolute;
    inset: 0;
    background: var(--cosmetic-banner-mask-gradient);
    pointer-events: none;
  }

  .message-card.is-grouped {
    padding-top: 2px;
    padding-bottom: 2px;
  }

  .message-card.is-grouped.has-comment-banner {
    padding: 0.3rem 0.75rem;
  }

  .message-card:hover {
    background: #111115;
  }

  .message-card.has-comment-banner:hover {
    background: rgba(255, 255, 255, 0.04);
  }

  .chat-message-group.has-comment-banner .message-content-text,
  .chat-message-group.has-comment-banner .author-name,
  .chat-message-group.has-comment-banner .msg-timestamp,
  .chat-message-group.has-comment-banner .grouped-hover-time,
  .chat-message-group.has-comment-banner .reply-quote-row {
    text-shadow: 0 1px 2px rgba(0, 0, 0, 0.85);
  }

  .message-card.pinned {
    background: rgba(99, 102, 241, 0.08);
    border-left: 3px solid #6366f1;
  }

  @keyframes highlightPulse {
    0% { background: rgba(99, 102, 241, 0.4); }
    70% { background: rgba(99, 102, 241, 0.18); }
    100% { background: transparent; }
  }

  .message-card.highlight-pulse {
    animation: highlightPulse 2.2s ease-out;
  }

  /* Quoted Reply Row */
  .reply-quote-row {
    position: relative;
    z-index: 1;
    display: flex;
    align-items: center;
    gap: 0.45rem;
    margin-left: 38px;
    margin-bottom: 3px;
    padding: 2px 6px;
    border: none;
    background: transparent;
    cursor: pointer;
    border-radius: 4px;
    color: #94a3b8;
    font-size: 0.75rem;
    text-align: left;
    max-width: 85%;
    overflow: hidden;
    text-overflow: ellipsis;
    white-space: nowrap;
  }

  .reply-quote-row:hover {
    color: #f1f5f9;
    background: rgba(255, 255, 255, 0.04);
  }

  .reply-curve {
    color: #6366f1;
    flex-shrink: 0;
  }

  .reply-author {
    font-weight: 600;
    color: #818cf8;
    flex-shrink: 0;
  }

  .reply-content-preview {
    overflow: hidden;
    text-overflow: ellipsis;
    white-space: nowrap;
    color: var(--scan-text-muted, #94a3b8);
  }

  .message-card-inner {
    display: flex;
    gap: 0.8rem;
    width: 100%;
    position: relative;
    z-index: 1;
  }

  .message-avatar-col {
    flex-shrink: 0;
    width: 44px;
    padding-top: 2px;
    display: flex;
    align-items: flex-start;
    justify-content: center;
    overflow: visible;
  }

  .chat-author-avatar-link {
    display: inline-flex;
    align-items: center;
    justify-content: center;
    overflow: visible;
    text-decoration: none;
  }

  .grouped-hover-time {
    font-size: 0.65rem;
    color: #52525b;
    line-height: 1.45rem;
    opacity: 0;
    transition: opacity 0.12s ease;
    font-variant-numeric: tabular-nums;
  }

  .message-card.is-grouped:hover .grouped-hover-time {
    opacity: 1;
  }

  .message-body-col {
    flex: 1;
    min-width: 0;
  }

  .message-meta-row {
    display: flex;
    align-items: center;
    gap: 0.5rem;
    margin-bottom: 0.2rem;
  }

  .author-name {
    font-size: 0.875rem;
    font-weight: 600;
    color: #f4f4f5;
  }

  .msg-timestamp {
    font-size: 0.6875rem;
    color: #71717a;
  }

  .edited-tag {
    font-size: 0.6875rem;
    color: #71717a;
    font-style: italic;
  }

  .pin-tag {
    display: inline-flex;
    align-items: center;
    gap: 0.25rem;
    font-size: 0.6875rem;
    color: #818cf8;
    background: rgba(99, 102, 241, 0.15);
    padding: 1px 6px;
    border-radius: 4px;
  }

  .message-content-text {
    font-size: 0.875rem;
    line-height: 1.45;
    color: #d4d4d8;
    white-space: pre-wrap;
    word-break: break-word;
    user-select: text;
    -webkit-user-select: text;
    cursor: text;
  }

  /* Inline Message Editor */
  .inline-msg-editor {
    display: flex;
    flex-direction: column;
    gap: 0.5rem;
    background: #18181b;
    border: 1px solid #3b82f6;
    border-radius: 6px;
    padding: 0.5rem;
    margin-top: 0.25rem;
  }

  .edit-msg-textarea {
    width: 100%;
    background: transparent;
    border: none;
    outline: none;
    color: #f4f4f5;
    font-size: 0.875rem;
    resize: vertical;
  }

  .edit-actions-row {
    display: flex;
    align-items: center;
    justify-content: space-between;
  }

  .edit-hint {
    font-size: 0.6875rem;
    color: #71717a;
  }

  .edit-btns {
    display: flex;
    gap: 0.5rem;
  }

  .btn-edit-cancel {
    padding: 0.25rem 0.65rem;
    background: transparent;
    border: 1px solid #3f3f46;
    border-radius: 4px;
    color: #a1a1aa;
    font-size: 0.75rem;
    cursor: pointer;
  }

  .btn-edit-save {
    padding: 0.25rem 0.65rem;
    background: #4f46e5;
    border: none;
    border-radius: 4px;
    color: #ffffff;
    font-size: 0.75rem;
    font-weight: 600;
    cursor: pointer;
  }

  /* Grouped Reactions Strip */
  .grouped-reactions-strip {
    display: flex;
    flex-wrap: wrap;
    align-items: center;
    gap: 0.35rem;
    margin-top: 0.35rem;
  }

  .reaction-pill {
    display: inline-flex;
    align-items: center;
    gap: 0.3rem;
    padding: 2px 8px;
    background: #18181b;
    border: 1px solid #27272a;
    border-radius: 9999px;
    font-size: 0.75rem;
    cursor: pointer;
    transition: all 0.15s ease;
  }

  .reaction-pill:hover {
    border-color: #3f3f46;
    background: #27272a;
  }

  .reaction-pill.reacted-by-me {
    background: rgba(99, 102, 241, 0.15);
    border-color: #6366f1;
  }

  .rx-emoji {
    line-height: 1;
  }

  .rx-count {
    font-size: 0.7rem;
    font-weight: 600;
    color: #a1a1aa;
  }

  .reaction-pill.reacted-by-me .rx-count {
    color: #818cf8;
  }

  .btn-add-reaction-pill {
    display: inline-flex;
    align-items: center;
    gap: 2px;
    padding: 2px 6px;
    background: transparent;
    border: 1px dashed #3f3f46;
    border-radius: 9999px;
    color: #71717a;
    font-size: 0.75rem;
    cursor: pointer;
  }

  .btn-add-reaction-pill:hover {
    border-color: #a1a1aa;
    color: #f4f4f5;
  }

  /* Floating Hover Action Bar */
  .message-hover-action-bar {
    position: absolute;
    top: -12px;
    right: 8px;
    display: none;
    align-items: center;
    background: #18181b;
    border: 1px solid #27272a;
    border-radius: 6px;
    padding: 2px;
    box-shadow: 0 4px 12px rgba(0, 0, 0, 0.4);
    z-index: 10;
  }

  .message-card:hover .message-hover-action-bar,
  .message-card:focus-within .message-hover-action-bar {
    display: flex;
  }

  .hover-action-btn {
    display: flex;
    align-items: center;
    justify-content: center;
    width: 28px;
    height: 28px;
    border-radius: 4px;
    border: none;
    background: transparent;
    color: #a1a1aa;
    cursor: pointer;
  }

  .hover-action-btn:hover {
    background: #27272a;
    color: #f4f4f5;
  }

  .hover-action-btn.is-pinned {
    color: #818cf8;
  }

  /* More menu dropdown */
  .hover-menu-container {
    position: relative;
  }

  .hover-dropdown-menu {
    position: absolute;
    top: 32px;
    right: 0;
    width: 170px;
    background: #18181b;
    border: 1px solid #27272a;
    border-radius: 6px;
    padding: 4px;
    box-shadow: 0 6px 16px rgba(0, 0, 0, 0.5);
    z-index: 30;
    display: flex;
    flex-direction: column;
    gap: 2px;
  }

  .dropdown-item {
    display: flex;
    align-items: center;
    gap: 0.5rem;
    padding: 0.45rem 0.65rem;
    background: transparent;
    border: none;
    border-radius: 4px;
    color: #d4d4d8;
    font-size: 0.75rem;
    text-align: left;
    cursor: pointer;
    width: 100%;
  }

  .dropdown-item:hover {
    background: #27272a;
    color: #ffffff;
  }

  .dropdown-item.danger {
    color: #f87171;
  }

  .dropdown-item.danger:hover {
    background: rgba(239, 68, 68, 0.15);
    color: #fca5a5;
  }

  /* Emoji Picker Popover (portaled inside .nox-chat-picker-desktop-portal or mobile sheet) */
  .emoji-picker-popover {
    position: relative;
    background: transparent;
    border: none;
    padding: 0;
    display: flex;
    flex-direction: column;
    align-items: flex-end;
    gap: 6px;
  }

  .nox-chat-picker-sheet-panel .emoji-picker-popover {
    width: 100%;
    align-items: stretch;
  }

  .quick-reactions-bar {
    display: flex;
    align-items: center;
    justify-content: center;
    flex-wrap: wrap;
    gap: 4px;
    padding: 4px 6px;
    background: rgba(16, 17, 26, 0.98);
    border: 1px solid rgba(168, 85, 247, 0.3);
    border-radius: 10px;
    box-shadow: 0 8px 20px rgba(0, 0, 0, 0.55);
  }

  .emoji-picker-btn {
    display: flex;
    align-items: center;
    justify-content: center;
    width: 30px;
    height: 30px;
    border: none;
    background: transparent;
    border-radius: 6px;
    font-size: 1.05rem;
    cursor: pointer;
    transition: transform 0.1s ease, background 0.12s ease;
  }

  .emoji-picker-btn:hover {
    background: rgba(168, 85, 247, 0.22);
    transform: scale(1.15);
  }

  .composer-picker-anchor {
    position: relative;
    max-width: 100%;
  }

  .nox-chat-picker-desktop-portal {
    z-index: var(--z-popover, 1100);
    max-width: calc(100vw - 24px);
  }

  .nox-chat-picker-sheet-backdrop {
    position: fixed;
    inset: 0;
    z-index: var(--z-popover, 1100);
    background: rgba(4, 6, 14, 0.65);
    backdrop-filter: blur(4px);
    display: flex;
    align-items: flex-end;
    justify-content: center;
  }

  .nox-chat-picker-sheet-panel {
    width: 100%;
    max-width: 100%;
    background: rgba(16, 17, 26, 0.99);
    border-top: 1px solid rgba(168, 85, 247, 0.35);
    border-radius: 18px 18px 0 0;
    padding: 8px 12px max(12px, env(safe-area-inset-bottom));
    box-shadow: 0 -16px 40px rgba(0, 0, 0, 0.78);
    max-height: min(76dvh, 520px);
    overflow-y: auto;
    box-sizing: border-box;
    display: flex;
    flex-direction: column;
    gap: 8px;
  }

  .nox-chat-picker-sheet-handle {
    width: 40px;
    height: 4px;
    border-radius: 9999px;
    background: rgba(255, 255, 255, 0.22);
    margin: 2px auto 4px;
    flex-shrink: 0;
  }

  .thread-author-row {
    display: flex;
    flex-wrap: wrap;
    align-items: center;
    gap: 6px;
  }

  .chat-gif-attachment-card {
    margin-top: 0.4rem;
    display: inline-flex;
    flex-direction: column;
    max-width: min(320px, 100%);
    border-radius: 10px;
    overflow: hidden;
    background: #141418;
    border: 1px solid #27272a;
  }

  .chat-gif-img {
    display: block;
    width: auto;
    max-width: min(320px, 100%);
    max-height: 260px;
    object-fit: contain;
  }

  /* Composer Area */
  .composer-container {
    padding: 0.75rem 1.25rem 1rem;
    background: #0c0c0e;
    border-top: 1px solid #1f1f23;
    position: relative;
  }

  /* Typing Indicator */
  .chat-typing-bar {
    display: flex;
    align-items: center;
    gap: 0.5rem;
    padding: 0.2rem 0.5rem 0.4rem;
    font-size: 0.75rem;
    color: #a1a1aa;
    font-style: italic;
  }

  .typing-dots {
    display: flex;
    gap: 3px;
  }

  .typing-dots span {
    width: 4px;
    height: 4px;
    background: #818cf8;
    border-radius: 50%;
    animation: typingBounce 1.2s infinite ease-in-out;
  }

  .typing-dots span:nth-child(2) { animation-delay: 0.2s; }
  .typing-dots span:nth-child(3) { animation-delay: 0.4s; }

  @keyframes typingBounce {
    0%, 60%, 100% { transform: translateY(0); }
    30% { transform: translateY(-4px); }
  }

  /* Reply Banner */
  .composer-reply-banner {
    display: flex;
    align-items: center;
    justify-content: space-between;
    background: #18181b;
    border: 1px solid #27272a;
    border-bottom: none;
    border-radius: 8px 8px 0 0;
    padding: 0.4rem 0.75rem;
    font-size: 0.75rem;
  }

  .reply-banner-left {
    display: flex;
    align-items: center;
    gap: 0.4rem;
    overflow: hidden;
    text-overflow: ellipsis;
    white-space: nowrap;
  }

  .replying-to-text {
    color: #818cf8;
  }

  .replying-preview {
    color: #71717a;
    font-style: italic;
  }

  .btn-cancel-reply {
    background: transparent;
    border: none;
    color: #71717a;
    cursor: pointer;
  }

  .btn-cancel-reply:hover {
    color: #f4f4f5;
  }

  .composer-container-card {
    background: #141417;
    border: 1px solid #27272a;
    border-radius: 8px;
    overflow: hidden;
    display: flex;
    flex-direction: column;
  }

  .composer-textarea {
    width: 100%;
    background: transparent;
    border: none;
    padding: 0.75rem;
    color: #f4f4f5;
    font-size: 0.875rem;
    resize: none;
    outline: none;
    font-family: inherit;
  }

  .composer-toolbar-bottom {
    display: flex;
    align-items: center;
    justify-content: space-between;
    padding: 0.4rem 0.75rem;
    border-top: 1px solid #1f1f23;
  }

  .composer-tools-left,
  .composer-tools-right {
    display: flex;
    align-items: center;
    gap: 0.5rem;
  }

  .btn-composer-tool {
    display: flex;
    align-items: center;
    gap: 0.35rem;
    padding: 0.3rem 0.5rem;
    border-radius: 4px;
    border: none;
    background: transparent;
    color: #71717a;
    font-size: 0.75rem;
    cursor: pointer;
  }

  .btn-composer-tool:hover,
  .btn-composer-tool.active {
    background: #1f1f23;
    color: #e4e4e7;
  }

  .gif-tool-badge {
    display: inline-flex;
    align-items: center;
    justify-content: center;
    padding: 1px 5px;
    border-radius: 4px;
    border: 1px solid currentColor;
    font-size: 0.65rem;
    font-weight: 800;
    letter-spacing: 0.04em;
    line-height: 1.25;
  }

  .hidden-file-input {
    display: none;
  }

  .shortcut-tip {
    font-size: 0.6875rem;
    color: #52525b;
  }

  .btn-composer-send-rich {
    display: inline-flex;
    align-items: center;
    gap: 0.4rem;
    padding: 0.35rem 0.75rem;
    border-radius: 6px;
    border: none;
    background: #4f46e5;
    color: #ffffff;
    font-size: 0.8125rem;
    font-weight: 600;
    cursor: pointer;
  }

  .btn-composer-send-rich:hover:not(:disabled) {
    background: #4338ca;
  }

  .btn-composer-send-rich:disabled {
    opacity: 0.4;
    cursor: not-allowed;
  }

  /* Mention Tags */
  :global(.mention-tag) {
    color: #818cf8;
    background: rgba(99, 102, 241, 0.15);
    padding: 1px 4px;
    border-radius: 4px;
    font-weight: 500;
  }

  :global(.chat-file-link) {
    color: #38bdf8;
    text-decoration: underline;
  }

  /* Mention Autocomplete */
  .mention-autocomplete-menu {
    position: absolute;
    bottom: calc(100% + 4px);
    left: 1.25rem;
    width: 280px;
    background: #141417;
    border: 1px solid #27272a;
    border-radius: 8px;
    box-shadow: 0 8px 24px rgba(0, 0, 0, 0.5);
    z-index: 40;
    overflow: hidden;
  }

  .mention-menu-header {
    font-size: 0.6875rem;
    font-weight: 700;
    text-transform: uppercase;
    color: #71717a;
    padding: 0.5rem 0.75rem 0.25rem;
  }

  .mention-candidate-item {
    display: flex;
    flex-direction: row;
    align-items: center;
    gap: 0.5rem;
    padding: 0.4rem 0.75rem;
    border: none;
    background: transparent;
    width: 100%;
    text-align: left;
    cursor: pointer;
  }

  .mention-candidate-item .cand-info {
    display: flex;
    flex-direction: column;
    min-width: 0;
  }

  .mention-type-dot {
    width: 28px;
    height: 28px;
    border-radius: 50%;
    background: #27272a;
    border: 1px solid #3f3f46;
    display: flex;
    align-items: center;
    justify-content: center;
    font-size: 0.8rem;
    flex-shrink: 0;
    color: #818cf8;
    font-weight: 700;
  }

  .mention-candidate-item:hover,
  .mention-candidate-item.selected {
    background: #1f1f23;
  }

  .cand-label {
    font-size: 0.8125rem;
    font-weight: 600;
    color: #f4f4f5;
  }

  .cand-sub {
    font-size: 0.6875rem;
    color: #71717a;
  }

  /* Thread Drawer */
  .chat-thread-drawer {
    width: 320px;
    background: #111115;
    border-left: 1px solid #27272a;
    display: flex;
    flex-direction: column;
    flex-shrink: 0;
  }

  .thread-header {
    display: flex;
    align-items: center;
    justify-content: space-between;
    padding: 1rem;
    border-bottom: 1px solid #1f1f23;
  }

  .thread-header-title {
    display: flex;
    align-items: center;
    gap: 0.5rem;
    font-size: 0.875rem;
    font-weight: 600;
    color: #f4f4f5;
  }

  .thread-parent-card {
    position: relative;
    display: flex;
    gap: 0.65rem;
    padding: 0.875rem;
    background: #18181b;
    border-bottom: 1px solid #1f1f23;
    overflow: hidden;
  }

  .thread-parent-card.has-comment-banner {
    border-bottom-color: rgba(139, 92, 246, 0.35);
  }

  .thread-parent-card > :not(.chat-banner-backdrop-wrap) {
    position: relative;
    z-index: 1;
  }

  .thread-parent-card.has-comment-banner .thread-author,
  .thread-parent-card.has-comment-banner .thread-parent-text {
    text-shadow: 0 1px 2px rgba(0, 0, 0, 0.85);
    color: #f4f4f5;
  }

  .thread-author {
    font-size: 0.8125rem;
    font-weight: 600;
    color: #e4e4e7;
  }

  .thread-parent-text {
    font-size: 0.8125rem;
    color: #a1a1aa;
    margin-top: 2px;
  }

  .thread-replies-viewport {
    flex: 1;
    overflow-y: auto;
    padding: 1rem;
  }

  .thread-empty-sub {
    font-size: 0.75rem;
    color: #71717a;
    text-align: center;
    padding: 1rem 0;
  }

  .thread-composer-form {
    padding: 0.75rem;
    border-top: 1px solid #1f1f23;
    display: flex;
    gap: 0.5rem;
  }

  .form-input-sm {
    flex: 1;
    background: #18181b;
    border: 1px solid #27272a;
    border-radius: 4px;
    padding: 0.35rem 0.5rem;
    color: #f4f4f5;
    font-size: 0.75rem;
  }

  .btn-primary-xs {
    background: #4f46e5;
    border: none;
    border-radius: 4px;
    color: white;
    font-size: 0.75rem;
    font-weight: 600;
    padding: 0.35rem 0.65rem;
    cursor: pointer;
  }

  /* Modals */
  .modal-backdrop {
    position: fixed;
    inset: 0;
    background: rgba(0, 0, 0, 0.75);
    display: flex;
    align-items: center;
    justify-content: center;
    z-index: 1000;
  }

  .modal-card-sm {
    width: 400px;
    background: #141417;
    border: 1px solid #27272a;
    border-radius: 10px;
    padding: 1.25rem;
  }

  .modal-header {
    display: flex;
    align-items: center;
    justify-content: space-between;
    margin-bottom: 1rem;
  }

  .modal-title {
    font-size: 1rem;
    font-weight: 700;
    color: #f4f4f5;
  }

  .modal-body-form {
    display: flex;
    flex-direction: column;
    gap: 0.875rem;
  }

  .form-group {
    display: flex;
    flex-direction: column;
    gap: 0.35rem;
  }

  .form-label {
    font-size: 0.75rem;
    font-weight: 600;
    color: #a1a1aa;
  }

  .form-input,
  .form-select {
    background: #18181b;
    border: 1px solid #27272a;
    border-radius: 6px;
    padding: 0.5rem;
    color: #f4f4f5;
    font-size: 0.8125rem;
  }

  .modal-footer-actions {
    display: flex;
    align-items: center;
    justify-content: flex-end;
    gap: 0.5rem;
    margin-top: 0.5rem;
  }

  .btn-secondary {
    background: #27272a;
    border: none;
    border-radius: 6px;
    padding: 0.45rem 0.85rem;
    color: #f4f4f5;
    font-size: 0.8125rem;
    cursor: pointer;
  }

  .btn-primary {
    background: #4f46e5;
    border: none;
    border-radius: 6px;
    padding: 0.45rem 0.85rem;
    color: #ffffff;
    font-size: 0.8125rem;
    font-weight: 600;
    cursor: pointer;
  }

  .btn-icon-xs {
    display: inline-flex;
    align-items: center;
    justify-content: center;
    width: 24px;
    height: 24px;
    border-radius: 4px;
    border: none;
    background: transparent;
    color: #71717a;
    cursor: pointer;
  }

  .btn-icon-xs:hover {
    color: #f4f4f5;
    background: #27272a;
  }

  .inline-form {
    display: inline-flex;
  }

  /* Mobile long-press context menu */
  .mobile-msg-menu-backdrop {
    position: fixed;
    inset: 0;
    background: rgba(0, 0, 0, 0.7);
    z-index: 1100;
    display: flex;
    align-items: flex-end;
  }

  .mobile-msg-menu {
    width: 100%;
    background: #18181b;
    border-top: 1px solid #27272a;
    border-radius: 16px 16px 0 0;
    padding: 0.5rem 0 1.5rem;
    animation: slideUp 0.2s ease-out;
  }

  @keyframes slideUp {
    from { transform: translateY(100%); }
    to { transform: translateY(0); }
  }

  .mobile-msg-menu-header {
    padding: 0.75rem 1.25rem;
    border-bottom: 1px solid #27272a;
    margin-bottom: 0.5rem;
  }

  .mobile-menu-author {
    display: block;
    font-size: 0.8125rem;
    font-weight: 600;
    color: #f4f4f5;
    margin-bottom: 2px;
  }

  .mobile-menu-preview {
    display: block;
    font-size: 0.75rem;
    color: #71717a;
    white-space: nowrap;
    overflow: hidden;
    text-overflow: ellipsis;
  }

  .mobile-menu-item {
    display: flex;
    align-items: center;
    gap: 0.875rem;
    width: 100%;
    padding: 0.875rem 1.25rem;
    border: none;
    background: transparent;
    color: #e4e4e7;
    font-size: 0.9375rem;
    text-align: left;
    cursor: pointer;
  }

  .mobile-menu-item:active {
    background: #27272a;
  }

  .mobile-menu-item.danger {
    color: #f87171;
  }

  /* Soft-deleted Message Styling */
  .deleted-msg-card {
    padding: 0.4rem 0.75rem;
    opacity: 0.7;
    background: rgba(24, 24, 27, 0.4);
    border-radius: 6px;
    margin: 0.15rem 0;
  }

  .deleted-msg-inner {
    display: flex;
    align-items: center;
    gap: 0.5rem;
    color: #71717a;
    font-size: 0.8125rem;
    font-style: italic;
  }

  .deleted-msg-icon {
    display: flex;
    align-items: center;
    color: #71717a;
  }

  .deleted-msg-time {
    font-size: 0.6875rem;
    color: #52525b;
    margin-left: auto;
    font-style: normal;
  }

  .reply-unavailable {
    font-style: italic;
    color: #71717a !important;
  }

  /* Deep Link Notice Banner */
  .deep-link-notice-banner {
    background: #27272a;
    border: 1px solid #3f3f46;
    color: #f4f4f5;
    font-size: 0.8125rem;
    border-radius: 8px;
    padding: 0.5rem 0.75rem;
    margin: 0.5rem 1rem;
    display: flex;
    align-items: center;
    gap: 0.5rem;
    animation: fadeIn 0.2s ease;
  }

  .btn-dismiss-notice {
    margin-left: auto;
    background: transparent;
    border: none;
    color: #a1a1aa;
    cursor: pointer;
    display: flex;
    align-items: center;
  }

  .btn-dismiss-notice:hover {
    color: #ffffff;
  }

  /* Delete Confirmation Modal (Requirement 17) */
  .delete-modal-backdrop {
    position: fixed;
    inset: 0;
    background: rgba(0, 0, 0, 0.75);
    z-index: 1200;
    display: flex;
    align-items: center;
    justify-content: center;
    padding: 1rem;
    backdrop-filter: blur(2px);
    animation: fadeIn 0.15s ease-out;
  }

  .delete-modal-card {
    background: #18181b;
    border: 1px solid #27272a;
    border-radius: 12px;
    width: 100%;
    max-width: 440px;
    padding: 1.25rem;
    box-shadow: 0 20px 25px -5px rgba(0, 0, 0, 0.5), 0 8px 10px -6px rgba(0, 0, 0, 0.5);
  }

  .delete-modal-header {
    display: flex;
    align-items: center;
    justify-content: space-between;
    margin-bottom: 0.75rem;
  }

  .delete-modal-title-row {
    display: flex;
    align-items: center;
    gap: 0.5rem;
  }

  .delete-modal-icon {
    color: #ef4444;
  }

  .delete-modal-title {
    font-size: 1rem;
    font-weight: 700;
    color: #f4f4f5;
    margin: 0;
  }

  .btn-close-modal {
    background: transparent;
    border: none;
    color: #71717a;
    cursor: pointer;
    display: flex;
    align-items: center;
    padding: 4px;
    border-radius: 4px;
  }

  .btn-close-modal:hover {
    color: #ffffff;
    background: #27272a;
  }

  .delete-modal-body {
    margin-bottom: 1.25rem;
  }

  .delete-modal-desc {
    font-size: 0.875rem;
    color: #a1a1aa;
    line-height: 1.5;
    margin: 0 0 0.75rem 0;
  }

  .delete-modal-preview {
    font-size: 0.8125rem;
    color: #71717a;
    background: #121214;
    border-left: 2px solid #ef4444;
    padding: 0.5rem 0.75rem;
    border-radius: 4px;
    font-style: italic;
    word-break: break-word;
  }

  .delete-modal-footer {
    display: flex;
    align-items: center;
    justify-content: flex-end;
    gap: 0.75rem;
  }

  .btn-modal-cancel {
    padding: 0.5rem 1rem;
    border-radius: 6px;
    border: 1px solid #3f3f46;
    background: #27272a;
    color: #e4e4e7;
    font-size: 0.875rem;
    font-weight: 500;
    cursor: pointer;
    transition: background 0.15s;
  }

  .btn-modal-cancel:hover {
    background: #3f3f46;
  }

  .btn-modal-delete {
    padding: 0.5rem 1rem;
    border-radius: 6px;
    border: 1px solid #ef4444;
    background: #dc2626;
    color: #ffffff;
    font-size: 0.875rem;
    font-weight: 600;
    cursor: pointer;
    transition: background 0.15s;
  }

  .btn-modal-delete:hover {
    background: #b91c1c;
  }

  .btn-modal-delete:disabled,
  .btn-modal-cancel:disabled {
    opacity: 0.5;
    cursor: not-allowed;
  }

  .btn-jump-new-messages {
    position: sticky;
    top: 8px;
    align-self: center;
    z-index: 25;
    padding: 6px 14px;
    border-radius: 999px;
    background: #7c3aed;
    border: 1px solid rgba(221, 214, 254, 0.45);
    color: #ffffff;
    font-size: 0.76rem;
    font-weight: 700;
    cursor: pointer;
    box-shadow: 0 6px 18px rgba(0, 0, 0, 0.45);
  }

  .chat-author-avatar-link {
    display: inline-flex;
    text-decoration: none;
  }

  .author-name-link {
    text-decoration: none;
    color: #f4f4f5;
  }

  .author-name-link:hover {
    color: #c4b5fd;
    text-decoration: underline;
  }

  .mention-user-link {
    text-decoration: none;
    cursor: pointer;
  }

  .mention-user-link:hover {
    text-decoration: underline;
  }

  .mention-role-pill {
    cursor: default;
  }

  .channels-sidebar-admin-btns {
    display: inline-flex;
    align-items: center;
    gap: 0.25rem;
  }

  .category-header-row {
    display: flex;
    align-items: center;
    justify-content: space-between;
    gap: 0.25rem;
    padding: 0.35rem 0.4rem 0.2rem;
  }

  .category-toggle-btn {
    display: inline-flex;
    align-items: center;
    gap: 0.25rem;
    background: transparent;
    border: none;
    color: #9ca3af;
    cursor: pointer;
    padding: 0;
    min-width: 0;
    text-align: left;
  }

  .category-toggle-btn:hover {
    color: #e4e4e7;
  }

  .btn-cat-add-ch {
    display: inline-flex;
    align-items: center;
    justify-content: center;
    width: 18px;
    height: 18px;
    border-radius: 4px;
    border: none;
    background: transparent;
    color: #9ca3af;
    cursor: pointer;
    flex-shrink: 0;
  }

  .btn-cat-add-ch:hover {
    background: rgba(255, 255, 255, 0.08);
    color: #f4f4f5;
  }

  .desktop-context-menu {
    position: fixed;
    z-index: 1100;
    min-width: 210px;
    max-width: 240px;
    padding: 0.35rem;
    border-radius: 10px;
    background: #141418;
    border: 1px solid #27272a;
    box-shadow: 0 18px 40px rgba(0, 0, 0, 0.55);
    display: flex;
    flex-direction: column;
    gap: 0.15rem;
    outline: none;
  }

  .context-menu-item {
    display: flex;
    align-items: center;
    gap: 0.55rem;
    width: 100%;
    padding: 0.45rem 0.65rem;
    border: none;
    border-radius: 6px;
    background: transparent;
    color: #e4e4e7;
    font-size: 0.84rem;
    font-weight: 500;
    cursor: pointer;
    text-align: left;
  }

  .context-menu-item:hover,
  .context-menu-item:focus-visible {
    background: rgba(139, 92, 246, 0.2);
    color: #ffffff;
    outline: none;
  }

  .context-menu-item.danger {
    color: #fca5a5;
  }

  .context-menu-item.danger:hover,
  .context-menu-item.danger:focus-visible {
    background: rgba(239, 68, 68, 0.2);
    color: #fecaca;
  }

  .context-menu-divider {
    height: 1px;
    background: #27272a;
    margin: 0.2rem 0.35rem;
  }

  .form-error-inline {
    margin: 0;
    padding: 0.5rem 0.65rem;
    border-radius: 7px;
    background: rgba(239, 68, 68, 0.12);
    border: 1px solid rgba(239, 68, 68, 0.35);
    color: #fecaca;
    font-size: 0.8rem;
  }

  .mobile-msg-menu {
    max-height: 75dvh;
    overflow-y: auto;
  }

  .btn-mobile-channels {
    display: none;
  }

  .modal-card-wide {
    width: min(560px, 94vw);
  }

  .modal-scroll-body {
    max-height: 76dvh;
    overflow-y: auto;
    padding-right: 0.25rem;
  }

  .inherit-toggle-row {
    display: flex;
    align-items: center;
    gap: 0.5rem;
    font-size: 0.8rem;
    color: #e4e4e7;
    cursor: pointer;
  }

  .delete-warning-text {
    margin: 0;
    font-size: 0.82rem;
    color: #d4d4d8;
    line-height: 1.45;
  }

  .btn-danger {
    background: #dc2626;
    color: #fff;
    border: none;
    border-radius: 6px;
    padding: 0.45rem 0.9rem;
    font-size: 0.8125rem;
    font-weight: 600;
    cursor: pointer;
  }

  .btn-danger:disabled {
    opacity: 0.45;
    cursor: not-allowed;
  }

  .drawer-header-actions {
    display: flex;
    align-items: center;
    gap: 0.35rem;
  }

  .drawer-sections-scroll {
    flex: 1;
    overflow-y: auto;
    display: flex;
    flex-direction: column;
    gap: 0.9rem;
    padding: 0.85rem 0.75rem calc(1.5rem + env(safe-area-inset-bottom, 0px));
  }

  .mobile-channels-backdrop {
    align-items: stretch !important;
    justify-content: flex-start !important;
    padding: 0 !important;
  }

  .mobile-channels-drawer-card {
    width: min(320px, 86vw);
    height: 100dvh;
    max-height: 100dvh;
    background: #0e0f14;
    border-right: 1px solid rgba(129, 140, 248, 0.22);
    border-radius: 0 16px 16px 0;
    box-shadow: 18px 0 48px rgba(0, 0, 0, 0.75);
    display: flex;
    flex-direction: column;
    overflow: hidden;
    animation: slideDrawerLeft 0.18s cubic-bezier(0.16, 1, 0.3, 1);
  }

  @keyframes slideDrawerLeft {
    from { transform: translateX(-100%); }
    to { transform: translateX(0); }
  }

  .drawer-top-bar {
    display: flex;
    align-items: center;
    justify-content: space-between;
    gap: 0.5rem;
    padding: calc(0.9rem + env(safe-area-inset-top, 0px)) 0.9rem 0.8rem;
    border-bottom: 1px solid #27272a;
    background: #12131a;
  }

  .drawer-title-group {
    display: flex;
    flex-direction: column;
    gap: 2px;
    min-width: 0;
  }

  .drawer-eyebrow {
    font-size: 0.65rem;
    font-weight: 700;
    text-transform: uppercase;
    letter-spacing: 0.06em;
    color: #818cf8;
  }

  .drawer-title {
    margin: 0;
    font-size: 0.95rem;
    font-weight: 700;
    color: #f4f4f5;
  }

  .drawer-section-head {
    display: flex;
    align-items: center;
    justify-content: space-between;
    padding: 0.2rem 0.25rem;
  }

  .drawer-cat-toggle {
    flex: 1;
    min-width: 0;
    display: inline-flex;
    align-items: center;
    gap: 0.35rem;
    background: transparent;
    border: none;
    color: #a1a1aa;
    cursor: pointer;
    padding: 0.25rem 0.15rem;
    text-align: left;
  }

  .drawer-section-title {
    font-size: 0.72rem;
    font-weight: 700;
    text-transform: uppercase;
    letter-spacing: 0.04em;
    color: inherit;
    overflow: hidden;
    text-overflow: ellipsis;
    white-space: nowrap;
  }

  .drawer-channel-list {
    display: flex;
    flex-direction: column;
    gap: 0.25rem;
  }

  .drawer-channel-row {
    display: flex;
    align-items: center;
    gap: 0.35rem;
  }

  .drawer-channel-btn {
    min-height: 40px;
    padding: 0.45rem 0.65rem;
    border-radius: 8px;
  }

  .drawer-channel-btn.active {
    background: rgba(99, 102, 241, 0.18);
    border: 1px solid rgba(129, 140, 248, 0.35);
    color: #ffffff;
  }

  @media (max-width: 768px) {
    .btn-mobile-channels {
      display: inline-flex;
      align-items: center;
      gap: 0.35rem;
      min-height: 34px;
      padding: 0.35rem 0.65rem;
      background: #18181f;
      border-color: rgba(129, 140, 248, 0.3);
      color: #e4e4e7;
      font-weight: 600;
      flex-shrink: 0;
    }
    .chat-module-root {
      flex-direction: column;
      height: var(--chat-mobile-height, calc(100dvh - 108px - env(safe-area-inset-bottom, 0px)));
      min-height: 0;
      max-height: var(--chat-mobile-height, calc(100dvh - 108px - env(safe-area-inset-bottom, 0px)));
    }
    .chat-channels-sidebar {
      display: none;
    }
    .channel-header-bar {
      padding: 0.5rem 0.7rem;
      min-height: 46px;
    }
    .channel-heading {
      font-size: 0.92rem;
    }
    .channel-subdesc {
      display: none;
    }
    .messages-feed-viewport {
      padding: 0.75rem 0.75rem 1rem;
    }
    .grouped-hover-time {
      display: none;
    }
    .channels-sidebar-header {
      display: none;
    }
    .channels-list-scroll {
      flex-direction: row;
      overflow-x: auto;
      padding: 0.5rem;
    }
    .category-block {
      display: flex;
      flex-direction: row;
      align-items: center;
      flex-shrink: 0;
    }
    .category-header-row,
    .category-name {
      display: none;
    }
    .category-channels {
      display: flex;
      flex-direction: row;
      gap: 0.25rem;
    }
    .channel-nav-item-wrapper {
      flex-shrink: 0;
    }
    .drag-handle {
      display: none;
    }
    .channel-order-controls {
      display: none;
    }
    /* On mobile: hover action bar NEVER shows permanently — use long-press JS instead */
    .message-hover-action-bar {
      display: none !important;
    }
    /* Mobile: message text must be selectable */
    .message-content-text {
      user-select: text;
      -webkit-user-select: text;
    }
    .composer-container {
      padding: 0.5rem;
    }
    .shortcut-tip {
      display: none;
    }
    .chat-thread-drawer {
      display: none;
    }
    .chat-image-attachment-card,
    .chat-file-attachment-card {
      max-width: 100%;
    }
    .chat-img-thumb {
      max-height: 220px;
    }
  }

  /* Inline Image & File Attachments (Discord-like) */
  .chat-image-attachment-card {
    margin-top: 0.4rem;
    display: inline-flex;
    flex-direction: column;
    max-width: min(360px, 100%);
    border-radius: 10px;
    overflow: hidden;
    background: #141418;
    border: 1px solid #27272a;
  }

  .chat-img-thumb-btn {
    padding: 0;
    margin: 0;
    border: none;
    background: #09090b;
    cursor: zoom-in;
    display: block;
    line-height: 0;
  }

  .chat-img-thumb {
    display: block;
    width: auto;
    max-width: min(360px, 100%);
    max-height: 300px;
    object-fit: contain;
    margin: 0 auto;
  }

  .chat-img-meta-bar {
    display: flex;
    align-items: center;
    gap: 0.5rem;
    padding: 0.35rem 0.6rem;
    background: #18181c;
    border-top: 1px solid #27272a;
    font-size: 0.72rem;
  }

  .chat-file-attachment-card {
    margin-top: 0.4rem;
    display: inline-flex;
    align-items: center;
    gap: 0.6rem;
    max-width: min(380px, 100%);
    padding: 0.55rem 0.75rem;
    border-radius: 10px;
    background: #141418;
    border: 1px solid #27272a;
  }

  :global(.chat-file-ico) {
    color: #818cf8;
    flex-shrink: 0;
  }

  .chat-file-info {
    display: flex;
    flex-direction: column;
    min-width: 0;
    flex: 1;
  }

  .chat-att-name {
    color: #e4e4e7;
    font-weight: 600;
    font-size: 0.78rem;
    overflow: hidden;
    text-overflow: ellipsis;
    white-space: nowrap;
    flex: 1;
    min-width: 0;
  }

  .chat-att-size {
    color: #71717a;
    font-size: 0.68rem;
    white-space: nowrap;
  }

  .chat-att-download-link {
    display: inline-flex;
    align-items: center;
    gap: 0.25rem;
    padding: 0.22rem 0.5rem;
    border-radius: 6px;
    background: rgba(99, 102, 241, 0.14);
    border: 1px solid rgba(99, 102, 241, 0.35);
    color: #c7d2fe;
    font-size: 0.72rem;
    font-weight: 600;
    text-decoration: none;
    white-space: nowrap;
    flex-shrink: 0;
  }

  .chat-att-download-link:hover {
    background: rgba(99, 102, 241, 0.28);
    color: #ffffff;
  }

  /* Lightbox */
  .chat-lightbox-backdrop {
    position: fixed;
    inset: 0;
    background: rgba(2, 6, 23, 0.88);
    backdrop-filter: blur(4px);
    z-index: 1250;
    display: flex;
    align-items: center;
    justify-content: center;
    padding: 1rem;
  }

  .chat-lightbox-dialog {
    display: flex;
    flex-direction: column;
    max-width: 94vw;
    max-height: 92dvh;
    background: #111115;
    border: 1px solid rgba(255, 255, 255, 0.14);
    border-radius: 12px;
    overflow: hidden;
    box-shadow: 0 24px 60px rgba(0, 0, 0, 0.75);
  }

  .chat-lightbox-header {
    display: flex;
    align-items: center;
    justify-content: space-between;
    gap: 1rem;
    padding: 0.65rem 0.9rem;
    background: #18181c;
    border-bottom: 1px solid #27272a;
  }

  .chat-lightbox-title-wrap {
    display: flex;
    align-items: baseline;
    gap: 0.5rem;
    min-width: 0;
  }

  .chat-lightbox-title {
    font-size: 0.85rem;
    font-weight: 600;
    color: #f4f4f5;
    overflow: hidden;
    text-overflow: ellipsis;
    white-space: nowrap;
  }

  .chat-lightbox-size {
    font-size: 0.72rem;
    color: #9ca3af;
    white-space: nowrap;
  }

  .chat-lightbox-actions {
    display: flex;
    align-items: center;
    gap: 0.5rem;
    flex-shrink: 0;
  }

  .chat-lightbox-btn {
    display: inline-flex;
    align-items: center;
    gap: 0.35rem;
    padding: 0.35rem 0.65rem;
    border-radius: 7px;
    background: #27272a;
    color: #e4e4e7;
    font-size: 0.76rem;
    font-weight: 600;
    text-decoration: none;
  }

  .chat-lightbox-btn.primary {
    background: #4f46e5;
    color: #ffffff;
  }

  .chat-lightbox-body {
    display: flex;
    align-items: center;
    justify-content: center;
    padding: 0.75rem;
    background: #09090b;
    overflow: auto;
  }

  .chat-lightbox-img {
    display: block;
    max-width: 88vw;
    max-height: 78dvh;
    object-fit: contain;
    border-radius: 6px;
  }

  /* Desktop-only medium-to-large readability & zoom-safe composer height (>= 1025px; mobile drawer untouched) */
  @media (min-width: 1025px) {
    .chat-module-root {
      height: calc((100dvh - 180px) / var(--scan-desk-zoom, 1));
      max-height: calc((100dvh - 160px) / var(--scan-desk-zoom, 1));
    }

    .chat-channels-sidebar {
      width: 244px;
      min-width: 244px;
    }

    .channels-header-title {
      font-size: 0.76rem;
    }

    .category-header-row {
      font-size: 0.74rem;
      padding: 7px 10px 3px;
    }

    .channel-nav-item {
      font-size: 0.89rem;
      padding: 6.5px 10px;
    }

    .channel-heading {
      font-size: 1.04rem;
    }

    .channel-subdesc {
      font-size: 0.84rem;
    }

    .btn-control-pill {
      min-height: 34px;
      padding: 5px 12px;
      font-size: 0.84rem;
    }

    .author-name {
      font-size: 0.92rem;
    }

    .msg-timestamp {
      font-size: 0.75rem;
    }

    .message-content-text {
      font-size: 0.92rem;
      line-height: 1.5;
    }

    .composer-textarea {
      font-size: 0.91rem;
      line-height: 1.48;
    }

    .btn-composer-send-rich {
      min-height: 36px;
      padding: 6px 14px;
      font-size: 0.86rem;
    }
  }
</style>
