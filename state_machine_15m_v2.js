const ETAPAS = {
  AGUARDANDO_RESPOSTA_INICIAL: "AGUARDANDO_RESPOSTA_INICIAL",
  LEMBRETE_5M_ENVIADO: "LEMBRETE_5M_ENVIADO",
  ALERTA_10M_ENVIADO: "ALERTA_10M_ENVIADO",
  EXPIRADO_15M: "EXPIRADO_15M",
  CONFIRMOU_PREPARO: "CONFIRMOU_PREPARO",
  PAGO_PIX: "PAGO_PIX",
  SEM_ESTOQUE_FAILOVER: "SEM_ESTOQUE_FAILOVER"
};

function montarMensagemOrdem({ idioma, codigoPedidoCanal, quantidade, etiquetaUrl, modalidadeExpedicao, marco = "T0" }) {
  const textoColeta =
    modalidadeExpedicao === "COLETA_MOTOBOY"
      ? idioma === "zh-CN"
        ? "打包完成后请通知取件，骑手将上门取件。"
        : "Após embalar, avise que está pronto; nosso motoboy fará a retirada no local."
      : idioma === "zh-CN"
      ? "请按面单自行发货并回传单号。"
      : "Envio próprio pelo fornecedor conforme etiqueta e envio do rastreio.";

  if (idioma === "zh-CN") {
    if (marco === "T5M") {
      return `提醒：订单 ${codigoPedidoCanal}（数量 ${quantidade}）仍在等待确认备货，请尽快回复是否有货及可否按时发出。`;
    }
    if (marco === "T10M") {
      return `最后5分钟提醒：订单 ${codigoPedidoCanal} 若未在15分钟内确认，将自动转给下一位供应商。`;
    }
    return `新订单 ${codigoPedidoCanal}，数量 ${quantidade}。面单链接：${etiquetaUrl || "待生成"}。${textoColeta} 请确认是否有货并可在15分钟内确认。`;
  }

  if (marco === "T5M") {
    return `Lembrete: pedido ${codigoPedidoCanal} (qtd ${quantidade}) aguardando confirmação de preparo/estoque.`;
  }
  if (marco === "T10M") {
    return `Alerta final (restam 5 min): pedido ${codigoPedidoCanal} será passado ao próximo fornecedor se não confirmado em 15 min.`;
  }
  return `Novo pedido ${codigoPedidoCanal}, qtd ${quantidade}. Etiqueta: ${etiquetaUrl || "pendente"}. ${textoColeta} Confirme disponibilidade e preparo dentro de 15 minutos.`;
}

class Fila15MinutosStateMachineV2 {
  constructor({
    store,
    mensageria,
    pixGateway,
    canais,
    financeiro,
    alertas,
    onResponderDuvida = null
  }) {
    this.store = store;
    this.mensageria = mensageria;
    this.pixGateway = pixGateway;
    this.canais = canais;
    this.financeiro = financeiro;
    this.alertas = alertas;
    this.onResponderDuvida = onResponderDuvida;
  }

  async iniciarProximaTentativaNaFila(pedido) {
    const fila = await this.store.listarFilaFornecedores(pedido.produtoId, pedido.variacaoId);
    const tentativasAnteriores = await this.store.listarTentativasPedido(pedido.id);
    const fornecedoresTentados = new Set(tentativasAnteriores.map((t) => t.fornecedorId));

    const proximoItem = fila.find((item) => !fornecedoresTentados.has(item.fornecedorId));

    if (!proximoItem) {
      await this._executarRupturaTotal(pedido, "FILA_ESGOTADA_15M");
      return { status: "RUPTURA_TOTAL" };
    }

    const fornecedor = await this.store.obterFornecedor(proximoItem.fornecedorId);
    const idioma = fornecedor?.idioma || "pt-BR";
    const modalidade = proximoItem.modalidadeExpedicao || pedido.modalidadeExpedicao || "ENVIO_DIRETO";
    const custoColeta = modalidade === "COLETA_MOTOBOY" ? Number(proximoItem.custoColetaEstimado || 0) : 0;
    const custoTotalEstimado = Number(proximoItem.custoUnitario || 0) * Number(pedido.quantidade || 1) + custoColeta;

    if (pedido.custoMaximoPermitido > 0 && custoTotalEstimado > pedido.custoMaximoPermitido) {
      await this.store.criarTentativa({
        pedidoId: pedido.id,
        filaFornecedorId: proximoItem.id,
        fornecedorId: proximoItem.fornecedorId,
        idiomaEnviado: idioma,
        valorOrdemLiquido: custoTotalEstimado,
        lucroExtraGerado: 0,
        etapaAtual: ETAPAS.SEM_ESTOQUE_FAILOVER,
        iniciadoEm: new Date().toISOString(),
        lembrete5mEm: new Date().toISOString(),
        alerta10mEm: new Date().toISOString(),
        expira15mEm: new Date().toISOString(),
        respondidoEm: new Date().toISOString(),
        expirado15mProcessado: true
      });

      return this.iniciarProximaTentativaNaFila(pedido);
    }

    const baseUnitario = pedido.custoBaseReferencia > 0 ? pedido.custoBaseReferencia : Number(proximoItem.custoUnitario || 0);
    const custoBaseTotal = baseUnitario * Number(pedido.quantidade || 1);
    const lucroExtraGerado = Math.max(
      0,
      Number((custoBaseTotal - Number(proximoItem.custoUnitario || 0) * Number(pedido.quantidade || 1)).toFixed(2))
    );

    const agora = Date.now();
    const tentativa = await this.store.criarTentativa({
      pedidoId: pedido.id,
      filaFornecedorId: proximoItem.id,
      fornecedorId: proximoItem.fornecedorId,
      idiomaEnviado: idioma,
      valorOrdemLiquido: Number(proximoItem.custoUnitario || 0) * Number(pedido.quantidade || 1),
      lucroExtraGerado,
      etapaAtual: ETAPAS.AGUARDANDO_RESPOSTA_INICIAL,
      iniciadoEm: new Date(agora).toISOString(),
      lembrete5mEm: new Date(agora + 5 * 60 * 1000).toISOString(),
      alerta10mEm: new Date(agora + 10 * 60 * 1000).toISOString(),
      expira15mEm: new Date(agora + 15 * 60 * 1000).toISOString()
    });

    await this.store.atualizarPedido(pedido.id, {
      statusPedido: "AGUARDANDO_FORNECEDOR_15M",
      modalidadeExpedicao: modalidade,
      statusColeta: modalidade === "COLETA_MOTOBOY" ? "AGUARDANDO_EMBALAGEM" : "NAO_APLICAVEL"
    });

    const mensagem = montarMensagemOrdem({
      idioma,
      codigoPedidoCanal: pedido.codigoPedidoCanal,
      quantidade: pedido.quantidade,
      etiquetaUrl: pedido.etiquetaUrl,
      modalidadeExpedicao: modalidade,
      marco: "T0"
    });

    await this.mensageria.enviarParaFornecedor({
      fornecedorId: proximoItem.fornecedorId,
      idioma,
      pedidoId: pedido.id,
      tentativaId: tentativa.id,
      etiquetaUrl: pedido.etiquetaUrl,
      mensagem
    });

    return {
      status: "TENTATIVA_INICIADA",
      tentativaId: tentativa.id,
      fornecedorId: proximoItem.fornecedorId
    };
  }

  async executarMarcoTimer({ pedidoId, tentativaId, marco }) {
    const pedido = await this.store.obterPedido(pedidoId);
    const tentativa = await this.store.obterTentativa(tentativaId);
    if (!pedido || !tentativa || tentativa.respondidoEm) {
      return { ignorado: true };
    }

    if (marco === "T5M_LEMBRETE") {
      await this.store.atualizarTentativa(tentativa.id, {
        etapaAtual: ETAPAS.LEMBRETE_5M_ENVIADO,
        lembrete5mEnviado: true
      });
      await this.mensageria.enviarParaFornecedor({
        fornecedorId: tentativa.fornecedorId,
        idioma: tentativa.idioma,
        pedidoId: pedido.id,
        tentativaId: tentativa.id,
        etiquetaUrl: pedido.etiquetaUrl,
        mensagem: montarMensagemOrdem({
          idioma: tentativa.idioma,
          codigoPedidoCanal: pedido.codigoPedidoCanal,
          quantidade: pedido.quantidade,
          etiquetaUrl: pedido.etiquetaUrl,
          modalidadeExpedicao: pedido.modalidadeExpedicao,
          marco: "T5M"
        })
      });
      return { marco: "T5M_LEMBRETE", ok: true };
    }

    if (marco === "T10M_ALERTA_FINAL") {
      await this.store.atualizarTentativa(tentativa.id, {
        etapaAtual: ETAPAS.ALERTA_10M_ENVIADO,
        alerta10mEnviado: true
      });
      await this.mensageria.enviarParaFornecedor({
        fornecedorId: tentativa.fornecedorId,
        idioma: tentativa.idioma,
        pedidoId: pedido.id,
        tentativaId: tentativa.id,
        etiquetaUrl: pedido.etiquetaUrl,
        mensagem: montarMensagemOrdem({
          idioma: tentativa.idioma,
          codigoPedidoCanal: pedido.codigoPedidoCanal,
          quantidade: pedido.quantidade,
          etiquetaUrl: pedido.etiquetaUrl,
          modalidadeExpedicao: pedido.modalidadeExpedicao,
          marco: "T10M"
        })
      });
      return { marco: "T10M_ALERTA_FINAL", ok: true };
    }

    if (marco === "T15M_EXPIRADO") {
      await this.store.atualizarTentativa(tentativa.id, {
        etapaAtual: ETAPAS.EXPIRADO_15M,
        respondidoEm: new Date().toISOString(),
        expirado15mProcessado: true
      });
      return this.iniciarProximaTentativaNaFila(pedido);
    }

    return { ignorado: true };
  }

  async processarRespostaFornecedor({
    pedidoId,
    tentativaId,
    decisaoFornecedor,
    mensagemFornecedor = "",
    chavePixSolicitadaNoChat = null
  }) {
    return this.store.comLock(`pedido:${pedidoId}`, async () => {
      const pedido = await this.store.obterPedido(pedidoId);
      const tentativa = await this.store.obterTentativa(tentativaId);
      if (!pedido || !tentativa) {
        throw new Error("Pedido ou tentativa não encontrados");
      }

      if (decisaoFornecedor === "NAO_CLARO_OU_DUVIDA") {
        if (this.onResponderDuvida) {
          const resposta = await this.onResponderDuvida({ tentativa, pedido, mensagemFornecedor });
          await this.mensageria.enviarParaFornecedor({
            fornecedorId: tentativa.fornecedorId,
            idioma: tentativa.idioma,
            pedidoId: pedido.id,
            tentativaId: tentativa.id,
            etiquetaUrl: pedido.etiquetaUrl,
            mensagem: resposta
          });
        }
        return { status: "DUVIDA_RESPONDIDA_SEM_RESETAR_TIMER", tentativaId: tentativa.id };
      }

      if (decisaoFornecedor === "SEM_ESTOQUE" || decisaoFornecedor === "RECUSOU") {
        await this.store.atualizarTentativa(tentativa.id, {
          etapaAtual: ETAPAS.SEM_ESTOQUE_FAILOVER,
          respondidoEm: new Date().toISOString()
        });
        return this.iniciarProximaTentativaNaFila(pedido);
      }

      if (decisaoFornecedor === "CONFIRMOU_PREPARO" || decisaoFornecedor === "EMBALADO_PRONTO_COLETA") {
        const agora = Date.now();
        const dentroJanela15m = !tentativa.expira15mEm || agora <= Date.parse(tentativa.expira15mEm);
        if (!dentroJanela15m) {
          await this.store.atualizarTentativa(tentativa.id, {
            etapaAtual: ETAPAS.EXPIRADO_15M,
            respondidoEm: new Date(agora).toISOString(),
            expirado15mProcessado: true
          });
          return this.iniciarProximaTentativaNaFila(pedido);
        }

        const fornecedor = await this.store.obterFornecedor(tentativa.fornecedorId);
        const chavePix = fornecedor?.chavePixWhitelist || null;

        if (!chavePix || (chavePixSolicitadaNoChat && chavePixSolicitadaNoChat !== chavePix)) {
          await this.alertas.criarAlerta({
            pedidoId: pedido.id,
            produtoId: pedido.produtoId,
            tipoAlerta: "CHAVE_PIX_NAO_AUTORIZADA",
            severidade: "CRITICA",
            mensagem: `Bloqueio de Pix para fornecedor ${tentativa.fornecedorId}: chave fora da whitelist ou ausente.`
          });
          return { status: "BLOQUEADO_CHAVE_PIX_WHITELIST", tentativaId: tentativa.id };
        }

        await this.store.atualizarTentativa(tentativa.id, {
          etapaAtual: ETAPAS.CONFIRMOU_PREPARO,
          respondidoEm: new Date(agora).toISOString()
        });

        const idempotencyKey = `pix:pedido:${pedido.id}:tentativa:${tentativa.id}`;
        const resultadoPix = await this.pixGateway.enviarPixComIdempotencia({
          idempotencyKey,
          pedidoId: pedido.id,
          tentativaId: tentativa.id,
          fornecedorId: tentativa.fornecedorId,
          chavePix,
          valor: tentativa.valorOrdemLiquido
        });

        await this.store.atualizarTentativa(tentativa.id, {
          etapaAtual: ETAPAS.PAGO_PIX
        });

        await this.store.atualizarPedido(pedido.id, {
          statusPedido: "PAGO_AO_FORNECEDOR",
          fornecedorConfirmadoId: tentativa.fornecedorId
        });

        await this.financeiro.registrarPagamentoFornecedor({
          idempotencyKey,
          pedidoId: pedido.id,
          tentativaId: tentativa.id,
          fornecedorId: tentativa.fornecedorId,
          chavePix,
          valor: tentativa.valorOrdemLiquido,
          statusPix: resultadoPix?.status || "CONCLUIDO",
          txIdBanco: resultadoPix?.txId || null,
          lucroExtraGerado: tentativa.lucroExtraGerado
        });

        return {
          status: "CONFIRMADO_E_PAGO_PIX",
          pedidoId: pedido.id,
          tentativaId: tentativa.id,
          txId: resultadoPix?.txId || null
        };
      }

      throw new Error(`Decisão de fornecedor não reconhecida: ${decisaoFornecedor}`);
    });
  }

  async _executarRupturaTotal(pedido, motivo) {
    await this.store.atualizarPedido(pedido.id, {
      statusPedido: "ESTORNADO_RUPTURA"
    });

    if (this.canais?.pausarAnunciosProduto) {
      await this.canais.pausarAnunciosProduto({
        produtoId: pedido.produtoId,
        variacaoId: pedido.variacaoId,
        motivo
      });
    }

    const idempotencyKey = `estorno:pedido:${pedido.id}`;
    if (this.canais?.estornarPedidoIntegral) {
      await this.canais.estornarPedidoIntegral({
        idempotencyKey,
        pedidoId: pedido.id,
        canal: pedido.canal,
        codigoPedidoCanal: pedido.codigoPedidoCanal,
        valorBruto: pedido.valorBrutoCliente
      });
    }

    if (this.financeiro?.registrarEstornoRuptura) {
      await this.financeiro.registrarEstornoRuptura({
        idempotencyKey,
        pedidoId: pedido.id,
        valorEstornado: pedido.valorBrutoCliente,
        statusEstorno: "CONCLUIDO"
      });
    }

    if (this.alertas?.criarAlerta) {
      await this.alertas.criarAlerta({
        pedidoId: pedido.id,
        produtoId: pedido.produtoId,
        tipoAlerta: "RUPTURA_TOTAL_ESTORNO",
        severidade: "CRITICA",
        mensagem: `Ruptura total no pedido ${pedido.codigoPedidoCanal} (${pedido.canal}) - motivo: ${motivo}.`
      });
    }
  }
}

module.exports = {
  Fila15MinutosStateMachineV2,
  ETAPAS
};
