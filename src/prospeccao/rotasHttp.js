const { runScoutCycle } = require('./instagramScout');
const { sendMetaMessage } = require('./metaSender');
const { STATES, DEFAULT_SYSTEM_INSTRUCTION, startOutreach, handleInboundMessage } = require('./agentEngine');
const { validateSupplierPayload } = require('./ruleValidator');
const { runSelfImprovementCycle } = require('./selfImprover');

function enviarTexto(res, statusCode, texto) {
  const body = String(texto);
  res.writeHead(statusCode, {
    'Content-Type': 'text/plain; charset=utf-8',
    'Content-Length': Buffer.byteLength(body),
  });
  res.end(body);
}

/**
 * Roteador HTTP puro (sem Express) para plugar diretamente no server_worker.js.
 * Retorna true se a rota foi tratada pelo módulo de prospecção, ou false caso contrário.
 */
async function handleProspeccaoHttp({
  req,
  res,
  urlPath,
  fullUrl,
  db,
  lerJsonBody,
  enviarJson,
  scoutRunner = runScoutCycle,
  sender = sendMetaMessage,
  outreachStarter = startOutreach,
  inboundHandler = handleInboundMessage,
  evolutionRunner = runSelfImprovementCycle,
}) {
  const parsed = new URL(fullUrl || urlPath, 'http://localhost');
  const query = parsed.searchParams;

  // 1. Webhook Meta (GET verificação + POST eventos WhatsApp e Instagram DM)
  if (urlPath === '/webhooks/meta') {
    if (req.method === 'GET') {
      const mode = query.get('hub.mode');
      const token = query.get('hub.verify_token');
      const challenge = query.get('hub.challenge') || '';
      const verifyToken = process.env.META_VERIFY_TOKEN || '';

      if (mode === 'subscribe' && token && token === verifyToken) {
        enviarTexto(res, 200, challenge);
        return true;
      }
      enviarTexto(res, 403, 'Forbidden');
      return true;
    }

    if (req.method === 'POST') {
      const body = await lerJsonBody(req);
      enviarTexto(res, 200, 'EVENT_RECEIVED');

      try {
        if (!body || !Array.isArray(body.entry)) return true;

        if (body.object === 'whatsapp_business_account') {
          for (const entry of body.entry) {
            for (const change of entry.changes || []) {
              for (const msg of change?.value?.messages || []) {
                if (msg.type === 'text' && msg.text?.body) {
                  await inboundHandler({
                    db,
                    channel: 'whatsapp',
                    senderId: msg.from,
                    messageText: msg.text.body,
                    externalMessageId: msg.id,
                  });
                }
              }
            }
          }
        }

        if (body.object === 'instagram') {
          for (const entry of body.entry) {
            for (const event of entry.messaging || []) {
              if (event.message && !event.message.is_echo && event.message.text) {
                await inboundHandler({
                  db,
                  channel: 'instagram_dm',
                  senderId: event.sender?.id,
                  messageText: event.message.text,
                  externalMessageId: event.message.mid,
                });
              }
            }
          }
        }
      } catch (err) {
        console.error('[MetaWebhook] Erro ao processar evento:', err.message);
      }
      return true;
    }
  }

  // 2. Fila de Prospecção
  if (req.method === 'GET' && urlPath === '/api/dashboard/prospecting') {
    const preFilterStatus = query.get('pre_filter_status');
    const region = query.get('region');

    const { data: searchHistory, error: memErr } = await db
      .from('search_memory')
      .select('*')
      .order('executed_at', { ascending: false })
      .limit(30);
    if (memErr) throw memErr;

    let queueQuery = db
      .from('suppliers_queue')
      .select('*')
      .order('created_at', { ascending: false })
      .limit(100);

    if (preFilterStatus && preFilterStatus !== 'all') {
      queueQuery = queueQuery.eq('pre_filter_status', preFilterStatus);
    }
    if (region && region !== 'all') {
      queueQuery = queueQuery.eq('region', region);
    }

    const { data: leads, error: queueErr } = await queueQuery;
    if (queueErr) throw queueErr;

    enviarJson(res, 200, { searchHistory: searchHistory || [], leads: leads || [] });
    return true;
  }

  // 3. Executar ciclo do Scout sob demanda
  if (req.method === 'POST' && urlPath === '/api/dashboard/scout/run') {
    const body = await lerJsonBody(req);
    const count = Number(body?.count || 3);
    const summary = await scoutRunner({ db, count });
    enviarJson(res, 200, summary);
    return true;
  }

  // 4. Iniciar abordagem para lead aprovado
  const outreachMatch = urlPath.match(/^\/api\/dashboard\/prospecting\/([^/]+)\/outreach$/);
  if (req.method === 'POST' && outreachMatch) {
    const supplierId = outreachMatch[1];
    const { data: supplier, error } = await db
      .from('suppliers_queue')
      .select('*')
      .eq('id', supplierId)
      .single();

    if (error || !supplier) {
      enviarJson(res, 404, { error: 'Fornecedor não encontrado.' });
      return true;
    }

    const result = await outreachStarter({ db, supplier });
    enviarJson(res, 200, result);
    return true;
  }

  // 5. Lista de fornecedores no Histórico de Negociação
  if (req.method === 'GET' && urlPath === '/api/dashboard/negotiations') {
    const state = query.get('state');
    const channel = query.get('channel');

    let q = db
      .from('suppliers_queue')
      .select('*')
      .eq('pre_filter_status', 'approved_for_contact')
      .order('last_message_at', { ascending: false, nullsFirst: false })
      .order('created_at', { ascending: false });

    if (state && state !== 'all') q = q.eq('conversation_state', state);
    if (channel && channel !== 'all') q = q.eq('channel', channel);

    const { data, error } = await q;
    if (error) throw error;

    enviarJson(res, 200, { suppliers: data || [] });
    return true;
  }

  // 6. Histórico exclusivo de um fornecedor selecionado
  const msgsMatch = urlPath.match(/^\/api\/dashboard\/negotiations\/([^/]+)\/messages$/);
  if (req.method === 'GET' && msgsMatch) {
    const supplierId = msgsMatch[1];
    const { data: supplier, error: supErr } = await db
      .from('suppliers_queue')
      .select('*')
      .eq('id', supplierId)
      .single();

    if (supErr || !supplier) {
      enviarJson(res, 404, { error: 'Fornecedor não encontrado.' });
      return true;
    }

    const { data: messages, error: msgErr } = await db
      .from('conversation_messages')
      .select('*')
      .eq('supplier_id', supplierId)
      .order('created_at', { ascending: true });
    if (msgErr) throw msgErr;

    const validation = validateSupplierPayload(supplier.extracted_data || {}, supplier);
    enviarJson(res, 200, { supplier, messages: messages || [], validation });
    return true;
  }

  // 7. Intervenção manual (Assumir conversa / Devolver para IA)
  const takeoverMatch = urlPath.match(/^\/api\/dashboard\/negotiations\/([^/]+)\/takeover$/);
  if (req.method === 'POST' && takeoverMatch) {
    const supplierId = takeoverMatch[1];
    const body = await lerJsonBody(req);
    const active = Boolean(body?.active);

    const { data: current, error: findErr } = await db
      .from('suppliers_queue')
      .select('conversation_state')
      .eq('id', supplierId)
      .single();

    if (findErr || !current) {
      enviarJson(res, 404, { error: 'Fornecedor não encontrado.' });
      return true;
    }

    const nextState = active
      ? STATES.MANUAL_TAKEOVER
      : current.conversation_state === STATES.MANUAL_TAKEOVER
      ? STATES.NEGOTIATING
      : current.conversation_state;

    const { data: updated, error: updErr } = await db
      .from('suppliers_queue')
      .update({ manual_takeover: active, conversation_state: nextState })
      .eq('id', supplierId)
      .select()
      .single();
    if (updErr) throw updErr;

    enviarJson(res, 200, { supplier: updated });
    return true;
  }

  // 8. Envio manual de mensagem pelo operador
  const sendMatch = urlPath.match(/^\/api\/dashboard\/negotiations\/([^/]+)\/send$/);
  if (req.method === 'POST' && sendMatch) {
    const supplierId = sendMatch[1];
    const body = await lerJsonBody(req);
    const text = String(body?.text || '').trim();

    if (!text) {
      enviarJson(res, 400, { error: 'O texto da mensagem é obrigatório.' });
      return true;
    }

    const { data: supplier, error: supErr } = await db
      .from('suppliers_queue')
      .select('*')
      .eq('id', supplierId)
      .single();

    if (supErr || !supplier) {
      enviarJson(res, 404, { error: 'Fornecedor não encontrado.' });
      return true;
    }

    const recipientId = supplier.channel === 'whatsapp' ? supplier.phone : supplier.channel_user_id;
    if (!recipientId) {
      enviarJson(res, 400, { error: 'Fornecedor sem destinatário válido neste canal.' });
      return true;
    }

    const sent = await sender({ channel: supplier.channel, recipientId, text });
    const { data: savedMsg, error: msgErr } = await db
      .from('conversation_messages')
      .insert({
        supplier_id: supplier.id,
        direction: 'outbound',
        sender_type: 'human_operator',
        channel: supplier.channel,
        message_text: text,
        external_message_id: sent.externalMessageId,
      })
      .select()
      .single();
    if (msgErr) throw msgErr;

    await db
      .from('suppliers_queue')
      .update({
        manual_takeover: true,
        conversation_state: STATES.MANUAL_TAKEOVER,
        last_message_at: new Date().toISOString(),
      })
      .eq('id', supplier.id);

    enviarJson(res, 200, { message: savedMsg });
    return true;
  }

  // 9. Aprovação final pelo usuário + trava de segurança
  const approveMatch = urlPath.match(/^\/api\/dashboard\/negotiations\/([^/]+)\/approve$/);
  if (req.method === 'POST' && approveMatch) {
    const supplierId = approveMatch[1];
    const body = await lerJsonBody(req);

    const { data: supplier, error: supErr } = await db
      .from('suppliers_queue')
      .select('*')
      .eq('id', supplierId)
      .single();

    if (supErr || !supplier) {
      enviarJson(res, 404, { error: 'Fornecedor não encontrado.' });
      return true;
    }

    const mergedPayload = {
      ...(supplier.extracted_data || {}),
      ...(body?.overrides || {}),
    };

    const validation = validateSupplierPayload(mergedPayload, supplier);
    if (!validation.valid) {
      enviarJson(res, 422, {
        error: 'Trava de segurança: dados obrigatórios inválidos ou incompletos.',
        validationErrors: validation.errors,
      });
      return true;
    }

    const { data: qualified, error: qualErr } = await db
      .from('qualified_suppliers')
      .upsert(
        {
          supplier_id: supplier.id,
          ...validation.sanitized,
          approved_by_user: true,
          approved_at: new Date().toISOString(),
        },
        { onConflict: 'supplier_id' }
      )
      .select()
      .single();
    if (qualErr) throw qualErr;

    await db
      .from('suppliers_queue')
      .update({
        conversation_state: STATES.APPROVED,
        extracted_data: mergedPayload,
        validation_errors: [],
      })
      .eq('id', supplier.id);

    enviarJson(res, 200, { approved: true, qualifiedSupplier: qualified });
    return true;
  }

  // 10. Auto-Melhoramento Recursivo: listar versões de playbook e lições aprendidas
  if (req.method === 'GET' && urlPath === '/api/dashboard/evolution') {
    const [{ data: playbooks, error: pbErr }, { data: lessons, error: lsErr }] = await Promise.all([
      db.from('prompt_playbooks').select('*').order('version', { ascending: false }).limit(20),
      db.from('process_lessons').select('*').order('created_at', { ascending: false }).limit(30),
    ]);
    if (pbErr) throw pbErr;
    if (lsErr) throw lsErr;

    enviarJson(res, 200, { playbooks: playbooks || [], lessons: lessons || [] });
    return true;
  }

  // 11. Disparar ciclo de Auto-Melhoramento Recursivo sob demanda
  if (req.method === 'POST' && urlPath === '/api/dashboard/evolution/run') {
    const result = await evolutionRunner({
      db,
      defaultInstruction: DEFAULT_SYSTEM_INSTRUCTION,
    });
    enviarJson(res, 200, result);
    return true;
  }

  // 12. Rollback manual para uma versão específica de playbook
  const rollbackMatch = urlPath.match(/^\/api\/dashboard\/evolution\/([^/]+)\/rollback$/);
  if (req.method === 'POST' && rollbackMatch) {
    const playbookId = rollbackMatch[1];
    await db.from('prompt_playbooks').update({ is_active: false }).eq('agent_role', 'negotiation_agent');
    const { data: restored, error } = await db
      .from('prompt_playbooks')
      .update({ is_active: true })
      .eq('id', playbookId)
      .select()
      .single();

    if (error || !restored) {
      enviarJson(res, 404, { error: 'Versão de playbook não encontrada.' });
      return true;
    }

    enviarJson(res, 200, { restored });
    return true;
  }

  return false;
}

module.exports = { handleProspeccaoHttp };
