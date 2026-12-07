const { createClient } = require("@supabase/supabase-js");

async function rodarHealthcheck() {
  const supabaseUrl = process.env.SUPABASE_URL;
  const supabaseServiceKey = process.env.SUPABASE_SERVICE_ROLE_KEY;

  if (!supabaseUrl || !supabaseServiceKey) {
    console.error("Defina SUPABASE_URL e SUPABASE_SERVICE_ROLE_KEY");
    process.exit(1);
  }

  const db = createClient(supabaseUrl, supabaseServiceKey, {
    auth: { persistSession: false, autoRefreshToken: false }
  });

  const tabelas = [
    "fornecedores",
    "produtos",
    "produto_variacoes",
    "fila_fornecedores",
    "anuncios_canais",
    "pedidos",
    "tentativas_fornecedor_pedido",
    "pagamentos_pix",
    "estornos_pedidos",
    "conciliacao_financeira",
    "alertas_criticos",
    "fila_retentativas",
    "locks_operacionais"
  ];

  const checksTabelas = {};
  let todasTabelasOk = true;

  for (const tabela of tabelas) {
    const { error } = await db.from(tabela).select("*").limit(1);
    const ok = !error;
    if (!ok) todasTabelasOk = false;
    checksTabelas[tabela] = { ok, erro: error ? error.message : null };
  }

  const chaveTeste = `healthcheck_lock_${Date.now()}`;
  const { data: lockAdquirido, error: erroLock } = await db.rpc("adquirir_lock_chave", {
    chave_lock: chaveTeste,
    ttl_segundos: 15
  });
  await db.rpc("liberar_lock_chave", { chave_lock: chaveTeste }).catch(() => {});

  const rpcLockOk = !erroLock && lockAdquirido === true;
  const geralOk = todasTabelasOk && rpcLockOk;

  console.log(
    JSON.stringify(
      {
        geralOk,
        rpcLockOk,
        erroLock: erroLock ? erroLock.message : null,
        checksTabelas
      },
      null,
      2
    )
  );

  process.exit(geralOk ? 0 : 1);
}

rodarHealthcheck().catch((err) => {
  console.error(err);
  process.exit(1);
});
