<script lang="ts">
  import '../../src/app.css';
  import MySpace from '../../src/routes/me/+page.svelte';
  import AccountSettings from '../../src/lib/components/AccountSettings.svelte';

  const accountView = new URLSearchParams(window.location.search).get('account') as 'account' | 'privacy' | null;
  let accountPanel = $state<'account' | 'privacy'>(accountView === 'privacy' ? 'privacy' : 'account');
  const sessions = Array.from({ length: 9 }, (_, index) => ({
    id: index === 0 ? 'session-current' : `session-${index}`,
    created_at: '2026-09-01T10:00:00Z',
    last_seen_at: new Date(Date.now() - index * 8 * 60_000).toISOString(),
    expires_at: '2026-10-01T10:00:00Z',
    user_agent: index === 0 ? 'Mozilla/5.0 (Linux; Android 14) Chrome/130.0' : index % 2 ? 'Mozilla/5.0 (Windows NT 10.0) Firefox/131.0' : 'Mozilla/5.0 (Macintosh) Safari/605.1',
    ip: '203.0.113.10'
  }));

  const works = Array.from({ length: 8 }, (_, index) => ({
    id: `work-${index}`,
    slug: `work-${index}`,
    title: `Uma obra de título deliberadamente longo para validar o mobile ${index + 1}`,
    kind: 'MANHWA',
    status: 'ONGOING',
    cover_id: null
  }));

  const member = {
    // The harness is deliberately client-only: an empty id avoids opening a
    // realtime channel while exercising the layout.
    id: '',
    display_name: 'Leitor com nome propositalmente extenso',
    username: 'leitor_de_teste_com_nome_longo',
    avatar_id: null,
    avatar_crop: { x: 50, y: 50, zoom: 1 },
    banner_id: null,
    banner_crop: { x: 50, y: 50, zoom: 1 },
    frame_id: null,
    name_color: null,
    equipped_title_id: 'Explorador das Sombras',
    xp: 12540,
    created_at: '2026-01-01',
    blur_nsfw: false,
    privacy_show_achievements: true,
    privacy_show_cosmetics: true,
    privacy_show_favorites: true,
    privacy_show_reading_history: true,
    privacy_show_scans: true,
    privacy_scan_mode: 'PRIMARY'
  };

  const data: any = {
    member,
    library: works.map((work) => ({ work_id: work.id, works: work, status: 'READING', favorite: true })),
    history: works.map((work, index) => ({
      chapter_id: `chapter-${index}`,
      chapters: { id: `chapter-${index}`, number: index + 1, works: work },
      page: index + 1,
      completed_at: '2026-09-01',
      updated_at: '2026-09-01'
    })),
    achievements: [],
    notifications: [
      {
        id: 'notif-mention-1',
        type: 'MENTION',
        kind: 'mention',
        title: '@editor mencionou você em um comentário',
        body: 'Confira a discussão no capítulo 42 de Obra Teste.',
        href: '/obra/work-0',
        context: 'Comentário',
        read_at: null,
        created_at: new Date(Date.now() - 15 * 60_000).toISOString()
      },
      {
        id: 'notif-chapter-2',
        type: 'NEW_CHAPTER',
        kind: 'chapter',
        title: 'Capítulo 102 publicado',
        body: 'Uma obra da sua biblioteca acabou de receber um novo capítulo.',
        href: '/obra/work-1',
        context: 'Obra Favorita',
        read_at: null,
        created_at: new Date(Date.now() - 90 * 60_000).toISOString()
      },
      {
        id: 'notif-security-3',
        type: 'SECURITY_PASSWORD_CHANGED',
        kind: 'security',
        title: 'Senha da conta alterada',
        body: 'Todas as outras sessões foram encerradas por segurança.',
        href: '/me?tab=settings',
        context: 'Segurança',
        read_at: new Date(Date.now() - 24 * 60 * 60_000).toISOString(),
        created_at: new Date(Date.now() - 24 * 60 * 60_000).toISOString()
      }
    ],
    offlineDownloads: [],
    sessions,
    totpEnabled: false,
    currentSessionId: 'session-current',
    sessionsLoadError: false,
    recoveryCodesRemaining: 8,
    currentEmail: 'leitor@projectnox.org',
    pendingEmailChange: null,
    usernameMeta: { nextChangeAt: null, revertibleHandle: null, revertUntil: null },
    notificationPreferences: {
      email_new_chapters: true,
      email_mentions: true,
      email_replies: true,
      email_activity: true,
      inapp_new_chapters: true,
      inapp_mentions: true,
      inapp_replies: true,
      inapp_activity: true
    }
  };

</script>

{#if accountView}
  <div style="max-width:960px;margin:2rem auto;padding:0 1rem">
    <button onclick={() => (accountPanel = 'account')}>ver conta</button>
    <button onclick={() => (accountPanel = 'privacy')}>ver privacidade</button>
    <AccountSettings
      view={accountPanel}
      {member}
      {sessions}
      totpEnabled={false}
      currentSessionId="session-current"
      recoveryCodesRemaining={8}
      currentEmail="leitor@projectnox.org"
    />
  </div>
{:else}
  <MySpace {data} form={null} />
{/if}
