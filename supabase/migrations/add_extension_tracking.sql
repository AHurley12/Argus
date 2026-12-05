-- ── Event extension tracking ──────────────────────────────────────────────────
-- Run ONCE in the Supabase SQL editor. Safe to re-run.
--
-- Adds extension_count to argus_permanent_events so the reassess-events agent
-- can track how many times an event has been auto-extended and enforce the
-- MAX_EXTENSIONS = 3 cap before escalating to Haiku reassessment.

ALTER TABLE argus_permanent_events
  ADD COLUMN IF NOT EXISTS extension_count int DEFAULT 0;
