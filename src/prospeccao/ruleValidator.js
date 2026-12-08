const VALID_REGIONS = ['Brás', '25 de Março', 'Bom Retiro', 'São Paulo'];

function validatePixKey(rawKey) {
  if (!rawKey || typeof rawKey !== 'string') {
    return { valid: false, type: null, normalized: null };
  }

  const key = rawKey.trim();
  const digitsOnly = key.replace(/\D/g, '');

  if (/^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i.test(key)) {
    return { valid: true, type: 'evp', normalized: key.toLowerCase() };
  }
  if (/^[^\s@]+@[^\s@]+\.[^\s@]+$/.test(key)) {
    return { valid: true, type: 'email', normalized: key.toLowerCase() };
  }
  if (/^\+?55\d{10,11}$/.test(key.replace(/[\s()-]/g, ''))) {
    return { valid: true, type: 'phone', normalized: `+${digitsOnly}` };
  }
  if (/^\d{14}$/.test(digitsOnly) && !/^(\d)\1{13}$/.test(digitsOnly)) {
    return { valid: true, type: 'cnpj', normalized: digitsOnly };
  }
  if (/^\d{11}$/.test(digitsOnly) && !/^(\d)\1{10}$/.test(digitsOnly)) {
    return { valid: true, type: 'cpf', normalized: digitsOnly };
  }

  return { valid: false, type: null, normalized: null };
}

function validateSupplierPayload(extracted, supplierContext = {}) {
  const errors = [];
  const data = extracted || {};

  const supportsDropshipping = Boolean(data.supports_dropshipping);
  const supportsSingleUnit = Boolean(data.supports_single_unit);

  if (!supportsDropshipping && !supportsSingleUnit) {
    errors.push('Fornecedor precisa aceitar dropshipping ou venda avulsa.');
  }

  const price = Number(data.base_price_brl);
  if (!Number.isFinite(price) || price <= 0) {
    errors.push('Preço base em BRL (base_price_brl) inválido ou ausente.');
  }

  const pixCheck = validatePixKey(data.pix_key);
  if (!pixCheck.valid) {
    errors.push('Chave Pix ausente ou em formato inválido (CPF, CNPJ, e-mail, +55 telefone ou EVP).');
  }

  const logistics = String(data.logistics_notes || '').trim();
  const shippingDays = data.shipping_time_days != null ? Number(data.shipping_time_days) : null;
  if (!logistics && (!Number.isFinite(shippingDays) || shippingDays <= 0)) {
    errors.push('Critério de logística/prazo de envio não confirmado.');
  }

  const region = data.region || supplierContext.region || '';
  if (!VALID_REGIONS.includes(region)) {
    errors.push(`Região "${region}" fora do escopo (Brás, 25 de Março, Bom Retiro).`);
  }

  const sanitized = {
    business_name: String(data.business_name || supplierContext.business_name || '').trim(),
    instagram_handle: supplierContext.instagram_handle || null,
    whatsapp: data.whatsapp || supplierContext.phone || null,
    region,
    supports_dropshipping: supportsDropshipping,
    supports_single_unit: supportsSingleUnit,
    base_price_brl: Number.isFinite(price) ? Number(price.toFixed(2)) : null,
    min_order_qty: Number.isInteger(data.min_order_qty) && data.min_order_qty > 0 ? data.min_order_qty : 1,
    shipping_time_days: Number.isFinite(shippingDays) && shippingDays > 0 ? Math.round(shippingDays) : null,
    logistics_notes: logistics || null,
    pix_key: pixCheck.normalized,
    pix_key_type: pixCheck.type,
  };

  return { valid: errors.length === 0, errors, sanitized };
}

module.exports = { validatePixKey, validateSupplierPayload };
