class SupabaseFinanceiroAlertas {
  constructor({ db }) {
    this.db = db;
  }

  async registrarPagamentoFornecedor({
    idempotencyKey,
    pedidoId,
    tentativaId,
    fornecedorId,
    chavePix,
    valor,
    statusPix = "CONCLUIDO",
    txIdBanco = null,
    lucroExtraGerado = 0
  }) {
    const { data: existente } = await this.db
      .from("pagamentos_pix")
      .select("*")
      .eq("idempotency_key", idempotencyKey)
      .maybeSingle();

    if (existente) return existente;

    const { data, error } = await this.db
      .from("pagamentos_pix")
      .insert({
        idempotency_key: idempotencyKey,
        pedido_id: pedidoId,
        tentativa_id: tentativaId || null,
        fornecedor_id: fornecedorId,
        chave_pix: chavePix,
        valor: Number(valor || 0),
        status_pix: statusPix,
        tx_id_banco: txIdBanco
      })
      .select("*")
      .single();

    if (error) throw new Error(`registrarPagamentoFornecedor: ${error.message}`);

    await this.db.from("conciliacao_financeira").insert({
      pedido_id: pedidoId,
      tipo_lancamento: "PIX_FORNECEDOR",
      valor: -Math.abs(Number(valor || 0)),
      referencia_key: idempotencyKey
    });

    if (Number(lucroExtraGerado || 0) > 0) {
      await this.db.from("conciliacao_financeira").insert({
        pedido_id: pedidoId,
        tipo_lancamento: "LUCRO_EXTRA_NEGOCIACAO",
        valor: Number(lucroExtraGerado),
        referencia_key: `${idempotencyKey}:extra`
      });
    }

    return data;
  }

  async registrarEstornoRuptura({
    idempotencyKey,
    pedidoId,
    valorEstornado,
    statusEstorno = "CONCLUIDO"
  }) {
    const { data: existente } = await this.db
      .from("estornos_pedidos")
      .select("*")
      .eq("idempotency_key", idempotencyKey)
      .maybeSingle();

    if (existente) return existente;

    const { data, error } = await this.db
      .from("estornos_pedidos")
      .insert({
        idempotency_key: idempotencyKey,
        pedido_id: pedidoId,
        valor_estornado: Number(valorEstornado || 0),
        status_estorno: statusEstorno
      })
      .select("*")
      .single();

    if (error) throw new Error(`registrarEstornoRuptura: ${error.message}`);

    await this.db.from("conciliacao_financeira").insert({
      pedido_id: pedidoId,
      tipo_lancamento: "ESTORNO_CLIENTE",
      valor: -Math.abs(Number(valorEstornado || 0)),
      referencia_key: idempotencyKey
    });

    return data;
  }

  async criarAlerta({
    pedidoId = null,
    produtoId = null,
    tipoAlerta,
    severidade = "ALTA",
    mensagem
  }) {
    const { data, error } = await this.db
      .from("alertas_criticos")
      .insert({
        pedido_id: pedidoId,
        produto_id: produtoId,
        tipo_alerta: tipoAlerta,
        severidade,
        mensagem,
        resolvido: false
      })
      .select("*")
      .single();

    if (error) throw new Error(`criarAlerta: ${error.message}`);
    return data;
  }
}

module.exports = {
  SupabaseFinanceiroAlertas
};
