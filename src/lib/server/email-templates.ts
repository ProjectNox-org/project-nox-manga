export interface EmailTemplateParams {
  type: string;
  title: string;
  body: string;
  deepLink: string;
  context?: string | null;
  recipientName?: string;
  actorName?: string;
  baseUrl?: string;
  meta?: Record<string, string>;
  ctaLabel?: string;
  securityNotice?: string;
}

export interface RenderedEmail {
  subject: string;
  html: string;
  text: string;
}

/**
 * Escapes HTML characters safely for email templates.
 */
export function escapeHtml(str: string): string {
  if (!str) return '';
  return String(str)
    .replace(/&/g, '&amp;')
    .replace(/</g, '&lt;')
    .replace(/>/g, '&gt;')
    .replace(/"/g, '&quot;')
    .replace(/'/g, '&#039;');
}

/**
 * Generates an authoritative, responsive, dark-mode resilient transactional email
 * following the Project Nox visual identity standards.
 */
export function generateEmailHtml({
  type,
  title,
  body,
  deepLink = '/',
  context,
  recipientName,
  actorName,
  baseUrl = 'https://projectnox.org',
  meta,
  ctaLabel: customCtaLabel,
  securityNotice
}: EmailTemplateParams): RenderedEmail {
  const cleanRecipientName = typeof recipientName === 'string' ? recipientName.trim() : '';
  const safeLink = (deepLink || '/').trim() || '/';
  const fullUrl = safeLink.startsWith('http')
    ? safeLink
    : `${baseUrl.replace(/\/$/, '')}${safeLink.startsWith('/') ? '' : '/'}${safeLink}`;

  // Default color tokens (Project Nox Brand Identity)
  let badgeColor: string;
  let badgeBg: string;
  let badgeBorder: string;
  let badgeText: string;
  let defaultSubject: string;
  let defaultCtaLabel: string;
  let headerNotice: string | null = null;

  switch (type) {
    // -------------------------------------------------------------------------
    // 1. Central de Tickets & Moderação Administrativa
    // -------------------------------------------------------------------------
    case 'TICKET_REPORT':
      badgeColor = '#f59e0b'; // Amber / Orange
      badgeBg = 'rgba(245, 158, 11, 0.14)';
      badgeBorder = 'rgba(245, 158, 11, 0.4)';
      badgeText = 'RELATÓRIO DE CONTEÚDO';
      defaultSubject = `[Project Nox] Relatório de Conteúdo: ${context || title}`;
      defaultCtaLabel = 'Verificar Relatório no Painel';
      headerNotice = 'Ação administrativa necessária para a Staff do Site';
      break;

    case 'TICKET_SCAN_APPLICATION':
      badgeColor = '#dfc28d'; // Nox Gold
      badgeBg = 'rgba(223, 194, 141, 0.14)';
      badgeBorder = 'rgba(223, 194, 141, 0.45)';
      badgeText = 'INSCRIÇÃO DE SCAN';
      defaultSubject = `[Project Nox] Nova Parceria de Scan: ${context || title}`;
      defaultCtaLabel = 'Revisar Inscrição no Painel';
      headerNotice = 'Candidatura de parceria aguardando homologação global';
      break;

    case 'TICKET_MODERATION':
      badgeColor = '#ef4444'; // Red
      badgeBg = 'rgba(239, 68, 68, 0.14)';
      badgeBorder = 'rgba(239, 68, 68, 0.4)';
      badgeText = 'OCORRÊNCIA DE MODERAÇÃO';
      defaultSubject = `[Project Nox] Moderação de Conteúdo: ${context || title}`;
      defaultCtaLabel = 'Analisar Ocorrência no Painel';
      headerNotice = 'Denúncia de conduta submetida para avaliação administrativa';
      break;

    // -------------------------------------------------------------------------
    // 2. Scans e Pipeline de Produção de Capítulos
    // -------------------------------------------------------------------------
    case 'TASK_ASSIGNED':
      badgeColor = '#8b5cf6'; // Violet
      badgeBg = 'rgba(139, 92, 246, 0.14)';
      badgeBorder = 'rgba(139, 92, 246, 0.4)';
      badgeText = 'TAREFA DE PRODUÇÃO';
      defaultSubject = `[Scan] Nova Tarefa Atribuída: ${context ? context + ' — ' : ''}${title}`;
      defaultCtaLabel = 'Abrir Tarefa no Painel da Scan';
      headerNotice = 'Atribuição operacional na equipe de produção';
      break;

    case 'STAGE_READY':
      badgeColor = '#6366f1'; // Indigo
      badgeBg = 'rgba(99, 102, 241, 0.14)';
      badgeBorder = 'rgba(99, 102, 241, 0.4)';
      badgeText = 'ETAPA DISPONÍVEL';
      defaultSubject = `[Scan] Etapa Pronta para Produção: ${context ? context + ' — ' : ''}${title}`;
      defaultCtaLabel = 'Reivindicar Etapa no Pipeline';
      headerNotice = 'Etapa liberada para reivindicação no pipeline';
      break;

    case 'PIPELINE_STAGE_AVAILABLE':
      badgeColor = '#6366f1'; // Indigo
      badgeBg = 'rgba(99, 102, 241, 0.14)';
      badgeBorder = 'rgba(99, 102, 241, 0.4)';
      badgeText = 'FILA DE PRODUÇÃO';
      defaultSubject = `[Scan] Nova Etapa na Fila: ${context ? context + ' — ' : ''}${title}`;
      defaultCtaLabel = 'Abrir Fila de Produção';
      headerNotice = 'Nova etapa editorial aguardando um responsável na equipe';
      break;

    case 'DEADLINE_WARNING':
      badgeColor = '#f59e0b'; // Amber
      badgeBg = 'rgba(245, 158, 11, 0.14)';
      badgeBorder = 'rgba(245, 158, 11, 0.4)';
      badgeText = 'PRAZO PRÓXIMO';
      defaultSubject = `[Scan] Lembrete de Prazo: ${context ? context + ' — ' : ''}${title}`;
      defaultCtaLabel = 'Ver Calendário de Entregas';
      headerNotice = 'Atenção ao prazo da sua etapa de produção na scan';
      break;

    case 'DEADLINE_EXTENDED':
      badgeColor = '#38bdf8'; // Sky
      badgeBg = 'rgba(56, 189, 248, 0.14)';
      badgeBorder = 'rgba(56, 189, 248, 0.4)';
      badgeText = 'PRAZO PRORROGADO';
      defaultSubject = `[Scan] Prazo Prorrogado: ${context ? context + ' — ' : ''}${title}`;
      defaultCtaLabel = 'Acompanhar Etapa no Painel';
      headerNotice = 'Atualização de cronograma na produção do capítulo';
      break;

    case 'STAGE_DEVOLVED':
      badgeColor = '#f97316'; // Orange
      badgeBg = 'rgba(249, 115, 22, 0.14)';
      badgeBorder = 'rgba(249, 115, 22, 0.4)';
      badgeText = 'ETAPA DEVOLVIDA';
      defaultSubject = `[Scan] Etapa Devolvida à Fila: ${context ? context + ' — ' : ''}${title}`;
      defaultCtaLabel = 'Ver Pipeline da Scan';
      headerNotice = 'Uma etapa retornou à fila por expiração ou devolução';
      break;

    case 'TASK_REMINDER_STALE':
      badgeColor = '#f59e0b'; // Amber
      badgeBg = 'rgba(245, 158, 11, 0.14)';
      badgeBorder = 'rgba(245, 158, 11, 0.4)';
      badgeText = 'LEMBRETE DE TAREFA';
      defaultSubject = `[Scan] Lembrete: Tarefa em Andamento — ${context ? context + ' — ' : ''}${title}`;
      defaultCtaLabel = 'Continuar Trabalho no Painel';
      headerNotice = 'Acompanhamento de produção da sua equipe de scan';
      break;

    case 'STAGE_UNCLAIMED_REMINDER':
      badgeColor = '#f59e0b'; // Amber
      badgeBg = 'rgba(245, 158, 11, 0.14)';
      badgeBorder = 'rgba(245, 158, 11, 0.4)';
      badgeText = 'ETAPA AGUARDANDO RESPONSÁVEL';
      defaultSubject = `[Scan] Etapa Aguardando Responsável: ${context ? context + ' — ' : ''}${title}`;
      defaultCtaLabel = 'Assumir Etapa no Pipeline';
      headerNotice = 'Capítulo disponível aguardando início de produção na scan';
      break;

    case 'SCAN_INVITE':
      badgeColor = '#dfc28d'; // Nox Gold
      badgeBg = 'rgba(223, 194, 141, 0.14)';
      badgeBorder = 'rgba(223, 194, 141, 0.45)';
      badgeText = 'CONVITE PARA EQUIPE';
      defaultSubject = `[Scan] Convite para a Equipe: ${context || title}`;
      defaultCtaLabel = 'Ver Convite no Painel da Scan';
      headerNotice = 'Convite oficial para integrar a equipe de uma Scan';
      break;

    case 'SCAN_ROLE_UPDATED':
      badgeColor = '#8b5cf6'; // Violet
      badgeBg = 'rgba(139, 92, 246, 0.14)';
      badgeBorder = 'rgba(139, 92, 246, 0.4)';
      badgeText = 'CARGOS ATUALIZADOS';
      defaultSubject = `[Scan] Cargos Atualizados: ${context || title}`;
      defaultCtaLabel = 'Acessar Painel da Scan';
      headerNotice = 'Atualização de funções e permissões editoriais na equipe';
      break;

    case 'QC_ISSUE':
      badgeColor = '#f43f5e'; // Rose / QC Alert
      badgeBg = 'rgba(244, 63, 94, 0.14)';
      badgeBorder = 'rgba(244, 63, 94, 0.4)';
      badgeText = 'CONTROLE DE QUALIDADE';
      defaultSubject = `[Scan] Revisão de QC Pendente: ${context ? context + ' — ' : ''}${title}`;
      defaultCtaLabel = 'Verificar Observações de QC';
      headerNotice = 'Revisão e apontamentos de qualidade do capítulo';
      break;

    case 'REWORK':
      badgeColor = '#ef4444'; // Red Rework
      badgeBg = 'rgba(239, 68, 68, 0.14)';
      badgeBorder = 'rgba(239, 68, 68, 0.4)';
      badgeText = 'RETRABALHO SOLICITADO';
      defaultSubject = `[Scan] Retrabalho Solicitado no Capítulo: ${context ? context + ' — ' : ''}${title}`;
      defaultCtaLabel = 'Ver Instruções de Retrabalho';
      headerNotice = 'Retrabalho obrigatório antes da aprovação final';
      break;

    case 'APPLICATION':
      badgeColor = '#ec4899'; // Pink
      badgeBg = 'rgba(236, 72, 153, 0.14)';
      badgeBorder = 'rgba(236, 72, 153, 0.4)';
      badgeText = 'RECRUTAMENTO DE SCAN';
      defaultSubject = `[Scan] Nova Candidatura de Membro: ${context ? context + ' — ' : ''}${title}`;
      defaultCtaLabel = 'Avaliar Candidatura na Scan';
      headerNotice = 'Nova inscrição de membro recebida para a equipe';
      break;

    case 'APPLICATION_RECEIVED':
      badgeColor = '#818cf8'; // Indigo
      badgeBg = 'rgba(129, 140, 248, 0.14)';
      badgeBorder = 'rgba(129, 140, 248, 0.4)';
      badgeText = 'INSCRIÇÃO RECEBIDA';
      defaultSubject = `[Project Nox] Inscrição recebida${context ? ` — ${context}` : ''}`;
      defaultCtaLabel = 'Acompanhar na Página da Scan';
      headerNotice = 'Sua candidatura foi registrada e aguarda avaliação pela equipe';
      break;

    case 'APPLICATION_APPROVED':
      badgeColor = '#10b981'; // Emerald
      badgeBg = 'rgba(16, 185, 129, 0.14)';
      badgeBorder = 'rgba(16, 185, 129, 0.4)';
      badgeText = 'INSCRIÇÃO APROVADA';
      defaultSubject = `[Project Nox] Parabéns! Sua inscrição foi aprovada${context ? ` — ${context}` : ''}`;
      defaultCtaLabel = 'Acessar Painel da Equipe';
      headerNotice = 'Bem-vindo(a) à equipe de produção no Project Nox';
      break;

    case 'APPLICATION_UPDATE':
      badgeColor = '#10b981'; // Emerald
      badgeBg = 'rgba(16, 185, 129, 0.14)';
      badgeBorder = 'rgba(16, 185, 129, 0.4)';
      badgeText = 'RESPOSTA DE RECRUTAMENTO';
      defaultSubject = `[Scan] Atualização da sua Candidatura: ${context ? context + ' — ' : ''}${title}`;
      defaultCtaLabel = 'Ver Detalhes da Candidatura';
      headerNotice = 'Atualização oficial do seu processo seletivo';
      break;

    case 'MURAL_POST':
      badgeColor = '#a855f7'; // Purple Mural
      badgeBg = 'rgba(168, 85, 247, 0.14)';
      badgeBorder = 'rgba(168, 85, 247, 0.4)';
      badgeText = 'MURAL DA SCAN';
      defaultSubject = `[Scan] Comunicado no Mural: ${context ? context + ' — ' : ''}${title}`;
      defaultCtaLabel = 'Abrir Mural da Equipe';
      headerNotice = 'Comunicado interno para os membros da equipe';
      break;

    // -------------------------------------------------------------------------
    // 3. Comunidade, Interações e Leitores
    // -------------------------------------------------------------------------
    case 'MENTION':
      badgeColor = '#06b6d4'; // Cyan
      badgeBg = 'rgba(6, 182, 212, 0.14)';
      badgeBorder = 'rgba(6, 182, 212, 0.4)';
      badgeText = 'MENÇÃO NO CHAT';
      defaultSubject = actorName
        ? `${actorName} mencionou você no chat${context ? ` (${context})` : ''} — Project Nox`
        : `Você recebeu uma menção no chat${context ? ` (${context})` : ''} — Project Nox`;
      defaultCtaLabel = 'Abrir Mensagem no Chat';
      headerNotice = 'Você foi citado(a) diretamente no chat interno da equipe';
      break;

    case 'ROLE_MENTION':
      badgeColor = '#14b8a6'; // Teal
      badgeBg = 'rgba(20, 184, 166, 0.14)';
      badgeBorder = 'rgba(20, 184, 166, 0.4)';
      badgeText = 'MENÇÃO DE CARGO';
      defaultSubject = actorName
        ? `${actorName} mencionou seu cargo no Project Nox`
        : `Menção destinada ao seu cargo no Project Nox`;
      defaultCtaLabel = 'Ver Mensagem da Equipe';
      headerNotice = 'Chamado coletivo para a sua função na scan';
      break;

    case 'REPLY_CHAT':
      badgeColor = '#38bdf8'; // Sky Blue
      badgeBg = 'rgba(56, 189, 248, 0.14)';
      badgeBorder = 'rgba(56, 189, 248, 0.4)';
      badgeText = 'RESPOSTA NO CHAT';
      defaultSubject = actorName
        ? `${actorName} respondeu sua mensagem no chat${context ? ` (${context})` : ''} — Project Nox`
        : `Nova resposta para você no chat${context ? ` (${context})` : ''} — Project Nox`;
      defaultCtaLabel = 'Abrir Mensagem no Chat';
      headerNotice = 'Nova resposta direta para você no chat interno da produção';
      break;

    case 'REPLY_COMMENT':
      badgeColor = '#b59af5'; // Nox Purple
      badgeBg = 'rgba(181, 154, 245, 0.14)';
      badgeBorder = 'rgba(181, 154, 245, 0.4)';
      badgeText = 'RESPOSTA EM COMENTÁRIO';
      defaultSubject = actorName
        ? `${actorName} respondeu seu comentário no Project Nox`
        : `Nova resposta no seu comentário no Project Nox`;
      defaultCtaLabel = 'Ver Resposta na Obra';
      headerNotice = 'Novo comentário publicado na sua conversa';
      break;

    case 'NEW_CHAPTER':
    case 'CHAPTER_PUBLISHED':
    case 'BULK_CHAPTERS':
      badgeColor = '#10b981'; // Emerald
      badgeBg = 'rgba(16, 185, 129, 0.14)';
      badgeBorder = 'rgba(16, 185, 129, 0.4)';
      badgeText = type === 'BULK_CHAPTERS' ? 'NOVOS CAPÍTULOS' : 'NOVO CAPÍTULO';
      defaultSubject = `${type === 'BULK_CHAPTERS' ? 'Novos Capítulos' : 'Novo Capítulo'}: ${context ? context + ' — ' : ''}${title}`;
      defaultCtaLabel = 'Ler Capítulo Agora';
      headerNotice = 'Novo lançamento disponível no catálogo oficial';
      break;

    // -------------------------------------------------------------------------
    // 4. Progressão e Conquistas
    // -------------------------------------------------------------------------
    case 'LEVEL_UP':
      badgeColor = '#eab308'; // Level Up Yellow
      badgeBg = 'rgba(234, 179, 8, 0.14)';
      badgeBorder = 'rgba(234, 179, 8, 0.4)';
      badgeText = 'LEVEL UP!';
      defaultSubject = `Parabéns! Você alcançou o Nível ${context || title} no Project Nox!`;
      defaultCtaLabel = 'Ver Meu Perfil e Recompensas';
      headerNotice = 'Evolução de patente reconhecida na comunidade';
      break;

    case 'ACHIEVEMENT':
      badgeColor = '#dfc28d'; // Gold
      badgeBg = 'rgba(223, 194, 141, 0.14)';
      badgeBorder = 'rgba(223, 194, 141, 0.45)';
      badgeText = 'CONQUISTA DESBLOQUEADA';
      defaultSubject = `Nova Conquista: ${title} no Project Nox!`;
      defaultCtaLabel = 'Ver Minhas Conquistas';
      headerNotice = 'Nova insígnia conquistada na sua jornada';
      break;

    case 'SYSTEM':
      badgeColor = '#b59af5';
      badgeBg = 'rgba(181, 154, 245, 0.14)';
      badgeBorder = 'rgba(181, 154, 245, 0.4)';
      badgeText = 'COMUNICADO OFICIAL';
      defaultSubject = `[Project Nox] ${title}`;
      defaultCtaLabel = 'Acessar no Project Nox';
      headerNotice = 'Informativo institucional da administração';
      break;

    // -------------------------------------------------------------------------
    // 5. Autenticação (quando disparado pelo gerador unificado)
    // -------------------------------------------------------------------------
    case 'AUTH_CONFIRMATION':
      badgeColor = '#b59af5';
      badgeBg = 'rgba(181, 154, 245, 0.14)';
      badgeBorder = 'rgba(181, 154, 245, 0.4)';
      badgeText = 'CONFIRMAÇÃO DE CADASTRO';
      defaultSubject = 'Boas-vindas ao Project Nox — Confirme seu e-mail';
      defaultCtaLabel = 'Confirmar Meu E-mail';
      headerNotice = 'Acesso pessoal à plataforma Project Nox';
      break;

    case 'AUTH_RECOVERY':
      badgeColor = '#b59af5';
      badgeBg = 'rgba(181, 154, 245, 0.14)';
      badgeBorder = 'rgba(181, 154, 245, 0.4)';
      badgeText = 'RECUPERAÇÃO DE CONTA';
      defaultSubject = 'Recupere o acesso à sua conta — Project Nox';
      defaultCtaLabel = 'Redefinir Minha Senha';
      headerNotice = 'Segurança e controle de acesso à sua conta';
      break;

    case 'AUTH_EMAIL_CHANGE':
      badgeColor = '#b59af5';
      badgeBg = 'rgba(181, 154, 245, 0.14)';
      badgeBorder = 'rgba(181, 154, 245, 0.4)';
      badgeText = 'ALTERAÇÃO DE E-MAIL';
      defaultSubject = 'Confirme seu novo endereço de e-mail — Project Nox';
      defaultCtaLabel = 'Confirmar Novo E-mail';
      headerNotice = 'Atualização de credenciais de acesso';
      break;

    case 'AUTH_INVITE':
      badgeColor = '#dfc28d';
      badgeBg = 'rgba(223, 194, 141, 0.14)';
      badgeBorder = 'rgba(223, 194, 141, 0.45)';
      badgeText = 'CONVITE DE MEMBRO';
      defaultSubject = 'Você recebeu um convite especial para o Project Nox';
      defaultCtaLabel = 'Aceitar Convite e Acessar';
      headerNotice = 'Acesso exclusivo à comunidade Project Nox';
      break;

    // -------------------------------------------------------------------------
    // 6. Alertas Críticos de Segurança da Conta
    // -------------------------------------------------------------------------
    case 'SECURITY_PASSWORD_CHANGED':
      badgeColor = '#ef4444'; // Red Security Alert
      badgeBg = 'rgba(239, 68, 68, 0.14)';
      badgeBorder = 'rgba(239, 68, 68, 0.4)';
      badgeText = 'ALERTA DE SEGURANÇA';
      defaultSubject = '[Project Nox] Alerta de Segurança: Senha Alterada com Sucesso';
      defaultCtaLabel = 'Verificar Segurança da Minha Conta';
      headerNotice = 'Alteração de credenciais críticas na sua conta';
      break;

    case 'SECURITY_EMAIL_CHANGED':
      badgeColor = '#ef4444'; // Red Security Alert
      badgeBg = 'rgba(239, 68, 68, 0.14)';
      badgeBorder = 'rgba(239, 68, 68, 0.4)';
      badgeText = 'ALERTA DE SEGURANÇA';
      defaultSubject = '[Project Nox] Alerta de Segurança: Endereço de E-mail Alterado';
      defaultCtaLabel = 'Verificar Segurança da Minha Conta';
      headerNotice = 'Alteração do endereço de e-mail principal da sua conta';
      break;

    case 'SECURITY_2FA_ENABLED':
      badgeColor = '#10b981';
      badgeBg = 'rgba(16, 185, 129, 0.14)';
      badgeBorder = 'rgba(16, 185, 129, 0.4)';
      badgeText = 'SEGURANÇA DA CONTA';
      defaultSubject = '[Project Nox] Autenticação em Duas Etapas (2FA) Ativada';
      defaultCtaLabel = 'Gerenciar Segurança da Conta';
      headerNotice = 'Proteção adicional ativada no acesso à sua conta';
      break;

    case 'SECURITY_2FA_DISABLED':
      badgeColor = '#ef4444';
      badgeBg = 'rgba(239, 68, 68, 0.14)';
      badgeBorder = 'rgba(239, 68, 68, 0.4)';
      badgeText = 'ALERTA DE SEGURANÇA';
      defaultSubject = '[Project Nox] Alerta de Segurança: Autenticação 2FA Desativada';
      defaultCtaLabel = 'Revisar Segurança da Minha Conta';
      headerNotice = 'A proteção em duas etapas foi removida da sua conta';
      break;

    case 'SECURITY_RECOVERY_CODES_REGENERATED':
      badgeColor = '#f59e0b';
      badgeBg = 'rgba(245, 158, 11, 0.14)';
      badgeBorder = 'rgba(245, 158, 11, 0.4)';
      badgeText = 'SEGURANÇA DA CONTA';
      defaultSubject = '[Project Nox] Códigos de Recuperação do 2FA Regenerados';
      defaultCtaLabel = 'Verificar Segurança da Minha Conta';
      headerNotice = 'Novos códigos de recuperação foram emitidos e os anteriores invalidados';
      break;

    default:
      badgeColor = '#b59af5';
      badgeBg = 'rgba(181, 154, 245, 0.12)';
      badgeBorder = 'rgba(181, 154, 245, 0.35)';
      badgeText = 'NOTIFICAÇÃO';
      defaultSubject = `[Project Nox] ${title}`;
      defaultCtaLabel = 'Acessar no Project Nox';
      break;
  }

  const subject = defaultSubject;
  const rawCta = (customCtaLabel || defaultCtaLabel).trim();
  // Strip any trailing &rarr;, &amp;rarr;, →, -> or trailing whitespace to avoid double arrows or literal entities
  const cleanCta = rawCta.replace(/(&rarr;|&amp;rarr;|→|->|\s)+$/g, '').trim();
  const ctaButtonHtml = `${escapeHtml(cleanCta)} →`;

  // Render metadata rows if provided
  let metaHtml = '';
  if (meta && Object.keys(meta).length > 0) {
    const rows = Object.entries(meta).map(([key, value]) => `
      <tr>
        <td class="meta-key" style="padding: 9px 12px; font-size: 11px; font-weight: 700; color: #8e8a9c; text-transform: uppercase; letter-spacing: 0.06em; width: 35%; border-bottom: 1px solid #1f2334; vertical-align: top;">
          ${escapeHtml(key)}
        </td>
        <td class="meta-val" style="padding: 9px 12px; font-size: 13.5px; font-weight: 600; color: #f4f1f8; border-bottom: 1px solid #1f2334; vertical-align: top; overflow-wrap: anywhere; word-break: break-word;">
          ${escapeHtml(value)}
        </td>
      </tr>
    `).join('');

    metaHtml = `
      <div style="margin: 0 0 18px 0;">
        <table role="presentation" width="100%" cellspacing="0" cellpadding="0" style="margin: 0; background: #0c0d15; border: 1px solid #202436; border-radius: 8px; overflow: hidden;">
          ${rows}
        </table>
      </div>
    `;
  }

  const currentYear = new Date().getFullYear();
  const cleanBaseUrl = baseUrl.replace(/\/$/, '');
  const logoUrl = `${cleanBaseUrl}/brand/nox-logo-email.png`;
  const isMandatorySecurity = type.startsWith('AUTH_') || type.startsWith('SECURITY_');
  const isLegacyReaderDigest = type === 'NEW_CHAPTER' || type === 'CHAPTER_PUBLISHED' || type === 'BULK_CHAPTERS';
  const preheaderSource = `${badgeText} — ${title}. ${body}`.replace(/\s+/g, ' ').trim();
  const preheaderText = preheaderSource.length > 140 ? `${preheaderSource.slice(0, 137)}...` : preheaderSource;
  const prefsUrl = `${cleanBaseUrl}/me?tab=notifications#preferencias`;

  // Bulletproof HTML email markup (responsive, light/dark resilient, official logo)
  const html = `<!DOCTYPE html>
<html lang="pt-BR" xmlns:v="urn:schemas-microsoft-com:vml" xmlns:o="urn:schemas-microsoft-com:office:office">
<head>
  <meta charset="utf-8">
  <meta name="viewport" content="width=device-width, initial-scale=1.0">
  <meta http-equiv="X-UA-Compatible" content="IE=edge">
  <meta name="color-scheme" content="dark light">
  <meta name="supported-color-schemes" content="dark light">
  <title>${escapeHtml(subject)}</title>
  <!--[if mso]>
  <noscript>
    <xml>
      <o:OfficeDocumentSettings>
        <o:PixelsPerInch>96</o:PixelsPerInch>
      </o:OfficeDocumentSettings>
    </xml>
  </noscript>
  <![endif]-->
  <style>
    :root { color-scheme: dark light; supported-color-schemes: dark light; }
    html, body { margin: 0 auto !important; padding: 0 !important; height: 100% !important; width: 100% !important; background-color: #07080d !important; color: #f8fafc !important; }
    * { -ms-text-size-adjust: 100%; -webkit-text-size-adjust: 100%; }
    div[style*="margin: 16px 0"] { margin: 0 !important; }
    table, td { mso-table-lspace: 0pt !important; mso-table-rspace: 0pt !important; }
    table { border-spacing: 0 !important; border-collapse: collapse !important; table-layout: fixed !important; margin: 0 auto !important; }
    img { -ms-interpolation-mode: bicubic; }
    a { text-decoration: none; }
    @media (prefers-color-scheme: light) {
      .email-outer { background-color: #f1f5f9 !important; }
      .email-container { background-color: #ffffff !important; border-color: #cbd5e1 !important; box-shadow: 0 12px 32px rgba(15, 23, 42, 0.12) !important; }
      .header-cell { background: #121526 !important; border-bottom-color: #272c45 !important; }
      .content-cell { background-color: #ffffff !important; }
      .greeting-text { color: #334155 !important; }
      .greeting-strong { color: #0f172a !important; }
      .main-title { color: #0f172a !important; }
      .body-box { background-color: #f8fafc !important; border-top-color: #cbd5e1 !important; border-right-color: #cbd5e1 !important; border-bottom-color: #cbd5e1 !important; color: #1e293b !important; }
      .meta-table { background-color: #f8fafc !important; border-color: #cbd5e1 !important; }
      .meta-key { color: #475569 !important; border-bottom-color: #e2e8f0 !important; }
      .meta-val { color: #0f172a !important; border-bottom-color: #e2e8f0 !important; }
      .fallback-wrap { border-top-color: #e2e8f0 !important; }
      .fallback-label { color: #475569 !important; }
      .fallback-url { background-color: #f1f5f9 !important; border-color: #cbd5e1 !important; color: #5b21b6 !important; }
      .security-note { background-color: #f8fafc !important; border: 1px solid #e2e8f0 !important; color: #334155 !important; }
      .footer-cell { background-color: #f8fafc !important; border-top-color: #e2e8f0 !important; color: #475569 !important; }
      .footer-tagline { color: #64748b !important; }
      .footer-links { color: #475569 !important; }
      .footer-link { color: #6d28d9 !important; }
    }
    @media only screen and (max-width: 600px) {
      .email-outer { padding: 14px 8px !important; }
      .email-container { width: 100% !important; max-width: 100% !important; border-radius: 12px !important; }
      .header-cell { padding: 24px 16px 18px 16px !important; }
      .content-cell { padding: 22px 16px 26px 16px !important; }
      .footer-cell { padding: 18px 16px !important; }
      .main-title { font-size: 19px !important; }
      .cta-button { display: block !important; width: 100% !important; box-sizing: border-box !important; text-align: center !important; padding: 14px 18px !important; }
    }
  </style>
</head>
<body style="margin: 0; padding: 0; background-color: #07080d; font-family: -apple-system, BlinkMacSystemFont, 'Segoe UI', Roboto, Helvetica, Arial, sans-serif; color: #f8fafc; -webkit-font-smoothing: antialiased;">
  <div style="display: none; max-height: 0; overflow: hidden; opacity: 0; color: transparent; mso-hide: all;">
    ${escapeHtml(preheaderText)}&nbsp;&zwnj;&nbsp;&zwnj;&nbsp;&zwnj;&nbsp;&zwnj;&nbsp;&zwnj;&nbsp;&zwnj;
  </div>
  <!-- Full Screen Wrapper -->
  <table role="presentation" width="100%" cellspacing="0" cellpadding="0" bgcolor="#07080d" class="email-outer" style="background-color: #07080d; min-height: 100vh; padding: 32px 12px;">
    <tr>
      <td align="center" style="padding: 0;">
        <!-- Email Container Card -->
        <table role="presentation" width="100%" class="email-container" cellspacing="0" cellpadding="0" bgcolor="#111422" style="max-width: 580px; background-color: #111422; border: 1px solid #262b42; border-radius: 16px; overflow: hidden; box-shadow: 0 20px 48px rgba(0, 0, 0, 0.65);">
          
          <!-- ============================================================= -->
          <!-- HEADER: Official Symbol + PROJECT (Gold) + NOX (Purple)       -->
          <!-- ============================================================= -->
          <tr>
            <td class="header-cell" bgcolor="#121526" style="padding: 28px 24px 22px 24px; background: linear-gradient(180deg, rgba(139, 92, 246, 0.16) 0%, #121526 100%); border-bottom: 1px solid #23283d; text-align: center;">
              
              <!-- Brand Identity: Official Symbol + PROJECT (Gold) + NOX (Purple) -->
              <table role="presentation" cellspacing="0" cellpadding="0" align="center" style="margin: 0 auto; text-align: center;">
                <tr>
                  <td align="center" style="text-align: center;">
                    <img src="${escapeHtml(logoUrl)}" alt="Project Nox" width="56" height="56" style="display: block; width: 56px; height: 56px; margin: 0 auto 10px auto; border: 0; outline: none; text-decoration: none; border-radius: 12px;" />
                    <div style="font-family: -apple-system, BlinkMacSystemFont, 'Segoe UI', Roboto, Helvetica, Arial, sans-serif; font-size: 12px; font-weight: 800; letter-spacing: 0.28em; color: #dfc28d; text-transform: uppercase; line-height: 1.1; margin: 0 auto; padding-left: 0.28em; text-align: center;">
                      PROJECT
                    </div>
                    <div style="font-family: -apple-system, BlinkMacSystemFont, 'Segoe UI', Roboto, Helvetica, Arial, sans-serif; font-size: 24px; font-weight: 900; letter-spacing: 0.22em; color: #b59af5; text-transform: uppercase; line-height: 1.1; margin: 4px auto 0 auto; padding-left: 0.22em; text-align: center;">
                      NOX
                    </div>
                  </td>
                </tr>
              </table>

              <!-- Category Badge / Pill: Centered directly below the brand lockup -->
              <div style="margin: 18px auto 0 auto; text-align: center;">
                <span style="display: inline-block; background-color: ${badgeBg}; border: 1px solid ${badgeBorder}; border-radius: 9999px; padding: 6px 16px; font-family: -apple-system, BlinkMacSystemFont, 'Segoe UI', Roboto, Helvetica, Arial, sans-serif; font-size: 11px; font-weight: 800; color: ${badgeColor === '#10b981' ? '#34d399' : badgeColor}; text-transform: uppercase; letter-spacing: 0.08em; line-height: 1.2;">
                  ${badgeText}
                </span>
              </div>

              ${headerNotice ? `
              <div style="margin: 12px auto 0 auto; font-size: 12px; color: #cbd5e1; text-align: center; max-width: 440px; line-height: 1.45;">
                ${escapeHtml(headerNotice)}
              </div>
              ` : ''}

            </td>
          </tr>

          <!-- ============================================================= -->
          <!-- BODY: Main Content Block                                       -->
          <!-- ============================================================= -->
          <tr>
            <td class="content-cell" style="padding: 30px 32px 32px 32px;">
              
              <!-- Personalized Greeting -->
              <p class="greeting-text" style="margin: 0 0 14px 0; font-size: 15px; color: #cbd5e1; line-height: 1.5; overflow-wrap: anywhere; word-break: break-word;">
                ${cleanRecipientName
                  ? `Olá, <strong class="greeting-strong" style="color: #ffffff; font-weight: 700; overflow-wrap: anywhere; word-break: break-word;">${escapeHtml(cleanRecipientName)}</strong>,`
                  : 'Olá,'}
              </p>

              <!-- Main Title -->
              <h1 class="main-title" style="margin: 0 0 16px 0; font-size: 21px; font-weight: 800; color: #ffffff; line-height: 1.35; letter-spacing: -0.01em; overflow-wrap: anywhere; word-break: break-word;">
                ${escapeHtml(title)}
              </h1>

              <!-- Context Capsule (When Applicable) -->
              ${context ? `
              <div style="margin: 0 0 18px 0; display: inline-block; background: #1b2038; border: 1px solid rgba(181, 154, 245, 0.35); padding: 6px 12px; border-radius: 6px; font-size: 12px; color: #e2d9fb; font-weight: 700; letter-spacing: 0.02em; overflow-wrap: anywhere; word-break: break-word;">
                ${escapeHtml(context)}
              </div>
              ` : ''}

              <!-- Key Metadata Rows (If provided) -->
              ${metaHtml.replace('style="margin: 0; background: #0c0d15; border: 1px solid #202436; border-radius: 8px; overflow: hidden;"', 'class="meta-table" style="margin: 0; background: #0d101c; border: 1px solid #262b42; border-radius: 8px; overflow: hidden;"').replaceAll('color: #8e8a9c;', 'color: #94a3b8;').replaceAll('color: #f4f1f8;', 'color: #f8fafc;')}

              <!-- Highlighted Body Box -->
              <div class="body-box" style="background-color: #171b2e; border: 1px solid #29304a; border-left: 3px solid ${badgeColor}; border-radius: 8px; padding: 18px 20px; margin: 16px 0 24px 0; color: #e2e8f0; font-size: 14.5px; line-height: 1.65; overflow-wrap: anywhere; word-break: break-word;">
                ${escapeHtml(body).replace(/\n/g, '<br>')}
              </div>

              <!-- Primary Call To Action (Bulletproof CTA Button) -->
              <div style="margin: 24px 0 8px 0; text-align: center;">
                <table role="presentation" cellspacing="0" cellpadding="0" align="center" style="margin: 0 auto;">
                <tr>
                  <td align="center" style="border-radius: 10px; background-color: #7c3aed;">
                    <!--[if mso]>
                    <v:roundrect xmlns:v="urn:schemas-microsoft-com:vml" xmlns:w="urn:schemas-microsoft-com:office:word" href="${fullUrl}" style="height:48px;v-text-anchor:middle;width:260px;" arcsize="20%" stroke="f" fillcolor="#7c3aed">
                      <w:anchorlock/>
                      <center style="color:#ffffff;font-family:sans-serif;font-size:14px;font-weight:bold;">${ctaButtonHtml}</center>
                    </v:roundrect>
                    <![endif]-->
                    <!--[if !mso]><!-->
                    <a href="${fullUrl}" target="_blank" class="cta-button" style="display: inline-block; padding: 14px 32px; font-size: 14.5px; font-weight: 700; color: #ffffff; text-decoration: none; border-radius: 10px; background: linear-gradient(135deg, #8b5cf6 0%, #6d28d9 100%); border: 1px solid #9061f9; letter-spacing: 0.02em; text-align: center; box-shadow: 0 4px 14px rgba(124, 58, 237, 0.35);">
                      ${ctaButtonHtml}
                    </a>
                    <!--<![endif]-->
                  </td>
                </tr>
                </table>
              </div>

              <!-- Fallback Direct URL Box -->
              <div class="fallback-wrap" style="margin: 26px 0 0 0; padding-top: 20px; border-top: 1px solid #23283d;">
                <p class="fallback-label" style="margin: 0 0 8px 0; font-size: 12px; color: #94a3b8; line-height: 1.5; text-align: center;">
                  Se o botão acima não abrir, copie e cole o link no seu navegador:
                </p>
                <div class="fallback-url" style="background: #090b13; border: 1px solid #23283d; border-radius: 6px; padding: 10px 14px; font-size: 11px; color: #c4b5fd; font-family: ui-monospace, Menlo, Monaco, 'Courier New', monospace; word-break: break-all; overflow-wrap: anywhere; text-align: center; line-height: 1.45;">
                  ${escapeHtml(fullUrl)}
                </div>
              </div>

              ${securityNotice ? `
              <div class="security-note" style="margin: 20px 0 0 0; background: #0d101c; border: 1px solid #23283d; border-radius: 8px; padding: 12px 14px; font-size: 12px; color: #cbd5e1; line-height: 1.5; text-align: center;">
                ${escapeHtml(securityNotice)}
              </div>
              ` : ''}

            </td>
          </tr>

          <!-- ============================================================= -->
          <!-- FOOTER: Institutional Links, Preferences & Copyright          -->
          <!-- ============================================================= -->
          <tr>
            <td class="footer-cell" bgcolor="#0b0d17" style="padding: 22px 28px; background-color: #0b0d17; border-top: 1px solid #23283d; font-size: 12px; color: #94a3b8; text-align: center; line-height: 1.6;">
              <p style="margin: 0 0 6px 0;">
                ${isMandatorySecurity
                  ? 'Aviso obrigatório de segurança e acesso da sua conta <strong>Project Nox</strong>.'
                  : isLegacyReaderDigest
                    ? 'Você recebeu esta notificação conforme suas preferências no <strong>Project Nox</strong>.'
                    : 'Comunicação operacional da equipe e plataforma <strong>Project Nox</strong>.'}
              </p>
              ${isLegacyReaderDigest ? `
              <p style="margin: 0 0 10px 0; font-size: 11.5px;">
                <a href="${escapeHtml(prefsUrl)}" class="footer-link" style="color: #b59af5; text-decoration: underline;">Gerenciar preferências de notificação</a>
              </p>
              ` : ''}
              <p class="footer-tagline" style="margin: 0 0 10px 0; color: #94a3b8;">
                Histórias que nascem nas sombras e conquistam a noite.
              </p>
              <p class="footer-links" style="margin: 0; font-size: 11px; color: #94a3b8;">
                &copy; ${currentYear} Project Nox &bull; <a href="${escapeHtml(cleanBaseUrl)}" class="footer-link" style="color: #b59af5; text-decoration: none;">projectnox.org</a>
              </p>
            </td>
          </tr>

        </table>
      </td>
    </tr>
  </table>
</body>
</html>`;

  const metaText = meta && Object.keys(meta).length > 0
    ? `${Object.entries(meta).map(([key, value]) => `${key}: ${value}`).join('\n')}\n\n`
    : '';
  const securityText = securityNotice ? `${securityNotice}\n\n` : '';
  const prefsText = isLegacyReaderDigest ? `Gerenciar preferências: ${prefsUrl}\n\n` : '';
  const greetingText = cleanRecipientName ? `Olá, ${cleanRecipientName},` : 'Olá,';
  const text = `${badgeText} — PROJECT NOX\n\n${greetingText}\n\n${title}\n\n${context ? `[${context}]\n\n` : ''}${metaText}${body}\n\nAcessar: ${fullUrl}\n\n${securityText}${prefsText}Project Nox — projectnox.org`;

  return { subject, html, text };
}
