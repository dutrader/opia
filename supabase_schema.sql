CREATE EXTENSION IF NOT EXISTS pgcrypto;

CREATE TABLE IF NOT EXISTS fornecedores (
  id UUID PRIMARY KEY DEFAULT gen_random_uuid(),
  nome TEXT NOT NULL,
  idioma TEXT NOT NULL DEFAULT 'pt-BR' CHECK (idioma IN ('zh-CN', 'pt-BR')),
  chave_pix_whitelist TEXT,
  ativo BOOLEAN NOT NULL DEFAULT TRUE,
  criado_em TIMESTAMPTZ NOT NULL DEFAULT NOW()
);

CREATE TABLE IF NOT EXISTS produtos (
  id UUID PRIMARY KEY DEFAULT gen_random_uuid(),
  sku TEXT UNIQUE NOT NULL,
  nome TEXT NOT NULL,
  preco_base_fornecedor NUMERIC(12,2) NOT NULL DEFAULT 0.00,
  custo_maximo_permitido NUMERIC(12,2) NOT NULL DEFAULT 0.00,
  ativo BOOLEAN NOT NULL DEFAULT TRUE,
  criado_em TIMESTAMPTZ NOT NULL DEFAULT NOW()
);

CREATE TABLE IF NOT EXISTS produto_variacoes (
  id UUID PRIMARY KEY DEFAULT gen_random_uuid(),
  produto_id UUID REFERENCES produtos(id) ON DELETE CASCADE,
  nome_variacao TEXT NOT NULL,
  custo_base_variacao NUMERIC(12,2) NOT NULL DEFAULT 0.00,
  ativo BOOLEAN NOT NULL DEFAULT TRUE
);

CREATE TABLE IF NOT EXISTS fila_fornecedores (
  id UUID PRIMARY KEY DEFAULT gen_random_uuid(),
  produto_id UUID NOT NULL,
  variacao_id UUID,
  fornecedor_id UUID NOT NULL,
  ordem INTEGER NOT NULL DEFAULT 1,
  ativo BOOLEAN NOT NULL DEFAULT TRUE,
  custo_unitario NUMERIC(12,2) NOT NULL DEFAULT 0.00,
  modalidade_expedicao TEXT NOT NULL DEFAULT 'ENVIO_DIRETO'
    CHECK (modalidade_expedicao IN ('ENVIO_DIRETO', 'COLETA_MOTOBOY')),
  custo_coleta_estimado NUMERIC(12,2) NOT NULL DEFAULT 0.00,
  endereco_coleta TEXT,
  atualizado_em TIMESTAMPTZ NOT NULL DEFAULT NOW()
);

CREATE TABLE IF NOT EXISTS anuncios_canais (
  id UUID PRIMARY KEY DEFAULT gen_random_uuid(),
  produto_id UUID NOT NULL,
  variacao_id UUID,
  canal TEXT NOT NULL,
  id_anuncio_canal TEXT,
  status_anuncio TEXT NOT NULL DEFAULT 'ATIVO',
  atualizado_em TIMESTAMPTZ NOT NULL DEFAULT NOW()
);

CREATE TABLE IF NOT EXISTS pedidos (
  id UUID PRIMARY KEY DEFAULT gen_random_uuid(),
  codigo_pedido_canal TEXT NOT NULL,
  canal TEXT NOT NULL,
  produto_id UUID NOT NULL,
  variacao_id UUID,
  quantidade INTEGER NOT NULL DEFAULT 1,
  valor_bruto_cliente NUMERIC(12,2) NOT NULL DEFAULT 0.00,
  custo_base_referencia NUMERIC(12,2) NOT NULL DEFAULT 0.00,
  custo_maximo_permitido NUMERIC(12,2) NOT NULL DEFAULT 0.00,
  etiqueta_url TEXT,
  codigo_rastreio TEXT,
  status_pedido TEXT NOT NULL DEFAULT 'RECEBIDO',
  fornecedor_confirmado_id UUID,
  modalidade_expedicao TEXT NOT NULL DEFAULT 'ENVIO_DIRETO'
    CHECK (modalidade_expedicao IN ('ENVIO_DIRETO', 'COLETA_MOTOBOY')),
  status_coleta TEXT NOT NULL DEFAULT 'NAO_APLICAVEL'
    CHECK (status_coleta IN ('NAO_APLICAVEL', 'AGUARDANDO_EMBALAGEM', 'MOTOBOY_SOLICITADO', 'COLETADO', 'FALHA_COLETA')),
  aguardar_etiqueta_ate TIMESTAMPTZ,
  criado_em TIMESTAMPTZ NOT NULL DEFAULT NOW(),
  atualizado_em TIMESTAMPTZ NOT NULL DEFAULT NOW(),
  UNIQUE (canal, codigo_pedido_canal)
);

CREATE TABLE IF NOT EXISTS tentativas_fornecedor_pedido (
  id UUID PRIMARY KEY DEFAULT gen_random_uuid(),
  pedido_id UUID NOT NULL REFERENCES pedidos(id) ON DELETE CASCADE,
  fila_fornecedor_id UUID,
  fornecedor_id UUID NOT NULL,
  idioma_enviado TEXT NOT NULL DEFAULT 'pt-BR',
  valor_ordem_liquido NUMERIC(12,2) NOT NULL DEFAULT 0.00,
  lucro_extra_gerado NUMERIC(12,2) NOT NULL DEFAULT 0.00,
  etapa_atual TEXT NOT NULL DEFAULT 'AGUARDANDO_RESPOSTA_INICIAL',
  iniciado_em TIMESTAMPTZ NOT NULL DEFAULT NOW(),
  lembrete_5m_em TIMESTAMPTZ,
  alerta_10m_em TIMESTAMPTZ,
  expira_15m_em TIMESTAMPTZ,
  respondido_em TIMESTAMPTZ,
  lembrete_5m_enviado BOOLEAN NOT NULL DEFAULT FALSE,
  alerta_10m_enviado BOOLEAN NOT NULL DEFAULT FALSE,
  expirado_15m_processado BOOLEAN NOT NULL DEFAULT FALSE
);

CREATE TABLE IF NOT EXISTS pagamentos_pix (
  id UUID PRIMARY KEY DEFAULT gen_random_uuid(),
  idempotency_key TEXT UNIQUE NOT NULL,
  pedido_id UUID NOT NULL,
  tentativa_id UUID,
  fornecedor_id UUID NOT NULL,
  chave_pix TEXT NOT NULL,
  valor NUMERIC(12,2) NOT NULL DEFAULT 0.00,
  status_pix TEXT NOT NULL DEFAULT 'PENDENTE',
  tx_id_banco TEXT,
  criado_em TIMESTAMPTZ NOT NULL DEFAULT NOW(),
  atualizado_em TIMESTAMPTZ NOT NULL DEFAULT NOW()
);

CREATE TABLE IF NOT EXISTS estornos_pedidos (
  id UUID PRIMARY KEY DEFAULT gen_random_uuid(),
  idempotency_key TEXT UNIQUE NOT NULL,
  pedido_id UUID NOT NULL,
  valor_estornado NUMERIC(12,2) NOT NULL DEFAULT 0.00,
  status_estorno TEXT NOT NULL DEFAULT 'CONCLUIDO',
  criado_em TIMESTAMPTZ NOT NULL DEFAULT NOW()
);

CREATE TABLE IF NOT EXISTS conciliacao_financeira (
  id UUID PRIMARY KEY DEFAULT gen_random_uuid(),
  pedido_id UUID NOT NULL,
  tipo_lancamento TEXT NOT NULL,
  valor NUMERIC(12,2) NOT NULL DEFAULT 0.00,
  referencia_key TEXT,
  criado_em TIMESTAMPTZ NOT NULL DEFAULT NOW()
);

CREATE TABLE IF NOT EXISTS alertas_criticos (
  id UUID PRIMARY KEY DEFAULT gen_random_uuid(),
  pedido_id UUID,
  produto_id UUID,
  tipo_alerta TEXT NOT NULL,
  severidade TEXT NOT NULL DEFAULT 'ALTA',
  mensagem TEXT NOT NULL,
  resolvido BOOLEAN NOT NULL DEFAULT FALSE,
  criado_em TIMESTAMPTZ NOT NULL DEFAULT NOW()
);

CREATE TABLE IF NOT EXISTS fila_retentativas (
  id UUID PRIMARY KEY DEFAULT gen_random_uuid(),
  tipo_operacao TEXT NOT NULL CHECK (tipo_operacao IN ('PIX_FORNECEDOR', 'ESTORNO_CANAL', 'PAUSA_ANUNCIO', 'CHAMAR_MOTOBOY')),
  referencia_id TEXT NOT NULL,
  payload JSONB NOT NULL,
  tentativas INTEGER NOT NULL DEFAULT 0,
  max_tentativas INTEGER NOT NULL DEFAULT 5,
  proxima_execucao_em TIMESTAMPTZ NOT NULL DEFAULT NOW(),
  ultimo_erro TEXT,
  status TEXT NOT NULL DEFAULT 'PENDENTE' CHECK (status IN ('PENDENTE', 'CONCLUIDO', 'FALHA_DEFINITIVA')),
  criado_em TIMESTAMPTZ NOT NULL DEFAULT NOW()
);

CREATE TABLE IF NOT EXISTS locks_operacionais (
  chave_lock TEXT PRIMARY KEY,
  locked_until TIMESTAMPTZ NOT NULL
);

CREATE OR REPLACE FUNCTION public.adquirir_lock_chave(chave_lock TEXT, ttl_segundos INT DEFAULT 30)
RETURNS BOOLEAN
LANGUAGE plpgsql
SECURITY DEFINER
SET search_path = public
AS $$
DECLARE
  adquirido BOOLEAN := FALSE;
BEGIN
  DELETE FROM locks_operacionais
  WHERE locks_operacionais.chave_lock = adquirir_lock_chave.chave_lock
    AND locked_until <= NOW();

  INSERT INTO locks_operacionais (chave_lock, locked_until)
  VALUES (adquirir_lock_chave.chave_lock, NOW() + make_interval(secs => ttl_segundos))
  ON CONFLICT (chave_lock) DO NOTHING;

  GET DIAGNOSTICS adquirido = ROW_COUNT;
  RETURN adquirido;
END;
$$;

CREATE OR REPLACE FUNCTION public.liberar_lock_chave(chave_lock TEXT)
RETURNS BOOLEAN
LANGUAGE plpgsql
SECURITY DEFINER
SET search_path = public
AS $$
BEGIN
  DELETE FROM locks_operacionais
  WHERE locks_operacionais.chave_lock = liberar_lock_chave.chave_lock;
  RETURN TRUE;
END;
$$;

GRANT USAGE ON SCHEMA public TO service_role;
GRANT ALL PRIVILEGES ON ALL TABLES IN SCHEMA public TO service_role;
GRANT ALL PRIVILEGES ON ALL SEQUENCES IN SCHEMA public TO service_role;
GRANT EXECUTE ON FUNCTION public.adquirir_lock_chave(TEXT, INT) TO service_role;
GRANT EXECUTE ON FUNCTION public.liberar_lock_chave(TEXT) TO service_role;

NOTIFY pgrst, 'reload schema';
