async function sendMetaMessage({ channel, recipientId, text, fetchImpl = fetch }) {
  if (!recipientId || !text) {
    throw new Error('recipientId e text são obrigatórios para envio.');
  }

  if (channel === 'whatsapp') {
    const token = process.env.WHATSAPP_ACCESS_TOKEN || '';
    const phoneId = process.env.WHATSAPP_PHONE_NUMBER_ID || '';
    if (!token || !phoneId) {
      throw new Error('Credenciais da WhatsApp Cloud API não configuradas.');
    }

    const url = `https://graph.facebook.com/v20.0/${encodeURIComponent(phoneId)}/messages`;
    const res = await fetchImpl(url, {
      method: 'POST',
      headers: {
        Authorization: `Bearer ${token}`,
        'Content-Type': 'application/json',
      },
      body: JSON.stringify({
        messaging_product: 'whatsapp',
        to: recipientId,
        type: 'text',
        text: { body: text },
      }),
    });

    const data = await res.json();
    if (!res.ok) throw new Error(`Erro WhatsApp API: ${JSON.stringify(data)}`);
    return { externalMessageId: data?.messages?.[0]?.id || null };
  }

  if (channel === 'instagram_dm') {
    const token = process.env.META_PAGE_ACCESS_TOKEN || '';
    if (!token) {
      throw new Error('META_PAGE_ACCESS_TOKEN não configurado para Instagram DM.');
    }

    const url = `https://graph.facebook.com/v20.0/me/messages?access_token=${encodeURIComponent(token)}`;
    const res = await fetchImpl(url, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({
        recipient: { id: recipientId },
        message: { text },
      }),
    });

    const data = await res.json();
    if (!res.ok) throw new Error(`Erro Instagram DM API: ${JSON.stringify(data)}`);
    return { externalMessageId: data?.message_id || null };
  }

  throw new Error(`Canal não suportado: ${channel}`);
}

module.exports = { sendMetaMessage };
