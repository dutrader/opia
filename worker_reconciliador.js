const { ETAPAS } = require("./state_machine_15m_v2");

function calcularBackoffMs(tentativaAtual) {
  const baseMs = 60 * 1000;
  const expoente = Math.min(Math.max(Number(tentativaAtual || 0), 0), 5);
  return baseMs * Math.pow(2, expoente);
}

class WorkerReconciliador {
  constructor({
    db,
    store,
    stateMachine,
    etiquetasClient,
    canais,
    financeiro,
    alertas,
    motoboyClient = null,
    config = {}
  }) {
    this.db = db;
    this.store = store;
    this.stateMachine = stateMachine;
    this.etiquetasClient = etiquetasClient;
    this.canais = canais;
    this.financeiro = financeiro;
    this.alertas = alertas;
    this.motoboyClient = motoboyClient;
    this.intervaloMs = config.intervaloMs || 30000;
    this.limiteLote = config.limiteLote || 25;
    this._timerLoop = null;
    this._executando = false;
  }

  iniciarLoop() {
    if (this._timerLoop) return;
    this._timerLoop = setInterval(() => {
      this.executarCiclo().catch((err) => {
        console.error("Erro no ciclo do WorkerReconciliador:", err?.message || err);
      });
    }, this.intervaloMs);
  }

  pararLoop() {
    if (this._timerLoop) {
      clearInterval(this._timerLoop);
      this._timerLoop = null;
    }
  }

  async executarCiclo() {
    if (this._executando) return { ignorado: "JA_EM_EXECUCAO" };
    this._executando = true;

    try {
      const agoraIso = new Date().toISOString();
      const etiquetas = await this._reconciliarEtiquetasPendentes(agoraIso);
      const timers15m = await this._reconciliarTimers15Minutos(agoraIso);
      const retentativas = await this._reconciliarFilaRetentativas(agoraIso);

      return {
        executadoEm: agoraIso,
        etiquetasProcessadas: etiquetas.length,
        timers15mProcessados: timers15m.length,
        retentativasProcessadas: retentativas.length
      };
    } finally {
      this._executando = false;
    }
  }

  async _reconciliarEtiquetasPendentes(agoraIso) {
    const { data: pedidosPendentes, error } = await this.db
      .from("pedidos")
      .select("*")
      .eq("status_pedido", "AGUARDANDO_ETIQUETA")
      .limit(this.limiteLote);

    if (error) throw new Error(`_reconciliarEtiquetasPendentes: ${error.message}`);

    const resultados = [];

    for (const ped of pedidosPendentes || []) {
      try {
        await this.store.comLock(`etiqueta:${ped.id}`, async () => {
          const atual = await this.store.obterPedido(ped.id);
          if (!atual || atual.statusPedido !== "AGUARDANDO_ETIQUETA") return;

          const etiquetaInfo = this.etiquetasClient?.obterEtiqueta
            ? await this.etiquetasClient.obterEtiqueta({
                pedidoId: atual.id,
                canal: atual.canal,
                codigoPedidoCanal: atual.codigoPedidoCanal
              })
            : null;

          if (etiquetaInfo?.url) {
            const pedidoPronto = await this.store.atualizarPedido(atual.id, {
              etiquetaUrl: etiquetaInfo.url,
              statusPedido: "PRONTO_PARA_DESPACHO"
            });
            const r = await this.stateMachine.iniciarProximaTentativaNaFila(pedidoPronto);
            resultados.push({ pedidoId: atual.id, acao: "ETIQUETA_LIBERADA", detalhe: r });
            return;
          }

          const limiteExcedido =
            atual.aguardarEtiquetaAte && new Date(atual.aguardarEtiquetaAte).toISOString() <= agoraIso;

          if (limiteExcedido) {
            await this.store.atualizarPedido(atual.id, {
              statusPedido: "FALHA_ETIQUETA_RUPTURA"
            });

            if (this.canais?.pausarAnunciosProduto) {
              await this.canais.pausarAnunciosProduto({
                produtoId: atual.produtoId,
                variacaoId: atual.variacaoId,
                motivo: "TIMEOUT_ETIQUETA_SEM_DESPACHO"
              });
            }

            const idempotencyKey = `estorno:pedido:${atual.id}`;
            if (this.canais?.estornarPedidoIntegral) {
              await this.canais.estornarPedidoIntegral({
                idempotencyKey,
                pedidoId: atual.id,
                canal: atual.canal,
                codigoPedidoCanal: atual.codigoPedidoCanal,
                valorBruto: atual.valorBrutoCliente
              });
            }

            if (this.financeiro?.registrarEstornoRuptura) {
              await this.financeiro.registrarEstornoRuptura({
                idempotencyKey,
                pedidoId: atual.id,
                valorEstornado: atual.valorBrutoCliente,
                statusEstorno: "CONCLUIDO"
              });
            }

            if (this.alertas?.criarAlerta) {
              await this.alertas.criarAlerta({
                pedidoId: atual.id,
                produtoId: atual.produtoId,
                tipoAlerta: "TIMEOUT_ETIQUETA",
                severidade: "CRITICA",
                mensagem: `Etiqueta não liberada no prazo para pedido ${atual.codigoPedidoCanal} (${atual.canal}).`
              });
            }

            resultados.push({ pedidoId: atual.id, acao: "RUPTURA_POR_TIMEOUT_ETIQUETA" });
          }
        });
      } catch (err) {
        await this._registrarOuAgendarRetentativa({
          tipoOperacao: "PAUSA_ANUNCIO",
          referenciaId: ped.id,
          payload: { pedidoId: ped.id, origem: "reconciliar_etiqueta" },
          erroMsg: err?.message || String(err)
        }).catch(() => {});
      }
    }

    return resultados;
  }

  async _reconciliarTimers15Minutos(agoraIso) {
    const etapasAbertas = [
      ETAPAS.AGUARDANDO_RESPOSTA_INICIAL,
      ETAPAS.LEMBRETE_5M_ENVIADO,
      ETAPAS.ALERTA_10M_ENVIADO
    ];

    const { data: tentativas, error } = await this.db
      .from("tentativas_fornecedor_pedido")
      .select("*")
      .in("etapa_atual", etapasAbertas)
      .is("respondido_em", null)
      .limit(this.limiteLote);

    if (error) throw new Error(`_reconciliarTimers15Minutos: ${error.message}`);

    const resultados = [];
    const agoraMs = Date.parse(agoraIso);

    for (const tent of tentativas || []) {
      try {
        await this.store.comLock(`pedido:${tent.pedido_id}`, async () => {
          const atual = await this.store.obterTentativa(tent.id);
          if (!atual || atual.respondidoEm) return;

          if (
            atual.etapaAtual !== ETAPAS.AGUARDANDO_RESPOSTA_INICIAL &&
            atual.etapaAtual !== ETAPAS.LEMBRETE_5M_ENVIADO &&
            atual.etapaAtual !== ETAPAS.ALERTA_10M_ENVIADO
          ) {
            return;
          }

          if (atual.expira15mEm && Date.parse(atual.expira15mEm) <= agoraMs && !atual.expirado15mProcessado) {
            await this.store.atualizarTentativa(atual.id, { expirado15mProcessado: true });
            const r = await this.stateMachine.executarMarcoTimer({
              pedidoId: atual.pedidoId,
              tentativaId: atual.id,
              marco: "T15M_EXPIRADO"
            });
            resultados.push({ tentativaId: atual.id, marco: "T15M_EXPIRADO", r });
            return;
          }

          if (atual.alerta10mEm && Date.parse(atual.alerta10mEm) <= agoraMs && !atual.alerta10mEnviado) {
            await this.store.atualizarTentativa(atual.id, { alerta10mEnviado: true });
            const r = await this.stateMachine.executarMarcoTimer({
              pedidoId: atual.pedidoId,
              tentativaId: atual.id,
              marco: "T10M_ALERTA_FINAL"
            });
            resultados.push({ tentativaId: atual.id, marco: "T10M_ALERTA_FINAL", r });
            return;
          }

          if (atual.lembrete5mEm && Date.parse(atual.lembrete5mEm) <= agoraMs && !atual.lembrete5mEnviado) {
            await this.store.atualizarTentativa(atual.id, { lembrete5mEnviado: true });
            const r = await this.stateMachine.executarMarcoTimer({
              pedidoId: atual.pedidoId,
              tentativaId: atual.id,
              marco: "T5M_LEMBRETE"
            });
            resultados.push({ tentativaId: atual.id, marco: "T5M_LEMBRETE", r });
          }
        });
      } catch (err) {
        if (this.alertas?.criarAlerta) {
          await this.alertas
            .criarAlerta({
              pedidoId: tent.pedido_id,
              tipoAlerta: "ERRO_TIMER_15M",
              severidade: "ALTA",
              mensagem: `Falha ao reconciliar tentativa ${tent.id}: ${err?.message || String(err)}`
            })
            .catch(() => {});
        }
      }
    }

    return resultados;
  }

  async _reconciliarFilaRetentativas(agoraIso) {
    const { data: pendentes, error } = await this.db
      .from("fila_retentativas")
      .select("*")
      .eq("status", "PENDENTE")
      .lte("proxima_execucao_em", agoraIso)
      .order("proxima_execucao_em", { ascending: true })
      .limit(this.limiteLote);

    if (error) throw new Error(`_reconciliarFilaRetentativas: ${error.message}`);

    const resultados = [];

    for (const item of pendentes || []) {
      const proximaTentativa = Number(item.tentativas || 0) + 1;
      const maxTentativas = Number(item.max_tentativas || 5);

      try {
        await this._executarOperacaoRetentativa(item);

        await this.db
          .from("fila_retentativas")
          .update({
            status: "CONCLUIDO",
            tentativas: proximaTentativa,
            ultimo_erro: null
          })
          .eq("id", item.id);

        resultados.push({ id: item.id, tipo: item.tipo_operacao, status: "CONCLUIDO" });
      } catch (err) {
        const msgErro = err?.message || String(err);
        const esgotou = proximaTentativa >= maxTentativas;

        if (esgotou) {
          await this.db
            .from("fila_retentativas")
            .update({
              status: "FALHA_DEFINITIVA",
              tentativas: proximaTentativa,
              ultimo_erro: msgErro
            })
            .eq("id", item.id);

          if (this.alertas?.criarAlerta) {
            await this.alertas
              .criarAlerta({
                pedidoId: item.payload?.pedidoId || null,
                tipoAlerta: `FALHA_DEFINITIVA_${item.tipo_operacao}`,
                severidade: "CRITICA",
                mensagem: `Retentativa esgotada (${proximaTentativa}/${maxTentativas}) em ${item.tipo_operacao}: ${msgErro}`
              })
              .catch(() => {});
          }

          resultados.push({ id: item.id, tipo: item.tipo_operacao, status: "FALHA_DEFINITIVA" });
        } else {
          const proxMs = Date.now() + calcularBackoffMs(proximaTentativa);
          await this.db
            .from("fila_retentativas")
            .update({
              tentativas: proximaTentativa,
              proxima_execucao_em: new Date(proxMs).toISOString(),
              ultimo_erro: msgErro
            })
            .eq("id", item.id);

          resultados.push({ id: item.id, tipo: item.tipo_operacao, status: "REAGENDADO" });
        }
      }
    }

    return resultados;
  }

  async _executarOperacaoRetentativa(item) {
    const p = item.payload || {};

    switch (item.tipo_operacao) {
      case "PIX_FORNECEDOR":
        if (!this.financeiro?.registrarPagamentoFornecedor) {
          throw new Error("financeiro.registrarPagamentoFornecedor não configurado");
        }
        return this.financeiro.registrarPagamentoFornecedor(p);
      case "ESTORNO_CANAL":
        if (this.canais?.estornarPedidoIntegral) {
          await this.canais.estornarPedidoIntegral(p);
        }
        if (this.financeiro?.registrarEstornoRuptura) {
          await this.financeiro.registrarEstornoRuptura(p);
        }
        return { ok: true };
      case "PAUSA_ANUNCIO":
        if (!this.canais?.pausarAnunciosProduto) {
          throw new Error("canais.pausarAnunciosProduto não configurado");
        }
        return this.canais.pausarAnunciosProduto(p);
      case "CHAMAR_MOTOBOY":
        if (!this.motoboyClient?.solicitarColetaMotoboy) {
          throw new Error("motoboyClient.solicitarColetaMotoboy não configurado");
        }
        return this.motoboyClient.solicitarColetaMotoboy(p);
      default:
        throw new Error(`Tipo de retentativa desconhecido: ${item.tipo_operacao}`);
    }
  }

  async _registrarOuAgendarRetentativa({ tipoOperacao, referenciaId, payload, erroMsg }) {
    const { error } = await this.db.from("fila_retentativas").insert({
      tipo_operacao: tipoOperacao,
      referencia_id: referenciaId,
      payload,
      tentativas: 1,
      max_tentativas: 5,
      proxima_execucao_em: new Date(Date.now() + calcularBackoffMs(1)).toISOString(),
      ultimo_erro: erroMsg,
      status: "PENDENTE"
    });
    if (error) throw new Error(`_registrarOuAgendarRetentativa: ${error.message}`);
  }
}

module.exports = {
  WorkerReconciliador,
  calcularBackoffMs
};
