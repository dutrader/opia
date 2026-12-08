const gemini = require('./geminiClient');

const IMMUTABLE_GUARDRAILS = [
  'Nunca invente valores, prazos ou condições',
  'aprovação final do CEO',
];

const EVOLUTION_SCHEMA = {
  type: 'OBJECT',
  properties: {
    diagnosis: { type: 'STRING' },
    new_lessons: {
      type: 'ARRAY',
      items: {
        type: 'OBJECT',
        properties: {
          source_type: { type: 'STRING' },
          lesson_text: { type: 'STRING' },
          impact_score: { type: 'INTEGER' },
        },
        required: ['source_type', 'lesson_text', 'impact_score'],
      },
    },
    improved_system_prompt: { type: 'STRING' },
    should_promote: { type: 'BOOLEAN' },
  },
  required: ['diagnosis', 'new_lessons', 'improved_system_prompt', 'should_promote'],
};

/**
 * Verifica se o prompt evoluído preservou as travas de segurança inegociáveis.
 */
function validatePromptGuardrails(promptText) {
  const lower = String(promptText || '').toLowerCase();
  const missing = IMMUTABLE_GUARDRAILS.filter((rule) => !lower.includes(rule.toLowerCase()));
  return {
    valid: missing.length === 0,
    missing,
  };
}

/**
 * Avalia se a versão ativa está performando pior que a versão pai e faz rollback automático se necessário.
 */
function shouldRollback(activePlaybook, parentPlaybook) {
  if (!activePlaybook || !parentPlaybook) return false;
  if ((activePlaybook.conversations_count || 0) < 5) return false;
  if ((parentPlaybook.conversations_count || 0) < 5) return false;

  const activeApprovalRate = activePlaybook.approved_count / activePlaybook.conversations_count;
  const parentApprovalRate = parentPlaybook.approved_count / parentPlaybook.conversations_count;
  const activeTakeoverRate = activePlaybook.takeover_count / activePlaybook.conversations_count;
  const parentTakeoverRate = parentPlaybook.takeover_count / parentPlaybook.conversations_count;

  // Rollback se a taxa de aprovação caiu > 10pp ou se intervenção manual subiu > 15pp
  return activeApprovalRate + 0.1 < parentApprovalRate || activeTakeoverRate - 0.15 > parentTakeoverRate;
}

/**
 * Busca o playbook ativo e as melhores lições aprendidas para injetar no agente em tempo real.
 */
async function getActivePlaybookAndLessons({ db, defaultInstruction }) {
  try {
    const [{ data: active }, { data: lessons }] = await Promise.all([
      db
        .from('prompt_playbooks')
        .select('*')
        .eq('agent_role', 'negotiation_agent')
        .eq('is_active', true)
        .order('version', { ascending: false })
        .limit(1)
        .maybeSingle(),
      db
        .from('process_lessons')
        .select('lesson_text, impact_score')
        .order('impact_score', { ascending: false })
        .order('created_at', { ascending: false })
        .limit(5),
    ]);

    const basePrompt = active?.system_prompt || defaultInstruction;
    const version = active?.version || 1;
    const lessonsBlock =
      lessons && lessons.length > 0
        ? `\n\nLIÇÕES APRENDIDAS NAS ÚLTIMAS NEGOCIAÇÕES:\n${lessons.map((l) => `- ${l.lesson_text}`).join('\n')}`
        : '';

    return {
      version,
      systemInstruction: `${basePrompt}${lessonsBlock}`,
    };
  } catch {
    return { version: 1, systemInstruction: defaultInstruction };
  }
}

/**
 * Executa um ciclo completo de Auto-Melhoramento Recursivo:
 * 1. Verifica métricas da versão atual vs. versão anterior (auto-rollback se piorou).
 * 2. Audita conversas recentes (incluindo intervenções manuais do CEO) e rendimento do Scout.
 * 3. Sintetiza novas lições e gera uma versão v+1 do playbook respeitando travas imutáveis.
 */
async function runSelfImprovementCycle({ db, geminiClient = gemini, defaultInstruction = '' } = {}) {
  // 1. Carrega versão ativa e versão pai
  const { data: activePlaybook } = await db
    .from('prompt_playbooks')
    .select('*')
    .eq('agent_role', 'negotiation_agent')
    .eq('is_active', true)
    .order('version', { ascending: false })
    .limit(1)
    .maybeSingle();

  if (activePlaybook?.parent_version_id) {
    const { data: parentPlaybook } = await db
      .from('prompt_playbooks')
      .select('*')
      .eq('id', activePlaybook.parent_version_id)
      .maybeSingle();

    if (shouldRollback(activePlaybook, parentPlaybook)) {
      await db.from('prompt_playbooks').update({ is_active: false }).eq('id', activePlaybook.id);
      await db.from('prompt_playbooks').update({ is_active: true }).eq('id', parentPlaybook.id);
      return {
        action: 'ROLLBACK',
        rolledBackFrom: activePlaybook.version,
        restoredVersion: parentPlaybook.version,
      };
    }
  }

  // 2. Coleta amostra das últimas negociações (priorizando aprovações, rejeições e intervenções manuais)
  const { data: recentSuppliers } = await db
    .from('suppliers_queue')
    .select('id, business_name, region, conversation_state, manual_takeover, validation_errors')
    .in('conversation_state', ['APPROVED', 'PENDING_APPROVAL', 'REJECTED', 'MANUAL_TAKEOVER', 'NEGOTIATING'])
    .order('updated_at', { ascending: false })
    .limit(8);

  const casesText = [];
  for (const sup of recentSuppliers || []) {
    const { data: msgs } = await db
      .from('conversation_messages')
      .select('sender_type, message_text')
      .eq('supplier_id', sup.id)
      .order('created_at', { ascending: true })
      .limit(12);

    if (!msgs || msgs.length === 0) continue;
    const transcript = msgs.map((m) => `  [${m.sender_type}]: ${m.message_text}`).join('\n');
    casesText.push(
      `Caso: ${sup.business_name} (${sup.region}) | Estado: ${sup.conversation_state} | Intervenção Manual: ${sup.manual_takeover}\n${transcript}`
    );
  }

  if (casesText.length === 0) {
    return { action: 'SKIPPED', reason: 'Sem conversas suficientes para auditoria recursiva.' };
  }

  const currentPrompt = activePlaybook?.system_prompt || defaultInstruction;
  const currentVersion = activePlaybook?.version || 1;

  const metaPrompt = [
    `Você é o Engenheiro de Prompt Sênior responsável pelo auto-melhoramento recursivo deste agente de compras.`,
    `Analise o System Prompt atual (v${currentVersion}) e os casos reais abaixo (dê atenção máxima onde houve [human_operator], pois mostra como o humano contornou algo que a IA não conseguiu).`,
    ``,
    `SYSTEM PROMPT ATUAL (v${currentVersion}):`,
    currentPrompt,
    ``,
    `CASOS RECENTES:`,
    casesText.join('\n\n'),
    ``,
    `TAREFA:`,
    `1. Diagnostique gargalos de abordagem, contorno de objeções ou coleta de Pix/logística/dropshipping.`,
    `2. Extraia até 3 lições práticas ("source_type" deve ser "human_takeover", "rejected_deal", "approved_deal" ou "scout_metrics").`,
    `3. Reescreva "improved_system_prompt" mantendo EXATAMENTE as frases obrigatórias: "Nunca invente valores, prazos ou condições" e "aprovação final do CEO".`,
    `4. Marque "should_promote": true apenas se houver melhoria clara em relação ao prompt atual.`,
  ].join('\n');

  const evolution = await geminiClient.generateStructuredJson({
    systemInstruction: 'Responda estritamente no schema JSON solicitado.',
    prompt: metaPrompt,
    responseSchema: EVOLUTION_SCHEMA,
  });

  // 3. Salva novas lições aprendidas
  const validSourceTypes = new Set(['human_takeover', 'rejected_deal', 'approved_deal', 'scout_metrics']);
  const lessonsToInsert = (evolution.new_lessons || []).slice(0, 3).map((l) => ({
    source_type: validSourceTypes.has(l.source_type) ? l.source_type : 'approved_deal',
    lesson_text: String(l.lesson_text || '').trim(),
    impact_score: Math.min(10, Math.max(1, Number(l.impact_score || 5))),
    playbook_version: currentVersion,
  })).filter((l) => l.lesson_text);

  if (lessonsToInsert.length > 0) {
    await db.from('process_lessons').insert(lessonsToInsert);
  }

  // 4. Valida travas imutáveis antes de promover nova versão v+1
  const guardCheck = validatePromptGuardrails(evolution.improved_system_prompt);
  if (!evolution.should_promote || !guardCheck.valid) {
    return {
      action: 'LESSONS_ONLY',
      lessonsAdded: lessonsToInsert.length,
      diagnosis: evolution.diagnosis,
      guardrailBlocked: !guardCheck.valid ? guardCheck.missing : [],
    };
  }

  const nextVersion = currentVersion + 1;
  if (activePlaybook) {
    await db.from('prompt_playbooks').update({ is_active: false }).eq('id', activePlaybook.id);
  }

  const { data: createdPlaybook } = await db
    .from('prompt_playbooks')
    .insert({
      agent_role: 'negotiation_agent',
      version: nextVersion,
      parent_version_id: activePlaybook?.id || null,
      system_prompt: evolution.improved_system_prompt,
      rationale: evolution.diagnosis,
      is_active: true,
    })
    .select()
    .single();

  return {
    action: 'PROMOTED',
    previousVersion: currentVersion,
    newVersion: nextVersion,
    lessonsAdded: lessonsToInsert.length,
    diagnosis: evolution.diagnosis,
    playbookId: createdPlaybook?.id,
  };
}

module.exports = {
  IMMUTABLE_GUARDRAILS,
  validatePromptGuardrails,
  shouldRollback,
  getActivePlaybookAndLessons,
  runSelfImprovementCycle,
};
