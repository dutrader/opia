const gemini = require('./geminiClient');

const EXTRACTION_SCHEMA = {
  type: 'OBJECT',
  properties: {
    business_name: { type: 'STRING', nullable: true },
    region: { type: 'STRING', nullable: true },
    supports_dropshipping: { type: 'BOOLEAN', nullable: true },
    supports_single_unit: { type: 'BOOLEAN', nullable: true },
    base_price_brl: { type: 'NUMBER', nullable: true },
    min_order_qty: { type: 'INTEGER', nullable: true },
    shipping_time_days: { type: 'INTEGER', nullable: true },
    logistics_notes: { type: 'STRING', nullable: true },
    pix_key: { type: 'STRING', nullable: true },
    pix_key_type: { type: 'STRING', nullable: true },
    whatsapp: { type: 'STRING', nullable: true },
    ready_for_validation: { type: 'BOOLEAN' },
    missing_fields: {
      type: 'ARRAY',
      items: { type: 'STRING' },
    },
  },
  required: ['ready_for_validation', 'missing_fields'],
};

const SYSTEM_INSTRUCTION = `Você é um extrator rigoroso de dados comerciais em JSON.
REGRAS ANTI-ALUCINAÇÃO:
1. Extraia APENAS informações explicitamente informadas pelo fornecedor ou confirmadas na conversa.
2. Se um campo não foi dito explicitamente (ex: chave Pix, preço base, prazo de entrega), retorne null. NUNCA invente, deduza ou complete com exemplos.
3. Para "supports_dropshipping" e "supports_single_unit", só marque true se o fornecedor confirmou envio avulso/sem pedido mínimo alto ou modelo dropshipping.
4. Para "pix_key_type", use apenas: "cpf", "cnpj", "email", "phone", "evp" ou null.
5. Liste em "missing_fields" os campos obrigatórios ainda ausentes dentre: ["supports_dropshipping_or_single_unit", "base_price_brl", "logistics_notes", "pix_key"].
6. "ready_for_validation" só deve ser true se todos os campos obrigatórios estiverem preenchidos.`;

async function extractSupplierJson({ supplier, messages, geminiClient = gemini }) {
  const transcript = (messages || [])
    .map((m) => `[${m.sender_type === 'supplier' ? 'FORNECEDOR' : 'ATENDENTE'}]: ${m.message_text}`)
    .join('\n');

  const prompt = [
    `Dados conhecidos do cadastro inicial:`,
    `- Nome: ${supplier.business_name}`,
    `- Região: ${supplier.region}`,
    `- Instagram: @${supplier.instagram_handle || 'não informado'}`,
    ``,
    `Transcrição completa da negociação:`,
    transcript || '(sem mensagens ainda)',
  ].join('\n');

  return geminiClient.generateStructuredJson({
    systemInstruction: SYSTEM_INSTRUCTION,
    prompt,
    responseSchema: EXTRACTION_SCHEMA,
  });
}

module.exports = { EXTRACTION_SCHEMA, extractSupplierJson };
