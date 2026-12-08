const { generateSearchTerms } = require('./termGenerator');

const COMMERCIAL_KEYWORDS = [
  'atacado',
  'importadora',
  'distribuidora',
  'fornecedor',
  'enviamos',
  'loja',
  'showroom',
  'whatsapp',
  'brás',
  'bras',
  '25 de março',
  '25 de marco',
  'bom retiro',
];

function evaluatePreFilter(profile) {
  const bio = String(profile.biography || profile.bio_summary || '').toLowerCase();
  const name = String(profile.name || profile.business_name || '').toLowerCase();
  const combined = `${name} ${bio}`;

  if (!profile.username && !profile.instagram_handle) {
    return { approved: false, reason: 'Perfil sem @handle válido.' };
  }

  const hasCommercialSignal = COMMERCIAL_KEYWORDS.some((kw) => combined.includes(kw));
  if (!hasCommercialSignal) {
    return {
      approved: false,
      reason: 'Bio/nome sem sinais comerciais de atacado ou região-alvo.',
    };
  }

  return { approved: true, reason: null };
}

async function fetchInstagramCandidatesByTerm(searchTerm, _region, fetchImpl = fetch) {
  const token = process.env.META_PAGE_ACCESS_TOKEN || '';
  const igUserId = process.env.IG_BUSINESS_ACCOUNT_ID || '';

  if (!token || !igUserId) return [];

  const hashtag = searchTerm
    .toLowerCase()
    .normalize('NFD')
    .replace(/[\u0300-\u036f]/g, '')
    .replace(/[^a-z0-9]/g, '');

  if (!hashtag) return [];

  const searchUrl =
    `https://graph.facebook.com/v20.0/ig_hashtag_search` +
    `?user_id=${encodeURIComponent(igUserId)}` +
    `&q=${encodeURIComponent(hashtag)}` +
    `&access_token=${encodeURIComponent(token)}`;

  const hashRes = await fetchImpl(searchUrl);
  if (!hashRes.ok) return [];
  const hashJson = await hashRes.json();
  const hashtagId = hashJson?.data?.[0]?.id;
  if (!hashtagId) return [];

  const mediaUrl =
    `https://graph.facebook.com/v20.0/${encodeURIComponent(hashtagId)}/recent_media` +
    `?user_id=${encodeURIComponent(igUserId)}` +
    `&fields=id,caption,permalink,username` +
    `&access_token=${encodeURIComponent(token)}`;

  const mediaRes = await fetchImpl(mediaUrl);
  if (!mediaRes.ok) return [];
  const mediaJson = await mediaRes.json();

  const seen = new Set();
  const candidates = [];
  for (const post of mediaJson?.data || []) {
    const username = post.username || null;
    if (!username || seen.has(username)) continue;
    seen.add(username);
    candidates.push({
      username,
      name: username,
      biography: post.caption || '',
      channel_user_id: null,
    });
  }

  return candidates;
}

async function runScoutCycle({
  db,
  geminiClient,
  candidateFetcher = fetchInstagramCandidatesByTerm,
  count = 3,
} = {}) {
  const terms = await generateSearchTerms({ db, geminiClient, count });
  const summary = {
    termsExecuted: 0,
    totalFound: 0,
    totalApproved: 0,
    totalDiscarded: 0,
    details: [],
  };

  for (const termObj of terms) {
    const candidates = await candidateFetcher(termObj.search_term, termObj.region);

    const { data: memoryRow, error: memErr } = await db
      .from('search_memory')
      .insert({
        search_term: termObj.search_term,
        region: termObj.region,
        category: termObj.category,
        leads_found: candidates.length,
        leads_approved: 0,
      })
      .select()
      .single();

    if (memErr) throw new Error(`Erro ao registrar search_memory: ${memErr.message}`);

    let approvedForTerm = 0;
    let discardedForTerm = 0;

    for (const candidate of candidates) {
      const handle = String(candidate.username || candidate.instagram_handle || '')
        .replace(/^@/, '')
        .toLowerCase()
        .trim();

      if (!handle) continue;

      const { data: existing } = await db
        .from('suppliers_queue')
        .select('id')
        .eq('instagram_handle', handle)
        .maybeSingle();

      if (existing) continue;

      const preFilter = evaluatePreFilter(candidate);
      const status = preFilter.approved ? 'approved_for_contact' : 'discarded';

      const { error: insertErr } = await db.from('suppliers_queue').insert({
        instagram_handle: handle,
        business_name: candidate.name || candidate.business_name || handle,
        region: termObj.region,
        channel: candidate.phone ? 'whatsapp' : 'instagram_dm',
        channel_user_id: candidate.channel_user_id || null,
        phone: candidate.phone || null,
        bio_summary: candidate.biography || candidate.bio_summary || '',
        scout_term_id: memoryRow.id,
        pre_filter_status: status,
        discard_reason: preFilter.reason,
        conversation_state: status === 'approved_for_contact' ? 'NEW' : 'REJECTED',
      });

      if (!insertErr) {
        if (preFilter.approved) approvedForTerm += 1;
        else discardedForTerm += 1;
      }
    }

    if (approvedForTerm > 0) {
      await db
        .from('search_memory')
        .update({ leads_approved: approvedForTerm })
        .eq('id', memoryRow.id);
    }

    summary.termsExecuted += 1;
    summary.totalFound += candidates.length;
    summary.totalApproved += approvedForTerm;
    summary.totalDiscarded += discardedForTerm;
    summary.details.push({
      search_term: termObj.search_term,
      region: termObj.region,
      found: candidates.length,
      approved: approvedForTerm,
      discarded: discardedForTerm,
    });
  }

  return summary;
}

module.exports = { evaluatePreFilter, fetchInstagramCandidatesByTerm, runScoutCycle };
