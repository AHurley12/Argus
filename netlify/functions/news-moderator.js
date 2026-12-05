// netlify/functions/news-moderator.js
// AI-powered news curation agent for Argus.
//
// Accepts a batch of classified news events from autoSuggestTopEvents() and
// makes approve / reject / hold decisions for each one.
//
// Decision pipeline per article (in order):
//   1. REGEX REJECT  — AD_SIGNAL_RE match → reject silently (no AI call)
//   2. AUTO-APPROVE  — Tier 1/2 source + CRITICAL/WARNING + has coords → approve immediately
//   3. AI CLASSIFY   — Claude Haiku decides approve / reject / hold for everything else
//
// On APPROVE: writes to argus_permanent_events with TTL based on severity.
// On REJECT:  deletes the queue row (or sets status=denied if already in DB).
// On HOLD:    leaves queue row as pending for human review.
//
// Every decision is written to argus_auto_mod_log with a 30-day TTL.
// Expired log entries are pruned on each invocation (non-critical, fire-and-forget).
//
// Env vars required: ANTHROPIC_KEY, SUPABASE_URL, SUPABASE_SERVICE_KEY
//
// Cost: ~$0.001/day (Haiku, ~10 articles at ~100 tokens each)
// Daily cap: 50 AI calls/day (shared with classify_usage table)

'use strict';

const { createClient } = require('@supabase/supabase-js');

const SUPABASE_URL = process.env.SUPABASE_URL;
const SUPABASE_KEY = process.env.SUPABASE_SERVICE_KEY;
const ANTHROPIC_KEY = process.env.ANTHROPIC_KEY;

const CORS_HEADERS = {
  'Access-Control-Allow-Origin': '*',
  'Access-Control-Allow-Headers': 'Content-Type, Authorization',
  'Content-Type': 'application/json',
};

// ── Context-aware TTL (days) — mirrors client-side computeTTL ─────────────────
function computeTTL(title, impact, type, severity) {
  var text = ((title || '') + ' ' + (impact || '')).toLowerCase();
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

// ── Tier 1 / Tier 2 sources (matches client-side lists) ──────────────────────
const TIER1 = ['associated press','ap news','reuters','agence france-presse','afp','bbc news','bbc','pbs newshour','deutsche welle','dw','cbc news','nhk world','nhk'];
const TIER2 = ['financial times','the globe and mail','nos news','abc news australia','channel newsasia','the hindu','south china morning post','al jazeera english','al jazeera'];

function sourceTier(source) {
  if (!source) return 0;
  const s = source.toLowerCase();
  if (TIER1.some(t => s.includes(t) || t.includes(s))) return 1;
  if (TIER2.some(t => s.includes(t) || t.includes(s))) return 2;
  return 0;
}

// ── Advertisement / promotional content patterns (mirrors client-side) ─────────
const AD_SIGNAL_RE = /\b(?:\d+\s*%\s*off|get\s+up\s+to|expressvpn|nordvpn|surfshark|protonvpn|cyberghost|ipvanish|windscribe|privateinternetaccess|vpn\s+deal|vpn\s+discount|only\s+available\s+in\s+corporate|corporate\s+plan[s]?|perks\s+thrown\s+in|privacy\s+tool[s]?|subscribe\s+now|sign\s+up\s+now|free\s+trial|limited[\s-]time\s+offer|exclusive\s+offer|click\s+here|sponsored\s+content|this\s+is\s+an\s+advertisement|promo\s+code|coupon\s+code|discount\s+code|use\s+code\s+\w+)\b/i;

function respond(statusCode, body) {
  return { statusCode, headers: CORS_HEADERS, body: JSON.stringify(body) };
}

// ── Server-side geocoding via Nominatim ───────────────────────────────────────
// Called for events where lat/lon are null but region string is present.
// Nominatim rate limit: 1 req/sec — callers must stagger if batching.
// Preference order: city > country > administrative > anything else.
async function geocodeRegion(region) {
  if (!region) return null;
  try {
    const q   = encodeURIComponent(region.trim());
    const url = `https://nominatim.openstreetmap.org/search?q=${q}&format=json&limit=5&addressdetails=0`;
    const res = await fetch(url, {
      headers: { 'User-Agent': 'Argus-news-moderator/1.0 (geopolitical-intelligence-platform)' },
      signal:  AbortSignal.timeout(8000),
    });
    if (!res.ok) return null;
    const hits = await res.json();
    if (!hits || !hits.length) return null;

    // Prefer city/town/village > country > administrative — avoids landmark bias
    const PREF = ['city', 'town', 'village', 'municipality', 'country', 'administrative', 'state'];
    let best = hits[0];
    for (const hit of hits) {
      const iCur  = PREF.indexOf(hit.type);
      const iBest = PREF.indexOf(best.type);
      if (iCur !== -1 && (iBest === -1 || iCur < iBest)) best = hit;
    }
    const lat = parseFloat(best.lat);
    const lon = parseFloat(best.lon);
    if (isNaN(lat) || isNaN(lon)) return null;
    return { lat, lon };
  } catch (err) {
    console.warn('[news-moderator] geocode error for', region, ':', err.message);
    return null;
  }
}

// ── Ask Haiku: is this real news or promotional/low-quality content? ──────────
async function aiClassify(events) {
  if (!ANTHROPIC_KEY || !events.length) return {};

  // Build a compact numbered list (max 10 at a time)
  const batch = events.slice(0, 10);
  const list  = batch.map((e, i) =>
    `${i + 1}. "${(e.title || '').slice(0, 100)}" [${e.severity || 'UNKNOWN'} / ${e.source || 'UNKNOWN'}]`
  ).join('\n');

  const payload = {
    model:      'claude-haiku-4-5-20251001',
    max_tokens: 300,
    system:     'You are a geopolitical news quality gate. For each numbered article, decide: ' +
                '"approve" (genuine breaking geopolitical/disaster/economic news), ' +
                '"reject" (advertisement, promotional content, celebrity gossip, sports, tech product launch, fluff), or ' +
                '"hold" (ambiguous — requires human review). ' +
                'Reply ONLY with a JSON object: {"1":"approve","2":"reject",...} — no other text.',
    messages: [{ role: 'user', content: list }],
  };

  const res = await fetch('https://api.anthropic.com/v1/messages', {
    method:  'POST',
    headers: {
      'Content-Type':      'application/json',
      'x-api-key':         ANTHROPIC_KEY,
      'anthropic-version': '2023-06-01',
    },
    body: JSON.stringify(payload),
    signal: AbortSignal.timeout(15000),
  });

  if (!res.ok) {
    console.warn('[news-moderator] Haiku error:', res.status);
    return {};
  }

  const data = await res.json();
  const text = (data.content && data.content[0] && data.content[0].text) || '{}';
  try {
    const decisions = JSON.parse(text.match(/\{[\s\S]*\}/)[0]);
    // Map 1-based index back to event id
    const result = {};
    batch.forEach((e, i) => {
      result[e.queueId] = decisions[String(i + 1)] || 'hold';
    });
    return result;
  } catch (err) {
    console.warn('[news-moderator] Haiku parse error:', err.message, text.slice(0, 100));
    return {};
  }
}

// ── Write an approved event to argus_permanent_events ─────────────────────────
async function publishToGlobe(supabase, ev) {
  const ttl     = computeTTL(ev.title, ev.impact, ev.type, ev.severity);
  const expires = new Date(Date.now() + ttl * 24 * 60 * 60 * 1000).toISOString();

  const { error } = await supabase.from('argus_permanent_events').insert({
    source:    ev.source  || 'AUTO_SUGGEST',
    category:  ev.type    || 'EVENT',
    timestamp: new Date().toISOString(),
    location:  ev.lat && ev.lon ? { lat: ev.lat, lon: ev.lon, country: ev.region || '' } : null,
    data: {
      title:    ev.title    || '',
      severity: ev.severity || 'WATCH',
      type:     ev.type     || 'POLICY',
      impact:   ev.impact   || '',
      url:      ev.link     || ev.url || '',
    },
    created_by: 'AUTO_MODERATOR',
    expires_at: expires,
  });

  if (error) console.warn('[news-moderator] publish error:', error.message);
  return !error;
}

// ── Build a log entry object ───────────────────────────────────────────────────
function makeLogEntry(ev, action, reason) {
  return {
    action:    action,
    reason:    reason,
    title:     (ev.title    || '').slice(0, 300),
    source:    (ev.source   || '').slice(0, 100),
    severity:  ev.severity  || null,
    type:      ev.type      || null,
    queue_id:  ev.queueId   || null,
    expires_at: new Date(Date.now() + 30 * 24 * 60 * 60 * 1000).toISOString(),
  };
}

// ── Main handler ──────────────────────────────────────────────────────────────
exports.handler = async function(event) {
  if (event.httpMethod === 'OPTIONS') return { statusCode: 204, headers: CORS_HEADERS, body: '' };
  if (event.httpMethod !== 'POST')    return respond(405, { error: 'POST only' });

  if (!SUPABASE_URL || !SUPABASE_KEY) {
    return respond(503, { error: 'Supabase not configured' });
  }

  let body;
  try { body = JSON.parse(event.body); }
  catch { return respond(400, { error: 'Invalid JSON' }); }

  const events = Array.isArray(body.events) ? body.events : [];
  if (!events.length) return respond(200, { processed: 0 });

  const supabase = createClient(SUPABASE_URL, SUPABASE_KEY);

  const results   = { approved: 0, rejected: 0, held: 0, adBlocked: 0 };
  const needsAI   = [];
  const logEntries = [];

  // ── Pass 0: server-side geocoding for events that arrived without coords ──────
  // The browser submits events before async Nominatim calls complete, so lat/lon
  // are often null. We resolve them here before the approve/reject decision.
  // Cap at 10 geocode calls per invocation (11s max) to stay within the 26s timeout.
  {
    let geoDelay = 0;
    let geoCount = 0;
    // Prioritise CRITICAL/WARNING first so the auto-approve tier has coords
    const sortedForGeo = [...events].sort((a, b) => {
      const rank = { CRITICAL: 0, WARNING: 1 };
      return (rank[a.severity] ?? 2) - (rank[b.severity] ?? 2);
    });
    for (const ev of sortedForGeo) {
      if (ev.lat != null && ev.lon != null) continue; // already geocoded
      const region = ev.region || ev.country || '';
      if (!region) continue;
      if (geoCount >= 10) break; // hard cap to stay within timeout budget
      // Stagger 1.1 s per request to respect Nominatim 1 req/sec limit
      await new Promise(r => setTimeout(r, geoDelay));
      geoDelay = 1100;
      geoCount++;
      const coords = await geocodeRegion(region);
      if (coords) {
        ev.lat = coords.lat;
        ev.lon = coords.lon;
        // Backfill the queue row's location JSONB so admin panel shows coords
        if (ev.queueId) {
          // Fetch current location object first so we don't clobber the country field
          const { data: qRow } = await supabase.from('argus_event_queue')
            .select('location').eq('id', ev.queueId).single();
          const existing = (qRow && qRow.location) || {};
          await supabase.from('argus_event_queue')
            .update({ location: { ...existing, lat: coords.lat, lon: coords.lon } })
            .eq('id', ev.queueId);
        }
      }
    }
  }

  // ── Pass 1: regex-only decisions ─────────────────────────────────────────────
  for (const ev of events) {
    const text = ((ev.title || '') + ' ' + (ev.impact || '') + ' ' + (ev.source || '')).toLowerCase();

    // Auto-reject ads
    if (AD_SIGNAL_RE.test(text)) {
      results.adBlocked++;
      results.rejected++;
      logEntries.push(makeLogEntry(ev, 'rejected', 'AD_SIGNAL'));
      if (ev.queueId) {
        await supabase.from('argus_event_queue')
          .update({ status: 'denied', auto_reject_reason: 'AD_SIGNAL', reviewed_at: new Date().toISOString() })
          .eq('id', ev.queueId);
      }
      continue;
    }

    const tier = sourceTier(ev.source);
    const isHighEnough = ev.severity === 'CRITICAL' || ev.severity === 'WARNING' || ev.severity === 'WATCH';
    const hasCoords = ev.lat != null && ev.lon != null;

    // Auto-approve: trusted source + CRITICAL/WARNING/WATCH + geocoded
    if (tier <= 2 && tier > 0 && isHighEnough && hasCoords) {
      const published = await publishToGlobe(supabase, ev);
      if (published) {
        results.approved++;
        logEntries.push(makeLogEntry(ev, 'approved', 'AUTO_APPROVE'));
        if (ev.queueId) {
          await supabase.from('argus_event_queue')
            .update({ status: 'approved', reviewed_at: new Date().toISOString() })
            .eq('id', ev.queueId);
        }
      } else {
        // Fall through to AI if publish failed
        needsAI.push(ev);
      }
      continue;
    }

    // Everything else goes to AI
    needsAI.push(ev);
  }

  // ── Pass 2: AI decisions for ambiguous articles ───────────────────────────────
  if (needsAI.length && ANTHROPIC_KEY) {
    // Check daily cap (reuse classify_usage table)
    const today = new Date().toISOString().slice(0, 10);
    const { data: dailyRow } = await supabase.from('classify_usage')
      .select('batch_count').eq('date', today).single();
    const used = (dailyRow && dailyRow.batch_count) || 0;
    const AI_DAILY_CAP = 50;

    if (used < AI_DAILY_CAP) {
      const decisions = await aiClassify(needsAI);

      for (const ev of needsAI) {
        const action = decisions[ev.queueId] || 'hold';

        if (action === 'approve') {
          const published = await publishToGlobe(supabase, ev);
          if (published) results.approved++;
          logEntries.push(makeLogEntry(ev, 'approved', 'AI_APPROVE'));
          if (ev.queueId) {
            await supabase.from('argus_event_queue')
              .update({ status: 'approved', reviewed_at: new Date().toISOString() })
              .eq('id', ev.queueId);
          }
        } else if (action === 'reject') {
          results.rejected++;
          logEntries.push(makeLogEntry(ev, 'rejected', 'AI_REJECT'));
          if (ev.queueId) {
            await supabase.from('argus_event_queue')
              .update({ status: 'denied', auto_reject_reason: 'AI_REJECT', reviewed_at: new Date().toISOString() })
              .eq('id', ev.queueId);
          }
        } else {
          results.held++;
          logEntries.push(makeLogEntry(ev, 'held', 'AI_HOLD'));
          // Status stays 'pending' — admin will see it in the queue
        }
      }

      // Increment daily cap
      await supabase.from('classify_usage').upsert(
        { date: today, batch_count: used + 1 },
        { onConflict: 'date' }
      );
    } else {
      // Cap reached — hold everything for manual review
      needsAI.forEach(function(ev) { logEntries.push(makeLogEntry(ev, 'held', 'AI_CAP_HOLD')); });
      results.held += needsAI.length;
      console.log('[news-moderator] AI daily cap reached — holding', needsAI.length, 'events for review');
    }
  } else {
    needsAI.forEach(function(ev) { logEntries.push(makeLogEntry(ev, 'held', 'AI_HOLD')); });
    results.held += needsAI.length;
  }

  // ── Write audit log entries ───────────────────────────────────────────────────
  if (logEntries.length) {
    const { error: logErr } = await supabase.from('argus_auto_mod_log').insert(logEntries);
    if (logErr) console.warn('[news-moderator] audit log insert error:', logErr.message);
  }

  // ── Prune expired log entries (non-critical, fire-and-forget) ────────────────
  supabase.from('argus_auto_mod_log')
    .delete()
    .lt('expires_at', new Date().toISOString())
    .then(function() {})
    .catch(function() {});

  console.log('[news-moderator] done —', JSON.stringify(results));
  return respond(200, { processed: events.length, ...results });
};
