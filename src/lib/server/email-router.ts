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
  fallbackProvider: EmailProviderId | null;
  fallbackChain: readonly EmailProviderId[];
  sendEmail: boolean;
  reason: string;
}

/**
 * Legacy consolidated aliases preserved ONLY for inference over historical
 * pre-closure rows in outbox tables. Never exposed as active catalog events.
 */
export const CONSOLIDATED_EVENT_ALIASES: Readonly<Record<string, string>> = {
  PIPELINE_STAGE_AVAILABLE: 'STAGE_READY',
  REWORK: 'STAGE_DEVOLVED'
};

const PUBLIC_BOUNDARY_CATEGORIES = new Set<EmailCategory>(['AUTH', 'SECURITY', 'RECRUITMENT_EXTERNAL']);
const OPERATIONAL_BOUNDARY_CATEGORIES = new Set<EmailCategory>([
  'SCAN_PIPELINE',
  'SCAN_CHAT',
  'RECRUITMENT_INTERNAL',
  'STAFF_TICKETS',
  'MODERATION',
  'ADMIN'
]);

function routeEntry(
  provider: EmailProviderId,
  category: EmailCategory,
  priority: EmailDispatchPriority,
  fallbackChain: readonly EmailProviderId[],
  sendEmail: boolean,
  reason: string
): Omit<EmailRouteDecision, 'eventType'> {
  return {
    provider,
    category,
    priority,
    fallbackProvider: fallbackChain[0] ?? null,
    fallbackChain,
    sendEmail,
    reason
  };
}

const BASE_ROUTES: Record<string, Omit<EmailRouteDecision, 'eventType'>> = {
  // -------------------------------------------------------------------------
  // 1. BREVO (6 ativos) — Auth Crítica & Recrutamento Público (100k contatos, 300/dia)
  // -------------------------------------------------------------------------
  AUTH_CONFIRMATION: routeEntry(
    'brevo',
    'AUTH',
    'CRITICAL',
    ['resend', 'sendpulse'],
    true,
    'Confirmação de cadastro para destinatários únicos ilimitados (100k contatos Brevo; fallback Resend/SendPulse)'
  ),
  AUTH_RECOVERY: routeEntry(
    'brevo',
    'AUTH',
    'CRITICAL',
    ['resend', 'sendpulse'],
    true,
    'Recuperação de senha com prioridade crítica sem teto de 1.000 contatos'
  ),
  AUTH_EMAIL_CHANGE: routeEntry(
    'brevo',
    'AUTH',
    'CRITICAL',
    ['resend', 'sendpulse'],
    true,
    'Confirmação de novo e-mail de acesso à conta'
  ),
  APPLICATION_RECEIVED: routeEntry(
    'brevo',
    'RECRUITMENT_EXTERNAL',
    'NORMAL',
    ['resend', 'sendpulse'],
    true,
    'Recibo externo ao candidato com base pública ampla (isolado do limite de 1k contatos do Mailjet)'
  ),
  APPLICATION_APPROVED: routeEntry(
    'brevo',
    'RECRUITMENT_EXTERNAL',
    'HIGH',
    ['resend', 'sendpulse'],
    true,
    'Comunicação externa ao candidato aprovado'
  ),
  APPLICATION_UPDATE: routeEntry(
    'brevo',
    'RECRUITMENT_EXTERNAL',
    'NORMAL',
    ['resend', 'sendpulse'],
    true,
    'Atualização externa ao candidato sobre inscrição em Scan'
  ),

  // -------------------------------------------------------------------------
  // 2. RESEND (7 ativos) — Segurança da Conta (sa-east-1, idempotência nativa, zero tracking)
  // -------------------------------------------------------------------------
  ACCOUNT_EMAIL_CHANGE_NOTICE: routeEntry(
    'resend',
    'SECURITY',
    'HIGH',
    ['brevo', 'sendpulse'],
    true,
    'Aviso obrigatório ao endereço antigo em sa-east-1 com Idempotency-Key nativa e sem tracking'
  ),
  SECURITY_PASSWORD_CHANGED: routeEntry(
    'resend',
    'SECURITY',
    'HIGH',
    ['brevo', 'sendpulse'],
    true,
    'Alerta de segurança de alteração de senha com entrega rápida em São Paulo'
  ),
  SECURITY_2FA_ENABLED: routeEntry(
    'resend',
    'SECURITY',
    'HIGH',
    ['brevo', 'sendpulse'],
    true,
    'Alerta de segurança de ativação de 2FA sem click/open tracking'
  ),
  SECURITY_2FA_DISABLED: routeEntry(
    'resend',
    'SECURITY',
    'HIGH',
    ['brevo', 'sendpulse'],
    true,
    'Alerta de segurança de desativação de 2FA'
  ),
  SECURITY_RECOVERY_CODES_REGENERATED: routeEntry(
    'resend',
    'SECURITY',
    'HIGH',
    ['brevo', 'sendpulse'],
    true,
    'Alerta de regeneração de códigos de recuperação 2FA'
  ),
  ACCOUNT_STATUS_CHANGED: routeEntry(
    'resend',
    'SECURITY',
    'HIGH',
    ['brevo', 'sendpulse'],
    true,
    'Aviso administrativo de suspensão ou reativação da conta'
  ),
  SECURITY_SESSIONS_REVOKED: routeEntry(
    'resend',
    'SECURITY',
    'HIGH',
    ['brevo', 'sendpulse'],
    true,
    'Alerta de segurança de revogação forçada de sessões'
  ),

  // -------------------------------------------------------------------------
  // 3. SENDPULSE (9 ativos) — Pipeline Editorial de Alto Volume das Scans (12k/mês, 400/dia, 50/h)
  // -------------------------------------------------------------------------
  STAGE_READY: routeEntry(
    'sendpulse',
    'SCAN_PIPELINE',
    'HIGH',
    ['mailjet'],
    true,
    'Pipeline de maior fan-out alocado na maior franquia mensal gratuita (12.000/mês SendPulse; fallback Mailjet)'
  ),
  STAGE_DEVOLVED: routeEntry(
    'sendpulse',
    'SCAN_PIPELINE',
    'HIGH',
    ['mailjet'],
    true,
    'Devolução de etapa para retrabalho ou autodrop'
  ),
  TASK_ASSIGNED: routeEntry(
    'sendpulse',
    'SCAN_PIPELINE',
    'HIGH',
    ['mailjet'],
    true,
    'Atribuição, repasse ou reabertura direta de tarefa editorial'
  ),
  DEADLINE_WARNING: routeEntry(
    'sendpulse',
    'SCAN_PIPELINE',
    'HIGH',
    ['mailjet'],
    true,
    'Lembrete inteligente de prazo próximo nas Scans'
  ),
  TASK_REMINDER_STALE: routeEntry(
    'sendpulse',
    'SCAN_PIPELINE',
    'NORMAL',
    ['mailjet'],
    true,
    'Lembrete automático de tarefa inativa para o responsável'
  ),
  STAGE_UNCLAIMED_REMINDER: routeEntry(
    'sendpulse',
    'SCAN_PIPELINE',
    'NORMAL',
    ['mailjet'],
    true,
    'Alerta à liderança sobre etapa disponível sem responsável por 3+ dias'
  ),
  QC_ISSUE: routeEntry(
    'sendpulse',
    'SCAN_PIPELINE',
    'HIGH',
    ['mailjet'],
    true,
    'Apontamento crítico de controle de qualidade (QC)'
  ),
  MENTION: routeEntry(
    'sendpulse',
    'SCAN_CHAT',
    'HIGH',
    ['mailjet'],
    true,
    'Menção direta no chat/mural interno da Scan'
  ),
  ROLE_MENTION: routeEntry(
    'sendpulse',
    'SCAN_CHAT',
    'HIGH',
    ['mailjet'],
    true,
    'Menção de cargo no chat interno da Scan (fan-out por cargo absorvido pela cota de 12k/mês)'
  ),

  // -------------------------------------------------------------------------
  // 4. MAILJET (14 ativos) — Grupos Recorrentes de Staff, Tickets, Moderação, Gestão Scan & Admin (200/dia, < 1k contatos)
  // -------------------------------------------------------------------------
  APPLICATION: routeEntry(
    'mailjet',
    'RECRUITMENT_INTERNAL',
    'NORMAL',
    ['sendpulse'],
    true,
    'Alerta interno aos líderes da Scan sobre nova inscrição (grupo limitado e recorrente < 1k contatos)'
  ),
  SCAN_INVITE: routeEntry(
    'mailjet',
    'SCAN_PIPELINE',
    'HIGH',
    ['sendpulse'],
    true,
    'Convite direto para membro integrar equipe da Scan (TrackClicks/TrackOpens disabled no Mailjet)'
  ),
  SCAN_ROLE_UPDATED: routeEntry(
    'mailjet',
    'SCAN_PIPELINE',
    'NORMAL',
    ['sendpulse'],
    true,
    'Alteração de cargo ou posição editorial na Scan'
  ),
  SCAN_MEMBER_REMOVED: routeEntry(
    'mailjet',
    'SCAN_PIPELINE',
    'HIGH',
    ['sendpulse'],
    true,
    'Notificação de desligamento de membro da equipe da Scan'
  ),
  SCAN_OWNERSHIP_TRANSFER: routeEntry(
    'mailjet',
    'SCAN_PIPELINE',
    'HIGH',
    ['sendpulse'],
    true,
    'Solicitação ou conclusão de transferência de posse da Scan'
  ),
  MURAL_POST: routeEntry(
    'mailjet',
    'SCAN_CHAT',
    'HIGH',
    ['sendpulse'],
    true,
    'Aviso importante ou fixado pela liderança no mural interno da Scan'
  ),
  STAFF_ROLE_UPDATED: routeEntry(
    'mailjet',
    'STAFF_TICKETS',
    'HIGH',
    ['sendpulse', 'resend'],
    true,
    'Promoção, alteração ou remoção de cargo da Staff do site'
  ),
  TICKET_SCAN_APPLICATION: routeEntry(
    'mailjet',
    'STAFF_TICKETS',
    'HIGH',
    ['sendpulse', 'resend'],
    true,
    'Ticket administrativo de cadastro de nova Scan para Admins/Moderadores'
  ),
  TICKET_MODERATION: routeEntry(
    'mailjet',
    'MODERATION',
    'HIGH',
    ['sendpulse', 'resend'],
    true,
    'Denúncia sigilosa de moderação restrita a Admins/Moderadores'
  ),
  TICKET_REPORT: routeEntry(
    'mailjet',
    'STAFF_TICKETS',
    'NORMAL',
    ['sendpulse'],
    true,
    'Ticket de relatório de capítulo/conteúdo para a Staff editorial'
  ),
  TICKET_WORK_REQUEST: routeEntry(
    'mailjet',
    'STAFF_TICKETS',
    'NORMAL',
    ['sendpulse'],
    true,
    'Solicitação de vínculo de obra para Admins/Moderadores'
  ),
  TICKET_ASSIGNED: routeEntry(
    'mailjet',
    'STAFF_TICKETS',
    'HIGH',
    ['sendpulse'],
    true,
    'Atribuição direta de ticket à Staff'
  ),
  SYSTEM: routeEntry(
    'mailjet',
    'ADMIN',
    'NORMAL',
    ['sendpulse'],
    true,
    'Aviso operacional/administrativo direcionado a equipe ou Scan'
  ),
  SYSTEM_ANNOUNCEMENT: routeEntry(
    'mailjet',
    'ADMIN',
    'NORMAL',
    ['sendpulse'],
    true,
    'Comunicado administrativo oficial'
  ),

  // -------------------------------------------------------------------------
  // 5. DISABLED (16 in-app-only types) — Sem envio externo
  // -------------------------------------------------------------------------
  NEW_CHAPTER: routeEntry('brevo', 'DISABLED', 'LOW', [], false, 'Notificação cotidiana de leitor permanece apenas in-app'),
  CHAPTER_PUBLISHED: routeEntry('brevo', 'DISABLED', 'LOW', [], false, 'Notificação cotidiana de leitor permanece apenas in-app'),
  BULK_CHAPTERS: routeEntry('brevo', 'DISABLED', 'LOW', [], false, 'Notificação cotidiana de leitor permanece apenas in-app'),
  NEW_WORK: routeEntry('brevo', 'DISABLED', 'LOW', [], false, 'Notificação cotidiana de leitor permanece apenas in-app'),
  WORK_UPDATED: routeEntry('brevo', 'DISABLED', 'LOW', [], false, 'Notificação cotidiana de leitor permanece apenas in-app'),
  REPLY_COMMENT: routeEntry('brevo', 'DISABLED', 'LOW', [], false, 'Resposta em comentário público permanece apenas in-app'),
  COMMENT: routeEntry('brevo', 'DISABLED', 'LOW', [], false, 'Comentário público permanece apenas in-app'),
  REPLY_CHAT: routeEntry('sendpulse', 'DISABLED', 'LOW', [], false, 'Resposta simples de chat sem menção permanece apenas in-app'),
  LEVEL_UP: routeEntry('brevo', 'DISABLED', 'LOW', [], false, 'Progressão/XP permanece apenas in-app'),
  ACHIEVEMENT: routeEntry('brevo', 'DISABLED', 'LOW', [], false, 'Conquista permanece apenas in-app'),
  LIKE: routeEntry('brevo', 'DISABLED', 'LOW', [], false, 'Curtida permanece apenas in-app'),
  REACTION: routeEntry('brevo', 'DISABLED', 'LOW', [], false, 'Reação permanece apenas in-app'),
  GENERIC: routeEntry('brevo', 'DISABLED', 'LOW', [], false, 'Evento genérico sem envio externo'),
  SECURITY_EMAIL_CHANGED: routeEntry(
    'resend',
    'DISABLED',
    'LOW',
    [],
    false,
    'Espelho in-app dedup; o e-mail obrigatório sai exclusivamente via ACCOUNT_EMAIL_CHANGE_NOTICE'
  ),
  DEADLINE_EXTENDED: routeEntry(
    'sendpulse',
    'DISABLED',
    'LOW',
    [],
    false,
    'Prorrogação de prazo não exige ação imediata e permanece apenas in-app para evitar ruído operacional'
  ),
  SCAN_CHAPTER_PUBLISHED: routeEntry(
    'mailjet',
    'DISABLED',
    'LOW',
    [],
    false,
    'Celebração informativa de publicação à equipe permanece in-app, evitando fan-out desnecessário'
  )
};

export const EMAIL_EVENT_ROUTES: Readonly<Record<string, Omit<EmailRouteDecision, 'eventType'>>> = BASE_ROUTES;

/**
 * Hard multi-provider protection boundaries:
 * 1) Never allow public/unbounded-recipient flows (AUTH, SECURITY, RECRUITMENT_EXTERNAL)
 *    to touch Mailjet (which suspends sending at >1,000 stored contacts).
 * 2) Never allow operational/Scan/Staff flows to consume Brevo's reserved 300/day public auth pool.
 */
export function isProviderAllowedForCategory(category: EmailCategory, provider: EmailProviderId): boolean {
  if (category === 'DISABLED') return true;
  if (PUBLIC_BOUNDARY_CATEGORIES.has(category)) {
    return provider !== 'mailjet';
  }
  if (OPERATIONAL_BOUNDARY_CATEGORIES.has(category)) {
    return provider !== 'brevo';
  }
  return true;
}

export function assertProviderPolicyBoundary(
  eventType: string,
  selectedProvider: EmailProviderId,
  ctx?: { scanId?: string | null; entityType?: string | null }
): void {
  const route = resolveEmailRoute(eventType, ctx);
  if (!route.sendEmail) return;
  if (!isProviderAllowedForCategory(route.category, selectedProvider)) {
    throw new Error(`PROVIDER_POLICY_BOUNDARY_VIOLATION:${route.eventType}:${route.category}:${selectedProvider}`);
  }
}

export function resolveEmailRoute(
  eventType: string,
  ctx?: { scanId?: string | null; entityType?: string | null }
): EmailRouteDecision {
  const normalized = String(eventType || '').trim().toUpperCase();

  // Fail-closed contextual chat/mural mentions: only authorized internal Scan contexts may send external email.
  if (normalized === 'MENTION' || normalized === 'ROLE_MENTION') {
    const isAllowedInternal = Boolean(ctx?.scanId) && ctx?.entityType !== 'COMMENT';
    if (!isAllowedInternal) {
      return {
        eventType: normalized,
        ...routeEntry(
          'sendpulse',
          'DISABLED',
          'LOW',
          [],
          false,
          'Menção em comentário público ou sem contexto interno da Scan permanece apenas in-app'
        )
      };
    }
    return {
      eventType: normalized,
      ...BASE_ROUTES[normalized]
    };
  }

  // Contextual guard for MURAL_POST: must belong to internal Scan mural, never public comments.
  if (normalized === 'MURAL_POST') {
    if (ctx && (('scanId' in ctx && !ctx.scanId) || ctx.entityType === 'COMMENT')) {
      return {
        eventType: normalized,
        ...routeEntry('mailjet', 'DISABLED', 'LOW', [], false, 'Publicação pública ou sem scanId permanece apenas in-app')
      };
    }
    return { eventType: normalized, ...BASE_ROUTES.MURAL_POST };
  }

  if (normalized === 'LEGACY_SCAN_OR_STAFF') {
    return {
      eventType: normalized,
      ...routeEntry(
        'sendpulse',
        'ADMIN',
        'NORMAL',
        ['mailjet'],
        true,
        'Compatibilidade de linha legada Scans/Staff migrada do Sender para SendPulse/Mailjet'
      )
    };
  }

  const base = BASE_ROUTES[normalized];
  if (base) {
    return { eventType: normalized, ...base };
  }

  return {
    eventType: normalized || 'UNKNOWN',
    ...routeEntry('brevo', 'DISABLED', 'LOW', [], false, 'Evento desconhecido ou não classificado bloqueado por padrão (fail-closed)')
  };
}

export function inferLegacyOutboxRouting(row: {
  provider?: string | null;
  event_type?: string | null;
  scan_id?: string | null;
  subject?: string | null;
  idempotency_key?: string | null;
}): { provider: EmailProviderId; eventType: string } {
  if (row.event_type) {
    const raw = String(row.event_type).trim().toUpperCase();
    const mapped = CONSOLIDATED_EVENT_ALIASES[raw] || raw;
    const route = resolveEmailRoute(mapped, { scanId: row.scan_id ?? undefined });
    if (
      route.sendEmail &&
      (row.provider === 'brevo' || row.provider === 'sendpulse' || row.provider === 'mailjet' || row.provider === 'resend') &&
      isProviderAllowedForCategory(route.category, row.provider)
    ) {
      return { provider: row.provider, eventType: route.eventType };
    }
    return { provider: route.provider, eventType: route.eventType };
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
    subj.includes('comunicado oficial') ||
    row.provider === 'sender'
  ) {
    return { provider: 'sendpulse', eventType: 'LEGACY_SCAN_OR_STAFF' };
  }

  if (subj.includes('alerta de segurança') || subj.includes('autenticação em duas etapas') || subj.includes('códigos de recuperação')) {
    return { provider: 'resend', eventType: 'SECURITY_PASSWORD_CHANGED' };
  }
  if (subj.includes('inscrição recebida')) {
    return { provider: 'brevo', eventType: 'APPLICATION_RECEIVED' };
  }
  if (subj.includes('inscrição foi aprovada')) {
    return { provider: 'brevo', eventType: 'APPLICATION_APPROVED' };
  }

  return { provider: 'brevo', eventType: 'UNKNOWN_LEGACY_OUTBOX' };
}
