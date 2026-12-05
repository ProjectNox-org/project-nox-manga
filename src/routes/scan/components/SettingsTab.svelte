<script lang="ts">
  import {
    ShieldAlert,
    Flame,
    Globe,
    Webhook,
    Download,
    LogOut,
    AlertTriangle,
    Plus,
    Trash2,
    Image,
    Upload,
    Palette,
    Check,
    X,
    CheckCircle2,
    Crop,
    SlidersHorizontal,
    AlertCircle
  } from '@lucide/svelte';
  import { deserialize, enhance } from '$app/forms';
  import { goto, invalidateAll } from '$app/navigation';
  import {
    DEFAULT_SCAN_BANNER_CROP,
    getScanBannerImageStyle,
    normalizeScanBannerCrop,
    type ScanBannerCropMode,
    type ScanBannerViewMode
  } from '$lib/scan-banner-crop';
  import {
    ALLOWED_SCAN_MEDIA_MIMES,
    formatCsvCell,
    isValidMediaUuid,
    SCAN_BANNER_MAX_BYTES,
    SCAN_LOGO_MAX_BYTES
  } from '$lib/scan-settings-validation';

  let {
    currentScan,
    integrations = [],
    team = [],
    works = [],
    chapters = [],
    currentUserId = '',
    userRole = 'MEMBER',
    isOwner = false,
    isOwnerOrAdmin = false
  } = $props();

  void currentUserId;

  const initialCrop = normalizeScanBannerCrop(currentScan?.banner_crop);

  let pauseUploads = $state(Boolean(currentScan?.pause_uploads));
  let pauseRecruitment = $state(Boolean(currentScan?.pause_recruitment));
  let emergencyMode = $state(Boolean(currentScan?.emergency_mode));
  let emergencyReason = $state(currentScan?.emergency_reason || '');

  // Branding & Profile state
  let scanName = $state(currentScan?.name || '');
  let scanDescription = $state(currentScan?.description || '');
  let scanBio = $state(currentScan?.bio || '');
  let scanWebsite = $state(currentScan?.website || '');
  let scanDiscord = $state(currentScan?.discord || '');
  let scanFluxer = $state(currentScan?.fluxer || '');
  let scanDisplayPrep = $state(currentScan?.display_preposition || 'de');
  let logoId = $state(currentScan?.logo_id || '');
  let bannerId = $state(currentScan?.banner_id || '');
  let newSlug = $state(currentScan?.slug || '');

  // Banner framing / crop state (shared with saved and staged preview)
  let bannerViewMode = $state<ScanBannerViewMode>(initialCrop.viewMode);
  let bannerCropMode = $state<ScanBannerCropMode>(initialCrop.cropMode);
  let bannerCropX = $state(initialCrop.x);
  let bannerCropY = $state(initialCrop.y);
  let bannerCropZoom = $state(initialCrop.zoom);
  let editingSavedBannerFraming = $state(false);

  let logoLoadError = $state(false);
  let bannerLoadError = $state(false);

  // Per-section status & loading flags (zero cross-section false success)
  let isSavingLogo = $state(false);
  let isRemovingLogo = $state(false);
  let isSavingBanner = $state(false);
  let isRemovingBanner = $state(false);
  let isSavingProfile = $state(false);
  let isSavingMaintenance = $state(false);
  let isSavingSlug = $state(false);
  let isSavingWebhook = $state(false);
  let isDeletingWebhookId = $state<string | null>(null);
  let isLeavingScan = $state(false);

  let logoError = $state('');
  let logoSuccess = $state('');
  let bannerError = $state('');
  let bannerSuccess = $state('');
  let brandingError = $state('');
  let brandingSuccess = $state('');
  let maintenanceError = $state('');
  let maintenanceSuccess = $state('');
  let slugError = $state('');
  let slugSuccess = $state('');
  let webhookError = $state('');
  let webhookSuccess = $state('');
  let webhookModalError = $state('');
  let exportSuccess = $state('');
  let leaveError = $state('');

  // Staged Preview state
  let pendingLogoFile = $state<File | null>(null);
  let pendingLogoPreviewUrl = $state<string | null>(null);
  let pendingBannerFile = $state<File | null>(null);
  let pendingBannerPreviewUrl = $state<string | null>(null);

  // Inline confirm states (avoids native window.confirm blocking on mobile/automation)
  let confirmingSlugChange = $state(false);
  let confirmingLeaveScan = $state(false);

  // Webhook Modal state
  let showWebhookModal = $state(false);
  let webhookPlatform = $state<'DISCORD' | 'FLUXER'>('DISCORD');
  let webhookName = $state('');
  let webhookUrl = $state('');

  // Resync state cleanly whenever authoritative server `currentScan` snapshot changes
  let lastSyncedKey = $state('');
  $effect(() => {
    if (!currentScan?.id) return;
    const snap = JSON.stringify({
      id: currentScan.id,
      name: currentScan.name || '',
      slug: currentScan.slug || '',
      bio: currentScan.bio || '',
      description: currentScan.description || '',
      website: currentScan.website || '',
      discord: currentScan.discord || '',
      fluxer: currentScan.fluxer || '',
      display_preposition: currentScan.display_preposition || 'de',
      logo_id: currentScan.logo_id || '',
      banner_id: currentScan.banner_id || '',
      banner_crop: normalizeScanBannerCrop(currentScan.banner_crop),
      pause_uploads: Boolean(currentScan.pause_uploads),
      pause_recruitment: Boolean(currentScan.pause_recruitment),
      emergency_mode: Boolean(currentScan.emergency_mode),
      emergency_reason: currentScan.emergency_reason || ''
    });
    if (snap === lastSyncedKey) return;
    lastSyncedKey = snap;

    const syncedCrop = normalizeScanBannerCrop(currentScan.banner_crop);
    scanName = currentScan.name || '';
    newSlug = currentScan.slug || '';
    scanBio = currentScan.bio || '';
    scanDescription = currentScan.description || '';
    scanWebsite = currentScan.website || '';
    scanDiscord = currentScan.discord || '';
    scanFluxer = currentScan.fluxer || '';
    scanDisplayPrep = currentScan.display_preposition || 'de';
    logoId = currentScan.logo_id || '';
    bannerId = currentScan.banner_id || '';
    if (!pendingBannerFile && !editingSavedBannerFraming) {
      bannerViewMode = syncedCrop.viewMode;
      bannerCropMode = syncedCrop.cropMode;
      bannerCropX = syncedCrop.x;
      bannerCropY = syncedCrop.y;
      bannerCropZoom = syncedCrop.zoom;
    }
    pauseUploads = Boolean(currentScan.pause_uploads);
    pauseRecruitment = Boolean(currentScan.pause_recruitment);
    emergencyMode = Boolean(currentScan.emergency_mode);
    emergencyReason = currentScan.emergency_reason || '';
  });

  $effect(() => {
    void logoId;
    logoLoadError = false;
  });

  $effect(() => {
    void bannerId;
    bannerLoadError = false;
  });

  function onMediaError(node: HTMLImageElement, onFail: () => void) {
    if (node.complete && node.naturalWidth === 0) onFail();
    node.addEventListener('error', onFail);
    return {
      destroy: () => node.removeEventListener('error', onFail)
    };
  }

  let normalizedSlugPreview = $derived(
    String(newSlug || '')
      .normalize('NFD')
      .replace(/[\u0300-\u036f]/g, '')
      .toLowerCase()
      .replace(/[^a-z0-9]+/g, '-')
      .replace(/^-+|-+$/g, '')
      .slice(0, 64)
  );
  let activeBannerCrop = $derived({
    viewMode: bannerViewMode,
    cropMode: bannerCropMode,
    x: bannerCropX,
    y: bannerCropY,
    zoom: bannerCropZoom
  });
  let bannerFrame = $derived(getScanBannerImageStyle(activeBannerCrop));
  let showBannerCropDashboard = $derived(Boolean(pendingBannerFile || (bannerId && editingSavedBannerFraming)));

  async function parseActionResult(res: Response): Promise<
    | { ok: true; data: Record<string, any>; redirectedTo?: string }
    | { ok: false; message: string }
  > {
    const rawText = await res.text().catch(() => '');
    try {
      const parsed = deserialize(rawText);
      if (parsed.type === 'success') {
        const d = (parsed.data || {}) as Record<string, any>;
        if (d.success === true) {
          return { ok: true, data: d };
        }
        return { ok: false, message: String(d.message || 'O servidor não confirmou a operação.') };
      }
      if (parsed.type === 'failure') {
        const d = (parsed.data || {}) as Record<string, any>;
        return { ok: false, message: String(d.message || `Falha ao processar solicitação (HTTP ${res.status}).`) };
      }
      if (parsed.type === 'error') {
        return { ok: false, message: String(parsed.error?.message || 'Erro interno ao salvar alterações.') };
      }
      if (parsed.type === 'redirect') {
        return { ok: true, data: { success: true }, redirectedTo: parsed.location };
      }
    } catch {
      // Fallback for JSON error payloads
      try {
        const asJson = JSON.parse(rawText);
        if (asJson && typeof asJson === 'object') {
          if (asJson.ok === true || asJson.success === true) {
            return { ok: true, data: asJson };
          }
          if (asJson.message || asJson.error) {
            return { ok: false, message: String(asJson.message || asJson.error) };
          }
        }
      } catch {
        // Ignore unparseable body
      }
    }
    return { ok: false, message: `Resposta inesperada do servidor (HTTP ${res.status}). Nenhuma alteração confirmada.` };
  }

  async function uploadScanMediaFile(file: File, purpose: 'scan_logo' | 'scan_banner'): Promise<string> {
    if (!currentScan?.id) {
      throw new Error('Scan não identificada.');
    }
    const uploadForm = new FormData();
    uploadForm.append('file', file, file.name);
    uploadForm.append('purpose', purpose);
    uploadForm.append('scan_id', currentScan.id);

    const res = await fetch(
      `/scan/media/upload?purpose=${encodeURIComponent(purpose)}&scan_id=${encodeURIComponent(currentScan.id)}`,
      {
        method: 'POST',
        headers: {
          Accept: 'application/json',
          'x-scan-id': currentScan.id,
          'x-media-purpose': purpose
        },
        body: uploadForm
      }
    );

    const data = await res.json().catch(() => null);
    if (!res.ok || !data || data.ok !== true || !isValidMediaUuid(data.id)) {
      const serverErr = data?.error || data?.message;
      if (serverErr) {
        throw new Error(String(serverErr));
      }
      if (res.status === 413) {
        throw new Error('Imagem rejeitada por exceder o tamanho máximo permitido no servidor (HTTP 413).');
      }
      throw new Error(`Falha ao enviar imagem (HTTP ${res.status}).`);
    }
    return data.id;
  }

  async function persistBrandingPayload(overrides?: {
    logoId?: string;
    bannerId?: string;
    bannerCropJson?: string;
  }) {
    const form = new FormData();
    form.append('scan_id', currentScan.id);
    form.append('logo_id', overrides?.logoId !== undefined ? overrides.logoId : logoId || '');
    form.append('banner_id', overrides?.bannerId !== undefined ? overrides.bannerId : bannerId || '');
    form.append('name', scanName);
    form.append('description', scanDescription);
    form.append('bio', scanBio);
    form.append('website', scanWebsite);
    form.append('discord', scanDiscord);
    form.append('fluxer', scanFluxer);
    form.append('display_preposition', scanDisplayPrep);
    form.append(
      'banner_crop',
      overrides?.bannerCropJson !== undefined
        ? overrides.bannerCropJson
        : JSON.stringify(normalizeScanBannerCrop(activeBannerCrop))
    );

    const res = await fetch('?/updateScanBranding', {
      method: 'POST',
      headers: { Accept: 'application/json' },
      body: form
    });
    const parsed = await parseActionResult(res);
    if (!parsed.ok) {
      throw new Error(parsed.message);
    }
    return parsed.data;
  }

  function handleLogoUpload(e: Event) {
    const input = e.target as HTMLInputElement;
    const file = input.files?.[0];
    if (!file) return;

    logoError = '';
    logoSuccess = '';

    if (!(ALLOWED_SCAN_MEDIA_MIMES as readonly string[]).includes(file.type)) {
      logoError = 'Selecione uma imagem válida (PNG, JPG, WEBP ou GIF animado).';
      input.value = '';
      return;
    }
    if (file.size === 0 || file.size > SCAN_LOGO_MAX_BYTES) {
      logoError = 'A imagem do logo deve ter no máximo 5MB.';
      input.value = '';
      return;
    }

    logoError = '';
    logoSuccess = '';
    if (pendingLogoPreviewUrl) URL.revokeObjectURL(pendingLogoPreviewUrl);
    pendingLogoPreviewUrl = URL.createObjectURL(file);
    pendingLogoFile = file;
    input.value = '';
  }

  function cancelLogoPreview() {
    if (pendingLogoPreviewUrl) {
      URL.revokeObjectURL(pendingLogoPreviewUrl);
      pendingLogoPreviewUrl = null;
    }
    pendingLogoFile = null;
    logoError = '';
  }

  async function confirmSaveLogo() {
    if (!pendingLogoFile || isSavingLogo) return;
    logoError = '';
    logoSuccess = '';
    brandingError = '';
    isSavingLogo = true;
    try {
      const uploadedLogoId = await uploadScanMediaFile(pendingLogoFile, 'scan_logo');
      await persistBrandingPayload({ logoId: uploadedLogoId });
      cancelLogoPreview();
      logoId = uploadedLogoId;
      await invalidateAll();
      logoSuccess = 'Logo enviado e salvo com sucesso!';
    } catch (err: any) {
      logoError = err?.message || 'Erro ao salvar logo.';
    } finally {
      isSavingLogo = false;
    }
  }

  async function removeLogoNow() {
    if (!currentScan?.id || isRemovingLogo) return;
    logoError = '';
    logoSuccess = '';
    brandingError = '';
    isRemovingLogo = true;
    try {
      const form = new FormData();
      form.append('scan_id', currentScan.id);
      const res = await fetch('?/removeScanLogo', {
        method: 'POST',
        headers: { Accept: 'application/json' },
        body: form
      });
      const parsed = await parseActionResult(res);
      if (!parsed.ok) throw new Error(parsed.message);
      cancelLogoPreview();
      logoId = '';
      await invalidateAll();
      logoSuccess = 'Logo removido com sucesso.';
    } catch (err: any) {
      logoError = err?.message || 'Não foi possível remover o logo.';
    } finally {
      isRemovingLogo = false;
    }
  }

  function resetCropStateToDefault() {
    bannerViewMode = DEFAULT_SCAN_BANNER_CROP.viewMode;
    bannerCropMode = DEFAULT_SCAN_BANNER_CROP.cropMode;
    bannerCropX = DEFAULT_SCAN_BANNER_CROP.x;
    bannerCropY = DEFAULT_SCAN_BANNER_CROP.y;
    bannerCropZoom = DEFAULT_SCAN_BANNER_CROP.zoom;
  }

  function restoreCropFromSavedScan() {
    const saved = normalizeScanBannerCrop(currentScan?.banner_crop);
    bannerViewMode = saved.viewMode;
    bannerCropMode = saved.cropMode;
    bannerCropX = saved.x;
    bannerCropY = saved.y;
    bannerCropZoom = saved.zoom;
  }

  function handleBannerUpload(e: Event) {
    const input = e.target as HTMLInputElement;
    const file = input.files?.[0];
    if (!file) return;

    bannerError = '';
    bannerSuccess = '';

    if (!(ALLOWED_SCAN_MEDIA_MIMES as readonly string[]).includes(file.type)) {
      bannerError = 'Selecione uma imagem válida (PNG, JPG, WEBP ou GIF animado).';
      input.value = '';
      return;
    }
    if (file.size === 0 || file.size > SCAN_BANNER_MAX_BYTES) {
      bannerError = 'O banner deve ter no máximo 10MB.';
      input.value = '';
      return;
    }

    bannerError = '';
    bannerSuccess = '';
    editingSavedBannerFraming = false;
    resetCropStateToDefault();
    if (pendingBannerPreviewUrl) URL.revokeObjectURL(pendingBannerPreviewUrl);
    pendingBannerPreviewUrl = URL.createObjectURL(file);
    pendingBannerFile = file;
    input.value = '';
  }

  function cancelBannerPreview() {
    if (pendingBannerPreviewUrl) {
      URL.revokeObjectURL(pendingBannerPreviewUrl);
      pendingBannerPreviewUrl = null;
    }
    pendingBannerFile = null;
    editingSavedBannerFraming = false;
    bannerError = '';
    restoreCropFromSavedScan();
  }

  function openSavedBannerFraming() {
    bannerError = '';
    bannerSuccess = '';
    editingSavedBannerFraming = true;
  }

  async function confirmSaveBanner() {
    if ((!pendingBannerFile && !editingSavedBannerFraming) || isSavingBanner) return;
    bannerError = '';
    bannerSuccess = '';
    brandingError = '';
    isSavingBanner = true;
    try {
      let targetBannerId = bannerId;
      if (pendingBannerFile) {
        targetBannerId = await uploadScanMediaFile(pendingBannerFile, 'scan_banner');
      }
      if (!isValidMediaUuid(targetBannerId)) {
        throw new Error('Nenhum banner válido selecionado para salvar.');
      }

      const cropPayload = normalizeScanBannerCrop(activeBannerCrop);
      await persistBrandingPayload({
        bannerId: targetBannerId,
        bannerCropJson: JSON.stringify(cropPayload)
      });

      if (pendingBannerPreviewUrl) {
        URL.revokeObjectURL(pendingBannerPreviewUrl);
        pendingBannerPreviewUrl = null;
      }
      pendingBannerFile = null;
      editingSavedBannerFraming = false;
      bannerId = targetBannerId;
      await invalidateAll();
      bannerSuccess = 'Banner e enquadramento salvos com sucesso!';
    } catch (err: any) {
      bannerError = err?.message || 'Erro ao salvar banner.';
    } finally {
      isSavingBanner = false;
    }
  }

  async function removeBannerNow() {
    if (!currentScan?.id || isRemovingBanner) return;
    bannerError = '';
    bannerSuccess = '';
    brandingError = '';
    isRemovingBanner = true;
    try {
      const form = new FormData();
      form.append('scan_id', currentScan.id);
      const res = await fetch('?/removeScanBanner', {
        method: 'POST',
        headers: { Accept: 'application/json' },
        body: form
      });
      const parsed = await parseActionResult(res);
      if (!parsed.ok) throw new Error(parsed.message);
      if (pendingBannerPreviewUrl) {
        URL.revokeObjectURL(pendingBannerPreviewUrl);
        pendingBannerPreviewUrl = null;
      }
      pendingBannerFile = null;
      editingSavedBannerFraming = false;
      bannerId = '';
      resetCropStateToDefault();
      await invalidateAll();
      bannerSuccess = 'Banner removido com sucesso.';
    } catch (err: any) {
      bannerError = err?.message || 'Não foi possível remover o banner.';
    } finally {
      isRemovingBanner = false;
    }
  }

  async function handleSaveBrandingAndProfile(e: SubmitEvent) {
    e.preventDefault();
    if (isSavingProfile || isSavingLogo || isSavingBanner) return;
    brandingError = '';
    brandingSuccess = '';
    logoError = '';
    bannerError = '';
    isSavingProfile = true;

    try {
      let nextLogoId = logoId;
      let nextBannerId = bannerId;

      // Auto-upload any staged media before persisting profile so changes never silently drop
      if (pendingLogoFile) {
        nextLogoId = await uploadScanMediaFile(pendingLogoFile, 'scan_logo');
      }
      if (pendingBannerFile) {
        nextBannerId = await uploadScanMediaFile(pendingBannerFile, 'scan_banner');
      }

      const cropPayload = normalizeScanBannerCrop(activeBannerCrop);
      await persistBrandingPayload({
        logoId: nextLogoId,
        bannerId: nextBannerId,
        bannerCropJson: JSON.stringify(cropPayload)
      });

      if (pendingLogoFile) {
        cancelLogoPreview();
        logoId = nextLogoId;
        logoSuccess = 'Logo salvo com o perfil!';
      }
      if (pendingBannerFile || editingSavedBannerFraming) {
        if (pendingBannerPreviewUrl) {
          URL.revokeObjectURL(pendingBannerPreviewUrl);
          pendingBannerPreviewUrl = null;
        }
        pendingBannerFile = null;
        editingSavedBannerFraming = false;
        bannerId = nextBannerId;
        bannerSuccess = 'Banner salvo com o perfil!';
      }

      await invalidateAll();
      brandingSuccess = 'Identidade visual e informações públicas salvas com sucesso!';
    } catch (err: any) {
      brandingError = err?.message || 'Não foi possível salvar as alterações.';
    } finally {
      isSavingProfile = false;
    }
  }

  async function submitSlugChange() {
    if (!currentScan?.id || isSavingSlug) return;
    slugError = '';
    slugSuccess = '';
    isSavingSlug = true;
    try {
      const form = new FormData();
      form.append('scan_id', currentScan.id);
      form.append('new_slug', newSlug);
      const res = await fetch('?/changeSlug', {
        method: 'POST',
        headers: { Accept: 'application/json' },
        body: form
      });
      const parsed = await parseActionResult(res);
      if (!parsed.ok) {
        slugError = parsed.message;
        confirmingSlugChange = false;
        return;
      }
      confirmingSlugChange = false;
      const updatedSlug = String(parsed.data?.slug || normalizedSlugPreview || currentScan.slug);
      slugSuccess = `Slug atualizado para /scans/${updatedSlug} (links antigos redirecionam via 301).`;
      await goto(`/scan/${encodeURIComponent(updatedSlug)}?tab=settings`, {
        replaceState: true,
        invalidateAll: true
      });
    } catch (err: any) {
      slugError = err?.message || 'Falha ao atualizar slug.';
    } finally {
      isSavingSlug = false;
    }
  }

  function exportData(format: 'json' | 'csv') {
    exportSuccess = '';
    if (format === 'json') {
      const payload = {
        scan: {
          id: currentScan.id,
          name: currentScan.name,
          slug: currentScan.slug,
          bio: currentScan.bio || null,
          description: currentScan.description || null,
          display_preposition: currentScan.display_preposition || 'de',
          discord: currentScan.discord || null,
          fluxer: currentScan.fluxer || null,
          website: currentScan.website || null,
          created_at: currentScan.created_at
        },
        team: team.map((m: any) => ({
          username: m.username,
          display_name: m.display_name,
          role: m.role,
          created_at: m.created_at
        })),
        works: works.map((w: any) => ({
          title: w.title,
          slug: w.slug,
          status: w.project_status,
          views_total: w.views_total
        })),
        chapters: chapters.map((c: any) => ({
          work_title: c.works?.title,
          number: c.number,
          title: c.title,
          published_at: c.published_at,
          views: c.views_total
        }))
      };

      const blob = new Blob([JSON.stringify(payload, null, 2)], { type: 'application/json;charset=utf-8' });
      const url = URL.createObjectURL(blob);
      const a = document.createElement('a');
      a.href = url;
      a.download = `${currentScan.slug}-export.json`;
      document.body.appendChild(a);
      a.click();
      a.remove();
      URL.revokeObjectURL(url);
      exportSuccess = 'Arquivo JSON gerado e baixado com sucesso.';
    } else {
      const rows = [
        ['Tipo', 'Identificador', 'Nome/Título', 'Info Extra', 'Data'],
        ['SCAN', currentScan.slug, currentScan.name, currentScan.website || '', currentScan.created_at],
        ...team.map((m: any) => ['MEMBRO', m.username, m.display_name || '', m.role, m.created_at]),
        ...works.map((w: any) => ['OBRA', w.slug, w.title, w.project_status || '', '']),
        ...chapters.map((c: any) => [
          'CAPITULO',
          `${c.works?.title || ''} #${c.number ?? ''}`,
          c.title || '',
          `${c.views_total ?? 0} views`,
          c.published_at || ''
        ])
      ];

      const csvBody = '\uFEFF' + rows.map((row) => row.map(formatCsvCell).join(',')).join('\r\n');
      const blob = new Blob([csvBody], { type: 'text/csv;charset=utf-8' });
      const url = URL.createObjectURL(blob);
      const a = document.createElement('a');
      a.href = url;
      a.download = `${currentScan.slug}-export.csv`;
      document.body.appendChild(a);
      a.click();
      a.remove();
      URL.revokeObjectURL(url);
      exportSuccess = 'Relatório CSV gerado e baixado com sucesso.';
    }
  }
</script>

<div class="settings-tab">
  <!-- 1. Identidade Visual & Perfil Público -->
  {#if isOwnerOrAdmin}
    <section class="settings-section" data-section="branding">
      <div class="section-title-row">
        <Palette size={20} class="section-icon purple" />
        <div>
          <h3>Identidade Visual &amp; Branding da Scan</h3>
          <p>Personalize o logo, banner, enquadramento e informações públicas da {currentScan?.name}.</p>
        </div>
      </div>

      <form
        method="POST"
        action="?/updateScanBranding"
        onsubmit={handleSaveBrandingAndProfile}
        class="branding-form"
      >
        <input type="hidden" name="scan_id" value={currentScan?.id} />
        <input type="hidden" name="logo_id" value={logoId} />
        <input type="hidden" name="banner_id" value={bannerId} />

        <div class="branding-media-layout">
          <!-- Logo Card -->
          <div class="media-upload-card logo-upload-card" data-card="logo">
            <div class="media-card-title-row">
              <span class="media-card-title">Logo da Scan</span>
              <span class="media-type-pill">GIF / PNG / JPG / WEBP · ATÉ 5MB</span>
            </div>

            <div class="logo-card-body">
              <div class="logo-preview-box">
                {#if logoId && !logoLoadError}
                  <img
                    src="/media/{logoId}"
                    alt="Logo da {currentScan?.name}"
                    class="logo-preview-img"
                    style={pendingLogoPreviewUrl ? 'display: none;' : ''}
                    use:onMediaError={() => (logoLoadError = true)}
                  />
                {/if}
                {#if pendingLogoPreviewUrl}
                  <img src={pendingLogoPreviewUrl} alt="Prévia do novo logo" class="logo-preview-img is-pending-preview" />
                  <span class="preview-badge-pill">PRÉVIA</span>
                {:else if !logoId || logoLoadError}
                  <div class="logo-placeholder">
                    <Image size={32} />
                    <span>Sem logo</span>
                  </div>
                {/if}
              </div>

              <div class="logo-actions-col">
                <p class="media-card-hint">
                  Exibido na vitrine, perfil público e cabeçalhos oficiais. Preserva transparência e animação GIF.
                </p>

                {#if logoError}
                  <div class="inline-feedback is-error" role="alert" data-feedback="logo-error">
                    <AlertCircle size={14} />
                    <span>{logoError}</span>
                  </div>
                {/if}
                {#if logoSuccess}
                  <div class="inline-feedback is-success" role="status" data-feedback="logo-success">
                    <CheckCircle2 size={14} />
                    <span>{logoSuccess}</span>
                  </div>
                {/if}

                <div class="media-actions-row">
                  {#if pendingLogoFile}
                    <button
                      type="button"
                      class="btn-save-staged"
                      onclick={confirmSaveLogo}
                      disabled={isSavingLogo || isSavingProfile}
                      title="Confirmar e salvar novo logo"
                    >
                      <Check size={14} />
                      <span>{isSavingLogo ? 'Salvando...' : 'Salvar Logo'}</span>
                    </button>
                    <button
                      type="button"
                      class="btn-cancel-staged"
                      onclick={cancelLogoPreview}
                      disabled={isSavingLogo || isSavingProfile}
                      title="Descartar prévia"
                    >
                      <X size={14} />
                      <span>Cancelar</span>
                    </button>
                  {:else}
                    <label class="btn-secondary sm cursor-pointer" class:disabled={isSavingLogo || isRemovingLogo}>
                      <Upload size={14} />
                      <span>{logoId ? 'Alterar Logo' : 'Enviar Logo'}</span>
                      <input
                        type="file"
                        accept="image/png,image/jpeg,image/webp,image/gif"
                        class="hidden-file-input"
                        onchange={handleLogoUpload}
                        disabled={isSavingLogo || isRemovingLogo}
                        data-testid="logo-file-input"
                      />
                    </label>

                    {#if logoId}
                      <button
                        type="button"
                        class="btn-danger-xs"
                        onclick={removeLogoNow}
                        disabled={isRemovingLogo || isSavingLogo}
                        title="Remover logo atual"
                      >
                        <Trash2 size={13} />
                        <span>{isRemovingLogo ? 'Removendo...' : 'Remover'}</span>
                      </button>
                    {/if}
                  {/if}
                </div>
              </div>
            </div>
          </div>

          <!-- Banner Master Card -->
          <div class="media-upload-card banner-media-card banner-master-card" data-card="banner">
            <div class="media-card-title-row banner-card-head">
              <div class="banner-title-group">
                <span class="media-card-title">Banner Panorâmico da Scan</span>
                <span class="media-type-pill">GIF / PNG / JPG / WEBP · ATÉ 10MB</span>
              </div>

              <!-- Alternador de Visão de Pré-visualização (idêntico à exibição pública) -->
              <div class="banner-view-toggle" role="group" aria-label="Modo de exibição do banner">
                <button
                  type="button"
                  class="view-toggle-btn"
                  class:is-active={bannerViewMode === 'cover'}
                  onclick={() => {
                    bannerViewMode = 'cover';
                    if (bannerId && !pendingBannerFile) editingSavedBannerFraming = true;
                  }}
                  title="Visualizar e salvar enquadramento panorâmico widescreen"
                >
                  Enquadramento Widescreen
                </button>
                <button
                  type="button"
                  class="view-toggle-btn"
                  class:is-active={bannerViewMode === 'contain'}
                  onclick={() => {
                    bannerViewMode = 'contain';
                    if (bannerId && !pendingBannerFile) editingSavedBannerFraming = true;
                  }}
                  title="Visualizar e salvar a imagem inteira sem cortes"
                >
                  Ver Arte Completa
                </button>
              </div>
            </div>

            <p class="media-card-hint">
              Exibido no topo do perfil público e na vitrine de scans. Aceita PNG, JPG, WEBP e GIF animado até 10MB.
            </p>

            <!-- Palco de Pré-visualização com Proporção Fiel Widescreen (16:5) -->
            <div
              class="banner-preview-box large-stage"
              class:is-contain-mode={bannerFrame.isContain}
              class:is-pending-stage={Boolean(pendingBannerPreviewUrl)}
              data-testid="banner-preview-stage"
            >
              {#if pendingBannerPreviewUrl}
                <div class="banner-crop-viewport">
                  <img
                    src={pendingBannerPreviewUrl}
                    alt="Prévia do novo banner"
                    class="banner-preview-img"
                    class:img-contain={bannerFrame.isContain}
                    style={bannerFrame.style}
                  />
                  {#if !bannerFrame.isContain}
                    <div class="crop-guides-overlay">
                      <span class="aspect-pill">
                        {bannerCropMode === 'custom_crop'
                          ? `ENQUADRAMENTO ${bannerCropX}% × ${bannerCropY}% (${bannerCropZoom.toFixed(2)}x)`
                          : 'ENQUADRAMENTO PANORÂMICO'}
                      </span>
                    </div>
                  {/if}
                </div>
                <span class="preview-badge-pill">PRÉVIA EM EDIÇÃO</span>
              {:else if bannerId && !bannerLoadError}
                <div class="banner-crop-viewport">
                  <img
                    src="/media/{bannerId}"
                    alt="Banner da {currentScan?.name}"
                    class="banner-preview-img"
                    class:img-contain={bannerFrame.isContain}
                    style={bannerFrame.style}
                    use:onMediaError={() => (bannerLoadError = true)}
                  />
                  {#if editingSavedBannerFraming && !bannerFrame.isContain}
                    <div class="crop-guides-overlay">
                      <span class="aspect-pill">
                        {bannerCropMode === 'custom_crop'
                          ? `AJUSTE ${bannerCropX}% × ${bannerCropY}% (${bannerCropZoom.toFixed(2)}x)`
                          : 'ENQUADRAMENTO PANORÂMICO'}
                      </span>
                    </div>
                  {/if}
                </div>
              {:else}
                <div class="banner-placeholder">
                  <Image size={44} />
                  <span>Nenhum banner personalizado configurado</span>
                </div>
              {/if}
            </div>

            <!-- Controles de Enquadramento (para novo arquivo OU banner já salvo) -->
            {#if showBannerCropDashboard}
              <div class="banner-edit-dashboard" data-testid="banner-crop-dashboard">
                <div class="banner-mode-selector">
                  <span class="mode-select-label">Modo de Enquadramento do Banner:</span>
                  <div class="mode-pills-row">
                    <button
                      type="button"
                      class="mode-pill-btn"
                      class:is-selected={bannerCropMode === 'preserve_original'}
                      onclick={() => {
                        bannerCropMode = 'preserve_original';
                        bannerCropX = 50;
                        bannerCropY = 50;
                        bannerCropZoom = 1;
                      }}
                    >
                      <CheckCircle2 size={15} />
                      <span>Preservar Imagem Completa (Sem perda de resolução)</span>
                    </button>
                    <button
                      type="button"
                      class="mode-pill-btn"
                      class:is-selected={bannerCropMode === 'custom_crop'}
                      onclick={() => {
                        bannerViewMode = 'cover';
                        bannerCropMode = 'custom_crop';
                      }}
                    >
                      <Crop size={15} />
                      <span>Recorte &amp; Enquadramento Manual</span>
                    </button>
                  </div>
                </div>

                {#if bannerCropMode === 'custom_crop'}
                  <div class="banner-crop-controls-card">
                    <div class="crop-controls-top">
                      <span class="crop-controls-title">Ajuste Manual de Enquadramento:</span>
                      <div class="crop-presets-row">
                        <button type="button" class="preset-btn" onclick={() => { bannerViewMode = 'cover'; bannerCropY = 0; }}>Topo</button>
                        <button type="button" class="preset-btn" onclick={() => { bannerViewMode = 'cover'; bannerCropY = 50; }}>Centro</button>
                        <button type="button" class="preset-btn" onclick={() => { bannerViewMode = 'cover'; bannerCropY = 100; }}>Base</button>
                        <button
                          type="button"
                          class="preset-btn"
                          onclick={() => {
                            bannerViewMode = 'cover';
                            bannerCropX = 50;
                            bannerCropY = 50;
                            bannerCropZoom = 1;
                          }}
                        >
                          Resetar
                        </button>
                      </div>
                    </div>

                    <div class="crop-sliders-grid">
                      <div class="crop-slider-group">
                        <div class="slider-label-line">
                          <label for="crop-y-slider">Posição Vertical</label>
                          <span class="val-pill">{bannerCropY}%</span>
                        </div>
                        <input
                          id="crop-y-slider"
                          type="range"
                          min="0"
                          max="100"
                          step="1"
                          bind:value={bannerCropY}
                          class="range-slider"
                        />
                      </div>

                      <div class="crop-slider-group">
                        <div class="slider-label-line">
                          <label for="crop-x-slider">Posição Horizontal</label>
                          <span class="val-pill">{bannerCropX}%</span>
                        </div>
                        <input
                          id="crop-x-slider"
                          type="range"
                          min="0"
                          max="100"
                          step="1"
                          bind:value={bannerCropX}
                          class="range-slider"
                        />
                      </div>

                      <div class="crop-slider-group">
                        <div class="slider-label-line">
                          <label for="crop-zoom-slider">Zoom</label>
                          <span class="val-pill">{bannerCropZoom.toFixed(2)}x</span>
                        </div>
                        <input
                          id="crop-zoom-slider"
                          type="range"
                          min="1"
                          max="2.5"
                          step="0.05"
                          bind:value={bannerCropZoom}
                          class="range-slider"
                        />
                      </div>
                    </div>
                  </div>
                {:else}
                  <div class="preserve-original-note">
                    <span>
                      ✓ O arquivo original será preservado integralmente (incluindo GIF animado) no modo
                      <strong>{bannerViewMode === 'contain' ? 'Ver Arte Completa' : 'Enquadramento Widescreen centralizado'}</strong>.
                    </span>
                  </div>
                {/if}
              </div>
            {/if}

            {#if bannerError}
              <div class="inline-feedback is-error" role="alert" data-feedback="banner-error">
                <AlertCircle size={14} />
                <span>{bannerError}</span>
              </div>
            {/if}
            {#if bannerSuccess}
              <div class="inline-feedback is-success" role="status" data-feedback="banner-success">
                <CheckCircle2 size={14} />
                <span>{bannerSuccess}</span>
              </div>
            {/if}

            <div class="media-actions-row">
              {#if pendingBannerFile || editingSavedBannerFraming}
                <button
                  type="button"
                  class="btn-save-staged"
                  onclick={confirmSaveBanner}
                  disabled={isSavingBanner || isSavingProfile}
                  title="Confirmar e salvar banner e enquadramento"
                >
                  <Check size={14} />
                  <span>
                    {isSavingBanner
                      ? 'Salvando...'
                      : pendingBannerFile
                        ? 'Salvar Banner'
                        : 'Salvar Enquadramento'}
                  </span>
                </button>
                <button
                  type="button"
                  class="btn-cancel-staged"
                  onclick={cancelBannerPreview}
                  disabled={isSavingBanner || isSavingProfile}
                  title="Descartar prévia"
                >
                  <X size={14} />
                  <span>Cancelar</span>
                </button>
              {:else}
                <label class="btn-secondary sm cursor-pointer" class:disabled={isSavingBanner || isRemovingBanner}>
                  <Upload size={14} />
                  <span>{bannerId ? 'Alterar Banner (GIF/PNG/JPG)' : 'Enviar Banner (GIF/PNG/JPG)'}</span>
                  <input
                    type="file"
                    accept="image/png,image/jpeg,image/webp,image/gif"
                    class="hidden-file-input"
                    onchange={handleBannerUpload}
                    disabled={isSavingBanner || isRemovingBanner}
                    data-testid="banner-file-input"
                  />
                </label>

                {#if bannerId}
                  <button
                    type="button"
                    class="btn-secondary sm"
                    onclick={openSavedBannerFraming}
                    disabled={isSavingBanner || isRemovingBanner}
                    title="Reajustar enquadramento e zoom do banner salvo"
                  >
                    <SlidersHorizontal size={13} />
                    <span>Ajustar Enquadramento</span>
                  </button>

                  <button
                    type="button"
                    class="btn-danger-xs"
                    onclick={removeBannerNow}
                    disabled={isRemovingBanner || isSavingBanner}
                    title="Remover banner atual"
                  >
                    <Trash2 size={13} />
                    <span>{isRemovingBanner ? 'Removendo...' : 'Remover'}</span>
                  </button>
                {/if}
              {/if}
            </div>
          </div>
        </div>

        <!-- Metadata fields -->
        <div class="form-grid-2">
          <div class="form-group">
            <label for="sc-name" class="form-label">Nome da Scan</label>
            <input
              id="sc-name"
              type="text"
              name="name"
              bind:value={scanName}
              class="form-input"
              minlength={2}
              maxlength={100}
              required
            />
          </div>

          <div class="form-group">
            <label for="sc-prep" class="form-label">Preposição de Exibição</label>
            <select id="sc-prep" name="display_preposition" bind:value={scanDisplayPrep} class="form-select">
              <option value="de">de — "... de {scanName || 'Nox'}"</option>
              <option value="da">da — "... da {scanName || 'Nox'}"</option>
              <option value="do">do — "... do {scanName || 'Nox'}"</option>
            </select>
            <span class="prep-live-hint" data-testid="preposition-preview">
              Prévia nos perfis: <strong>Tradutor {scanDisplayPrep} {scanName || currentScan?.name || 'Nox'}</strong>
            </span>
          </div>
        </div>

        <div class="form-group">
          <label for="sc-bio" class="form-label">Bio Curta (Slogan / Destaque)</label>
          <input
            id="sc-bio"
            type="text"
            name="bio"
            bind:value={scanBio}
            placeholder="Ex: Traduzindo com amor e velocidade os melhores webtoons."
            class="form-input"
            maxlength={500}
          />
        </div>

        <div class="form-group">
          <label for="sc-desc" class="form-label">Descrição Institucional</label>
          <textarea
            id="sc-desc"
            name="description"
            rows={4}
            bind:value={scanDescription}
            placeholder="Conte a história da sua scan, gêneros favoritos e projetos..."
            class="form-textarea"
            maxlength={2000}
          ></textarea>
        </div>

        <div class="form-grid-3">
          <div class="form-group">
            <label for="sc-web" class="form-label">Website Oficial</label>
            <input id="sc-web" type="url" name="website" bind:value={scanWebsite} placeholder="https://..." class="form-input" maxlength={255} />
          </div>

          <div class="form-group">
            <label for="sc-disc" class="form-label">Link do Discord</label>
            <input id="sc-disc" type="url" name="discord" bind:value={scanDiscord} placeholder="https://discord.gg/..." class="form-input" maxlength={255} />
          </div>

          <div class="form-group">
            <label for="sc-flux" class="form-label">Canal Fluxer / Outro</label>
            <input id="sc-flux" type="text" name="fluxer" bind:value={scanFluxer} placeholder="@canal ou https://..." class="form-input" maxlength={255} />
          </div>
        </div>

        {#if brandingError}
          <div class="inline-feedback is-error" role="alert" data-feedback="branding-error">
            <AlertCircle size={15} />
            <span>{brandingError}</span>
          </div>
        {/if}
        {#if brandingSuccess}
          <div class="inline-feedback is-success" role="status" data-feedback="branding-success">
            <CheckCircle2 size={15} />
            <span>{brandingSuccess}</span>
          </div>
        {/if}

        <div class="form-btn-row">
          <button
            type="submit"
            class="btn-primary"
            disabled={isSavingProfile || isSavingLogo || isSavingBanner}
          >
            {isSavingProfile ? 'Salvando...' : 'Salvar Identidade Visual & Perfil'}
          </button>
        </div>
      </form>
    </section>
  {/if}

  <!-- 2. Modos de Manutenção & Operação -->
  {#if isOwnerOrAdmin}
    <section class="settings-section" data-section="maintenance">
      <div class="section-title-row">
        <ShieldAlert size={20} class="section-icon warning" />
        <div>
          <h3>Modos de Manutenção &amp; Operação</h3>
          <p>Pause fluxos ou ative modo de emergência quando a scan precisar de um hiato ou contenção.</p>
        </div>
      </div>

      <form
        method="POST"
        action="?/setMaintenance"
        use:enhance={() => {
          maintenanceError = '';
          maintenanceSuccess = '';
          isSavingMaintenance = true;
          return async ({ result, update }) => {
            isSavingMaintenance = false;
            if (result.type === 'success' && (result.data as any)?.success) {
              await update({ reset: false });
              await invalidateAll();
              maintenanceSuccess = 'Modos de manutenção atualizados e aplicados no backend!';
            } else if (result.type === 'failure') {
              maintenanceError = String((result.data as any)?.message || 'Falha ao atualizar modos de manutenção.');
            } else if (result.type === 'error') {
              maintenanceError = result.error?.message || 'Erro interno ao atualizar manutenção.';
            } else {
              maintenanceError = 'Resposta inesperada ao salvar manutenção.';
            }
          };
        }}
        class="maintenance-form"
      >
        <input type="hidden" name="scan_id" value={currentScan?.id} />

        <div class="toggle-card">
          <div class="toggle-info">
            <span class="toggle-title">Pausar Uploads de Capítulos</span>
            <span class="toggle-desc">Bloqueia criação, envio de entregas na pipeline e publicação oficial até ser reativado.</span>
          </div>
          <label class="switch">
            <input type="checkbox" name="pause_uploads" bind:checked={pauseUploads} />
            <span class="slider"></span>
          </label>
        </div>

        <div class="toggle-card">
          <div class="toggle-info">
            <span class="toggle-title">Pausar Recrutamento &amp; Candidaturas</span>
            <span class="toggle-desc">Oculta formulários de candidatura e bloqueia inscrições na página pública e backend.</span>
          </div>
          <label class="switch">
            <input type="checkbox" name="pause_recruitment" bind:checked={pauseRecruitment} />
            <span class="slider"></span>
          </label>
        </div>

        <div class="toggle-card emergency">
          <div class="toggle-info">
            <span class="toggle-title emergency-txt">
              <Flame size={16} /> Modo de Emergência
            </span>
            <span class="toggle-desc">Congela todas as operações da scan imediatamente (uploads, convites e candidaturas).</span>
            {#if emergencyMode}
              <div class="emergency-reason-box">
                <label for="em-reason">Motivo do Modo de Emergência (exibido internamente e nos bloqueios):</label>
                <input
                  id="em-reason"
                  type="text"
                  name="emergency_reason"
                  bind:value={emergencyReason}
                  placeholder="Ex: Vazamento de raws / Hiato de emergência"
                  maxlength={500}
                  class="reason-input"
                />
              </div>
            {/if}
          </div>
          <label class="switch danger">
            <input type="checkbox" name="emergency_mode" bind:checked={emergencyMode} />
            <span class="slider danger"></span>
          </label>
        </div>

        {#if maintenanceError}
          <div class="inline-feedback is-error" role="alert" data-feedback="maintenance-error">
            <AlertCircle size={15} />
            <span>{maintenanceError}</span>
          </div>
        {/if}
        {#if maintenanceSuccess}
          <div class="inline-feedback is-success" role="status" data-feedback="maintenance-success">
            <CheckCircle2 size={15} />
            <span>{maintenanceSuccess}</span>
          </div>
        {/if}

        <div class="form-btn-row">
          <button type="submit" class="btn-primary" disabled={isSavingMaintenance}>
            {isSavingMaintenance ? 'Salvando...' : 'Salvar Modos de Manutenção'}
          </button>
        </div>
      </form>
    </section>
  {/if}

  <!-- 3. Slug History & URL Configuration (Owner only) -->
  {#if isOwner}
    <section class="settings-section" data-section="slug">
      <div class="section-title-row">
        <Globe size={20} class="section-icon purple" />
        <div>
          <h3>Identificador &amp; URL da Scan (Slug)</h3>
          <p>Ao alterar o slug, a URL anterior continua funcionando automaticamente com redirecionamento 301.</p>
        </div>
      </div>

      <div class="slug-form">
        <div class="slug-input-wrapper">
          <span class="slug-prefix">projectnox.org/scans/</span>
          <input
            id="sc-slug-input"
            type="text"
            name="new_slug"
            bind:value={newSlug}
            oninput={() => {
              confirmingSlugChange = false;
              slugError = '';
            }}
            required
            pattern="^[a-z0-9]+(?:-[a-z0-9]+)*$"
            class="slug-input"
            aria-label="Novo slug da Scan"
          />
        </div>

        {#if confirmingSlugChange}
          <div class="inline-confirm-row">
            <button
              type="button"
              class="btn-save-staged"
              onclick={submitSlugChange}
              disabled={isSavingSlug}
            >
              <Check size={14} />
              <span>{isSavingSlug ? 'Atualizando...' : `Confirmar /scans/${normalizedSlugPreview}`}</span>
            </button>
            <button
              type="button"
              class="btn-cancel-staged"
              onclick={() => (confirmingSlugChange = false)}
              disabled={isSavingSlug}
            >
              <X size={14} />
              <span>Cancelar</span>
            </button>
          </div>
        {:else}
          <button
            type="button"
            class="btn-secondary"
            disabled={!normalizedSlugPreview || normalizedSlugPreview === currentScan?.slug || isSavingSlug}
            onclick={() => {
              slugError = '';
              slugSuccess = '';
              confirmingSlugChange = true;
            }}
          >
            Atualizar Slug
          </button>
        {/if}
      </div>

      {#if slugError}
        <div class="inline-feedback is-error" role="alert" data-feedback="slug-error">
          <AlertCircle size={15} />
          <span>{slugError}</span>
        </div>
      {/if}
      {#if slugSuccess}
        <div class="inline-feedback is-success" role="status" data-feedback="slug-success">
          <CheckCircle2 size={15} />
          <span>{slugSuccess}</span>
        </div>
      {/if}
    </section>
  {/if}

  <!-- 4. Integrations / Webhooks (Owner, Admin, Manager) -->
  {#if isOwnerOrAdmin}
    <section class="settings-section" data-section="webhooks">
      <div class="section-title-row">
        <Webhook size={20} class="section-icon blue" />
        <div>
          <h3>Webhooks &amp; Notificações Externas</h3>
          <p>Envie alertas automáticos para seus canais no Discord ou Fluxer sobre novos capítulos e membros.</p>
        </div>
      </div>

      {#if webhookError}
        <div class="inline-feedback is-error" role="alert" data-feedback="webhook-error">
          <AlertCircle size={15} />
          <span>{webhookError}</span>
        </div>
      {/if}
      {#if webhookSuccess}
        <div class="inline-feedback is-success" role="status" data-feedback="webhook-success">
          <CheckCircle2 size={15} />
          <span>{webhookSuccess}</span>
        </div>
      {/if}

      {#if integrations.length === 0}
        <div class="empty-webhooks">
          <p>Nenhum webhook cadastrado.</p>
          <button
            type="button"
            class="btn-secondary sm"
            onclick={() => {
              webhookModalError = '';
              showWebhookModal = true;
            }}
          >
            <Plus size={14} /> Adicionar Webhook
          </button>
        </div>
      {:else}
        <div class="webhooks-list">
          {#each integrations as webhook (webhook.id)}
            <div class="webhook-item">
              <div class="wh-meta">
                <span class="wh-platform {webhook.platform.toLowerCase()}">{webhook.platform}</span>
                <span class="wh-name">{webhook.name}</span>
                <span class="wh-url">{webhook.webhook_url.slice(0, 40)}{webhook.webhook_url.length > 40 ? '...' : ''}</span>
              </div>
              <form
                method="POST"
                action="?/deleteIntegration"
                use:enhance={() => {
                  webhookError = '';
                  webhookSuccess = '';
                  isDeletingWebhookId = webhook.id;
                  return async ({ result, update }) => {
                    isDeletingWebhookId = null;
                    if (result.type === 'success' && (result.data as any)?.success) {
                      await update({ reset: false });
                      await invalidateAll();
                      webhookSuccess = 'Webhook removido com sucesso.';
                    } else if (result.type === 'failure') {
                      webhookError = String((result.data as any)?.message || 'Falha ao remover webhook.');
                    } else {
                      webhookError = 'Erro ao remover webhook.';
                    }
                  };
                }}
              >
                <input type="hidden" name="integration_id" value={webhook.id} />
                <button
                  type="submit"
                  class="btn-icon danger"
                  title="Remover Webhook"
                  disabled={isDeletingWebhookId === webhook.id}
                >
                  <Trash2 size={14} />
                </button>
              </form>
            </div>
          {/each}
          <button
            type="button"
            class="btn-secondary sm mt"
            onclick={() => {
              webhookModalError = '';
              showWebhookModal = true;
            }}
          >
            <Plus size={14} /> Adicionar Novo Webhook
          </button>
        </div>
      {/if}
    </section>
  {/if}

  <!-- 5. Data Export -->
  <section class="settings-section" data-section="export">
    <div class="section-title-row">
      <Download size={20} class="section-icon green" />
      <div>
        <h3>Exportação de Dados</h3>
        <p>Baixe um relatório completo de todas as obras, capítulos publicados e equipe da scan.</p>
      </div>
    </div>

    <div class="export-actions">
      <button type="button" class="btn-secondary" onclick={() => exportData('json')}>
        <Download size={16} /> Exportar JSON Completo
      </button>
      <button type="button" class="btn-secondary" onclick={() => exportData('csv')}>
        <Download size={16} /> Exportar Relatório CSV
      </button>
    </div>

    {#if exportSuccess}
      <div class="inline-feedback is-success" role="status" data-feedback="export-success">
        <CheckCircle2 size={15} />
        <span>{exportSuccess}</span>
      </div>
    {/if}
  </section>

  <!-- 6. Danger Zone -->
  <section class="settings-section danger-zone" data-section="danger">
    <div class="section-title-row">
      <AlertTriangle size={20} class="section-icon danger" />
      <div>
        <h3 class="danger-txt">Zona de Risco</h3>
        <p>Ações de desligamento de equipe e encerramento de vínculo.</p>
      </div>
    </div>

    <div class="danger-content">
      {#if userRole === 'OWNER'}
        <div class="warning-callout">
          <AlertTriangle size={18} class="callout-icon" />
          <p>
            Você é <strong>Dono (OWNER)</strong> da {currentScan?.name}. Por segurança, você deve transferir a titularidade da scan para outro membro na aba Equipe antes de poder sair.
          </p>
        </div>
      {:else}
        <div class="leave-row">
          <div>
            <span class="leave-title">Sair da Equipe da Scan</span>
            <p class="leave-desc">Você perderá o acesso a este painel administrativo interno.</p>
          </div>

          {#if confirmingLeaveScan}
            <form
              method="POST"
              action="?/leaveScan"
              class="inline-confirm-row"
              use:enhance={() => {
                leaveError = '';
                isLeavingScan = true;
                return async ({ result }) => {
                  isLeavingScan = false;
                  if (result.type === 'redirect') {
                    await goto(result.location, { invalidateAll: true });
                  } else if (result.type === 'failure') {
                    leaveError = String((result.data as any)?.message || 'Não foi possível sair desta Scan.');
                    confirmingLeaveScan = false;
                  } else {
                    leaveError = 'Erro ao processar desligamento da Scan.';
                    confirmingLeaveScan = false;
                  }
                };
              }}
            >
              <input type="hidden" name="scan_id" value={currentScan?.id} />
              <button type="submit" class="btn-danger" disabled={isLeavingScan}>
                <LogOut size={16} />
                <span>{isLeavingScan ? 'Saindo...' : 'Confirmar Saída'}</span>
              </button>
              <button
                type="button"
                class="btn-cancel-staged"
                onclick={() => (confirmingLeaveScan = false)}
                disabled={isLeavingScan}
              >
                <X size={14} />
                <span>Cancelar</span>
              </button>
            </form>
          {:else}
            <button
              type="button"
              class="btn-danger"
              onclick={() => {
                leaveError = '';
                confirmingLeaveScan = true;
              }}
            >
              <LogOut size={16} /> Sair da Scan
            </button>
          {/if}
        </div>
      {/if}

      {#if leaveError}
        <div class="inline-feedback is-error" role="alert" data-feedback="leave-error">
          <AlertCircle size={15} />
          <span>{leaveError}</span>
        </div>
      {/if}
    </div>
  </section>

  <!-- Webhook Modal -->
  {#if showWebhookModal}
    <div class="modal-backdrop" onclick={() => (showWebhookModal = false)} role="presentation">
      <div class="modal-card" onclick={(e) => e.stopPropagation()} role="dialog" aria-modal="true" tabindex="-1">
        <div class="modal-header">
          <h3>Adicionar Webhook de Notificações</h3>
          <button type="button" class="btn-close" onclick={() => (showWebhookModal = false)} aria-label="Fechar modal">&times;</button>
        </div>

        <form
          method="POST"
          action="?/saveIntegration"
          use:enhance={() => {
            webhookModalError = '';
            webhookError = '';
            webhookSuccess = '';
            isSavingWebhook = true;
            return async ({ result, update }) => {
              isSavingWebhook = false;
              if (result.type === 'success' && (result.data as any)?.success) {
                await update({ reset: true });
                await invalidateAll();
                webhookName = '';
                webhookUrl = '';
                showWebhookModal = false;
                webhookSuccess = 'Webhook adicionado com sucesso!';
              } else if (result.type === 'failure') {
                webhookModalError = String((result.data as any)?.message || 'Dados do webhook inválidos.');
              } else {
                webhookModalError = 'Erro ao salvar webhook.';
              }
            };
          }}
          class="modal-form"
        >
          <input type="hidden" name="scan_id" value={currentScan?.id} />

          <div class="form-group">
            <label for="wh-plat">Plataforma *</label>
            <select id="wh-plat" name="platform" bind:value={webhookPlatform} class="input">
              <option value="DISCORD">Discord Webhook</option>
              <option value="FLUXER">Fluxer Webhook</option>
            </select>
          </div>

          <div class="form-group">
            <label for="wh-name">Nome Identificador *</label>
            <input
              id="wh-name"
              type="text"
              name="name"
              bind:value={webhookName}
              placeholder="Ex: Canal #novidades-lançamentos"
              required
              minlength={2}
              maxlength={100}
              class="input"
            />
          </div>

          <div class="form-group">
            <label for="wh-url">URL do Webhook *</label>
            <input
              id="wh-url"
              type="url"
              name="webhook_url"
              bind:value={webhookUrl}
              placeholder={webhookPlatform === 'DISCORD' ? 'https://discord.com/api/webhooks/...' : 'https://...'}
              required
              class="input"
            />
          </div>

          {#if webhookModalError}
            <div class="inline-feedback is-error" role="alert" data-feedback="webhook-modal-error">
              <AlertCircle size={15} />
              <span>{webhookModalError}</span>
            </div>
          {/if}

          <div class="modal-actions">
            <button type="button" class="btn-secondary" onclick={() => (showWebhookModal = false)}>Cancelar</button>
            <button type="submit" class="btn-primary" disabled={isSavingWebhook}>
              {isSavingWebhook ? 'Salvando...' : 'Salvar Webhook'}
            </button>
          </div>
        </form>
      </div>
    </div>
  {/if}
</div>

<style>
  .settings-tab {
    display: flex;
    flex-direction: column;
    gap: 1.5rem;
    min-width: 0;
    width: 100%;
  }

  .settings-section {
    background: #10121b;
    border: 1px solid rgba(255, 255, 255, 0.08);
    border-radius: 14px;
    padding: 1.35rem;
    display: flex;
    flex-direction: column;
    gap: 1.15rem;
    min-width: 0;
  }

  .settings-section.danger-zone {
    border-color: rgba(239, 68, 68, 0.25);
    background: rgba(38, 14, 18, 0.55);
  }

  .section-title-row {
    display: flex;
    align-items: flex-start;
    gap: 0.75rem;
    min-width: 0;
  }

  :global(.section-icon) {
    flex-shrink: 0;
    margin-top: 0.2rem;
  }

  :global(.section-icon.warning) { color: #f59e0b; }
  :global(.section-icon.purple) { color: #a855f7; }
  :global(.section-icon.blue) { color: #38bdf8; }
  :global(.section-icon.green) { color: #10b981; }
  :global(.section-icon.danger) { color: #ef4444; }

  .section-title-row h3 {
    font-size: 1.05rem;
    font-weight: 600;
    color: #f1f5f9;
    margin: 0;
  }

  .section-title-row p {
    font-size: 0.8125rem;
    color: #94a3b8;
    margin: 0.2rem 0 0;
  }

  .inline-feedback {
    display: flex;
    align-items: center;
    gap: 0.5rem;
    padding: 0.6rem 0.85rem;
    border-radius: 0.5rem;
    font-size: 0.8125rem;
    font-weight: 500;
    line-height: 1.35;
  }

  .inline-feedback.is-error {
    background: rgba(239, 68, 68, 0.12);
    border: 1px solid rgba(239, 68, 68, 0.35);
    color: #fca5a5;
  }

  .inline-feedback.is-success {
    background: rgba(16, 185, 129, 0.12);
    border: 1px solid rgba(16, 185, 129, 0.35);
    color: #6ee7b7;
  }

  .maintenance-form {
    display: flex;
    flex-direction: column;
    gap: 1rem;
  }

  .toggle-card {
    display: flex;
    align-items: center;
    justify-content: space-between;
    background: rgba(0, 0, 0, 0.25);
    padding: 1rem 1.25rem;
    border-radius: 0.75rem;
    border: 1px solid rgba(255, 255, 255, 0.06);
    gap: 1rem;
    min-width: 0;
  }

  .toggle-card.emergency {
    background: rgba(239, 68, 68, 0.06);
    border-color: rgba(239, 68, 68, 0.2);
  }

  .toggle-info {
    display: flex;
    flex-direction: column;
    gap: 0.2rem;
    flex: 1;
    min-width: 0;
  }

  .toggle-title {
    font-size: 0.9375rem;
    font-weight: 600;
    color: #f1f5f9;
  }

  .emergency-txt {
    color: #f87171;
    display: flex;
    align-items: center;
    gap: 0.35rem;
  }

  .toggle-desc {
    font-size: 0.8125rem;
    color: #94a3b8;
  }

  .emergency-reason-box {
    margin-top: 0.75rem;
    display: flex;
    flex-direction: column;
    gap: 0.35rem;
  }

  .emergency-reason-box label {
    font-size: 0.75rem;
    color: #fca5a5;
    font-weight: 500;
  }

  .reason-input {
    width: 100%;
    box-sizing: border-box;
    background: rgba(0, 0, 0, 0.4);
    border: 1px solid rgba(239, 68, 68, 0.3);
    border-radius: 0.375rem;
    padding: 0.5rem 0.75rem;
    color: #fef2f2;
    font-size: 0.8125rem;
  }

  .switch {
    position: relative;
    display: inline-block;
    width: 44px;
    height: 24px;
    flex-shrink: 0;
  }

  .switch input {
    opacity: 0;
    width: 0;
    height: 0;
  }

  .slider {
    position: absolute;
    cursor: pointer;
    inset: 0;
    background-color: rgba(255, 255, 255, 0.15);
    transition: 0.2s;
    border-radius: 24px;
  }

  .slider:before {
    position: absolute;
    content: "";
    height: 18px;
    width: 18px;
    left: 3px;
    bottom: 3px;
    background-color: white;
    transition: 0.2s;
    border-radius: 50%;
  }

  input:checked + .slider {
    background-color: #6366f1;
  }

  input:checked + .slider.danger {
    background-color: #ef4444;
  }

  input:checked + .slider:before {
    transform: translateX(20px);
  }

  .form-btn-row {
    display: flex;
    justify-content: flex-end;
    margin-top: 0.25rem;
  }

  .inline-confirm-row {
    display: flex;
    align-items: center;
    gap: 0.5rem;
    flex-wrap: wrap;
  }

  .slug-form {
    display: flex;
    align-items: center;
    gap: 0.85rem;
    flex-wrap: wrap;
  }

  .slug-input-wrapper {
    display: flex;
    align-items: center;
    background: rgba(0, 0, 0, 0.35);
    border: 1px solid rgba(255, 255, 255, 0.12);
    border-radius: 0.5rem;
    padding: 0 0.75rem;
    flex: 1;
    min-width: 0;
    max-width: 100%;
    overflow: hidden;
  }

  .slug-prefix {
    font-size: 0.8125rem;
    color: var(--scan-text-muted, #94a3b8);
    user-select: none;
    white-space: nowrap;
    flex-shrink: 0;
  }

  .slug-input {
    flex: 1;
    min-width: 0;
    width: 100%;
    background: transparent;
    border: none;
    color: #38bdf8;
    font-family: monospace;
    font-size: 0.875rem;
    padding: 0.6rem 0.25rem;
    outline: none;
  }

  .empty-webhooks {
    background: rgba(0, 0, 0, 0.2);
    padding: 1.15rem 1.25rem;
    border-radius: 0.5rem;
    display: flex;
    align-items: center;
    justify-content: space-between;
    gap: 0.75rem;
    flex-wrap: wrap;
    font-size: 0.875rem;
    color: #94a3b8;
  }

  .webhooks-list {
    display: flex;
    flex-direction: column;
    gap: 0.5rem;
  }

  .webhook-item {
    display: flex;
    align-items: center;
    justify-content: space-between;
    gap: 0.75rem;
    background: rgba(0, 0, 0, 0.25);
    padding: 0.75rem 1rem;
    border-radius: 0.5rem;
    border: 1px solid rgba(255, 255, 255, 0.06);
    min-width: 0;
  }

  .wh-meta {
    display: flex;
    align-items: center;
    flex-wrap: wrap;
    gap: 0.6rem;
    min-width: 0;
    flex: 1;
  }

  .wh-platform {
    font-size: 0.7rem;
    font-weight: 700;
    padding: 0.15rem 0.4rem;
    border-radius: 0.25rem;
    flex-shrink: 0;
  }

  .wh-platform.discord {
    background: rgba(88, 101, 242, 0.2);
    color: #818cf8;
  }

  .wh-platform.fluxer {
    background: rgba(236, 72, 153, 0.2);
    color: #f472b6;
  }

  .wh-name {
    font-size: 0.875rem;
    font-weight: 500;
    color: #f1f5f9;
  }

  .wh-url {
    font-size: 0.75rem;
    color: var(--scan-text-muted, #94a3b8);
    font-family: monospace;
    overflow: hidden;
    text-overflow: ellipsis;
    white-space: nowrap;
    max-width: 100%;
  }

  .export-actions {
    display: flex;
    gap: 0.85rem;
    flex-wrap: wrap;
  }

  .danger-txt {
    color: #f87171 !important;
  }

  .danger-content {
    display: flex;
    flex-direction: column;
    gap: 0.75rem;
  }

  .warning-callout {
    display: flex;
    align-items: flex-start;
    gap: 0.75rem;
    background: rgba(245, 158, 11, 0.1);
    border: 1px solid rgba(245, 158, 11, 0.25);
    padding: 1rem;
    border-radius: 0.5rem;
    color: #fcd34d;
    font-size: 0.875rem;
    line-height: 1.4;
  }

  :global(.callout-icon) {
    flex-shrink: 0;
    margin-top: 0.15rem;
  }

  .leave-row {
    display: flex;
    align-items: center;
    justify-content: space-between;
    gap: 1rem;
    flex-wrap: wrap;
  }

  .leave-title {
    font-size: 0.9375rem;
    font-weight: 600;
    color: #f1f5f9;
  }

  .leave-desc {
    font-size: 0.8125rem;
    color: #94a3b8;
    margin: 0.2rem 0 0;
  }

  .btn-primary {
    background: #6366f1;
    color: #fff;
    border: none;
    border-radius: 0.5rem;
    padding: 0.6rem 1.15rem;
    font-size: 0.875rem;
    font-weight: 600;
    cursor: pointer;
    transition: background 0.15s, opacity 0.15s;
  }

  .btn-primary:hover:not(:disabled) {
    background: #4f46e5;
  }

  .btn-primary:disabled,
  .btn-secondary:disabled,
  .btn-danger:disabled,
  .btn-save-staged:disabled,
  .btn-cancel-staged:disabled,
  .btn-danger-xs:disabled {
    opacity: 0.55;
    cursor: not-allowed;
  }

  .btn-secondary {
    display: inline-flex;
    align-items: center;
    gap: 0.5rem;
    background: rgba(255, 255, 255, 0.08);
    color: #e2e8f0;
    border: 1px solid rgba(255, 255, 255, 0.12);
    border-radius: 0.5rem;
    padding: 0.55rem 1rem;
    font-size: 0.875rem;
    font-weight: 500;
    cursor: pointer;
  }

  .btn-secondary.sm {
    padding: 0.4rem 0.78rem;
    font-size: 0.8125rem;
  }

  .btn-secondary.mt {
    align-self: flex-start;
    margin-top: 0.5rem;
  }

  .btn-danger {
    display: inline-flex;
    align-items: center;
    gap: 0.5rem;
    background: rgba(239, 68, 68, 0.15);
    color: #f87171;
    border: 1px solid rgba(239, 68, 68, 0.3);
    border-radius: 0.5rem;
    padding: 0.55rem 1.05rem;
    font-size: 0.875rem;
    font-weight: 600;
    cursor: pointer;
  }

  .btn-icon {
    background: transparent;
    border: 1px solid rgba(255, 255, 255, 0.1);
    color: #94a3b8;
    border-radius: 0.375rem;
    padding: 0.4rem;
    cursor: pointer;
    flex-shrink: 0;
  }

  .btn-icon.danger:hover {
    color: #ef4444;
    border-color: rgba(239, 68, 68, 0.3);
    background: rgba(239, 68, 68, 0.1);
  }

  .modal-backdrop {
    position: fixed;
    inset: 0;
    background: rgba(0, 0, 0, 0.75);
    backdrop-filter: blur(4px);
    display: flex;
    align-items: center;
    justify-content: center;
    z-index: 999;
    padding: 1rem;
  }

  .modal-card {
    background: #0f172a;
    border: 1px solid rgba(255, 255, 255, 0.15);
    border-radius: 1rem;
    width: 100%;
    max-width: 500px;
    overflow: hidden;
  }

  .modal-header {
    display: flex;
    align-items: center;
    justify-content: space-between;
    padding: 1.15rem 1.35rem;
    border-bottom: 1px solid rgba(255, 255, 255, 0.08);
  }

  .modal-header h3 {
    font-size: 1.05rem;
    color: #f8fafc;
    margin: 0;
  }

  .btn-close {
    background: transparent;
    border: none;
    color: #94a3b8;
    font-size: 1.35rem;
    cursor: pointer;
    line-height: 1;
  }

  .modal-form {
    padding: 1.35rem;
    display: flex;
    flex-direction: column;
    gap: 1rem;
  }

  .form-group {
    display: flex;
    flex-direction: column;
    gap: 0.35rem;
    min-width: 0;
  }

  .form-group label,
  .form-label {
    font-size: 0.8125rem;
    font-weight: 500;
    color: #cbd5e1;
  }

  .prep-live-hint {
    font-size: 0.75rem;
    color: #94a3b8;
    margin-top: 0.15rem;
  }

  .prep-live-hint strong {
    color: #c4b5fd;
  }

  .input {
    width: 100%;
    padding: 0.6rem 0.75rem;
    background: rgba(0, 0, 0, 0.35);
    border: 1px solid rgba(255, 255, 255, 0.12);
    border-radius: 0.5rem;
    color: #f1f5f9;
    font-size: 0.875rem;
    outline: none;
    box-sizing: border-box;
  }

  .modal-actions {
    display: flex;
    justify-content: flex-end;
    gap: 0.75rem;
    margin-top: 0.35rem;
    flex-wrap: wrap;
  }

  .branding-form {
    display: flex;
    flex-direction: column;
    gap: 1.25rem;
    min-width: 0;
  }

  .branding-media-layout {
    display: flex;
    flex-direction: column;
    gap: 1.35rem;
    width: 100%;
    min-width: 0;
  }

  .media-upload-card {
    background: rgba(15, 23, 42, 0.45);
    border: 1px solid rgba(255, 255, 255, 0.08);
    border-radius: 1rem;
    padding: 1.25rem;
    display: flex;
    flex-direction: column;
    gap: 0.75rem;
    min-width: 0;
    box-sizing: border-box;
  }

  .logo-upload-card {
    max-width: 660px;
    width: 100%;
  }

  .logo-card-body {
    display: flex;
    align-items: center;
    gap: 1.35rem;
    min-width: 0;
  }

  .logo-actions-col {
    display: flex;
    flex-direction: column;
    gap: 0.55rem;
    flex: 1;
    min-width: 0;
  }

  .banner-master-card {
    width: 100%;
    background: rgba(15, 23, 42, 0.6);
    border: 1px solid rgba(168, 85, 247, 0.25);
    border-radius: 1.15rem;
    box-shadow: 0 12px 35px rgba(0, 0, 0, 0.4);
  }

  .banner-card-head {
    display: flex;
    align-items: center;
    justify-content: space-between;
    flex-wrap: wrap;
    gap: 0.75rem;
  }

  .banner-title-group {
    display: flex;
    align-items: center;
    gap: 0.65rem;
    flex-wrap: wrap;
  }

  .banner-view-toggle {
    display: inline-flex;
    align-items: center;
    flex-wrap: wrap;
    background: rgba(0, 0, 0, 0.5);
    border: 1px solid rgba(255, 255, 255, 0.1);
    border-radius: 10px;
    padding: 0.2rem;
    gap: 0.25rem;
    max-width: 100%;
  }

  .view-toggle-btn {
    background: transparent;
    border: none;
    color: #94a3b8;
    font-size: 0.76rem;
    font-weight: 700;
    padding: 0.35rem 0.7rem;
    border-radius: 8px;
    cursor: pointer;
    transition: all 0.2s ease;
  }

  .view-toggle-btn:hover {
    color: #ffffff;
  }

  .view-toggle-btn.is-active {
    background: rgba(168, 85, 247, 0.3);
    color: #f3e8ff;
    box-shadow: 0 2px 8px rgba(0, 0, 0, 0.35);
  }

  .media-card-title {
    font-size: 0.95rem;
    font-weight: 700;
    color: #f1f5f9;
  }

  .media-card-hint {
    font-size: 0.78rem;
    color: #94a3b8;
    margin: 0;
  }

  .logo-preview-box {
    width: 96px;
    height: 96px;
    border-radius: 1rem;
    background: rgba(0, 0, 0, 0.5);
    border: 1px dashed rgba(255, 255, 255, 0.15);
    display: flex;
    align-items: center;
    justify-content: center;
    overflow: hidden;
    flex-shrink: 0;
    position: relative;
  }

  .logo-preview-img {
    width: 100%;
    height: 100%;
    object-fit: cover;
  }

  .logo-placeholder,
  .banner-placeholder {
    display: flex;
    flex-direction: column;
    align-items: center;
    gap: 0.4rem;
    color: var(--scan-text-muted, #94a3b8);
    font-size: 0.75rem;
    text-align: center;
    padding: 0.5rem;
  }

  /* Proporção fiel widescreen (16:5) idêntica à vitrine/perfil público */
  .banner-preview-box.large-stage {
    width: 100%;
    aspect-ratio: 16 / 5;
    border-radius: 1rem;
    background: #060810;
    border: 1px dashed rgba(255, 255, 255, 0.18);
    display: flex;
    align-items: center;
    justify-content: center;
    overflow: hidden;
    margin: 0.25rem 0;
    position: relative;
    box-shadow: inset 0 2px 14px rgba(0, 0, 0, 0.7);
  }

  .banner-preview-box.large-stage.is-contain-mode {
    background: #000000;
  }

  .banner-preview-box.large-stage.is-pending-stage {
    border: 2px solid #f59e0b;
  }

  .banner-crop-viewport {
    width: 100%;
    height: 100%;
    overflow: hidden;
    position: relative;
  }

  .banner-preview-img {
    width: 100%;
    height: 100%;
    object-fit: cover;
    display: block;
  }

  .banner-preview-img.img-contain {
    object-fit: contain !important;
    transform: none !important;
  }

  .crop-guides-overlay {
    position: absolute;
    inset: 0;
    pointer-events: none;
    border: 1px dashed rgba(168, 85, 247, 0.45);
    display: flex;
    align-items: flex-start;
    justify-content: flex-end;
    padding: 0.6rem;
  }

  .banner-edit-dashboard {
    background: rgba(10, 14, 26, 0.85);
    border: 1px solid rgba(255, 255, 255, 0.08);
    border-radius: 14px;
    padding: 1rem;
    display: flex;
    flex-direction: column;
    gap: 0.9rem;
  }

  .banner-mode-selector {
    display: flex;
    flex-direction: column;
    gap: 0.5rem;
  }

  .mode-select-label {
    font-size: 0.78rem;
    font-weight: 700;
    color: #cbd5e1;
    text-transform: uppercase;
    letter-spacing: 0.04em;
  }

  .mode-pills-row {
    display: flex;
    gap: 0.65rem;
    flex-wrap: wrap;
  }

  .mode-pill-btn {
    display: inline-flex;
    align-items: center;
    gap: 0.5rem;
    background: rgba(255, 255, 255, 0.04);
    border: 1px solid rgba(255, 255, 255, 0.1);
    border-radius: 10px;
    padding: 0.5rem 0.9rem;
    font-size: 0.8125rem;
    font-weight: 700;
    color: #94a3b8;
    cursor: pointer;
    text-align: left;
    transition: all 0.2s ease;
  }

  .mode-pill-btn:hover {
    background: rgba(255, 255, 255, 0.08);
    color: #ffffff;
  }

  .mode-pill-btn.is-selected {
    background: rgba(16, 185, 129, 0.16);
    border-color: rgba(16, 185, 129, 0.5);
    color: #34d399;
  }

  .preserve-original-note {
    font-size: 0.8125rem;
    color: #a7f3d0;
    margin: 0;
    padding: 0.6rem 0.85rem;
    background: rgba(16, 185, 129, 0.08);
    border-radius: 8px;
    border: 1px solid rgba(16, 185, 129, 0.2);
  }

  .aspect-pill {
    background: rgba(0, 0, 0, 0.72);
    border: 1px solid rgba(255, 255, 255, 0.15);
    border-radius: 4px;
    padding: 0.15rem 0.45rem;
    font-size: 0.65rem;
    font-weight: 800;
    color: #c4b5fd;
    backdrop-filter: blur(6px);
  }

  .banner-crop-controls-card {
    background: rgba(13, 17, 30, 0.85);
    border: 1px solid rgba(255, 255, 255, 0.08);
    border-radius: 12px;
    padding: 0.95rem;
    display: flex;
    flex-direction: column;
    gap: 0.85rem;
  }

  .crop-controls-top {
    display: flex;
    align-items: center;
    justify-content: space-between;
    gap: 0.65rem;
    flex-wrap: wrap;
  }

  .crop-controls-title {
    font-size: 0.78rem;
    font-weight: 800;
    color: #cbd5e1;
    text-transform: uppercase;
    letter-spacing: 0.04em;
  }

  .crop-presets-row {
    display: flex;
    align-items: center;
    gap: 0.35rem;
    flex-wrap: wrap;
  }

  .preset-btn {
    background: rgba(255, 255, 255, 0.06);
    border: 1px solid rgba(255, 255, 255, 0.1);
    border-radius: 6px;
    padding: 0.25rem 0.55rem;
    font-size: 0.72rem;
    font-weight: 700;
    color: #94a3b8;
    cursor: pointer;
    transition: all 0.2s;
  }

  .preset-btn:hover {
    background: rgba(139, 92, 246, 0.2);
    border-color: rgba(139, 92, 246, 0.4);
    color: #ffffff;
  }

  .crop-sliders-grid {
    display: grid;
    grid-template-columns: repeat(auto-fit, minmax(min(100%, 170px), 1fr));
    gap: 0.85rem;
  }

  .crop-slider-group {
    display: flex;
    flex-direction: column;
    gap: 0.3rem;
  }

  .slider-label-line {
    display: flex;
    align-items: center;
    justify-content: space-between;
    font-size: 0.72rem;
    font-weight: 700;
    color: #94a3b8;
  }

  .val-pill {
    color: #a78bfa;
    font-family: monospace;
  }

  .range-slider {
    width: 100%;
    accent-color: #8b5cf6;
    cursor: pointer;
  }

  .media-actions-row {
    display: flex;
    align-items: center;
    gap: 0.6rem;
    flex-wrap: wrap;
  }

  .cursor-pointer {
    cursor: pointer;
    display: inline-flex;
    align-items: center;
    gap: 0.4rem;
  }

  .cursor-pointer.disabled {
    opacity: 0.6;
    pointer-events: none;
  }

  .hidden-file-input {
    display: none;
  }

  .btn-danger-xs {
    display: inline-flex;
    align-items: center;
    gap: 0.35rem;
    padding: 0.38rem 0.68rem;
    background: rgba(239, 68, 68, 0.12);
    border: 1px solid rgba(239, 68, 68, 0.25);
    color: #f87171;
    border-radius: 0.375rem;
    font-size: 0.78rem;
    font-weight: 500;
    cursor: pointer;
    transition: all 0.2s;
  }

  .btn-danger-xs:hover:not(:disabled) {
    background: rgba(239, 68, 68, 0.22);
  }

  .form-grid-2 {
    display: grid;
    grid-template-columns: repeat(auto-fit, minmax(min(100%, 240px), 1fr));
    gap: 1rem;
  }

  .form-grid-3 {
    display: grid;
    grid-template-columns: repeat(auto-fit, minmax(min(100%, 200px), 1fr));
    gap: 1rem;
  }

  .form-input,
  .form-select,
  .form-textarea {
    width: 100%;
    background: rgba(0, 0, 0, 0.35);
    border: 1px solid rgba(255, 255, 255, 0.12);
    border-radius: 0.5rem;
    padding: 0.6rem 0.75rem;
    color: #f1f5f9;
    font-size: 0.875rem;
    box-sizing: border-box;
    outline: none;
    transition: border-color 0.2s;
  }

  .form-input:focus,
  .form-select:focus,
  .form-textarea:focus {
    border-color: #8b5cf6;
  }

  .media-card-title-row {
    display: flex;
    align-items: center;
    justify-content: space-between;
    gap: 8px;
    flex-wrap: wrap;
  }

  .media-type-pill {
    font-size: 0.6875rem;
    font-weight: 700;
    color: #a78bfa;
    background: rgba(139, 92, 246, 0.12);
    border: 1px solid rgba(139, 92, 246, 0.25);
    padding: 2px 6px;
    border-radius: 4px;
    letter-spacing: 0.04em;
  }

  .preview-badge-pill {
    position: absolute;
    bottom: 6px;
    right: 6px;
    font-size: 0.625rem;
    font-weight: 800;
    color: #fbbf24;
    background: rgba(0, 0, 0, 0.85);
    border: 1px solid rgba(245, 158, 11, 0.5);
    padding: 2px 6px;
    border-radius: 4px;
    letter-spacing: 0.05em;
  }

  .is-pending-preview {
    border: 2px solid #f59e0b;
    border-radius: 0.75rem;
    box-sizing: border-box;
  }

  .btn-save-staged {
    all: unset;
    display: inline-flex;
    align-items: center;
    gap: 0.4rem;
    padding: 0.42rem 0.85rem;
    background: #10b981;
    color: #fff;
    font-size: 0.8125rem;
    font-weight: 600;
    border-radius: 0.375rem;
    cursor: pointer;
    transition: background 0.15s;
  }

  .btn-save-staged:hover:not(:disabled) {
    background: #059669;
  }

  .btn-cancel-staged {
    all: unset;
    display: inline-flex;
    align-items: center;
    gap: 0.4rem;
    padding: 0.42rem 0.75rem;
    background: rgba(255, 255, 255, 0.08);
    border: 1px solid rgba(255, 255, 255, 0.15);
    color: #cbd5e1;
    font-size: 0.8125rem;
    font-weight: 500;
    border-radius: 0.375rem;
    cursor: pointer;
    transition: all 0.15s;
  }

  .btn-cancel-staged:hover:not(:disabled) {
    background: rgba(255, 255, 255, 0.15);
    color: #f1f5f9;
  }

  @media (max-width: 640px) {
    .settings-section {
      padding: 1rem;
      gap: 1rem;
    }

    .media-upload-card {
      padding: 0.95rem;
    }

    .logo-card-body {
      flex-direction: column;
      align-items: flex-start;
      gap: 0.9rem;
    }

    .banner-view-toggle {
      width: 100%;
      justify-content: stretch;
    }

    .view-toggle-btn {
      flex: 1 1 auto;
      text-align: center;
    }

    .toggle-card {
      padding: 0.85rem 0.95rem;
      align-items: flex-start;
    }

    .slug-input-wrapper {
      width: 100%;
      flex: 1 1 100%;
      flex-direction: column;
      align-items: stretch;
      padding: 0.45rem 0.75rem;
      gap: 0.15rem;
    }

    .slug-prefix {
      font-size: 0.72rem;
      opacity: 0.85;
    }

    .slug-input {
      padding: 0.25rem 0;
    }

    .form-btn-row {
      justify-content: stretch;
    }

    .form-btn-row .btn-primary {
      width: 100%;
    }
  }

  @media (max-width: 400px) {
    .settings-section {
      padding: 0.85rem;
    }

    .slug-prefix {
      font-size: 0.72rem;
    }

    .mode-pill-btn {
      width: 100%;
    }
  }

  @media (prefers-reduced-motion: reduce) {
    .logo-preview-img,
    .banner-preview-img {
      animation: none !important;
      transition: none !important;
    }
  }
</style>
