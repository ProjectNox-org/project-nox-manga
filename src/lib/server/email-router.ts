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

const BASE_ROUTES: Record<string, Omit<EmailRouteDecision, 'eventType'>> = {
  // 1. Auth & Account Access -> Brevo (300/day, sub-second delivery, verified domain)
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
  AUTH_INVITE: {
    provider: 'brevo',
    category: 'AUTH',
    priority: 'NORMAL',
    immutableSender: false,
    fallbackProvider: 'sendpulse',
    sendEmail: true,
    reason: 'Convite de editor (fluxo de acesso de conta)'
  },

  // 2. Post-auth Security Alerts & External Recruitment -> SendPulse (12k/month, 400/day, 50/hour)
  ACCOUNT_EMAIL_CHANGE_NOTICE: {
    provider: 'sendpulse',
    category: 'SECURITY',
    priority: 'HIGH',
    immutableSender: false,
    fallbackProvider: 'brevo',
    sendEmail: true,
    reason: 'Aviso de segurança para endereço antigo isolado da cota diária do Brevo'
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
  SECURITY_EMAIL_CHANGED: {
    provider: 'sendpulse',
    category: 'SECURITY',
    priority: 'HIGH',
    immutableSender: false,
    fallbackProvider: 'brevo',
    sendEmail: true,
    reason: 'Alerta de segurança de alteração de e-mail (normalmente skipEmail: true por dedup)'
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

  // 3. IMMUTABLE SENDER: Scans Pipeline, Internal Scan Chat, Staff, Tickets, Moderation & Admin
  STAGE_READY: {
    provider: 'sender',
    category: 'SCAN_PIPELINE',
    priority: 'HIGH',
    immutableSender: true,
    fallbackProvider: null,
    sendEmail: true,
    reason: 'Regra I: Pipeline editorial das Scans exclusivo no Sender'
  },
  PIPELINE_STAGE_AVAILABLE: {
    provider: 'sender',
    category: 'SCAN_PIPELINE',
    priority: 'HIGH',
    immutableSender: true,
    fallbackProvider: null,
    sendEmail: true,
    reason: 'Regra I: Etapa disponível no pipeline exclusiva no Sender'
  },
  TASK_ASSIGNED: {
    provider: 'sender',
    category: 'SCAN_PIPELINE',
    priority: 'HIGH',
    immutableSender: true,
    fallbackProvider: null,
    sendEmail: true,
    reason: 'Regra I: Atribuição de tarefa nas Scans exclusiva no Sender'
  },
  STAGE_DEVOLVED: {
    provider: 'sender',
    category: 'SCAN_PIPELINE',
    priority: 'HIGH',
    immutableSender: true,
    fallbackProvider: null,
    sendEmail: true,
    reason: 'Regra I: Devolução/retrabalho ou autodrop exclusivo no Sender'
  },
  DEADLINE_WARNING: {
    provider: 'sender',
    category: 'SCAN_PIPELINE',
    priority: 'NORMAL',
    immutableSender: true,
    fallbackProvider: null,
    sendEmail: true,
    reason: 'Regra I: Lembrete de prazo nas Scans exclusivo no Sender'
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
    reason: 'Regra I: Lembrete à liderança de etapa sem responsável exclusivo no Sender'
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
  REWORK: {
    provider: 'sender',
    category: 'SCAN_PIPELINE',
    priority: 'HIGH',
    immutableSender: true,
    fallbackProvider: null,
    sendEmail: true,
    reason: 'Regra I: Retrabalho editorial exclusivo no Sender'
  },
  SCAN_INVITE: {
    provider: 'sender',
    category: 'SCAN_PIPELINE',
    priority: 'HIGH',
    immutableSender: true,
    fallbackProvider: null,
    sendEmail: true,
    reason: 'Regra I: Convite operacional de equipe Scan exclusivo no Sender'
  },
  SCAN_ROLE_UPDATED: {
    provider: 'sender',
    category: 'SCAN_PIPELINE',
    priority: 'NORMAL',
    immutableSender: true,
    fallbackProvider: null,
    sendEmail: true,
    reason: 'Regra I: Atualização de cargo na Scan exclusiva no Sender'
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
  TICKET_SCAN_APPLICATION: {
    provider: 'sender',
    category: 'STAFF_TICKETS',
    priority: 'HIGH',
    immutableSender: true,
    fallbackProvider: null,
    sendEmail: true,
    reason: 'Regra I: Ticket de inscrição de Scan para Admins exclusivo no Sender'
  },
  TICKET_MODERATION: {
    provider: 'sender',
    category: 'MODERATION',
    priority: 'HIGH',
    immutableSender: true,
    fallbackProvider: null,
    sendEmail: true,
    reason: 'Regra I: Denúncia sigilosa de moderação para Admins exclusiva no Sender'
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

  // 4. Disabled reader/social events (in-app only)
  NEW_CHAPTER: { provider: 'brevo', category: 'DISABLED', priority: 'LOW', immutableSender: false, fallbackProvider: null, sendEmail: false, reason: 'Notificação cotidiana de leitor permanece apenas in-app' },
  CHAPTER_PUBLISHED: { provider: 'brevo', category: 'DISABLED', priority: 'LOW', immutableSender: false, fallbackProvider: null, sendEmail: false, reason: 'Notificação cotidiana de leitor permanece apenas in-app' },
  BULK_CHAPTERS: { provider: 'brevo', category: 'DISABLED', priority: 'LOW', immutableSender: false, fallbackProvider: null, sendEmail: false, reason: 'Notificação cotidiana de leitor permanece apenas in-app' },
  NEW_WORK: { provider: 'brevo', category: 'DISABLED', priority: 'LOW', immutableSender: false, fallbackProvider: null, sendEmail: false, reason: 'Notificação cotidiana de leitor permanece apenas in-app' },
  WORK_UPDATED: { provider: 'brevo', category: 'DISABLED', priority: 'LOW', immutableSender: false, fallbackProvider: null, sendEmail: false, reason: 'Notificação cotidiana de leitor permanece apenas in-app' },
  REPLY_COMMENT: { provider: 'brevo', category: 'DISABLED', priority: 'LOW', immutableSender: false, fallbackProvider: null, sendEmail: false, reason: 'Resposta em comentário público permanece apenas in-app' },
  COMMENT: { provider: 'brevo', category: 'DISABLED', priority: 'LOW', immutableSender: false, fallbackProvider: null, sendEmail: false, reason: 'Comentário público permanece apenas in-app' },
  MURAL_POST: { provider: 'sender', category: 'DISABLED', priority: 'LOW', immutableSender: false, fallbackProvider: null, sendEmail: false, reason: 'Publicação comum no mural permanece apenas in-app' },
  LEVEL_UP: { provider: 'brevo', category: 'DISABLED', priority: 'LOW', immutableSender: false, fallbackProvider: null, sendEmail: false, reason: 'Progressão/XP permanece apenas in-app' },
  ACHIEVEMENT: { provider: 'brevo', category: 'DISABLED', priority: 'LOW', immutableSender: false, fallbackProvider: null, sendEmail: false, reason: 'Conquista permanece apenas in-app' },
  LIKE: { provider: 'brevo', category: 'DISABLED', priority: 'LOW', immutableSender: false, fallbackProvider: null, sendEmail: false, reason: 'Curtida permanece apenas in-app' },
  REACTION: { provider: 'brevo', category: 'DISABLED', priority: 'LOW', immutableSender: false, fallbackProvider: null, sendEmail: false, reason: 'Reação permanece apenas in-app' },
  GENERIC: { provider: 'brevo', category: 'DISABLED', priority: 'LOW', immutableSender: false, fallbackProvider: null, sendEmail: false, reason: 'Evento genérico sem envio externo' }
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

  // Chat/comment contextual routing: public comments never send email; internal scan chat uses Sender exclusively.
  if (normalized === 'MENTION' || normalized === 'ROLE_MENTION') {
    const isPublicComment = ctx?.entityType === 'COMMENT' || ctx?.scanId === null || ctx?.scanId === undefined;
    if (isPublicComment && ctx && ('entityType' in ctx || 'scanId' in ctx)) {
      return {
        eventType: normalized,
        provider: 'sender',
        category: 'DISABLED',
        priority: 'LOW',
        immutableSender: false,
        fallbackProvider: null,
        sendEmail: false,
        reason: 'Menção em comentário público permanece apenas in-app'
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

  if (normalized === 'REPLY_CHAT') {
    return {
      eventType: normalized,
      provider: 'sender',
      category: 'SCAN_CHAT',
      priority: 'NORMAL',
      immutableSender: true,
      fallbackProvider: null,
      sendEmail: Boolean(ctx?.scanId) && ctx?.entityType !== 'COMMENT',
      reason: 'Regra I: Resposta de chat interno da Scan (quando habilitada) exclusiva no Sender'
    };
  }

  const base = BASE_ROUTES[normalized];
  if (base) {
    return { eventType: normalized, ...base };
  }

  // Prefix safety net for future operational / auth events
  if (normalized.startsWith('AUTH_')) {
    return {
      eventType: normalized,
      provider: 'brevo',
      category: 'AUTH',
      priority: 'CRITICAL',
      immutableSender: false,
      fallbackProvider: 'sendpulse',
      sendEmail: true,
      reason: 'Evento de autenticação roteado para Brevo'
    };
  }
  if (normalized.startsWith('SECURITY_')) {
    return {
      eventType: normalized,
      provider: 'sendpulse',
      category: 'SECURITY',
      priority: 'HIGH',
      immutableSender: false,
      fallbackProvider: 'brevo',
      sendEmail: true,
      reason: 'Evento de segurança de conta roteado para SendPulse'
    };
  }
  if (
    normalized.startsWith('TICKET_') ||
    normalized.startsWith('STAGE_') ||
    normalized.startsWith('TASK_') ||
    normalized.startsWith('PIPELINE_') ||
    normalized.startsWith('SCAN_') ||
    normalized.startsWith('DEADLINE_')
  ) {
    return {
      eventType: normalized,
      provider: 'sender',
      category: 'SCAN_PIPELINE',
      priority: 'HIGH',
      immutableSender: true,
      fallbackProvider: null,
      sendEmail: true,
      reason: 'Regra I: Evento operacional Scans/Staff/Tickets exclusivo no Sender'
    };
  }

  return {
    eventType: normalized || 'UNKNOWN',
    provider: 'brevo',
    category: 'AUTH',
    priority: 'NORMAL',
    immutableSender: false,
    fallbackProvider: 'sendpulse',
    sendEmail: true,
    reason: 'Fallback seguro de rota não classificada para Brevo'
  };
}

/**
 * Infers the provider for legacy outbox rows created before the `provider` and
 * `event_type` columns existed, preserving Rule I (Scans/Staff/Tickets -> Sender).
 */
export function inferLegacyOutboxRouting(row: {
  provider?: string | null;
  event_type?: string | null;
  scan_id?: string | null;
  subject?: string | null;
  idempotency_key?: string | null;
}): { provider: EmailProviderId; eventType: string; immutableSender: boolean } {
  if (row.event_type) {
    const route = resolveEmailRoute(row.event_type, { scanId: row.scan_id ?? undefined });
    if (route.immutableSender) {
      return { provider: 'sender', eventType: route.eventType, immutableSender: true };
    }
    if (row.provider === 'brevo' || row.provider === 'sendpulse' || row.provider === 'sender') {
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

  if (
    subj.includes('alerta de segurança') ||
    subj.includes('autenticação em duas etapas') ||
    subj.includes('códigos de recuperação') ||
    subj.includes('inscrição recebida') ||
    subj.includes('inscrição foi aprovada')
  ) {
    if (row.provider === 'brevo' || row.provider === 'sendpulse') {
      return { provider: row.provider, eventType: 'LEGACY_SECURITY_OR_RECRUIT', immutableSender: false };
    }
    return { provider: 'sendpulse', eventType: 'LEGACY_SECURITY_OR_RECRUIT', immutableSender: false };
  }

  if (row.provider === 'brevo' || row.provider === 'sendpulse' || row.provider === 'sender') {
    return {
      provider: row.provider,
      eventType: 'LEGACY_OUTBOX',
      immutableSender: row.provider === 'sender' && SENDER_IMMUTABLE_CATEGORIES.has('ADMIN')
    };
  }

  return { provider: 'brevo', eventType: 'LEGACY_OUTBOX', immutableSender: false };
}
