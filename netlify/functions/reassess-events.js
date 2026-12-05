// netlify/functions/reassess-events.js
// Daily autonomous event lifecycle reassessment agent.
//
// Scheduled via netlify.toml: runs at 02:00 UTC every day.
// Also callable manually via POST for testing.
//
// For every globe event expiring within the next 48 hours:
//   1. Age >= 90 days           → hard expire (no extension possible)
//   2. Exception keyword match  → auto-extend by computeTTL() days
//      (up to MAX_EXTENSIONS = 3 times before escalating to AI)
//   3. Extension cap reached    → Haiku decides extend / expire
//   4. No keyword match         → let it expire naturally
//
// Exception patterns (mirrors user-defined rules):
//   - Displacement / IDP / refugee / mass exodus
//   - Active blockade / strait closure / port closure
//   - Embargo / sanctions / trade ban
//   - Famine / epidemic / endemic / prolonged drought
//   - Disaster recovery delay / reconstruction ongoing
//   - Ongoing / active conflict / occupation
//
// Also prunes argus_event_queue approved/denied rows older than 30 days.
// All decisions logged to argus_auto_mod_log with 30-day TTL.
//
// Cost: ~$0.001/day (Haiku, only fires when events hit extension cap)
// Env: SUPABASE_URL, SUPABASE_SERVICE_KEY, ANTHROPIC_KEY

'use strict';

const { createClient } = require('@supabase/supabase-js');

const SUPABASE_URL  = process.env.SUPABASE_URL;
const SUPABASE_KEY  = process.env.SUPABASE_SERVICE_KEY;
const ANTHROPIC_KEY = process.env.ANTHROPIC_KEY;

const MAX_EXTENSIONS = 3;        // auto-extend up to 3 times before AI escalation
const MAX_AGE_DAYS   = 90;       // hard cap: never keep beyond 90 days (3 months)
const WINDOW_HOURS   = 48;       // reassess events expiring within this window
const QUEUE_PRUNE_DAYS = 30;     // delete approved/denied queue records older than this

const CORS_HEADERS = {
  'Access-Control-Allow-Origin': '*',
  'Access-Control-Allow-Headers': 'Content-Type, Authorization',
  'Content-Type': 'application/json',
};

// ── Context-aware TTL (days) — mirrors client-side computeTTL ─────────────────
// Checks event content for ongoing-situation keywords before falling back
// to severity defaults. Exception patterns override everything else.
function computeTTL(title, impact, type, severity) {
  var text = ((title || '') + ' ' + (impact || '')).toLowerCase();

  // Displacement / population movement — slow to resolve, months not days
  if (/displaced?|internally displaced|\bidp\b|refugee|fleeing|mass exodus|evacuee/.test(text)) return 28;
  // Active blockades — geography-bound, change slowly
  if (/blockade|strait.*clos|port.*clos|naval.*block|maritime.*block|shipping.*block/.test(text)) return 21;
  // Embargos / sanctions — policy cycles measured in weeks to months
  if (/\bembargo\b|\bsanctions\b|sanctioned|trade.*ban|export.*ban|import.*ban/.test(text)) return 21;
  // Prolonged humanitarian crises
  if (/\bfamine\b|epidemi[co]|endemic|prolonged.*drought|food.*insecurity/.test(text)) return 28;
  // Disaster recovery delays
  if (/reconstruction|slow.*recov|delayed.*recov|ongoing.*recov|extended.*disast/.test(text)) return 21;
  // Occupation / ongoing conflict
  if (/ongoing.*conflict|active.*conflict|sustained.*attack|continued.*fight|\boccupation\b/.test(text)) return 14;

  // Type overrides for humanitarian events without specific keywords
  if (type === 'HUMANITARIAN') return 21;

  // Severity defaults for everything else
  if (severity === 'CRITICAL') return 7;
  if (severity === 'WARNING')  return 5;
  if (severity === 'WATCH')    return 3;
  return 2; // LOW
}

// ── Exception keyword regex (same patterns as computeTTL) ─────────────────────
var EXCEPTION_RE = /displaced?|internally displaced|\bidp\b|refugee|fleeing|mass exodus|evacuee|blockade|strait.*clos|port.*clos|naval.*block|maritime.*block|shipping.*block|\bembargo\b|\bsanctions\b|sanctioned|trade.*ban|export.*ban|import.*ban|\bfamine\b|epidemi[co]|endemic|prolonged.*drought|food.*insecurity|reconstruction|slow.*recov|delayed.*recov|ongoing.*recov|extended.*disast|ongoing.*conflict|active.*conflict|sustained.*attack|continued.*fight|\boccupation\b/i;

// ── Ask Haiku: is this event still ongoing? ───────────────────────────────────
// Only called for events that have hit MAX_EXTENSIONS — infrequent and cheap.
async function aiReassess(events) {
  if (!ANTHROPIC_KEY || !events.length) return {};

  const batch = events.slice(0, 10);
  const list  = batch.map(function(e, i) {
    return (i + 1) + '. "' + (e.title || '').slice(0, 100) + '" [' + e.severity + '/' + e.type + ' · ' + e.age_days + 'd old, extended ' + e.ext_count + 'x]';
  }).join('\n');

  const payload = {
    model:      'claude-haiku-4-5-20251001',
    max_tokens: 200,
    system:     'You are a geopolitical event lifecycle assessor. For each numbered event, decide: ' +
                '"extend" (situation is genuinely ongoing — active conflict, blockade, displacement, famine, or sanctions still in effect) or ' +
                '"expire" (resolved, stale, superseded by newer coverage, or no longer globally relevant). ' +
                'Reply ONLY with JSON: {"1":"extend","2":"expire",...} — no other text.',
    messages: [{ role: 'user', content: list }],
  };

  const res = await fetch('https://api.anthropic.com/v1/messages', {
    method:  'POST',
    headers: {
      'Content-Type':      'application/json',
      'x-api-key':         ANTHROPIC_KEY,
      'anthropic-version': '2023-06-01',
    },
    body:   JSON.stringify(payload),
    signal: AbortSignal.timeout(15000),
  });

  if (!res.ok) { console.warn('[reassess-events] Haiku error:', res.status); return {}; }

  const data = await res.json();
  const text = (data.content && data.content[0] && data.content[0].text) || '{}';
  try {
    const decisions = JSON.parse(text.match(/\{[\s\S]*\}/)[0]);
    const result = {};
    batch.forEach(function(e, i) { result[e.id] = decisions[String(i + 1)] || 'expire'; });
    return result;
  } catch (err) {
    console.warn('[reassess-events] Haiku parse error:', err.message);
    return {};
  }
}

// ── Main handler ───────────────────────────────────────────────────────────────
exports.handler = async function(event) {
  if (event.httpMethod === 'OPTIONS') return { statusCode: 204, headers: CORS_HEADERS, body: '' };

  if (!SUPABASE_URL || !SUPABASE_KEY) {
    return { statusCode: 503, headers: CORS_HEADERS, body: JSON.stringify({ error: 'Supabase not configured' }) };
  }

  const supabase   = createClient(SUPABASE_URL, SUPABASE_KEY);
  const now        = new Date();
  const windowEnd  = new Date(now.getTime() + WINDOW_HOURS * 60 * 60 * 1000).toISOString();
  const logEntries = [];
  const results    = { assessed: 0, extended: 0, expired_rule: 0, expired_age: 0, ai_extend: 0, ai_expire: 0 };

  // ── Fetch events expiring within 48 hours (NULL = admin-pinned, never touched) ─
  const { data: events, error: fetchErr } = await supabase
    .from('argus_permanent_events')
    .select('*')
    .not('expires_at', 'is', null)
    .lte('expires_at', windowEnd)
    .gte('expires_at', now.toISOString());

  if (fetchErr) {
    console.warn('[reassess-events] fetch error:', fetchErr.message);
    return { statusCode: 500, headers: CORS_HEADERS, body: JSON.stringify({ error: fetchErr.message }) };
  }

  if (events && events.length) {
    results.assessed = events.length;
    const needsAI = [];

    for (const ev of events) {
      const d         = ev.data   || {};
      const title     = d.title   || '';
      const impact    = d.impact  || '';
      const type      = (d.type || ev.category || 'POLICY').toUpperCase();
      const severity  = d.severity || 'WATCH';
      const ageDays   = Math.floor((now - new Date(ev.created_at)) / 86400000);
      const extCount  = ev.extension_count || 0;

      // ── Hard age cap: never extend beyond MAX_AGE_DAYS ───────────────────────
      if (ageDays >= MAX_AGE_DAYS) {
        results.expired_age++;
        logEntries.push({ action: 'expired', reason: 'AGE_CAP', title: title.slice(0, 300), source: ev.source, severity, type, queue_id: null });
        continue;
      }

      const ttl      = computeTTL(title, impact, type, severity);
      const textBody = (title + ' ' + impact).toLowerCase();

      // ── Extension cap: escalate to Haiku ─────────────────────────────────────
      if (extCount >= MAX_EXTENSIONS) {
        needsAI.push({ id: ev.id, title, severity, type, age_days: ageDays, ext_count: extCount, ttl });
        continue;
      }

      // ── Exception keyword match: auto-extend ─────────────────────────────────
      if (EXCEPTION_RE.test(textBody)) {
        const newExpiry = new Date(now.getTime() + ttl * 86400000).toISOString();
        const { error: updateErr } = await supabase.from('argus_permanent_events')
          .update({ expires_at: newExpiry, extension_count: extCount + 1 })
          .eq('id', ev.id);
        if (updateErr) console.warn('[reassess-events] extend error:', updateErr.message);
        else {
          results.extended++;
          logEntries.push({ action: 'extended', reason: 'EXCEPTION_KEYWORD', title: title.slice(0, 300), source: ev.source, severity, type, queue_id: null });
        }
      } else {
        // No ongoing exception match — let it expire (do not extend)
        results.expired_rule++;
        logEntries.push({ action: 'expired', reason: 'NO_EXCEPTION', title: title.slice(0, 300), source: ev.source, severity, type, queue_id: null });
      }
    }

    // ── AI decisions for events at the extension cap ───────────────────────────
    if (needsAI.length) {
      const decisions = await aiReassess(needsAI);
      for (const item of needsAI) {
        const action = decisions[item.id] || 'expire';
        if (action === 'extend') {
          const newExpiry = new Date(now.getTime() + item.ttl * 86400000).toISOString();
          const { error: updateErr } = await supabase.from('argus_permanent_events')
            .update({ expires_at: newExpiry, extension_count: item.ext_count + 1 })
            .eq('id', item.id);
          if (updateErr) console.warn('[reassess-events] AI extend error:', updateErr.message);
          else {
            results.ai_extend++;
            logEntries.push({ action: 'extended', reason: 'AI_EXTEND', title: item.title.slice(0, 300), source: null, severity: item.severity, type: item.type, queue_id: null });
          }
        } else {
          results.ai_expire++;
          logEntries.push({ action: 'expired', reason: 'AI_EXPIRE', title: item.title.slice(0, 300), source: null, severity: item.severity, type: item.type, queue_id: null });
        }
      }
    }
  } else {
    console.log('[reassess-events] no events approaching expiry');
  }

  // ── Prune stale event queue records (approved/denied > 30 days) ───────────────
  // Keeps the admin queue clean without destroying recent review history.
  const queueCutoff = new Date(now.getTime() - QUEUE_PRUNE_DAYS * 86400000).toISOString();
  const { error: pruneErr } = await supabase
    .from('argus_event_queue')
    .delete()
    .in('status', ['approved', 'denied'])
    .lt('created_at', queueCutoff);
  if (pruneErr) console.warn('[reassess-events] queue prune error:', pruneErr.message);

  // ── Write audit log entries ────────────────────────────────────────────────────
  if (logEntries.length) {
    const logExpiry = new Date(now.getTime() + 30 * 86400000).toISOString();
    const withExpiry = logEntries.map(function(e) {
      return Object.assign({}, e, { expires_at: logExpiry });
    });
    const { error: logErr } = await supabase.from('argus_auto_mod_log').insert(withExpiry);
    if (logErr) console.warn('[reassess-events] log insert error:', logErr.message);
  }

  // ── Prune expired auto_mod_log entries (fire-and-forget) ──────────────────────
  supabase.from('argus_auto_mod_log').delete().lt('expires_at', now.toISOString())
    .then(function() {}).catch(function() {});

  console.log('[reassess-events] done —', JSON.stringify(results));
  return {
    statusCode: 200,
    headers: CORS_HEADERS,
    body: JSON.stringify(results),
  };
};
