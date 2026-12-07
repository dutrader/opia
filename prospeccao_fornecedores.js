// prospeccao_fornecedores.js
const { GoogleGenAI } = require('@google/genai');
const { createClient } = require('@supabase/supabase-js');

const SUPABASE_URL = process.env.SUPABASE_URL;
const SUPABASE_SERVICE_ROLE_KEY = process.env.SUPABASE_SERVICE_ROLE_KEY;
const GEMINI_API_KEY = process.env.GEMINI_API_KEY;

if (!SUPABASE_URL || !SUPABASE_SERVICE_ROLE_KEY || !GEMINI_API_KEY) {
  console.error("Erro: Variáveis de ambiente faltando.");
  process.exit(1);
}

const supabase = createClient(SUPABASE_URL, SUPABASE_SERVICE_ROLE_KEY);
const ai = new GoogleGenAI({ apiKey: GEMINI_API_KEY });

async function gerarTermosBusca() {
  console.log("Gerando novos termos de busca com IA...");
  const prompt = `
    Você é um agente de inteligência de mercado para dropshipping nacional.
    Gere 5 termos de busca criativos e variados para encontrar fornecedores no Instagram 
    que aceitem venda avulsa e envio direto (dropshipping) de produtos em alta.
    Foque em termos relacionados a polos como Brás, 25 de Março e Bom Retiro em São Paulo, 
    além de termos como 'envio direto', 'sem pedido mínimo', 'atacado e varejo'.
    Retorne APENAS um array JSON de strings. Exemplo: ["fornecedor bras envio direto", "moda feminina atacado e varejo"].
  `;

  try {
    const response = await ai.models.generateContent({
      model: 'gemini-2.5-flash',
      contents: prompt,
      config: { responseMimeType: 'application/json' }
    });
    return JSON.parse(response.text);
  } catch (error) {
    console.error("Erro ao gerar termos de busca:", error);
    return ["fornecedor bras envio direto", "dropshipping 25 de marco"];
  }
}

async function simularBuscaInstagram(termo) {
  console.log(`Simulando busca no Instagram para: ${termo}`);
  // Simulando retorno de perfis encontrados pelo algoritmo de busca
  return [
    {
      username: "ousadia_modas_bras",
      bio: "Moda feminina atacado e varejo. Enviamos para todo Brasil! 📦",
      post_legenda: "Look novo disponível! Aceitamos pedidos unitários para revenda. Chama no direct."
    },
    {
      username: "importados_25_variedades",
      bio: "Eletrônicos e utilidades. Venda somente em caixa fechada (mínimo 12 peças).",
      post_legenda: "Oferta imperdível para lojistas!"
    }
  ];
}

async function qualificarPerfil(perfil) {
  const prompt = `
    Analise o perfil e a legenda do post para determinar se o fornecedor atende aos critérios de dropshipping/venda avulsa.
    Dados do perfil:
    Username: ${perfil.username}
    Bio: ${perfil.bio}
    Legenda: ${perfil.post_legenda}

    Responda EXCLUSIVAMENTE em JSON com o seguinte formato:
    {
      "aprovado": boolean,
      "motivo": string,
      "categoria": string
    }
    Critério: Deve aceitar venda unitária ou envio direto. Se for 'somente atacado' fechado, reprove.
  `;

  try {
    const response = await ai.models.generateContent({
      model: 'gemini-2.5-flash',
      contents: prompt,
      config: { responseMimeType: 'application/json' }
    });
    return JSON.parse(response.text);
  } catch (error) {
    console.error(`Erro ao qualificar ${perfil.username}:`, error);
    return { aprovado: false, motivo: "Erro na análise", categoria: "Indefinida" };
  }
}

async function salvarLead(perfil, qualificacao) {
  const { data, error } = await supabase
    .from('leads_fornecedores')
    .insert([
      {
        username: perfil.username,
        plataforma: 'instagram',
        categoria_detectada: qualificacao.categoria,
        status: qualificacao.aprovado ? 'NOVO' : 'DESCARTADO',
        contexto_inicial: `Bio: ${perfil.bio} | Post: ${perfil.post_legenda} | Motivo IA: ${qualificacao.motivo}`
      }
    ])
    .select();

  if (error) {
    console.error(`Erro ao salvar lead ${perfil.username}:`, error.message);
  } else {
    console.log(`Lead ${perfil.username} processado e salvo com status: ${qualificacao.aprovado ? 'NOVO' : 'DESCARTADO'}`);
  }
}

async function executarProspeccao() {
  console.log("--- Iniciando Ciclo de Prospecção Autônoma ---");
  const termos = await gerarTermosBusca();
  console.log("Termos gerados:", termos);

  for (const termo of termos) {
    const perfisEncontrados = await simularBuscaInstagram(termo);
    for (const perfil of perfisEncontrados) {
      const qualificacao = await qualificarPerfil(perfil);
      await salvarLead(perfil, qualificacao);
    }
  }
  console.log("--- Ciclo de Prospecção Finalizado ---");
}

executarProspeccao();
