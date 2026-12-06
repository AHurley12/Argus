// netlify/functions/news-fetcher.js
// Hourly autonomous news pipeline — independent of browser visits.
//
// Runs every 30 minutes past the hour via Netlify scheduler.
// Completely server-side: no browser required, no daily localStorage cap.
//
// Pipeline:
//   1. Fetch 50 articles from NewsData via Supabase data-proxy
//   2. Ad-filter (regex, free)
//   3. Keyword-classify each article → type + severity
//   4. AI-refine top 30 via Haiku (3 batches × 10, capped to stay cheap)
//   5. Filter: WATCH+ severity, or LOW with CONFLICT/DISASTER type
//   6. Dedup: skip titles already in permanent_events within 72 h
//   7. Geocode: resolve lat/lon for events that have a region string
//   8. Auto-approve: Tier 1/2 source + WATCH+ + coords → permanent_events
//   9. Hold everything else in argus_event_queue as 'pending' for admin review
//  10. Log all decisions to argus_auto_mod_log (30-day TTL)
//
// Cost: ~3 Haiku classify calls/run × 24 runs/day ≈ 72 batches/day
//       + geocoding: Nominatim free tier
// Env: SUPABASE_URL, SUPABASE_SERVICE_KEY, ANTHROPIC_KEY

'use strict';

const { createClient } = require('@supabase/supabase-js');

const SUPABASE_URL  = process.env.SUPABASE_URL;
const SUPABASE_KEY  = process.env.SUPABASE_SERVICE_KEY;
const ANTHROPIC_KEY = process.env.ANTHROPIC_KEY;

const CORS_HEADERS = {
  'Access-Control-Allow-Origin': '*',
  'Access-Control-Allow-Headers': 'Content-Type, Authorization',
  'Content-Type': 'application/json',
};

// ── NewsData query (same as client-side fetchAndClassify, broader keywords) ───
const NEWSDATA_URL =
  'https://newsdata.io/api/1/latest' +
  '?apikey=__KEY__' +
  '&q=' + encodeURIComponent(
    'war OR conflict OR casualties OR attack OR airstrike OR sanctions OR blockade OR ' +
    'disaster OR earthquake OR flood OR coup OR militia OR offensive OR ceasefire OR ' +
    'displaced OR refugee OR embargo OR famine OR epidemic'
  ) +
  '&language=en' +
  '&size=50';

// ── Advertisement / promotional signal (mirrors news-moderator) ───────────────
const AD_SIGNAL_RE = /\b(?:\d+\s*%\s*off|get\s+up\s+to|expressvpn|nordvpn|surfshark|protonvpn|cyberghost|ipvanish|windscribe|privateinternetaccess|vpn\s+deal|vpn\s+discount|only\s+available\s+in\s+corporate|corporate\s+plan[s]?|perks\s+thrown\s+in|privacy\s+tool[s]?|subscribe\s+now|sign\s+up\s+now|free\s+trial|limited[\s-]time\s+offer|exclusive\s+offer|click\s+here|sponsored\s+content|this\s+is\s+an\s+advertisement|promo\s+code|coupon\s+code|discount\s+code|use\s+code\s+\w+)\b/i;

// ── Tier 1 / Tier 2 sources ────────────────────────────────────────────────────
const TIER1 = ['associated press','ap news','reuters','agence france-presse','afp','bbc news','bbc','pbs newshour','deutsche welle','dw','cbc news','nhk world','nhk'];
const TIER2 = ['financial times','the globe and mail','nos news','abc news australia','channel newsasia','the hindu','south china morning post','al jazeera english','al jazeera'];

function sourceTier(source) {
  if (!source) return 0;
  const s = source.toLowerCase();
  if (TIER1.some(t => s.includes(t) || t.includes(s))) return 1;
  if (TIER2.some(t => s.includes(t) || t.includes(s))) return 2;
  return 0;
}

// ── Context-aware TTL (mirrors news-moderator + reassess-events) ──────────────
function computeTTL(title, impact, type, severity) {
  const text = ((title || '') + ' ' + (impact || '')).toLowerCase();
  if (/displaced?|internally displaced|\bidp\b|refugee|fleeing|mass exodus|evacuee/.test(text)) return 28;
  if (/blockade|strait.*clos|port.*clos|naval.*block|maritime.*block|shipping.*block/.test(text)) return 21;
  if (/\bembargo\b|\bsanctions\b|sanctioned|trade.*ban|export.*ban|import.*ban/.test(text)) return 21;
  if (/\bfamine\b|epidemi[co]|endemic|prolonged.*drought|food.*insecurity/.test(text)) return 28;
  if (/reconstruction|slow.*recov|delayed.*recov|ongoing.*recov|extended.*disast/.test(text)) return 21;
  if (/ongoing.*conflict|active.*conflict|sustained.*attack|continued.*fight|\boccupation\b/.test(text)) return 14;
  if (type === 'HUMANITARIAN') return 21;
  if (severity === 'CRITICAL') return 7;
  if (severity === 'WARNING')  return 5;
  if (severity === 'WATCH')    return 3;
  return 2;
}

// ── Keyword classifier — fast, zero-cost first pass ──────────────────────────
function keywordClassify(title, description) {
  const t = ((title || '') + ' ' + (description || '')).toLowerCase();

  let type = 'POLICY';
  if (/\b(war|conflict|fighting|attack|airstrike|missile|artillery|troops|military|casualties|killed|dead|rebel|insurgent|terrorist|coup|invasion|ceasefire|offensive|siege|bombing|shelling|blockade|occupation|hamas|hezbollah|militia|sniper|drone strike)\b/.test(t)) {
    type = 'CONFLICT';
  } else if (/\b(earthquake|flood|hurricane|typhoon|cyclone|tsunami|wildfire|eruption|volcano|drought|famine|epidemic|pandemic|outbreak|disaster|landslide|mudslide|avalanche)\b/.test(t)) {
    type = 'DISASTER';
  } else if (/\b(sanction|embargo|tariff|trade war|gdp|inflation|recession|oil price|gas price|grain|wheat|supply chain|financial crisis|default|currency crisis|market crash)\b/.test(t)) {
    type = 'ECONOMIC';
  } else if (/\b(hack|cyberattack|ransomware|data breach|malware|espionage|cyber)\b/.test(t)) {
    type = 'CYBER';
  } else if (/\b(humanitarian|refugee|displaced|evacuation|aid convoy|starvation|malnutrition)\b/.test(t)) {
    type = 'HUMANITARIAN';
  }

  let severity = 'LOW';
  if (/\b(massacre|genocide|hundreds (killed|dead)|thousands (killed|dead)|mass casualties|major offensive|large.scale (attack|violence)|catastrophic|declared war|nuclear|chemical weapon)\b/.test(t)) {
    severity = 'CRITICAL';
  } else if (/\b(attack|airstrike|missile|artillery|killed|casualties|offensive|invasion|coup|blockade|sanctions (imposed|announced)|disaster declared|evacuation ordered|outbreak)\b/.test(t)) {
    severity = 'WARNING';
  } else if (/\b(tension|threat|protest|unrest|warning issued|escalat|sanctions|drought|shortage|displacement|conflict|fighting|war|occupation|ceasefire|offensive|siege)\b/.test(t)) {
    severity = 'WATCH';
  }

  return { type, severity };
}

// ── AI batch classifier (Haiku) — refines keyword classifications ─────────────
const AI_SYSTEM = [
  'You are a geopolitical risk classification engine. Classify each numbered news article title.',
  '',
  'Return ONLY a valid JSON array — no extra text, no markdown:',
  '[{"id":0,"risk_level":"low|watch|warning|critical","category":"conflict|cyber|disaster|economic|humanitarian|policy"},...]',
  '',
  'RISK LEVELS:',
  '- critical: Active large-scale violence, mass casualties, systemic shocks, major disasters with casualties.',
  '- warning: Confirmed attacks, military offensives, sanctions imposed, disasters unfolding, coups.',
  '- watch: Ongoing active conflicts (Ukraine, Gaza, Sudan, Myanmar etc.) even for routine updates. Tensions, threats, protests.',
  '- low: Diplomacy, background analysis, minor domestic politics, sports, lifestyle.',
  '',
  'RULES:',
  '- Ongoing active conflict zones → "watch" at minimum, never "low".',
  '- Active military strikes or large-scale violence → "warning" or "critical".',
  '- Major disasters with casualties → "critical".',
  '- Routine updates from war zones → "watch".',
].join('\n');

async function aiClassifyBatch(articles) {
  if (!ANTHROPIC_KEY || !articles.length) return {};
  const list = articles.map((a, i) => `${i}: ${(a.title || '').slice(0, 70)}`).join('\n');
  try {
    const res = await fetch('https://api.anthropic.com/v1/messages', {
      method: 'POST',
      headers: {
        'Content-Type': 'application/json',
        'x-api-key': ANTHROPIC_KEY,
        'anthropic-version': '2023-06-01',
      },
      body: JSON.stringify({
        model: 'claude-haiku-4-5-20251001',
        max_tokens: 400,
        system: AI_SYSTEM,
        messages: [{ role: 'user', content: list }],
      }),
      signal: AbortSignal.timeout(12000),
    });
    if (!res.ok) { console.warn('[news-fetcher] Haiku classify error:', res.status); return {}; }
    const data = await res.json();
    const raw  = (data.content && data.content[0] && data.content[0].text) || '[]';
    const clean = raw.replace(/^```[a-z]*\n?/, '').replace(/\n?```$/, '').trim();
    const results = JSON.parse(clean.match(/\[[\s\S]*\]/)[0]);
    const SEV_MAP = { low: 'LOW', watch: 'WATCH', warning: 'WARNING', critical: 'CRITICAL' };
    const CAT_MAP = { conflict: 'CONFLICT', cyber: 'CYBER', disaster: 'DISASTER', economic: 'ECONOMIC', humanitarian: 'HUMANITARIAN', policy: 'POLICY' };
    const out = {};
    results.forEach(r => {
      out[r.id] = {
        severity: SEV_MAP[r.risk_level] || null,
        type:     CAT_MAP[r.category]   || null,
      };
    });
    return out;
  } catch (err) {
    console.warn('[news-fetcher] Haiku classify parse error:', err.message);
    return {};
  }
}

// ── Geocoding via Nominatim ───────────────────────────────────────────────────
async function geocodeRegion(region) {
  if (!region) return null;
  try {
    const url = `https://nominatim.openstreetmap.org/search?q=${encodeURIComponent(region.trim())}&format=json&limit=5&addressdetails=0`;
    const res = await fetch(url, {
      headers: { 'User-Agent': 'Argus-news-fetcher/1.0 (geopolitical-intelligence-platform)' },
      signal: AbortSignal.timeout(8000),
    });
    if (!res.ok) return null;
    const hits = await res.json();
    if (!hits || !hits.length) return null;
    const PREF = ['city', 'town', 'village', 'municipality', 'country', 'administrative', 'state'];
    let best = hits[0];
    for (const h of hits) {
      const iCur = PREF.indexOf(h.type), iBest = PREF.indexOf(best.type);
      if (iCur !== -1 && (iBest === -1 || iCur < iBest)) best = h;
    }
    const lat = parseFloat(best.lat), lon = parseFloat(best.lon);
    return (isNaN(lat) || isNaN(lon)) ? null : { lat, lon };
  } catch (err) {
    console.warn('[news-fetcher] geocode error for', region, ':', err.message);
    return null;
  }
}

// ── Normalize title for dedup comparison ──────────────────────────────────────
function normalizeTitle(t) {
  return (t || '').toLowerCase().replace(/[^a-z0-9 ]/g, '').replace(/\s+/g, ' ').trim().slice(0, 60);
}

// ── Write an approved event to argus_permanent_events ─────────────────────────
async function publishToGlobe(supabase, ev) {
  const ttl     = computeTTL(ev.title, ev.description, ev.type, ev.severity);
  const expires = new Date(Date.now() + ttl * 86400000).toISOString();
  const { error } = await supabase.from('argus_permanent_events').insert({
    source:    ev.source    || 'AUTO_FETCH',
    category:  ev.type      || 'POLICY',
    timestamp: new Date().toISOString(),
    location:  ev.lat != null && ev.lon != null
      ? { lat: ev.lat, lon: ev.lon, country: ev.region || '' }
      : null,
    data: {
      title:    ev.title    || '',
      severity: ev.severity || 'WATCH',
      type:     ev.type     || 'POLICY',
      impact:   ev.description || '',
      url:      ev.link     || '',
    },
    created_by: 'AUTO_FETCHER',
    expires_at: expires,
  });
  if (error) console.warn('[news-fetcher] publish error:', error.message);
  return !error;
}

// ── Insert into event queue ────────────────────────────────────────────────────
async function insertQueue(supabase, ev, status, reason) {
  const { data, error } = await supabase.from('argus_event_queue').insert({
    source:    'AUTO_FETCH',
    category:  ev.type      || 'POLICY',
    status:    status,
    timestamp: new Date().toISOString(),
    location:  ev.lat != null && ev.lon != null
      ? { lat: ev.lat, lon: ev.lon, country: ev.region || '' }
      : (ev.region ? { country: ev.region } : null),
    data: {
      title:       ev.title    || '',
      severity:    ev.severity || 'WATCH',
      type:        ev.type     || 'POLICY',
      impact:      ev.description || '',
      url:         ev.link     || '',
      source:      ev.source   || '',
      pubDate:     ev.pubDate  || '',
      autoSuggest: true,
    },
    reviewed_at: status !== 'pending' ? new Date().toISOString() : null,
    auto_reject_reason: reason || null,
  }).select('id').single();
  if (error) console.warn('[news-fetcher] queue insert error:', error.message);
  return data && data.id;
}

// ── Log entry helper ──────────────────────────────────────────────────────────
function makeLog(ev, action, reason) {
  return {
    action,
    reason,
    title:    (ev.title  || '').slice(0, 300),
    source:   (ev.source || '').slice(0, 100),
    severity: ev.severity || null,
    type:     ev.type     || null,
    queue_id: ev._queueId || null,
    expires_at: new Date(Date.now() + 30 * 86400000).toISOString(),
  };
}

// ── Main handler ───────────────────────────────────────────────────────────────
exports.handler = async function(event) {
  if (event.httpMethod === 'OPTIONS') return { statusCode: 204, headers: CORS_HEADERS, body: '' };

  if (!SUPABASE_URL || !SUPABASE_KEY) {
    return { statusCode: 503, headers: CORS_HEADERS, body: JSON.stringify({ error: 'Supabase not configured' }) };
  }

  const supabase   = createClient(SUPABASE_URL, SUPABASE_KEY);
  const logEntries = [];
  const results    = { fetched: 0, filtered: 0, duped: 0, approved: 0, held: 0, rejected: 0 };

  // ── 1. Fetch articles from NewsData via data-proxy ────────────────────────
  let articles = [];
  try {
    const proxyRes = await fetch(`${SUPABASE_URL}/functions/v1/data-proxy`, {
      method: 'POST',
      headers: {
        'Content-Type':  'application/json',
        'Authorization': `Bearer ${SUPABASE_KEY}`,
      },
      body: JSON.stringify({ source: 'newsdata', url: NEWSDATA_URL }),
      signal: AbortSignal.timeout(12000),
    });
    if (!proxyRes.ok) throw new Error('data-proxy ' + proxyRes.status);
    const data = await proxyRes.json();
    articles = (data.results || []).filter(a => !a.duplicate);
    results.fetched = articles.length;
    console.log(`[news-fetcher] fetched ${articles.length} articles`);
  } catch (err) {
    console.warn('[news-fetcher] fetch error:', err.message);
    return { statusCode: 502, headers: CORS_HEADERS, body: JSON.stringify({ error: err.message }) };
  }

  if (!articles.length) {
    return { statusCode: 200, headers: CORS_HEADERS, body: JSON.stringify(results) };
  }

  // ── 2. Ad-filter ──────────────────────────────────────────────────────────
  articles = articles.filter(a => {
    const full = ((a.title || '') + ' ' + (a.description || '')).toLowerCase();
    return !AD_SIGNAL_RE.test(full);
  });

  // ── 3. Keyword-classify all articles ─────────────────────────────────────
  const classified = articles.map(a => {
    const kw = keywordClassify(a.title, a.description);
    return {
      title:       a.title       || '',
      description: (a.description || a.content || '').slice(0, 300),
      source:      (Array.isArray(a.source_id) ? a.source_id[0] : a.source_id) || (Array.isArray(a.source_name) ? a.source_name[0] : a.source_name) || '',
      link:        a.link        || '',
      pubDate:     a.pubdate     || a.pubDate || '',
      region:      Array.isArray(a.country) ? a.country[0] : (a.country || ''),
      lat:         null,
      lon:         null,
      type:        kw.type,
      severity:    kw.severity,
    };
  });

  // ── 4. AI-refine top 30 articles (3 batches × 10) ────────────────────────
  // Sort: CONFLICT/DISASTER first, then by keyword severity rank, to maximise
  // the value of the 30-article AI budget on the most relevant content.
  const SEV_RANK = { CRITICAL: 0, WARNING: 1, WATCH: 2, LOW: 3 };
  const TYPE_RANK = { CONFLICT: 0, DISASTER: 1, HUMANITARIAN: 2, ECONOMIC: 3, CYBER: 4, POLICY: 5 };
  classified.sort((a, b) => {
    const tr = (TYPE_RANK[a.type] ?? 5) - (TYPE_RANK[b.type] ?? 5);
    if (tr !== 0) return tr;
    return (SEV_RANK[a.severity] ?? 4) - (SEV_RANK[b.severity] ?? 4);
  });

  const toRefine = classified.slice(0, 30);
  for (let bStart = 0; bStart < toRefine.length; bStart += 10) {
    if (bStart > 0) await new Promise(r => setTimeout(r, 600));
    const batch   = toRefine.slice(bStart, bStart + 10);
    const refined = await aiClassifyBatch(batch);
    batch.forEach((ev, i) => {
      const r = refined[i];
      if (!r) return;
      if (r.severity) ev.severity = r.severity;
      if (r.type)     ev.type     = r.type;
    });
  }

  // ── 5. Filter to qualifying severities ────────────────────────────────────
  const qualifying = classified.filter(ev => {
    if (ev.severity === 'CRITICAL' || ev.severity === 'WARNING' || ev.severity === 'WATCH') return true;
    if (ev.severity === 'LOW' && (ev.type === 'CONFLICT' || ev.type === 'DISASTER')) return true;
    return false;
  });
  results.filtered = qualifying.length;

  if (!qualifying.length) {
    console.log('[news-fetcher] no qualifying events after classification');
    return { statusCode: 200, headers: CORS_HEADERS, body: JSON.stringify(results) };
  }

  // ── 6. Dedup: fetch recent permanent_events + queue titles ────────────────
  const cutoff = new Date(Date.now() - 72 * 3600000).toISOString();
  const [{ data: recentPerm }, { data: recentQueue }] = await Promise.all([
    supabase.from('argus_permanent_events').select('data').gt('created_at', cutoff),
    supabase.from('argus_event_queue').select('data').in('status', ['pending', 'approved']).gt('created_at', cutoff),
  ]);

  const recentTitles = new Set([
    ...(recentPerm  || []).map(e => normalizeTitle(e.data?.title  || '')),
    ...(recentQueue || []).map(e => normalizeTitle(e.data?.title  || '')),
  ]);

  function isDuplicate(title) {
    const norm = normalizeTitle(title);
    if (!norm) return false;
    for (const rt of recentTitles) {
      if (!rt) continue;
      if (norm === rt) return true;
      // Word-overlap Jaccard > 0.65
      const aW = norm.split(' '), bW = rt.split(' ');
      const aSet = new Set(aW), bSet = new Set(bW);
      const inter = aW.filter(w => bSet.has(w)).length;
      const union = new Set([...aW, ...bW]).size;
      if (union > 3 && inter / union > 0.65) return true;
    }
    return false;
  }

  const fresh = qualifying.filter(ev => {
    if (isDuplicate(ev.title)) { results.duped++; return false; }
    return true;
  });

  if (!fresh.length) {
    console.log('[news-fetcher] all qualifying events are duplicates');
    return { statusCode: 200, headers: CORS_HEADERS, body: JSON.stringify(results) };
  }

  // ── 7. Geocode (Nominatim, staggered, cap 8) ──────────────────────────────
  let geoDelay = 0, geoCount = 0;
  const geoOrder = [...fresh].sort((a, b) => (SEV_RANK[a.severity] ?? 4) - (SEV_RANK[b.severity] ?? 4));
  for (const ev of geoOrder) {
    if (!ev.region || geoCount >= 8) break;
    await new Promise(r => setTimeout(r, geoDelay));
    geoDelay = 1100;
    geoCount++;
    const coords = await geocodeRegion(ev.region);
    if (coords) { ev.lat = coords.lat; ev.lon = coords.lon; }
  }

  // ── 8. Approve / hold each qualifying fresh event ─────────────────────────
  for (const ev of fresh) {
    const tier        = sourceTier(ev.source);
    const isHighEnough = ev.severity === 'CRITICAL' || ev.severity === 'WARNING' || ev.severity === 'WATCH';
    const hasCoords   = ev.lat != null && ev.lon != null;

    if (tier > 0 && isHighEnough && hasCoords) {
      // Auto-approve: trusted source + geocoded + WATCH+
      const published = await publishToGlobe(supabase, ev);
      if (published) {
        const qid = await insertQueue(supabase, ev, 'approved', null);
        ev._queueId = qid;
        results.approved++;
        logEntries.push(makeLog(ev, 'approved', 'AUTO_APPROVE'));
      } else {
        // publish failed — hold for admin
        const qid = await insertQueue(supabase, ev, 'pending', null);
        ev._queueId = qid;
        results.held++;
        logEntries.push(makeLog(ev, 'held', 'PUBLISH_FAILED'));
      }
    } else {
      // Hold for admin review — insufficient source tier, missing coords, or LOW severity
      const qid = await insertQueue(supabase, ev, 'pending', null);
      ev._queueId = qid;
      results.held++;
      const reason = !hasCoords ? 'HOLD_NO_COORDS' : tier === 0 ? 'HOLD_UNKNOWN_SOURCE' : 'HOLD_LOW_SEVERITY';
      logEntries.push(makeLog(ev, 'held', reason));
    }
  }

  // ── 9. Write audit log ────────────────────────────────────────────────────
  if (logEntries.length) {
    const { error: logErr } = await supabase.from('argus_auto_mod_log').insert(logEntries);
    if (logErr) console.warn('[news-fetcher] log insert error:', logErr.message);
  }

  // ── Prune expired log entries (fire-and-forget) ───────────────────────────
  supabase.from('argus_auto_mod_log')
    .delete().lt('expires_at', new Date().toISOString())
    .then(() => {}).catch(() => {});

  console.log('[news-fetcher] done —', JSON.stringify(results));
  return { statusCode: 200, headers: CORS_HEADERS, body: JSON.stringify(results) };
};
