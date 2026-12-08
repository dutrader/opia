const http = require("http");
const fs = require("fs");
const path = require("path");
const { createClient } = require("@supabase/supabase-js");

const { SupabaseOperacaoStore } = require("./supabase_store");
const { SupabaseFinanceiroAlertas } = require("./supabase_financeiro_alertas");
const { Fila15MinutosStateMachineV2 } = require("./state_machine_15m_v2");
const { WebhookPedidoProcessor } = require("./webhook_etiqueta_handler");
const { WorkerReconciliador } = require("./worker_reconciliador");
const { paraPedidoJs } = require("./contrato_campos");
const { handleProspeccaoHttp } = require("./src/prospeccao/rotasHttp");
const { runScoutCycle } = require("./src/prospeccao/instagramScout");
const { runSelfImprovementCycle } = require("./src/prospeccao/selfImprover");
const { DEFAULT_SYSTEM_INSTRUCTION } = require("./src/prospeccao/agentEngine");

function lerJsonBody(req, limiteBytes = 1024 * 1024) {
  return new Promise((resolve, reject) => {
    let totalBytes = 0;
    const chunks = [];

    req.on("data", (chunk) => {
      totalBytes += chunk.length;
      if (totalBytes > limiteBytes) {
        reject(new Error("Payload excedeu o limite permitido"));
        req.destroy();
        return;
      }
      chunks.push(chunk);
    });

    req.on("end", () => {
      const raw = Buffer.concat(chunks).toString("utf8").trim();
      if (!raw) return resolve({});
      try {
        resolve(JSON.parse(raw));
      } catch {
        reject(new Error("JSON inválido no corpo da requisição"));
      }
    });

    req.on("error", reject);
  });
}

function enviarJson(res, statusCode, payload) {
  const body = JSON.stringify(payload);
  res.writeHead(statusCode, {
    "Content-Type": "application/json; charset=utf-8",
    "Content-Length": Buffer.byteLength(body)
  });
  res.end(body);
}

function enviarHtml(res, arquivoPath) {
  const html = fs.readFileSync(arquivoPath, "utf8");
  res.writeHead(200, {
    "Content-Type": "text/html; charset=utf-8",
    "Content-Length": Buffer.byteLength(html)
  });
  res.end(html);
}

function criarAdaptadoresExternos({ db, financeiroAlertas }) {
  const mensageria = {
    async enviarParaFornecedor({ fornecedorId, idioma, pedidoId, tentativaId, etiquetaUrl, mensagem }) {
      console.log(
        JSON.stringify({
          evento: "ENVIO_FORNECEDOR",
          fornecedorId,
          idioma,
          pedidoId,
          tentativaId,
          temEtiqueta: Boolean(etiquetaUrl),
          mensagem
        })
      );
    }
  };

  const pixGateway = {
    async enviarPixComIdempotencia({ idempotencyKey, pedidoId, tentativaId, fornecedorId, chavePix, valor }) {
      console.log(
        JSON.stringify({
          evento: "CHAMADA_PIX_GATEWAY",
          idempotencyKey,
          pedidoId,
          tentativaId,
          fornecedorId,
          chavePix,
          valor
        })
      );
      return {
        status: "CONCLUIDO",
        txId: `pix_${Date.now()}_${idempotencyKey.slice(-8)}`
      };
    }
  };

  const motoboyClient = {
    async solicitarColetaMotoboy({ pedidoId, fornecedorId, enderecoColeta, etiquetaUrl }) {
      console.log(
        JSON.stringify({
          evento: "SOLICITAR_COLETA_MOTOBOY",
          pedidoId,
          fornecedorId,
          enderecoColeta: enderecoColeta || "ENDERECO_FORNECEDOR_NAO_INFORMADO",
          temEtiqueta: Boolean(etiquetaUrl)
        })
      );
      return {
        status: "MOTOBOY_SOLICITADO",
        corridaId: `motoboy_${Date.now()}`
      };
    }
  };

  const canais = {
    async pausarAnunciosProduto({ produtoId, variacaoId, motivo }) {
      if (!produtoId) return;
      await db
        .from("anuncios_canais")
        .update({ status_anuncio: "PAUSADO", atualizado_em: new Date().toISOString() })
        .eq("produto_id", produtoId);

      console.log(
        JSON.stringify({
          evento: "PAUSA_ANUNCIO_CANAL",
          produtoId,
          variacaoId: variacaoId || null,
          motivo
        })
      );
    },

    async estornarPedidoIntegral({ idempotencyKey, pedidoId, canal, codigoPedidoCanal, valorBruto }) {
      console.log(
        JSON.stringify({
          evento: "ESTORNO_PEDIDO_CANAL",
          idempotencyKey,
          pedidoId,
          canal,
          codigoPedidoCanal,
          valorBruto
        })
      );
      return {
        sucesso: true,
        refundId: `ref_${Date.now()}`
      };
    }
  };

  const etiquetasClient = {
    async obterEtiqueta({ pedidoId }) {
      const { data } = await db
        .from("pedidos")
        .select("etiqueta_url")
        .eq("id", pedidoId)
        .maybeSingle();

      if (data?.etiqueta_url) {
        return { url: data.etiqueta_url };
      }
      return null;
    }
  };

  const financeiro = {
    async registrarPagamentoFornecedor(dados) {
      return financeiroAlertas.registrarPagamentoFornecedor(dados);
    },
    async registrarEstornoRuptura(dados) {
      return financeiroAlertas.registrarEstornoRuptura(dados);
    }
  };

  const alertas = {
    async criarAlerta(dados) {
      return financeiroAlertas.criarAlerta(dados);
    }
  };

  return { mensageria, pixGateway, motoboyClient, canais, etiquetasClient, financeiro, alertas };
}

async function acionarColetaSeNecessario({ db, store, externos, pedidoId, fornecedorId }) {
  const pedidoRaw = await store.obterPedido(pedidoId);
  const pedido = pedidoRaw ? paraPedidoJs(pedidoRaw) : null;
  if (!pedido) return { coletaAcionada: false, motivo: "PEDIDO_NAO_ENCONTRADO" };

  let modalidade = pedido.modalidadeExpedicao || "ENVIO_DIRETO";
  let enderecoColeta = null;

  if (fornecedorId) {
    const { data: filaItem } = await db
      .from("fila_fornecedores")
      .select("modalidade_expedicao, endereco_coleta")
      .eq("fornecedor_id", fornecedorId)
      .maybeSingle();

    if (filaItem?.modalidade_expedicao) {
      modalidade = filaItem.modalidade_expedicao;
    }
    enderecoColeta = filaItem?.endereco_coleta || null;
  }

  if (modalidade !== "COLETA_MOTOBOY") {
    return { coletaAcionada: false, modalidade };
  }

  await store.atualizarPedido(pedido.id, {
    modalidadeExpedicao: "COLETA_MOTOBOY",
    statusColeta: "MOTOBOY_SOLICITADO"
  });

  try {
    await externos.motoboyClient.solicitarColetaMotoboy({
      pedidoId: pedido.id,
      fornecedorId,
      enderecoColeta,
      etiquetaUrl: pedido.etiquetaUrl
    });
    return { coletaAcionada: true, modalidade: "COLETA_MOTOBOY" };
  } catch (err) {
    await store.atualizarPedido(pedido.id, { statusColeta: "FALHA_COLETA" });
    await db.from("fila_retentativas").insert({
      tipo_operacao: "CHAMAR_MOTOBOY",
      referencia_id: pedido.id,
      payload: {
        pedidoId: pedido.id,
        fornecedorId,
        enderecoColeta,
        etiquetaUrl: pedido.etiquetaUrl
      },
      tentativas: 1,
      max_tentativas: 5,
      proxima_execucao_em: new Date(Date.now() + 60000).toISOString(),
      ultimo_erro: err?.message || String(err),
      status: "PENDENTE"
    });
    await externos.alertas.criarAlerta({
      pedidoId: pedido.id,
      produtoId: pedido.produtoId,
      tipoAlerta: "FALHA_COLETA_MOTOBOY",
      severidade: "ALTA",
      mensagem: `Falha ao chamar motoboy para pedido ${pedido.codigoPedidoCanal}; enfileirado para retentativa.`
    });
    return { coletaAcionada: false, enfileiradoRetentativa: true };
  }
}

async function iniciarServidor() {
  const supabaseUrl = process.env.SUPABASE_URL;
  const supabaseServiceKey = process.env.SUPABASE_SERVICE_ROLE_KEY;
  const port = Number(process.env.PORT || 3000);
  const webhookSecret = process.env.WEBHOOK_SECRET || "";
  const intervaloReconciliadorMs = Number(process.env.RECONCILIADOR_INTERVALO_MS || 30000);

  if (!supabaseUrl || !supabaseServiceKey) {
    throw new Error("Defina SUPABASE_URL e SUPABASE_SERVICE_ROLE_KEY antes de iniciar o servidor");
  }

  const db = createClient(supabaseUrl, supabaseServiceKey, {
    auth: { persistSession: false, autoRefreshToken: false }
  });

  const store = new SupabaseOperacaoStore({
    supabaseUrl,
    supabaseServiceKey,
    usarAdvisoryLockSql: true
  });

  const financeiroAlertas = new SupabaseFinanceiroAlertas({ db });
  const externos = criarAdaptadoresExternos({ db, financeiroAlertas });

  const stateMachine = new Fila15MinutosStateMachineV2({
    store,
    mensageria: externos.mensageria,
    pixGateway: externos.pixGateway,
    canais: externos.canais,
    financeiro: externos.financeiro,
    alertas: externos.alertas,
    onResponderDuvida: async ({ tentativa, pedido }) => {
      if (tentativa.idioma === "zh-CN") {
        return `收到，订单 ${pedido.codigoPedidoCanal} 仍按原15分钟规则确认备货，面单已备好，确认后立即Pix打款。`;
      }
      return `Entendido. O pedido ${pedido.codigoPedidoCanal} segue na janela de 15 minutos com etiqueta pronta e Pix automático após a confirmação.`;
    }
  });

  const webhookProcessor = new WebhookPedidoProcessor({
    store,
    stateMachine,
    etiquetasClient: externos.etiquetasClient,
    canais: externos.canais,
    financeiro: externos.financeiro,
    alertas: externos.alertas,
    validarAssinaturaWebhook: async (_payload, headers) => {
      if (!webhookSecret) return true;
      const recebido = headers["x-webhook-secret"] || headers["X-Webhook-Secret"] || "";
      return recebido === webhookSecret;
    }
  });

  const reconciliador = new WorkerReconciliador({
    db,
    store,
    stateMachine,
    etiquetasClient: externos.etiquetasClient,
    canais: externos.canais,
    financeiro: externos.financeiro,
    alertas: externos.alertas,
    motoboyClient: externos.motoboyClient,
    config: { intervaloMs: intervaloReconciliadorMs }
  });

  reconciliador.iniciarLoop();

  if (process.env.SCOUT_CRON_ENABLED === "true") {
    const scoutIntervalMs = Math.max(Number(process.env.SCOUT_INTERVAL_MINUTES || 60), 15) * 60 * 1000;
    setInterval(async () => {
      try {
        const resumo = await runScoutCycle({ db, count: 3 });
        console.log(JSON.stringify({ evento: "SCOUT_CRON_CONCLUIDO", ...resumo }));
      } catch (err) {
        console.error(JSON.stringify({ evento: "SCOUT_CRON_ERRO", erro: err?.message || String(err) }));
      }
    }, scoutIntervalMs);
  }

  if (process.env.SELF_IMPROVE_CRON_ENABLED === "true") {
    const improveIntervalMs = Math.max(Number(process.env.SELF_IMPROVE_INTERVAL_HOURS || 24), 1) * 60 * 60 * 1000;
    setInterval(async () => {
      try {
        const resEvo = await runSelfImprovementCycle({
          db,
          defaultInstruction: DEFAULT_SYSTEM_INSTRUCTION
        });
        console.log(JSON.stringify({ evento: "AUTO_MELHORAMENTO_CONCLUIDO", ...resEvo }));
      } catch (err) {
        console.error(JSON.stringify({ evento: "AUTO_MELHORAMENTO_ERRO", erro: err?.message || String(err) }));
      }
    }, improveIntervalMs);
  }

  const painelPath = path.join(__dirname, "public", "painel.html");

  const server = http.createServer(async (req, res) => {
    const urlPath = (req.url || "/").split("?")[0];

    try {
      if (req.method === "GET" && (urlPath === "/" || urlPath === "/painel")) {
        if (fs.existsSync(painelPath)) {
          return enviarHtml(res, painelPath);
        }
        return enviarJson(res, 200, { status: "ok", painel: "arquivo public/painel.html não encontrado" });
      }

      if (req.method === "GET" && urlPath === "/health") {
        return enviarJson(res, 200, { status: "ok", timestamp: new Date().toISOString() });
      }

      if (req.method === "POST" && urlPath === "/cron/reconciliar") {
        const resumoCiclo = await reconciliador.executarCiclo();
        return enviarJson(res, 200, { status: "ok", ...resumoCiclo });
      }

      if (req.method === "GET" && urlPath === "/operacao/resumo") {
        const [
          { data: alertasAbertos },
          { data: retentativasPendentes },
          { data: pedidosEmCurso },
          { data: todosPedidos },
          { data: tentativasLucro },
          { data: estornos }
        ] = await Promise.all([
          db.from("alertas_criticos").select("*").eq("resolvido", false).order("criado_em", { ascending: false }).limit(20),
          db.from("fila_retentativas").select("*").in("status", ["PENDENTE", "FALHA_DEFINITIVA"]).order("criado_em", { ascending: false }).limit(20),
          db.from("pedidos").select("id, codigo_pedido_canal, canal, status_pedido, modalidade_expedicao, status_coleta").not("status_pedido", "in", "(CONCLUIDO,ESTORNADO_RUPTURA,FALHA_ETIQUETA_RUPTURA)").limit(20),
          db.from("pedidos").select("id, status_pedido, valor_bruto_cliente"),
          db.from("tentativas_fornecedor_pedido").select("lucro_extra_gerado, etapa_atual"),
          db.from("estornos_pedidos").select("valor_estornado, status_estorno")
        ]);

        const listaPedidos = todosPedidos || [];
        const listaTentativas = tentativasLucro || [];
        const listaEstornos = estornos || [];

        const totalPedidos = listaPedidos.length;
        const valorBrutoTotalPedidos = Number(
          listaPedidos.reduce((acc, p) => acc + Number(p.valor_bruto_cliente || 0), 0).toFixed(2)
        );

        const lucroExtraNegociacao = Number(
          listaTentativas
            .filter((t) =>
              ["PAGO_PIX", "CONFIRMADO_AGUARDANDO_PIX", "CONFIRMOU_PREPARO", "CONCLUIDO"].includes(
                t.etapa_atual
              )
            )
            .reduce((acc, t) => acc + Number(t.lucro_extra_gerado || 0), 0)
            .toFixed(2)
        );

        const quantidadeEstornos = listaEstornos.length;
        const valorTotalEstornos = Number(
          listaEstornos.reduce((acc, e) => acc + Number(e.valor_estornado || 0), 0).toFixed(2)
        );

        return enviarJson(res, 200, {
          totais: {
            pedidos: {
              quantidade: totalPedidos,
              valorBrutoTotal: valorBrutoTotalPedidos
            },
            lucroExtraNegociacao,
            estornos: {
              quantidade: quantidadeEstornos,
              valorTotal: valorTotalEstornos
            }
          },
          alertasAbertos: alertasAbertos || [],
          retentativasPendentes: retentativasPendentes || [],
          pedidosEmCurso: pedidosEmCurso || []
        });
      }

      if (req.method === "POST" && urlPath === "/webhooks/pedido") {
        const body = await lerJsonBody(req);
        const resultado = await webhookProcessor.receberWebhook(body, req.headers);
        return enviarJson(res, 200, resultado);
      }

      if (req.method === "POST" && urlPath === "/eventos/resposta-fornecedor") {
        const body = await lerJsonBody(req);
        const resultado = await stateMachine.processarRespostaFornecedor({
          pedidoId: body.pedidoId,
          tentativaId: body.tentativaId,
          decisaoFornecedor: body.decisaoFornecedor,
          mensagemFornecedor: body.mensagemFornecedor,
          chavePixSolicitadaNoChat: body.chavePixSolicitadaNoChat || null
        });

        let coletaInfo = null;
        if (body.pedidoEmbaladoParaColeta || body.decisaoFornecedor === "EMBALADO_PRONTO_COLETA") {
          coletaInfo = await acionarColetaSeNecessario({
            db,
            store,
            externos,
            pedidoId: body.pedidoId,
            fornecedorId: body.fornecedorId || null
          });
        }

        return enviarJson(res, 200, { ...resultado, coletaInfo });
      }

      // Rotas de Prospecção de Fornecedores, Webhooks Meta, Monitoramento e Auto-Melhoramento
      const tratadoProspeccao = await handleProspeccaoHttp({
        req,
        res,
        urlPath,
        fullUrl: req.url,
        db,
        lerJsonBody,
        enviarJson
      });
      if (tratadoProspeccao) return;

      return enviarJson(res, 404, { erro: "Rota não encontrada" });
    } catch (err) {
      await externos.alertas
        .criarAlerta({
          tipoAlerta: "ERRO_INTEGRACAO_CANAL",
          severidade: "ALTA",
          mensagem: `Erro HTTP em ${req.method} ${urlPath}: ${err?.message || String(err)}`
        })
        .catch(() => {});

      return enviarJson(res, 500, { erro: err?.message || "Erro interno do servidor" });
    }
  });

  server.listen(port, "0.0.0.0", () => {
    console.log(
      JSON.stringify({
        evento: "SERVIDOR_WORKER_INICIADO",
        porta: port,
        intervaloReconciliadorMs,
        rotas: [
          "GET /",
          "GET /painel",
          "GET /health",
          "POST /cron/reconciliar",
          "GET /operacao/resumo",
          "POST /webhooks/pedido",
          "POST /eventos/resposta-fornecedor",
          "GET /webhooks/meta",
          "POST /webhooks/meta",
          "GET /api/dashboard/prospecting",
          "GET /api/dashboard/negotiations",
          "GET /api/dashboard/evolution"
        ]
      })
    );
  });
}

iniciarServidor().catch((err) => {
  console.error("Falha fatal ao iniciar servidor/worker:", err);
  process.exit(1);
});
