-- ── Argus Auto-Moderation Audit Log ──────────────────────────────────────────
-- Run ONCE in the Supabase SQL editor.
-- Safe to re-run — all statements are idempotent.
--
-- Stores every approve / reject / hold decision made autonomously by
-- news-moderator.js so admins have a full audit trail of AI actions.
-- Rows auto-expire after 30 days (enforced client-side on fetch + nightly
-- cleanup run by the moderator function itself).
--
-- Access: table is readable via anon key; the admin panel gates display
-- client-side to admin/owner tier (consistent with other admin tables).

CREATE TABLE IF NOT EXISTS argus_auto_mod_log (
  id         uuid        DEFAULT gen_random_uuid() PRIMARY KEY,
  created_at timestamptz DEFAULT NOW(),
  action     text        NOT NULL,  -- 'approved' | 'rejected' | 'held'
  reason     text,                  -- 'AUTO_APPROVE' | 'AD_SIGNAL' | 'AI_APPROVE' | 'AI_REJECT' | 'AI_HOLD' | 'AI_CAP_HOLD'
  title      text,
  source     text,
  severity   text,
  type       text,
  queue_id   text,
  expires_at timestamptz DEFAULT (NOW() + INTERVAL '30 days')
);

-- Index for cleanup queries (delete WHERE expires_at < NOW())
CREATE INDEX IF NOT EXISTS idx_auto_mod_log_expires
  ON argus_auto_mod_log (expires_at);

-- Index for recent-first display
CREATE INDEX IF NOT EXISTS idx_auto_mod_log_created
  ON argus_auto_mod_log (created_at DESC);
