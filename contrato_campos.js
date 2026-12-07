function paraPedidoDb(obj = {}) {
  const map = {
    id: "id",
    codigoPedidoCanal: "codigo_pedido_canal",
    canal: "canal",
    produtoId: "produto_id",
    variacaoId: "variacao_id",
    quantidade: "quantidade",
    valorBrutoCliente: "valor_bruto_cliente",
    custoBaseReferencia: "custo_base_referencia",
    custoMaximoPermitido: "custo_maximo_permitido",
    etiquetaUrl: "etiqueta_url",
    codigoRastreio: "codigo_rastreio",
    statusPedido: "status_pedido",
    fornecedorConfirmadoId: "fornecedor_confirmado_id",
    modalidadeExpedicao: "modalidade_expedicao",
    statusColeta: "status_coleta",
    aguardarEtiquetaAte: "aguardar_etiqueta_ate"
  };

  const out = {};
  for (const [k, v] of Object.entries(obj)) {
    if (v === undefined) continue;
    out[map[k] || k] = v;
  }
  out.atualizado_em = new Date().toISOString();
  return out;
}

function paraPedidoJs(row) {
  if (!row) return null;
  return {
    id: row.id,
    codigoPedidoCanal: row.codigo_pedido_canal,
    canal: row.canal,
    produtoId: row.produto_id,
    variacaoId: row.variacao_id || null,
    quantidade: Number(row.quantidade ?? 1),
    valorBrutoCliente: Number(row.valor_bruto_cliente ?? 0),
    custoBaseReferencia: Number(row.custo_base_referencia ?? 0),
    custoMaximoPermitido: Number(row.custo_maximo_permitido ?? 0),
    etiquetaUrl: row.etiqueta_url || null,
    codigoRastreio: row.codigo_rastreio || null,
    statusPedido: row.status_pedido,
    fornecedorConfirmadoId: row.fornecedor_confirmado_id || null,
    modalidadeExpedicao: row.modalidade_expedicao || "ENVIO_DIRETO",
    statusColeta: row.status_coleta || "NAO_APLICAVEL",
    aguardarEtiquetaAte: row.aguardar_etiqueta_ate || null
  };
}

function paraTentativaDb(obj = {}) {
  const map = {
    id: "id",
    pedidoId: "pedido_id",
    filaFornecedorId: "fila_fornecedor_id",
    fornecedorId: "fornecedor_id",
    idiomaEnviado: "idioma_enviado",
    valorOrdemLiquido: "valor_ordem_liquido",
    lucroExtraGerado: "lucro_extra_gerado",
    etapaAtual: "etapa_atual",
    iniciadoEm: "iniciado_em",
    lembrete5mEm: "lembrete_5m_em",
    alerta10mEm: "alerta_10m_em",
    expira15mEm: "expira_15m_em",
    respondidoEm: "respondido_em",
    lembrete5mEnviado: "lembrete_5m_enviado",
    alerta10mEnviado: "alerta_10m_enviado",
    expirado15mProcessado: "expirado_15m_processado"
  };

  const out = {};
  for (const [k, v] of Object.entries(obj)) {
    if (v === undefined) continue;
    out[map[k] || k] = v;
  }
  return out;
}

function paraTentativaJs(row) {
  if (!row) return null;
  return {
    id: row.id,
    pedidoId: row.pedido_id,
    filaFornecedorId: row.fila_fornecedor_id || null,
    fornecedorId: row.fornecedor_id,
    idioma: row.idioma_enviado || "pt-BR",
    idiomaEnviado: row.idioma_enviado || "pt-BR",
    valorOrdemLiquido: Number(row.valor_ordem_liquido ?? 0),
    lucroExtraGerado: Number(row.lucro_extra_gerado ?? 0),
    etapaAtual: row.etapa_atual,
    iniciadoEm: row.iniciado_em,
    lembrete5mEm: row.lembrete_5m_em,
    alerta10mEm: row.alerta_10m_em,
    expira15mEm: row.expira_15m_em,
    respondidoEm: row.respondido_em || null,
    lembrete5mEnviado: Boolean(row.lembrete_5m_enviado),
    alerta10mEnviado: Boolean(row.alerta_10m_enviado),
    expirado15mProcessado: Boolean(row.expirado_15m_processado)
  };
}

module.exports = {
  paraPedidoDb,
  paraPedidoJs,
  paraTentativaDb,
  paraTentativaJs
};
