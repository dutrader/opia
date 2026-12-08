const gemini = require('./geminiClient');

const TARGET_REGIONS = ['Brás', '25 de Março', 'Bom Retiro'];

const TERM_SCHEMA = {
  type: 'OBJECT',
  properties: {
    terms: {
      type: 'ARRAY',
      items: {
        type: 'OBJECT',
        properties: {
          search_term: { type: 'STRING' },
          region: { type: 'STRING' },
          category: { type: 'STRING' },
        },
        required: ['search_term', 'region', 'category'],
      },
    },
  },
  required: ['terms'],
};

const FALLBACK_TERMS = [
  { search_term: 'importadora 25 de março atacado', region: '25 de Março', category: 'Variedades' },
  { search_term: 'atacado brás eletrônicos', region: 'Brás', category: 'Eletrônicos' },
  { search_term: 'bom retiro atacado moda feminina', region: 'Bom Retiro', category: 'Moda' },
  { search_term: 'distribuidora chinesa 25 de março', region: '25 de Março', category: 'Importados' },
  { search_term: 'loja da china brás atacado', region: 'Brás', category: 'Acessórios' },
];

async function generateSearchTerms({ db, geminiClient = gemini, count = 5 } = {}) {
  const nowIso = new Date().toISOString();

  const [{ data: recentRows, error }, { data: topRows }] = await Promise.all([
    db
      .from('search_memory')
      .select('search_term, region, cooldown_until')
      .gte('cooldown_until', nowIso)
      .order('executed_at', { ascending: false })
      .limit(50),
    db
      .from('search_memory')
      .select('search_term, region, category, leads_approved')
      .gt('leads_approved', 0)
      .order('leads_approved', { ascending: false })
      .limit(10),
  ]);

  if (error) {
    throw new Error(`Erro ao consultar search_memory: ${error.message}`);
  }

  const blockedTerms = new Set((recentRows || []).map((r) => r.search_term.toLowerCase().trim()));
  const winnersSummary =
    (topRows || []).length > 0
      ? `Termos/categorias que mais aprovaram leads recentemente: ${topRows
          .map((t) => `"${t.search_term}" (${t.region}/${t.category}: ${t.leads_approved} aprovados)`)
          .join('; ')}. Inspire-se nesses nichos vencedores sem repetir os termos.`
      : '';

  let generated = [];
  try {
    const prompt = [
      `Gere ${count} termos de busca inéditos para encontrar fornecedores e importadoras chinesas no Instagram`,
      `nas regiões de São Paulo: ${TARGET_REGIONS.join(', ')}.`,
      `Foco: atacadistas, importadores diretos, distribuidores que possam enviar venda avulsa ou dropshipping.`,
      winnersSummary,
      `NÃO repita nenhum destes termos recentes: ${Array.from(blockedTerms).join(', ') || 'nenhum'}.`,
      `Em "region", use exatamente um dos valores: "Brás", "25 de Março" ou "Bom Retiro".`,
    ].join('\n');

    const res = await geminiClient.generateStructuredJson({
      systemInstruction:
        'Você é um especialista em prospecção de fornecedores atacadistas em São Paulo. Responda apenas no schema JSON solicitado.',
      prompt,
      responseSchema: TERM_SCHEMA,
    });

    generated = Array.isArray(res?.terms) ? res.terms : [];
  } catch {
    generated = FALLBACK_TERMS;
  }

  const normalized = generated
    .map((item) => ({
      search_term: String(item.search_term || '').trim(),
      region: TARGET_REGIONS.includes(item.region) ? item.region : '25 de Março',
      category: String(item.category || 'Geral').trim(),
    }))
    .filter((item) => item.search_term && !blockedTerms.has(item.search_term.toLowerCase()));

  if (normalized.length === 0) {
    return FALLBACK_TERMS.filter((t) => !blockedTerms.has(t.search_term.toLowerCase())).slice(0, count);
  }

  return normalized.slice(0, count);
}

module.exports = { TARGET_REGIONS, generateSearchTerms };
