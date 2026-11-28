-- ── Argus Event Expiry Schema ─────────────────────────────────────────────────
-- Run ONCE in the Supabase SQL editor.
-- Safe to re-run — all statements are idempotent.
--
-- Adds expires_at to argus_permanent_events and argus_event_queue so that
-- globe events auto-expire after a configurable TTL set at approval time.
--
-- TTL defaults (set by approveEvent() in index.html):
--   CRITICAL  → 7 days
--   WARNING   → 5 days
--   WATCH     → 3 days
--   LOW       → 2 days
--   NULL      → never expires (admin-pinned strategic events)


-- ── 1. Add expires_at to argus_permanent_events ───────────────────────────────
ALTER TABLE argus_permanent_events
  ADD COLUMN IF NOT EXISTS expires_at timestamptz DEFAULT NULL;


-- ── 2. Add expires_at to argus_event_queue ────────────────────────────────────
ALTER TABLE argus_event_queue
  ADD COLUMN IF NOT EXISTS expires_at timestamptz DEFAULT NULL;


-- ── 3. Index for fast expiry-filtered queries ─────────────────────────────────
CREATE INDEX IF NOT EXISTS idx_perm_events_expiry
  ON argus_permanent_events (expires_at)
  WHERE expires_at IS NOT NULL;

CREATE INDEX IF NOT EXISTS idx_event_queue_expiry
  ON argus_event_queue (expires_at)
  WHERE expires_at IS NOT NULL;


-- ── 4. Convenience view: active (non-expired) permanent events ────────────────
-- PostgREST can query this view directly with /rest/v1/argus_active_events
-- but the client-side code filters inline via ?or= for simplicity.
CREATE OR REPLACE VIEW argus_active_events AS
  SELECT *
  FROM   argus_permanent_events
  WHERE  expires_at IS NULL
      OR expires_at > NOW();


-- ── 5. auto_reject_reason column on event queue (records why AI rejected) ─────
ALTER TABLE argus_event_queue
  ADD COLUMN IF NOT EXISTS auto_reject_reason text DEFAULT NULL;
