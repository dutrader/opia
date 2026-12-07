class WebhookPedidoProcessor {
  constructor({
    store,
    stateMachine,
    etiquetasClient,
    canais,
    financeiro,
    alertas,
    validarAssinaturaWebhook = null,
    tempoEsperaEtiquetaMs = 5 * 60 * 1000
  }) {
    this.store = store;
    this.stateMachine = stateMachine;
    this.etiquetasClient = etiquetasClient;
    this.canais = canais;
    this.financeiro = financeiro;
    this.alertas = alertas;
    this.validarAssinaturaWebhook = validarAssinaturaWebhook;
    this.tempoEsperaEtiquetaMs = tempoEsperaEtiquetaMs;
  }

  async receberWebhook(payload, headers = {}) {
    if (this.validarAssinaturaWebhook) {
      const valido = await this.validarAssinaturaWebhook(payload, headers);
      if (!valido) {
        throw new Error("Assinatura de webhook inválida");
      }
    }

    const canal = payload.canal;
    const codigoPedidoCanal = String(payload.codigoPedidoCanal || "");
    if (!canal || !codigoPedidoCanal || !payload.produtoId) {
      throw new Error("Payload de webhook incompleto: informe canal, codigoPedidoCanal e produtoId");
    }

    return this.store.comLock(`webhook:${canal}:${codigoPedidoCanal}`, async () => {
      const existente = await this.store.buscarPedidoPorCanalCodigo(canal, codigoPedidoCanal);
      if (existente) {
        return {
          status: "DUPLICADO_IGNORADO",
          pedidoId: existente.id,
          statusPedido: existente.statusPedido
        };
      }

      if (payload.statusPagamento && payload.statusPagamento !== "PAGO") {
        return {
          status: "AGUARDANDO_PAGAMENTO",
          codigoPedidoCanal,
          statusPagamento: payload.statusPagamento
        };
      }

      const fila = await this.store.listarFilaFornecedores(payload.produtoId, payload.variacaoId || null);
      const primeiroItem = fila[0] || null;
      const custoBaseReferencia = Number(payload.custoBaseReferencia ?? primeiroItem?.custoUnitario ?? 0);
      const custoMaximoPermitido = Number(
        payload.custoMaximoPermitido ?? (custoBaseReferencia > 0 ? custoBaseReferencia * 1.15 : 0)
      );
      const modalidadeExpedicao = primeiroItem?.modalidadeExpedicao || payload.modalidadeExpedicao || "ENVIO_DIRETO";

      const aguardarEtiquetaAte = payload.etiquetaUrl
        ? null
        : new Date(Date.now() + this.tempoEsperaEtiquetaMs).toISOString();

      const pedidoCriado = await this.store.criarPedido({
        codigoPedidoCanal,
        canal,
        produtoId: payload.produtoId,
        variacaoId: payload.variacaoId || null,
        quantidade: Number(payload.quantidade || 1),
        valorBrutoCliente: Number(payload.valorBrutoCliente || 0),
        custoBaseReferencia,
        custoMaximoPermitido,
        etiquetaUrl: payload.etiquetaUrl || null,
        statusPedido: payload.etiquetaUrl ? "PRONTO_PARA_DESPACHO" : "AGUARDANDO_ETIQUETA",
        modalidadeExpedicao,
        statusColeta: modalidadeExpedicao === "COLETA_MOTOBOY" ? "AGUARDANDO_EMBALAGEM" : "NAO_APLICAVEL",
        aguardarEtiquetaAte
      });

      if (!primeiroItem) {
        await this.stateMachine._executarRupturaTotal(pedidoCriado, "FILA_VAZIA_NA_CHEGADA");
        return { status: "RUPTURA_IMEDIATA", pedidoId: pedidoCriado.id };
      }

      if (pedidoCriado.etiquetaUrl) {
        const inicio = await this.stateMachine.iniciarProximaTentativaNaFila(pedidoCriado);
        return { status: "DESPACHO_INICIADO", pedidoId: pedidoCriado.id, ...inicio };
      }

      const etiquetaInfo = this.etiquetasClient?.obterEtiqueta
        ? await this.etiquetasClient.obterEtiqueta({
            pedidoId: pedidoCriado.id,
            canal,
            codigoPedidoCanal
          })
        : null;

      if (etiquetaInfo?.url) {
        const pedidoAtualizado = await this.store.atualizarPedido(pedidoCriado.id, {
          etiquetaUrl: etiquetaInfo.url,
          statusPedido: "PRONTO_PARA_DESPACHO"
        });
        const inicio = await this.stateMachine.iniciarProximaTentativaNaFila(pedidoAtualizado);
        return { status: "ETIQUETA_OBTIDA_E_DESPACHADA", pedidoId: pedidoAtualizado.id, ...inicio };
      }

      return {
        status: "AGUARDANDO_ETIQUETA_PERSISTIDO",
        pedidoId: pedidoCriado.id,
        aguardarEtiquetaAte
      };
    });
  }
}

module.exports = {
  WebhookPedidoProcessor
};
