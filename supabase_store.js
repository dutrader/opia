const { createClient } = require("@supabase/supabase-js");
const {
  paraPedidoDb,
  paraPedidoJs,
  paraTentativaDb,
  paraTentativaJs
} = require("./contrato_campos");

function dormir(ms) {
  return new Promise((resolve) => setTimeout(resolve, ms));
}

class SupabaseOperacaoStore {
  constructor({ supabaseUrl, supabaseServiceKey, usarAdvisoryLockSql = true }) {
    this.db = createClient(supabaseUrl, supabaseServiceKey, {
      auth: { persistSession: false, autoRefreshToken: false }
    });
    this.usarAdvisoryLockSql = Boolean(usarAdvisoryLockSql);
    this._filasLocais = new Map();
  }

  async _serializarLocal(chave, fn) {
    const anterior = this._filasLocais.get(chave) || Promise.resolve();
    let liberarProximo;
    const atual = new Promise((resolve) => {
      liberarProximo = resolve;
    });
    const encadeada = anterior.then(() => atual);
    this._filasLocais.set(chave, encadeada);

    await anterior;
    try {
      return await fn();
    } finally {
      liberarProximo();
      if (this._filasLocais.get(chave) === encadeada) {
        this._filasLocais.delete(chave);
      }
    }
  }

  async comLock(chave, fn, { timeoutMs = 15000, ttlSegundos = 30 } = {}) {
    const chaveStr = String(chave);
    return this._serializarLocal(chaveStr, async () => {
      if (!this.usarAdvisoryLockSql) {
        return fn();
      }

      const inicio = Date.now();
      let adquirido = false;

      while (Date.now() - inicio < timeoutMs) {
        const { data, error } = await this.db.rpc("adquirir_lock_chave", {
          chave_lock: chaveStr,
          ttl_segundos: ttlSegundos
        });

        if (error) {
          throw new Error(`Falha ao adquirir lock ${chaveStr}: ${error.message}`);
        }

        if (data === true) {
          adquirido = true;
          break;
        }

        await dormir(250);
      }

      if (!adquirido) {
        throw new Error(`Timeout aguardando lock para chave: ${chaveStr}`);
      }

      try {
        return await fn();
      } finally {
        await this.db.rpc("liberar_lock_chave", { chave_lock: chaveStr }).catch(() => {});
      }
    });
  }

  async buscarPedidoPorCanalCodigo(canal, codigoPedidoCanal) {
    const { data, error } = await this.db
      .from("pedidos")
      .select("*")
      .eq("canal", canal)
      .eq("codigo_pedido_canal", String(codigoPedidoCanal))
      .maybeSingle();

    if (error) throw new Error(`buscarPedidoPorCanalCodigo: ${error.message}`);
    return paraPedidoJs(data);
  }

  async criarPedido(dados) {
    const rowDb = paraPedidoDb({
      ...dados,
      statusPedido: dados.statusPedido || "RECEBIDO"
    });

    const { data, error } = await this.db
      .from("pedidos")
      .insert(rowDb)
      .select("*")
      .single();

    if (error) throw new Error(`criarPedido: ${error.message}`);
    return paraPedidoJs(data);
  }

  async obterPedido(pedidoId) {
    const { data, error } = await this.db
      .from("pedidos")
      .select("*")
      .eq("id", pedidoId)
      .maybeSingle();

    if (error) throw new Error(`obterPedido: ${error.message}`);
    return paraPedidoJs(data);
  }

  async atualizarPedido(pedidoId, patch) {
    const rowDb = paraPedidoDb(patch);
    const { data, error } = await this.db
      .from("pedidos")
      .update(rowDb)
      .eq("id", pedidoId)
      .select("*")
      .single();

    if (error) throw new Error(`atualizarPedido: ${error.message}`);
    return paraPedidoJs(data);
  }

  async listarFilaFornecedores(produtoId, variacaoId = null) {
    const { data, error } = await this.db
      .from("fila_fornecedores")
      .select("*")
      .eq("produto_id", produtoId)
      .eq("ativo", true)
      .order("ordem", { ascending: true });

    if (error) throw new Error(`listarFilaFornecedores: ${error.message}`);

    const itens = (data || []).filter((item) => {
      if (!variacaoId) return true;
      return !item.variacao_id || item.variacao_id === variacaoId;
    });

    return itens.map((item) => ({
      id: item.id,
      produtoId: item.produto_id,
      variacaoId: item.variacao_id || null,
      fornecedorId: item.fornecedor_id,
      ordem: Number(item.ordem ?? 1),
      ativo: Boolean(item.ativo),
      custoUnitario: Number(item.custo_unitario ?? 0),
      modalidadeExpedicao: item.modalidade_expedicao || "ENVIO_DIRETO",
      custoColetaEstimado: Number(item.custo_coleta_estimado ?? 0),
      enderecoColeta: item.endereco_coleta || null
    }));
  }

  async obterFornecedor(fornecedorId) {
    const { data, error } = await this.db
      .from("fornecedores")
      .select("*")
      .eq("id", fornecedorId)
      .maybeSingle();

    if (error) throw new Error(`obterFornecedor: ${error.message}`);
    if (!data) return null;
    return {
      id: data.id,
      nome: data.nome,
      idioma: data.idioma || "pt-BR",
      chavePixWhitelist: data.chave_pix_whitelist || null,
      ativo: Boolean(data.ativo)
    };
  }

  async criarTentativa(dados) {
    const rowDb = paraTentativaDb(dados);
    const { data, error } = await this.db
      .from("tentativas_fornecedor_pedido")
      .insert(rowDb)
      .select("*")
      .single();

    if (error) throw new Error(`criarTentativa: ${error.message}`);
    return paraTentativaJs(data);
  }

  async obterTentativa(tentativaId) {
    const { data, error } = await this.db
      .from("tentativas_fornecedor_pedido")
      .select("*")
      .eq("id", tentativaId)
      .maybeSingle();

    if (error) throw new Error(`obterTentativa: ${error.message}`);
    return paraTentativaJs(data);
  }

  async atualizarTentativa(tentativaId, patch) {
    const rowDb = paraTentativaDb(patch);
    const { data, error } = await this.db
      .from("tentativas_fornecedor_pedido")
      .update(rowDb)
      .eq("id", tentativaId)
      .select("*")
      .single();

    if (error) throw new Error(`atualizarTentativa: ${error.message}`);
    return paraTentativaJs(data);
  }

  async listarTentativasPedido(pedidoId) {
    const { data, error } = await this.db
      .from("tentativas_fornecedor_pedido")
      .select("*")
      .eq("pedido_id", pedidoId)
      .order("iniciado_em", { ascending: true });

    if (error) throw new Error(`listarTentativasPedido: ${error.message}`);
    return (data || []).map(paraTentativaJs);
  }
}

module.exports = {
  SupabaseOperacaoStore
};
