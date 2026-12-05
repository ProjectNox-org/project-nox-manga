import fs from 'node:fs';
import path from 'node:path';
import { describe, expect, it, vi } from 'vitest';
import {
  DEFAULT_SCAN_BANNER_CROP,
  getScanBannerImageStyle,
  normalizeScanBannerCrop,
  parseScanBannerCropInput
} from '$lib/scan-banner-crop';
import {
  formatCsvCell,
  isScanSettingsRole,
  isValidMediaUuid,
  normalizeDisplayPreposition,
  validateSafeFluxerInput,
  validateSafeHttpUrl,
  validateScanWebhookUrl
} from '$lib/scan-settings-validation';
import {
  evaluateScanInvitesBlock,
  evaluateScanRecruitmentBlock,
  evaluateScanUploadsBlock
} from '$lib/server/scan-maintenance';

describe('P0 Scan Settings Audit — Banner Crop & Framing Contract', () => {
  it('returns default preserve_original cover metadata for null or malformed inputs', () => {
    expect(normalizeScanBannerCrop(null)).toEqual(DEFAULT_SCAN_BANNER_CROP);
    expect(normalizeScanBannerCrop('{invalid')).toEqual(DEFAULT_SCAN_BANNER_CROP);
    expect(parseScanBannerCropInput('')).toBeNull();
    expect(parseScanBannerCropInput('[]')).toBeNull();
  });

  it('clamps pan and zoom coordinates and enforces contain vs cover CSS consistently', () => {
    const coverCustom = getScanBannerImageStyle({
      viewMode: 'cover',
      cropMode: 'custom_crop',
      x: 150,
      y: -20,
      zoom: 9.9
    });
    expect(coverCustom.isContain).toBe(false);
    expect(coverCustom.crop).toEqual({
      viewMode: 'cover',
      cropMode: 'custom_crop',
      x: 100,
      y: 0,
      zoom: 2.5
    });
    expect(coverCustom.style).toContain('object-fit: cover;');
    expect(coverCustom.style).toContain('object-position: 100% 0%;');
    expect(coverCustom.style).toContain('transform: scale(2.5);');
    expect(coverCustom.style).toContain('transform-origin: 100% 0%;');

    const containFrame = getScanBannerImageStyle(
      JSON.stringify({ viewMode: 'contain', cropMode: 'preserve_original', x: 80, y: 20, zoom: 2 })
    );
    expect(containFrame.isContain).toBe(true);
    expect(containFrame.crop).toEqual({
      viewMode: 'contain',
      cropMode: 'preserve_original',
      x: 50,
      y: 50,
      zoom: 1
    });
    expect(containFrame.style).toContain('object-fit: contain;');
    expect(containFrame.style).toContain('transform: none;');
  });
});

describe('P0 Scan Settings Audit — Validation & Security Guards', () => {
  it('validates media UUIDs, prepositions, and leadership roles', () => {
    expect(isValidMediaUuid('824dec6e-e706-4bd0-910e-630fde22b51b')).toBe(true);
    expect(isValidMediaUuid('undefined')).toBe(false);
    expect(isValidMediaUuid('')).toBe(false);

    expect(normalizeDisplayPreposition('da')).toBe('da');
    expect(normalizeDisplayPreposition(' DO ')).toBe('do');
    expect(normalizeDisplayPreposition('para')).toBe('de');

    expect(isScanSettingsRole('OWNER')).toBe(true);
    expect(isScanSettingsRole('ADMIN')).toBe(true);
    expect(isScanSettingsRole('MANAGER')).toBe(true);
    expect(isScanSettingsRole('MEMBER')).toBe(false);
    expect(isScanSettingsRole('MEMBER', 'ADMIN')).toBe(true);
  });

  it('rejects XSS schemes on social links and SSRF targets on webhooks', () => {
    expect(validateSafeHttpUrl('https://noxscans.com', 'Website')).toEqual({ ok: true, value: 'https://noxscans.com' });
    expect(validateSafeHttpUrl('javascript:alert(1)', 'Website').ok).toBe(false);
    expect(validateSafeHttpUrl('https://user:pass@discord.gg/abc', 'Discord').ok).toBe(false);

    expect(validateSafeFluxerInput('@minha_scan')).toEqual({ ok: true, value: '@minha_scan' });
    expect(validateSafeFluxerInput('https://fluxer.app/c/scan').ok).toBe(true);
    expect(validateSafeFluxerInput('javascript:alert(1)').ok).toBe(false);

    expect(validateScanWebhookUrl('https://discord.com/api/webhooks/123456/token_abc', 'DISCORD').ok).toBe(true);
    expect(validateScanWebhookUrl('http://discord.com/api/webhooks/123456/token_abc', 'DISCORD').ok).toBe(false);
    expect(validateScanWebhookUrl('https://127.0.0.1/api/webhooks/1/2', 'DISCORD').ok).toBe(false);
    expect(validateScanWebhookUrl('https://169.254.169.254/latest/meta-data', 'FLUXER').ok).toBe(false);
    expect(validateScanWebhookUrl('https://evil.example.com/api/webhooks/1/2', 'DISCORD').ok).toBe(false);
  });

  it('neutralizes CSV spreadsheet formula injection', () => {
    expect(formatCsvCell('=CMD("calc")')).toBe('"\'=CMD(""calc"")"');
    expect(formatCsvCell('Projeto "Nox"')).toBe('"Projeto ""Nox"""');
  });
});

describe('P0 Scan Settings Audit — Maintenance Enforcement Evaluators', () => {
  it('enforces pause_uploads, pause_recruitment, and emergency_mode accurately and restores on false', () => {
    expect(evaluateScanUploadsBlock({ pause_uploads: false, pause_recruitment: false, emergency_mode: false, emergency_reason: null }).blocked).toBe(false);

    const uploadPaused = evaluateScanUploadsBlock({ pause_uploads: true, pause_recruitment: false, emergency_mode: false, emergency_reason: null });
    expect(uploadPaused.blocked).toBe(true);
    if (uploadPaused.blocked) {
      expect(uploadPaused.code).toBe('SCAN_UPLOADS_PAUSED');
      expect(uploadPaused.status).toBe(423);
    }

    const recruitPaused = evaluateScanRecruitmentBlock({ pause_uploads: false, pause_recruitment: true, emergency_mode: false, emergency_reason: null });
    expect(recruitPaused.blocked).toBe(true);
    if (recruitPaused.blocked) {
      expect(recruitPaused.code).toBe('SCAN_RECRUITMENT_PAUSED');
      expect(recruitPaused.status).toBe(403);
    }

    const emergency = evaluateScanUploadsBlock({ pause_uploads: false, pause_recruitment: false, emergency_mode: true, emergency_reason: 'Incidente QA' });
    expect(emergency.blocked).toBe(true);
    if (emergency.blocked) {
      expect(emergency.code).toBe('SCAN_EMERGENCY_MODE');
      expect(emergency.message).toContain('Incidente QA');
    }

    expect(evaluateScanInvitesBlock({ pause_uploads: true, pause_recruitment: true, emergency_mode: false, emergency_reason: null }).blocked).toBe(false);
    expect(evaluateScanInvitesBlock({ pause_uploads: false, pause_recruitment: false, emergency_mode: true, emergency_reason: 'Freeze' }).blocked).toBe(true);
  });
});

describe('P0 Scan Settings Audit — Storage & Upload Endpoint Wiring', () => {
  it('routes SettingsTab uploads exclusively via SvelteKit /scan/media/upload (avoiding Nginx /api/ Fastify sem_sessao)', () => {
    const settingsSrc = fs.readFileSync(path.resolve('src/routes/scan/components/SettingsTab.svelte'), 'utf8');
    expect(settingsSrc).toContain('/scan/media/upload');
    expect(settingsSrc).not.toContain('/api/upload');
    expect(settingsSrc).toContain('deserialize');
    expect(settingsSrc).toContain('banner_crop');
  });

  it('implements SCAN_MEDIA -> PROFILE_MEDIA fallback cleanly when SCAN_MEDIA bot token is absent', async () => {
    vi.resetModules();
    vi.doMock('$env/dynamic/private', () => ({
      env: {
        TELEGRAM_BOT_PROFILE_MEDIA: 'dummy-profile-token'
      }
    }));
    const router = await import('$lib/server/storage-router');
    expect(router.hasConfiguredBotToken('SCAN_MEDIA')).toBe(false);
    expect(router.hasConfiguredBotToken('PROFILE_MEDIA')).toBe(true);
  });
});
