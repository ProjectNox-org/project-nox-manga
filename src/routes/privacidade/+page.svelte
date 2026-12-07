<svelte:head><title>Privacidade | Project Nox</title></svelte:head>
<article class="prose">
  <span class="eyebrow">SEU ESPAÇO, SEUS DADOS · VERSÃO 2026-12-07</span>
  <h1>Política de Privacidade</h1>
  <p>
    Esta Política de Privacidade descreve, em conformidade com a Lei Geral de Proteção de Dados (LGPD — Lei nº
    13.709/2018), como a plataforma independente e comunitária <strong>Project Nox</strong> (<code>projectnox.org</code>)
    trata os dados pessoais dos seus usuários, leitores, colaboradores de Scans e membros da Staff.
  </p>

  <h2>1. Dados coletados e cadastro</h2>
  <p>
    Ao criar uma conta, coletamos seu endereço de e-mail, senha (armazenada exclusivamente como hash criptográfico
    <code>bcrypt</code>, jamais em texto puro), nome público de exibição e identificador exclusivo (<code>@handle</code>).
    Também registramos a versão dos <a href="/termos">Termos de Uso</a> aceita, a ciência desta Política e o
    respectivo carimbo de data e hora. Seu e-mail não é exibido no perfil público.
  </p>
  <p>
    Durante o uso da plataforma, armazenamos suas configurações de conta, autenticação em duas etapas (2FA, quando
    ativada), sessões ativas (incluindo agente e IP de sessão para proteção e revogação), biblioteca pessoal, favoritos,
    histórico de leitura, progresso, XP, conquistas, comentários, avaliações e registros operacionais de Scans/tickets
    caso você atue nessas funções.
  </p>

  <h2>2. Finalidades e transparência sobre e-mails</h2>
  <p>
    Tratamos os dados estritamente para viabilizar o acesso autenticado, entregar as funcionalidades da plataforma,
    proteger contas contra uso indevido, auditar ações administrativas/moderação e enviar comunicações por e-mail
    estritamente vinculadas à sua conta ou função:
  </p>
  <p>
    <strong>E-mails essenciais de conta e segurança:</strong> confirmação de cadastro, recuperação de senha, alteração
    de e-mail (incluindo alerta ao endereço anterior), avisos de senha alterada, ativação/desativação ou regeneração de
    2FA, encerramento de sessões e alteração de situação da conta.
  </p>
  <p>
    <strong>E-mails operacionais (conforme sua atuação):</strong> atualizações de candidatura em recrutamento de Scans,
    etapas de produção editorial, prazos, QC, menções/mural internos de Scan, tickets administrativos e moderação. Não
    enviamos marketing, publicidade comportamental ou notificações cotidianas de novos capítulos para leitores por e-mail.
  </p>

  <h2>3. Cookies e armazenamento local</h2>
  <p>
    Utilizamos cookies essenciais (<code>httpOnly</code>) para manter sua sessão autenticada e proteger fluxos de
    recuperação/alteração de e-mail, além de armazenamento local no navegador (<code>localStorage</code>) para
    preferências de leitura. Não utilizamos cookies publicitários ou rastreadores comerciais de terceiros no site.
  </p>

  <h2>4. Infraestrutura e provedores envolvidos</h2>
  <p>
    Os dados das contas e da plataforma residem no banco PostgreSQL 18 em servidor dedicado (VPS). A rede de borda,
    proteção WAF e DNS operam via Cloudflare; a tipografia utiliza Google Fonts; e a entrega dos e-mails
    transacionais/operacionais ocorre exclusivamente pelos provedores gratuitos <strong>Brevo</strong> (autenticação e
    recrutamento), <strong>Resend</strong> (segurança da conta, sem rastreamento ativo), <strong>SendPulse</strong> e
    <strong>Mailjet</strong> (operação de Scans e Staff, sendo o Mailjet configurado com rastreamento desativado).
    Observação técnica: Brevo (plano gratuito) e SendPulse podem inserir metadados ou cabeçalhos padrão de infraestrutura
    conforme documentado nos painéis dos respectivos provedores.
  </p>

  <h2>5. Retenção, segurança e direitos do titular (LGPD)</h2>
  <p>
    Mantemos controles de acesso no servidor e banco de dados, sessões revogáveis pelo usuário em <code>/me</code> e
    retenção limitada de filas transitórias de e-mail após o envio. Como titular de dados, você pode solicitar confirmação
    de tratamento, acesso, correção de dados cadastrais (em <code>/me</code>), revogação de sessões ou exclusão da conta
    pelo canal administrativo em <code>admin@projectnox.org</code> (ou via <a href="/dmca">DMCA</a> para demandas de
    direitos autorais), ressalvadas obrigações legais e logs mínimos de segurança/auditoria antifraude.
  </p>
  <p>
    Este documento descreve com precisão o funcionamento técnico vigente da plataforma; recomenda-se revisão jurídica
    especializada caso haja formalização empresarial futura ou expansão internacional dedicada.
  </p>
</article>
