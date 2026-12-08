const gemini = require('./geminiClient');
const { sendMetaMessage } = require('./metaSender');
const { extractSupplierJson } = require('./jsonExtractor');
const { validateSupplierPayload } = require('./ruleValidator');
const { getActivePlaybookAndLessons } = require('./selfImprover');

const STATES = {
  NEW: 'NEW',
  CONTACTED: 'CONTACTED',
  QUALIFYING: 'QUALIFYING',
  NEGOTIATING: 'NEGOTIATING',
  EXTRACTED: 'EXTRACTED',
  PENDING_APPROVAL: 'PENDING_APPROVAL',
  APPROVED: 'APPROVED',
  REJECTED: 'REJECTED',
  MANUAL_TAKEOVER: 'MANUAL_TAKEOVER',
};

const DEFAULT_SYSTEM_INSTRUCTION = `Você representa a área de compras e parcerias de uma operação de e-commerce em São Paulo (reportando diretamente ao CEO).
Seu objetivo é conversar com fornecedores do Brás, 25 de Março e Bom Retiro via WhatsApp ou Instagram DM de forma 100% humana, natural, educada e objetiva — sem parecer robô, sem listas longas e sem termos técnicos de IA.

REGRAS DE NEGOCIAÇÃO E DISCERNIMENTO:
1. Tom humano: frases curtas, diretas, cordiais, como um comprador real de São Paulo ("Olá, tudo bem?", "Vi o catálogo de vocês...").
2. Critérios obrigatórios a descobrir ao longo da conversa (sem despejar todas as perguntas de uma vez):
   - Se trabalham com dropshipping ou venda avulsa/sem pedido mínimo alto para teste inicial;
   - Preço base em R$ para revenda;
   - Logística (prazo de despacho/envio a partir de SP);
   - Chave Pix para pagamento dos pedidos após aprovação.
3. Contorno de objeções: se o fornecedor exigir pedido mínimo alto, proponha começar com poucas peças ou envio avulso para validar giro antes de escalar volume.
4. Negocie preço exclusivamente com o fornecedor. Nunca prometa pagamentos imediatos sem aprovação final do CEO.
5. Nunca invente valores, prazos ou condições.`;

function nextStateAfterInbound(currentState) {
  switch (currentState) {
    case STATES.NEW:
    case STATES.CONTACTED:
      return STATES.QUALIFYING;
    case STATES.QUALIFYING:
      return STATES.NEGOTIATING;
    default:
      return currentState;
  }
}

async function startOutreach({
  db,
  supplier,
  geminiClient = gemini,
  sender = sendMetaMessage,
}) {
  if (!supplier || supplier.manual_takeover) {
    return { skipped: true, reason: 'Intervenção manual ativa ou fornecedor inválido.' };
  }

  const recipientId = supplier.channel === 'whatsapp' ? supplier.phone : supplier.channel_user_id;
  if (!recipientId) {
    return { skipped: true, reason: 'Fornecedor sem recipientId (telefone ou IG user ID).' };
  }

  const playbook = await getActivePlaybookAndLessons({
    db,
    defaultInstruction: DEFAULT_SYSTEM_INSTRUCTION,
  });

  const prompt = [
    `Escreva a primeira mensagem de abordagem para o fornecedor "${supplier.business_name}" (${supplier.region}).`,
    `Canal: ${supplier.channel === 'whatsapp' ? 'WhatsApp' : 'Instagram DM'}.`,
    `Contexto da bio: "${supplier.bio_summary || 'loja atacadista'}".`,
    `Objetivo: cumprimentar naturalmente e perguntar se trabalham com envio avulso ou parceria de dropshipping para e-commerce.`,
    `Máximo 2 frases curtas.`,
  ].join('\n');

  const replyText = await geminiClient.generateText({
    systemInstruction: playbook.systemInstruction,
    prompt,
    temperature: 0.7,
  });

  const sent = await sender({
    channel: supplier.channel,
    recipientId,
    text: replyText.trim(),
  });

  await db.from('conversation_messages').insert({
    supplier_id: supplier.id,
    direction: 'outbound',
    sender_type: 'ai_agent',
    channel: supplier.channel,
    message_text: replyText.trim(),
    external_message_id: sent.externalMessageId,
  });

  await db
    .from('suppliers_queue')
    .update({
      conversation_state: STATES.CONTACTED,
      playbook_version: playbook.version,
      last_message_at: new Date().toISOString(),
    })
    .eq('id', supplier.id);

  return { skipped: false, state: STATES.CONTACTED, playbookVersion: playbook.version, text: replyText.trim() };
}

async function handleInboundMessage({
  db,
  channel,
  senderId,
  messageText,
  externalMessageId = null,
  geminiClient = gemini,
  sender = sendMetaMessage,
}) {
  const lookupColumn = channel === 'whatsapp' ? 'phone' : 'channel_user_id';
  let { data: supplier } = await db
    .from('suppliers_queue')
    .select('*')
    .eq(lookupColumn, senderId)
    .maybeSingle();

  if (!supplier) {
    const { data: created, error: createErr } = await db
      .from('suppliers_queue')
      .insert({
        business_name: senderId,
        region: 'São Paulo',
        channel,
        [lookupColumn]: senderId,
        pre_filter_status: 'approved_for_contact',
        conversation_state: STATES.QUALIFYING,
      })
      .select()
      .single();

    if (createErr) throw new Error(`Erro ao criar fornecedor: ${createErr.message}`);
    supplier = created;
  }

  await db.from('conversation_messages').insert({
    supplier_id: supplier.id,
    direction: 'inbound',
    sender_type: 'supplier',
    channel,
    message_text: messageText,
    external_message_id: externalMessageId,
  });

  await db
    .from('suppliers_queue')
    .update({ last_message_at: new Date().toISOString() })
    .eq('id', supplier.id);

  if (supplier.manual_takeover || supplier.conversation_state === STATES.MANUAL_TAKEOVER) {
    return {
      supplierId: supplier.id,
      aiReplied: false,
      reason: 'manual_takeover_active',
      state: supplier.conversation_state,
    };
  }

  const { data: messages } = await db
    .from('conversation_messages')
    .select('*')
    .eq('supplier_id', supplier.id)
    .order('created_at', { ascending: true });

  const extracted = await extractSupplierJson({ supplier, messages, geminiClient });
  const validation = validateSupplierPayload(extracted, supplier);

  let nextState = nextStateAfterInbound(supplier.conversation_state);
  const autoRegister = process.env.AUTO_REGISTER_ON_VALID === 'true';

  if (extracted?.ready_for_validation && validation.valid) {
    nextState = autoRegister ? STATES.APPROVED : STATES.PENDING_APPROVAL;

    if (autoRegister) {
      await db.from('qualified_suppliers').upsert(
        {
          supplier_id: supplier.id,
          ...validation.sanitized,
          approved_by_user: true,
          approved_at: new Date().toISOString(),
        },
        { onConflict: 'supplier_id' }
      );
    }
  }

  const playbook = await getActivePlaybookAndLessons({
    db,
    defaultInstruction: DEFAULT_SYSTEM_INSTRUCTION,
  });

  const missingList = validation.errors.length > 0 ? validation.errors.join('; ') : 'nenhum';
  const transcript = (messages || [])
    .map((m) => `[${m.sender_type === 'supplier' ? 'FORNECEDOR' : 'VOCÊ'}]: ${m.message_text}`)
    .join('\n');

  const replyPrompt = [
    `Fornecedor: ${supplier.business_name} (${supplier.region})`,
    `Estado atual: ${nextState}`,
    `Pendências para fechar qualificação: ${missingList}`,
    ``,
    `Histórico recente:`,
    transcript,
    ``,
    nextState === STATES.PENDING_APPROVAL
      ? `Todos os dados foram confirmados. Agradeça de forma natural e avise que vai passar para aprovação final do responsável/CEO e retornar em seguida.`
      : `Responda à última mensagem do fornecedor de forma natural (máximo 2-3 frases) avançando para esclarecer apenas o próximo ponto pendente.`,
  ].join('\n');

  const replyText = await geminiClient.generateText({
    systemInstruction: playbook.systemInstruction,
    prompt: replyPrompt,
    temperature: 0.65,
  });

  const sent = await sender({
    channel,
    recipientId: senderId,
    text: replyText.trim(),
  });

  await db.from('conversation_messages').insert({
    supplier_id: supplier.id,
    direction: 'outbound',
    sender_type: 'ai_agent',
    channel,
    message_text: replyText.trim(),
    external_message_id: sent.externalMessageId,
  });

  await db
    .from('suppliers_queue')
    .update({
      conversation_state: nextState,
      playbook_version: playbook.version,
      extracted_data: extracted,
      validation_errors: validation.errors,
      last_message_at: new Date().toISOString(),
    })
    .eq('id', supplier.id);

  return {
    supplierId: supplier.id,
    aiReplied: true,
    state: nextState,
    playbookVersion: playbook.version,
    validation,
    replyText: replyText.trim(),
  };
}

module.exports = {
  STATES,
  DEFAULT_SYSTEM_INSTRUCTION,
  nextStateAfterInbound,
  startOutreach,
  handleInboundMessage,
};
