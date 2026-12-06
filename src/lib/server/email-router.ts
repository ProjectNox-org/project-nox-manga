import type { EmailProviderId } from './email-guard';

export type EmailCategory =
  | 'AUTH'
  | 'SECURITY'
  | 'SCAN_PIPELINE'
  | 'SCAN_CHAT'
  | 'RECRUITMENT_INTERNAL'
  | 'RECRUITMENT_EXTERNAL'
  | 'STAFF_TICKETS'
  | 'MODERATION'
  | 'ADMIN'
  | 'DISABLED';

export type EmailDispatchPriority = 'CRITICAL' | 'HIGH' | 'NORMAL' | 'LOW';

export interface EmailRouteDecision {
  eventType: string;
  provider: EmailProviderId;
  category: EmailCategory;
  priority: EmailDispatchPriority;
  immutableSender: boolean;
  fallbackProvider: EmailProviderId | null;
  sendEmail: boolean;
  reason: string;
}

const SENDER_IMMUTABLE_CATEGORIES = new Set<EmailCategory>([
  'SCAN_PIPELINE',
  'SCAN_CHAT',
  'RECRUITMENT_INTERNAL',
  'STAFF_TICKETS',
  'MODERATION',
  'ADMIN'
]);

/**
 * Legacy consolidated aliases preserved ONLY for inference over historical
 * pre-closure rows in outbox tables. Never exposed as active catalog events.
 */
export const CONSOLIDATED_EVENT_ALIASES: Readonly<Record<string, string>> = {
  PIPELINE_STAGE_AVAILABLE: 'STAGE_READY',
  REWORK: 'STAGE_DEVOLVED'
};

const BASE_ROUTES: Record<string, Omit<EmailRouteDecision, 'eventType'>> = {
  // -------------------------------------------------------------------------
  // 1. BREVO (3 active) — Critical Auth & Account Access
  // -------------------------------------------------------------------------
  AUTH_CONFIRMATION: {
    provider: 'brevo',
    category: 'AUTH',
    priority: 'CRITICAL',
    immutableSender: false,
    fallbackProvider: 'sendpulse',
    sendEmail: true,
    reason: 'Confirmação de cadastro com prioridade máxima e domínio Brevo verificado'
  },
  AUTH_RECOVERY: {
    provider: 'brevo',
    category: 'AUTH',
    priority: 'CRITICAL',
    immutableSender: false,
    fallbackProvider: 'sendpulse',
    sendEmail: true,
    reason: 'Recuperação de senha com prioridade máxima e sem limite horário rígido'
  },
  AUTH_EMAIL_CHANGE: {
    provider: 'brevo',
    category: 'AUTH',
    priority: 'CRITICAL',
    immutableSender: false,
    fallbackProvider: 'sendpulse',
    sendEmail: true,
    reason: 'Confirmação de novo endereço de e-mail para acesso à conta'
  },

  // -------------------------------------------------------------------------
  // 2. SENDPULSE (10 active) — Post-auth Security & External Recruitment
  // -------------------------------------------------------------------------
  ACCOUNT_EMAIL_CHANGE_NOTICE: {
    provider: 'sendpulse',
    category: 'SECURITY',
    priority: 'HIGH',
    immutableSender: false,
    fallbackProvider: 'brevo',
    sendEmail: true,
    reason: 'Aviso obrigatório de segurança para endereço antigo isolado da cota Brevo'
  },
  SECURITY_PASSWORD_CHANGED: {
    provider: 'sendpulse',
    category: 'SECURITY',
    priority: 'HIGH',
    immutableSender: false,
    fallbackProvider: 'brevo',
    sendEmail: true,
    reason: 'Alerta de segurança de alteração de senha'
  },
  SECURITY_2FA_ENABLED: {
    provider: 'sendpulse',
    category: 'SECURITY',
    priority: 'HIGH',
    immutableSender: false,
    fallbackProvider: 'brevo',
    sendEmail: true,
    reason: 'Alerta de segurança de ativação de 2FA'
  },
  SECURITY_2FA_DISABLED: {
    provider: 'sendpulse',
    category: 'SECURITY',
    priority: 'HIGH',
    immutableSender: false,
    fallbackProvider: 'brevo',
    sendEmail: true,
    reason: 'Alerta de segurança de desativação de 2FA'
  },
  SECURITY_RECOVERY_CODES_REGENERATED: {
    provider: 'sendpulse',
    category: 'SECURITY',
    priority: 'HIGH',
    immutableSender: false,
    fallbackProvider: 'brevo',
    sendEmail: true,
    reason: 'Alerta de segurança de regeneração de códigos 2FA'
  },
  ACCOUNT_STATUS_CHANGED: {
    provider: 'sendpulse',
    category: 'SECURITY',
    priority: 'HIGH',
    immutableSender: false,
    fallbackProvider: 'brevo',
    sendEmail: true,
    reason: 'Aviso de suspensão ou reativação da conta do usuário'
  },
  SECURITY_SESSIONS_REVOKED: {
    provider: 'sendpulse',
    category: 'SECURITY',
    priority: 'HIGH',
    immutableSender: false,
    fallbackProvider: 'brevo',
    sendEmail: true,
    reason: 'Alerta de segurança de revogação forçada ou encerramento de sessões'
  },
  APPLICATION_RECEIVED: {
    provider: 'sendpulse',
    category: 'RECRUITMENT_EXTERNAL',
    priority: 'NORMAL',
    immutableSender: false,
    fallbackProvider: 'brevo',
    sendEmail: true,
    reason: 'Recibo externo ao candidato de recrutamento de Scan'
  },
  APPLICATION_APPROVED: {
    provider: 'sendpulse',
    category: 'RECRUITMENT_EXTERNAL',
    priority: 'HIGH',
    immutableSender: false,
    fallbackProvider: 'brevo',
    sendEmail: true,
    reason: 'Comunicação externa ao candidato aprovado'
  },
  APPLICATION_UPDATE: {
    provider: 'sendpulse',
    category: 'RECRUITMENT_EXTERNAL',
    priority: 'NORMAL',
    immutableSender: false,
    fallbackProvider: 'brevo',
    sendEmail: true,
    reason: 'Atualização externa ao candidato sobre candidatura'
  },

  // -------------------------------------------------------------------------
  // 3. IMMUTABLE SENDER (25 active) — Scans, Internal Chat/Mural, Staff, Tickets & Admin
  // -------------------------------------------------------------------------
  STAGE_READY: {
    provider: 'sender',
    category: 'SCAN_PIPELINE',
    priority: 'HIGH',
    immutableSender: true,
    fallbackProvider: null,
    sendEmail: true,
    reason: 'Regra I: Pipeline editorial das Scans exclusivo no Sender (consolida PIPELINE_STAGE_AVAILABLE)'
  },
  STAGE_DEVOLVED: {
    provider: 'sender',
    category: 'SCAN_PIPELINE',
    priority: 'HIGH',
    immutableSender: true,
    fallbackProvider: null,
    sendEmail: true,
    reason: 'Regra I: Devolução/retrabalho ou autodrop exclusivo no Sender (consolida REWORK)'
  },
  SCAN_CHAPTER_PUBLISHED: {
    provider: 'sender',
    category: 'SCAN_PIPELINE',
    priority: 'NORMAL',
    immutableSender: true,
    fallbackProvider: null,
    sendEmail: true,
    reason: 'Regra I: Notificação interna da equipe da Scan sobre capítulo publicado exclusiva no Sender'
  },
  TASK_ASSIGNED: {
    provider: 'sender',
    category: 'SCAN_PIPELINE',
    priority: 'HIGH',
    immutableSender: true,
    fallbackProvider: null,
    sendEmail: true,
    reason: 'Regra I: Atribuição/reabertura/repasse direto de tarefa nas Scans exclusivo no Sender'
  },
  DEADLINE_WARNING: {
    provider: 'sender',
    category: 'SCAN_PIPELINE',
    priority: 'HIGH',
    immutableSender: true,
    fallbackProvider: null,
    sendEmail: true,
    reason: 'Regra I: Lembrete inteligente de prazo próximo nas Scans exclusivo no Sender'
  },
  DEADLINE_EXTENDED: {
    provider: 'sender',
    category: 'SCAN_PIPELINE',
    priority: 'NORMAL',
    immutableSender: true,
    fallbackProvider: null,
    sendEmail: true,
    reason: 'Regra I: Prorrogação de prazo nas Scans exclusiva no Sender'
  },
  TASK_REMINDER_STALE: {
    provider: 'sender',
    category: 'SCAN_PIPELINE',
    priority: 'NORMAL',
    immutableSender: true,
    fallbackProvider: null,
    sendEmail: true,
    reason: 'Regra I: Lembrete de tarefa inativa exclusivo no Sender'
  },
  STAGE_UNCLAIMED_REMINDER: {
    provider: 'sender',
    category: 'SCAN_PIPELINE',
    priority: 'NORMAL',
    immutableSender: true,
    fallbackProvider: null,
    sendEmail: true,
    reason: 'Regra I: Lembrete à liderança de etapa sem responsável por 3+ dias exclusivo no Sender'
  },
  QC_ISSUE: {
    provider: 'sender',
    category: 'SCAN_PIPELINE',
    priority: 'HIGH',
    immutableSender: true,
    fallbackProvider: null,
    sendEmail: true,
    reason: 'Regra I: Apontamento de QC exclusivo no Sender'
  },
  APPLICATION: {
    provider: 'sender',
    category: 'RECRUITMENT_INTERNAL',
    priority: 'NORMAL',
    immutableSender: true,
    fallbackProvider: null,
    sendEmail: true,
    reason: 'Regra I: Alerta operacional aos líderes da Scan exclusivo no Sender'
  },
  SCAN_INVITE: {
    provider: 'sender',
    category: 'SCAN_PIPELINE',
    priority: 'HIGH',
    immutableSender: true,
    fallbackProvider: null,
    sendEmail: true,
    reason: 'Regra I: Convite direto para equipe da Scan exclusivo no Sender'
  },
  SCAN_ROLE_UPDATED: {
    provider: 'sender',
    category: 'SCAN_PIPELINE',
    priority: 'NORMAL',
    immutableSender: true,
    fallbackProvider: null,
    sendEmail: true,
    reason: 'Regra I: Atualização de cargo ou função na Scan exclusiva no Sender'
  },
  SCAN_MEMBER_REMOVED: {
    provider: 'sender',
    category: 'SCAN_PIPELINE',
    priority: 'HIGH',
    immutableSender: true,
    fallbackProvider: null,
    sendEmail: true,
    reason: 'Regra I: Remoção de membro da equipe da Scan exclusiva no Sender'
  },
  SCAN_OWNERSHIP_TRANSFER: {
    provider: 'sender',
    category: 'SCAN_PIPELINE',
    priority: 'HIGH',
    immutableSender: true,
    fallbackProvider: null,
    sendEmail: true,
    reason: 'Regra I: Transferência de posse da Scan exclusiva no Sender'
  },
  MURAL_POST: {
    provider: 'sender',
    category: 'SCAN_CHAT',
    priority: 'HIGH',
    immutableSender: true,
    fallbackProvider: null,
    sendEmail: true,
    reason: 'Regra I: Comunicado relevante/fixado no mural interno da Scan exclusivo no Sender'
  },
  STAFF_ROLE_UPDATED: {
    provider: 'sender',
    category: 'STAFF_TICKETS',
    priority: 'HIGH',
    immutableSender: true,
    fallbackProvider: null,
    sendEmail: true,
    reason: 'Regra I: Promoção, alteração ou remoção de cargo da Staff do site exclusiva no Sender (substitui AUTH_INVITE)'
  },
  TICKET_SCAN_APPLICATION: {
    provider: 'sender',
    category: 'STAFF_TICKETS',
    priority: 'HIGH',
    immutableSender: true,
    fallbackProvider: null,
    sendEmail: true,
    reason: 'Regra I: Ticket de inscrição de Scan para Admins/Moderadores exclusivo no Sender'
  },
  TICKET_MODERATION: {
    provider: 'sender',
    category: 'MODERATION',
    priority: 'HIGH',
    immutableSender: true,
    fallbackProvider: null,
    sendEmail: true,
    reason: 'Regra I: Denúncia sigilosa de moderação restrita a Admins/Moderadores exclusiva no Sender'
  },
  TICKET_REPORT: {
    provider: 'sender',
    category: 'STAFF_TICKETS',
    priority: 'NORMAL',
    immutableSender: true,
    fallbackProvider: null,
    sendEmail: true,
    reason: 'Regra I: Ticket de relatório de conteúdo para Staff/Admins exclusivo no Sender'
  },
  TICKET_WORK_REQUEST: {
    provider: 'sender',
    category: 'STAFF_TICKETS',
    priority: 'NORMAL',
    immutableSender: true,
    fallbackProvider: null,
    sendEmail: true,
    reason: 'Regra I: Solicitação de vínculo de obra para Admins/Moderadores exclusiva no Sender'
  },
  TICKET_ASSIGNED: {
    provider: 'sender',
    category: 'STAFF_TICKETS',
    priority: 'HIGH',
    immutableSender: true,
    fallbackProvider: null,
    sendEmail: true,
    reason: 'Regra I: Atribuição direta de ticket à Staff exclusiva no Sender'
  },
  SYSTEM: {
    provider: 'sender',
    category: 'ADMIN',
    priority: 'NORMAL',
    immutableSender: true,
    fallbackProvider: null,
    sendEmail: true,
    reason: 'Regra I: Aviso administrativo/operacional de obra/Scan exclusivo no Sender'
  },
  SYSTEM_ANNOUNCEMENT: {
    provider: 'sender',
    category: 'ADMIN',
    priority: 'NORMAL',
    immutableSender: true,
    fallbackProvider: null,
    sendEmail: true,
    reason: 'Regra I: Comunicado administrativo oficial exclusivo no Sender'
  },

  // -------------------------------------------------------------------------
  // 4. DISABLED (14 in-app-only types) — Strictly no external email
  // -------------------------------------------------------------------------
  NEW_CHAPTER: { provider: 'brevo', category: 'DISABLED', priority: 'LOW', immutableSender: false, fallbackProvider: null, sendEmail: false, reason: 'Notificação cotidiana de leitor permanece apenas in-app' },
  CHAPTER_PUBLISHED: { provider: 'brevo', category: 'DISABLED', priority: 'LOW', immutableSender: false, fallbackProvider: null, sendEmail: false, reason: 'Notificação cotidiana de leitor permanece apenas in-app' },
  BULK_CHAPTERS: { provider: 'brevo', category: 'DISABLED', priority: 'LOW', immutableSender: false, fallbackProvider: null, sendEmail: false, reason: 'Notificação cotidiana de leitor permanece apenas in-app' },
  NEW_WORK: { provider: 'brevo', category: 'DISABLED', priority: 'LOW', immutableSender: false, fallbackProvider: null, sendEmail: false, reason: 'Notificação cotidiana de leitor permanece apenas in-app' },
  WORK_UPDATED: { provider: 'brevo', category: 'DISABLED', priority: 'LOW', immutableSender: false, fallbackProvider: null, sendEmail: false, reason: 'Notificação cotidiana de leitor permanece apenas in-app' },
  REPLY_COMMENT: { provider: 'brevo', category: 'DISABLED', priority: 'LOW', immutableSender: false, fallbackProvider: null, sendEmail: false, reason: 'Resposta em comentário público permanece apenas in-app' },
  COMMENT: { provider: 'brevo', category: 'DISABLED', priority: 'LOW', immutableSender: false, fallbackProvider: null, sendEmail: false, reason: 'Comentário público permanece apenas in-app' },
  REPLY_CHAT: { provider: 'sender', category: 'DISABLED', priority: 'LOW', immutableSender: false, fallbackProvider: null, sendEmail: false, reason: 'Resposta simples de chat sem menção permanece apenas in-app' },
  LEVEL_UP: { provider: 'brevo', category: 'DISABLED', priority: 'LOW', immutableSender: false, fallbackProvider: null, sendEmail: false, reason: 'Progressão/XP permanece apenas in-app' },
  ACHIEVEMENT: { provider: 'brevo', category: 'DISABLED', priority: 'LOW', immutableSender: false, fallbackProvider: null, sendEmail: false, reason: 'Conquista permanece apenas in-app' },
  LIKE: { provider: 'brevo', category: 'DISABLED', priority: 'LOW', immutableSender: false, fallbackProvider: null, sendEmail: false, reason: 'Curtida permanece apenas in-app' },
  REACTION: { provider: 'brevo', category: 'DISABLED', priority: 'LOW', immutableSender: false, fallbackProvider: null, sendEmail: false, reason: 'Reação permanece apenas in-app' },
  GENERIC: { provider: 'brevo', category: 'DISABLED', priority: 'LOW', immutableSender: false, fallbackProvider: null, sendEmail: false, reason: 'Evento genérico sem envio externo' },
  SECURITY_EMAIL_CHANGED: { provider: 'sendpulse', category: 'DISABLED', priority: 'LOW', immutableSender: false, fallbackProvider: null, sendEmail: false, reason: 'Espelho in-app dedup; o e-mail obrigatório sai exclusivamente via ACCOUNT_EMAIL_CHANGE_NOTICE' }
};

export const EMAIL_EVENT_ROUTES: Readonly<Record<string, Omit<EmailRouteDecision, 'eventType'>>> = BASE_ROUTES;

export function isSenderExclusiveEvent(
  eventType: string,
  ctx?: { scanId?: string | null; entityType?: string | null }
): boolean {
  const decision = resolveEmailRoute(eventType, ctx);
  return decision.immutableSender && decision.provider === 'sender';
}

export function assertSenderExclusivity(
  eventType: string,
  selectedProvider: EmailProviderId,
  ctx?: { scanId?: string | null; entityType?: string | null }
): void {
  const route = resolveEmailRoute(eventType, ctx);
  if (route.immutableSender && selectedProvider !== 'sender') {
    throw new Error(`SENDER_EXCLUSIVITY_VIOLATION:${eventType}:${selectedProvider}`);
  }
  if (route.immutableSender && route.fallbackProvider !== null) {
    throw new Error(`SENDER_FALLBACK_FORBIDDEN:${eventType}`);
  }
}

export function resolveEmailRoute(
  eventType: string,
  ctx?: { scanId?: string | null; entityType?: string | null }
): EmailRouteDecision {
  const normalized = String(eventType || '').trim().toUpperCase();

  // Fail-closed contextual chat/mural mentions: only authorized internal Scan contexts may send via Sender.
  if (normalized === 'MENTION' || normalized === 'ROLE_MENTION') {
    const isAllowedInternal = Boolean(ctx?.scanId) && ctx?.entityType !== 'COMMENT';
    if (!isAllowedInternal) {
      return {
        eventType: normalized,
        provider: 'sender',
        category: 'DISABLED',
        priority: 'LOW',
        immutableSender: false,
        fallbackProvider: null,
        sendEmail: false,
        reason: 'Menção em comentário público ou sem contexto interno da Scan permanece apenas in-app'
      };
    }
    return {
      eventType: normalized,
      provider: 'sender',
      category: 'SCAN_CHAT',
      priority: 'HIGH',
      immutableSender: true,
      fallbackProvider: null,
      sendEmail: true,
      reason: 'Regra I: Menção interna autorizada na Scan exclusiva no Sender'
    };
  }

  // Contextual guard for MURAL_POST: must belong to internal Scan mural, never public comments.
  if (normalized === 'MURAL_POST') {
    if (ctx && (('scanId' in ctx && !ctx.scanId) || ctx.entityType === 'COMMENT')) {
      return {
        eventType: normalized,
        provider: 'sender',
        category: 'DISABLED',
        priority: 'LOW',
        immutableSender: false,
        fallbackProvider: null,
        sendEmail: false,
        reason: 'Publicação pública ou sem scanId permanece apenas in-app'
      };
    }
    return { eventType: normalized, ...BASE_ROUTES.MURAL_POST };
  }

  // Explicitly preserved legacy Scan/Staff compatibility marker (never leaks from Sender)
  if (normalized === 'LEGACY_SCAN_OR_STAFF') {
    return {
      eventType: normalized,
      provider: 'sender',
      category: 'ADMIN',
      priority: 'NORMAL',
      immutableSender: true,
      fallbackProvider: null,
      sendEmail: true,
      reason: 'Regra I: Compatibilidade de linha legada Scans/Staff exclusiva no Sender'
    };
  }

  const base = BASE_ROUTES[normalized];
  if (base) {
    return { eventType: normalized, ...base };
  }

  // Block-by-default for all unknown / unclassified / retired event types
  return {
    eventType: normalized || 'UNKNOWN',
    provider: 'brevo',
    category: 'DISABLED',
    priority: 'LOW',
    immutableSender: false,
    fallbackProvider: null,
    sendEmail: false,
    reason: 'Evento desconhecido ou não classificado bloqueado por padrão (fail-closed)'
  };
}

/**
 * Infers the provider for legacy outbox rows created before the `provider` and
 * `event_type` columns existed, preserving Rule I (Scans/Staff/Tickets -> Sender)
 * and blocking unclassified rows by default.
 */
export function inferLegacyOutboxRouting(row: {
  provider?: string | null;
  event_type?: string | null;
  scan_id?: string | null;
  subject?: string | null;
  idempotency_key?: string | null;
}): { provider: EmailProviderId; eventType: string; immutableSender: boolean } {
  if (row.event_type) {
    const raw = String(row.event_type).trim().toUpperCase();
    const mapped = CONSOLIDATED_EVENT_ALIASES[raw] || raw;
    const route = resolveEmailRoute(mapped, { scanId: row.scan_id ?? undefined });
    if (route.immutableSender) {
      return { provider: 'sender', eventType: route.eventType, immutableSender: true };
    }
    if (route.sendEmail && (row.provider === 'brevo' || row.provider === 'sendpulse' || row.provider === 'sender')) {
      return { provider: row.provider, eventType: route.eventType, immutableSender: false };
    }
    return { provider: route.provider, eventType: route.eventType, immutableSender: false };
  }

  const subj = String(row.subject || '').toLowerCase();
  const key = String(row.idempotency_key || '').toLowerCase();

  if (
    row.scan_id ||
    key.startsWith('email:chat:') ||
    subj.includes('[scan]') ||
    subj.includes('mencionou você no chat') ||
    subj.includes('menção destinada ao seu cargo') ||
    subj.includes('relatório de conteúdo') ||
    subj.includes('moderação de conteúdo') ||
    subj.includes('nova parceria de scan') ||
    subj.includes('comunicado oficial')
  ) {
    return { provider: 'sender', eventType: 'LEGACY_SCAN_OR_STAFF', immutableSender: true };
  }

  if (subj.includes('alerta de segurança') || subj.includes('autenticação em duas etapas') || subj.includes('códigos de recuperação')) {
    return { provider: 'sendpulse', eventType: 'SECURITY_PASSWORD_CHANGED', immutableSender: false };
  }
  if (subj.includes('inscrição recebida')) {
    return { provider: 'sendpulse', eventType: 'APPLICATION_RECEIVED', immutableSender: false };
  }
  if (subj.includes('inscrição foi aprovada')) {
    return { provider: 'sendpulse', eventType: 'APPLICATION_APPROVED', immutableSender: false };
  }

  if (row.provider === 'sender' && SENDER_IMMUTABLE_CATEGORIES.has('ADMIN')) {
    return { provider: 'sender', eventType: 'LEGACY_SCAN_OR_STAFF', immutableSender: true };
  }

  // Unclassified legacy rows are blocked by default unless explicitly mapped
  return { provider: 'brevo', eventType: 'UNKNOWN_LEGACY_OUTBOX', immutableSender: false };
}
