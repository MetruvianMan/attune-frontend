-- Attune Database Schema for Supabase (PostgreSQL)
-- Migration from SQLite to PostgreSQL

-- Enable UUID extension for generating IDs
CREATE EXTENSION IF NOT EXISTS "uuid-ossp";

-- Households (see .kiro/specs/supabase-rls-hardening/) - a shared-access
-- unit for RLS: both parents belong to the same household and both get
-- full access to that household's child profile(s), rather than a
-- single-owner-per-row model. Purely additive for now - nothing reads or
-- enforces this yet, and no RLS policy references it yet. Existing
-- permissive "Enable all operations for now" policies (further below)
-- are unchanged in this step.
CREATE TABLE IF NOT EXISTS households (
  id UUID PRIMARY KEY DEFAULT uuid_generate_v4(),
  name TEXT,
  created_at TIMESTAMPTZ NOT NULL DEFAULT now()
);

-- Which Supabase Auth users (auth.users) belong to which household.
-- Empty until Supabase Auth accounts exist (task 2 of the RLS hardening
-- spec) - this table structure is added now so the household_id backfill
-- below has somewhere to eventually point once those accounts exist.
CREATE TABLE IF NOT EXISTS household_members (
  household_id UUID NOT NULL REFERENCES households(id) ON DELETE CASCADE,
  user_id UUID NOT NULL REFERENCES auth.users(id) ON DELETE CASCADE,
  role TEXT NOT NULL DEFAULT 'parent',
  created_at TIMESTAMPTZ NOT NULL DEFAULT now(),
  PRIMARY KEY (household_id, user_id)
);

-- Child Profiles
CREATE TABLE IF NOT EXISTS child_profiles (
  id TEXT PRIMARY KEY,
  display_name TEXT NOT NULL,
  alias TEXT,
  age INTEGER NOT NULL,
  diagnosis TEXT,
  intake_profile JSONB,
  created_at BIGINT NOT NULL,
  updated_at BIGINT NOT NULL,
  -- Which household this child profile belongs to. Nullable for now (no
  -- RLS policy depends on it yet) - backfilled for existing profiles via
  -- scripts/backfill-household-id.js once a household row exists.
  household_id UUID REFERENCES households(id)
);

-- Events
CREATE TABLE IF NOT EXISTS events (
  id TEXT PRIMARY KEY,
  child_profile_id TEXT NOT NULL REFERENCES child_profiles(id) ON DELETE CASCADE,
  event_type TEXT NOT NULL,
  timestamp BIGINT NOT NULL,
  severity INTEGER,
  tags JSONB NOT NULL DEFAULT '[]'::jsonb,
  notes TEXT,
  persons JSONB NOT NULL DEFAULT '[]'::jsonb,
  source TEXT NOT NULL,
  transcript TEXT,
  custom_label TEXT,
  custom_emoji TEXT,
  valence TEXT,
  context_entry_refs JSONB NOT NULL DEFAULT '[]'::jsonb,
  sequence_order INTEGER,
  created_at BIGINT NOT NULL,
  synced INTEGER NOT NULL DEFAULT 0,
  local_date TEXT
);

CREATE INDEX IF NOT EXISTS idx_events_child_profile ON events(child_profile_id);
CREATE INDEX IF NOT EXISTS idx_events_timestamp ON events(timestamp DESC);
CREATE INDEX IF NOT EXISTS idx_events_synced ON events(synced);
CREATE INDEX IF NOT EXISTS idx_events_event_type ON events(event_type);
CREATE INDEX IF NOT EXISTS idx_events_local_date ON events(local_date);

-- Diary Entries
CREATE TABLE IF NOT EXISTS diary_entries (
  id TEXT PRIMARY KEY,
  child_profile_id TEXT NOT NULL REFERENCES child_profiles(id) ON DELETE CASCADE,
  date BIGINT NOT NULL,
  content TEXT NOT NULL,
  timestamp BIGINT NOT NULL,
  source TEXT NOT NULL,
  created_at BIGINT NOT NULL,
  synced INTEGER NOT NULL DEFAULT 0,
  local_date TEXT,
  -- Parent Observations feature (.kiro/specs/parent-observations/) -
  -- additive-only, existing rows get DEFAULT values, no backfill needed.
  is_diary INTEGER NOT NULL DEFAULT 1,
  is_observation INTEGER NOT NULL DEFAULT 0,
  highlighted_ranges JSONB,
  -- True if `content` is an AI-generated paraphrase rather than the
  -- Parent's verbatim words - see mobile/models/diary-entry.ts.
  is_summarized INTEGER NOT NULL DEFAULT 0
);

-- Migration for existing deployments where diary_entries was created
-- before this feature shipped - safe to re-run (IF NOT EXISTS).
ALTER TABLE diary_entries ADD COLUMN IF NOT EXISTS is_diary INTEGER NOT NULL DEFAULT 1;
ALTER TABLE diary_entries ADD COLUMN IF NOT EXISTS is_observation INTEGER NOT NULL DEFAULT 0;
ALTER TABLE diary_entries ADD COLUMN IF NOT EXISTS highlighted_ranges JSONB;
ALTER TABLE diary_entries ADD COLUMN IF NOT EXISTS is_summarized INTEGER NOT NULL DEFAULT 0;

CREATE INDEX IF NOT EXISTS idx_diary_entries_child_profile ON diary_entries(child_profile_id);
CREATE INDEX IF NOT EXISTS idx_diary_entries_date ON diary_entries(date DESC);
CREATE INDEX IF NOT EXISTS idx_diary_entries_synced ON diary_entries(synced);
CREATE INDEX IF NOT EXISTS idx_diary_entries_local_date ON diary_entries(local_date);

-- Photos
CREATE TABLE IF NOT EXISTS photos (
  id TEXT PRIMARY KEY,
  event_id TEXT REFERENCES events(id) ON DELETE CASCADE,
  child_profile_id TEXT REFERENCES child_profiles(id) ON DELETE CASCADE,
  file_path TEXT NOT NULL,
  remote_url TEXT,
  file_size INTEGER NOT NULL,
  width INTEGER NOT NULL,
  height INTEGER NOT NULL,
  created_at BIGINT NOT NULL,
  synced INTEGER NOT NULL DEFAULT 0
);

CREATE INDEX IF NOT EXISTS idx_photos_event ON photos(event_id);
CREATE INDEX IF NOT EXISTS idx_photos_child_profile ON photos(child_profile_id);
CREATE INDEX IF NOT EXISTS idx_photos_synced ON photos(synced);

-- Documents
CREATE TABLE IF NOT EXISTS documents (
  id TEXT PRIMARY KEY,
  child_profile_id TEXT NOT NULL REFERENCES child_profiles(id) ON DELETE CASCADE,
  document_type TEXT NOT NULL,
  source_provider TEXT,
  document_date BIGINT,
  file_path TEXT NOT NULL,
  remote_url TEXT,
  file_name TEXT NOT NULL,
  file_size INTEGER NOT NULL,
  mime_type TEXT NOT NULL,
  extracted_text TEXT,
  extraction_failed INTEGER NOT NULL DEFAULT 0,
  uploaded_at BIGINT NOT NULL,
  synced INTEGER NOT NULL DEFAULT 0
);

CREATE INDEX IF NOT EXISTS idx_documents_child_profile ON documents(child_profile_id);
CREATE INDEX IF NOT EXISTS idx_documents_synced ON documents(synced);

-- Relationship Persons
CREATE TABLE IF NOT EXISTS relationship_persons (
  id TEXT PRIMARY KEY,
  child_profile_id TEXT NOT NULL REFERENCES child_profiles(id) ON DELETE CASCADE,
  name TEXT NOT NULL,
  category TEXT,
  role TEXT NOT NULL,
  relationship_strength INTEGER,
  photo_path TEXT,
  photo_thumbnail_path TEXT,
  notes TEXT,
  created_at BIGINT NOT NULL,
  synced INTEGER NOT NULL DEFAULT 0
);

CREATE INDEX IF NOT EXISTS idx_relationship_persons_child_profile ON relationship_persons(child_profile_id);

-- Context Entries
CREATE TABLE IF NOT EXISTS context_entries (
  id TEXT PRIMARY KEY,
  child_profile_id TEXT NOT NULL REFERENCES child_profiles(id) ON DELETE CASCADE,
  context_type TEXT NOT NULL,
  sub_type TEXT NOT NULL,
  person_name TEXT,
  person_role TEXT,
  start_time BIGINT NOT NULL,
  end_time BIGINT,
  notes TEXT,
  created_at BIGINT NOT NULL,
  synced INTEGER NOT NULL DEFAULT 0
);

CREATE INDEX IF NOT EXISTS idx_context_entries_child_profile ON context_entries(child_profile_id);

-- Insights
CREATE TABLE IF NOT EXISTS insights (
  id TEXT PRIMARY KEY,
  child_profile_id TEXT NOT NULL REFERENCES child_profiles(id) ON DELETE CASCADE,
  type TEXT NOT NULL,
  narrative TEXT NOT NULL,
  supporting_signals JSONB NOT NULL DEFAULT '[]'::jsonb,
  confidence_score TEXT NOT NULL,
  explainability_statement TEXT NOT NULL,
  time_span_start BIGINT,
  time_span_end BIGINT,
  communication_scripts JSONB,
  strategy_ids JSONB NOT NULL DEFAULT '[]'::jsonb,
  created_at BIGINT NOT NULL
);

CREATE INDEX IF NOT EXISTS idx_insights_child_profile ON insights(child_profile_id);
CREATE INDEX IF NOT EXISTS idx_insights_created_at ON insights(created_at DESC);

-- Strategies
CREATE TABLE IF NOT EXISTS strategies (
  id TEXT PRIMARY KEY,
  child_profile_id TEXT NOT NULL REFERENCES child_profiles(id) ON DELETE CASCADE,
  insight_id TEXT NOT NULL REFERENCES insights(id) ON DELETE CASCADE,
  description TEXT NOT NULL,
  source_document_ref TEXT,
  helped_count INTEGER NOT NULL DEFAULT 0,
  didnt_help_count INTEGER NOT NULL DEFAULT 0,
  created_at BIGINT NOT NULL
);

CREATE INDEX IF NOT EXISTS idx_strategies_child_profile ON strategies(child_profile_id);
CREATE INDEX IF NOT EXISTS idx_strategies_insight ON strategies(insight_id);

-- Conversation Sessions
CREATE TABLE IF NOT EXISTS conversation_sessions (
  id TEXT PRIMARY KEY,
  child_profile_id TEXT NOT NULL REFERENCES child_profiles(id) ON DELETE CASCADE,
  turns JSONB NOT NULL DEFAULT '[]'::jsonb,
  created_at BIGINT NOT NULL,
  last_activity_at BIGINT NOT NULL,
  archived INTEGER NOT NULL DEFAULT 0,
  title TEXT
);

CREATE INDEX IF NOT EXISTS idx_conversation_sessions_child_profile ON conversation_sessions(child_profile_id);
CREATE INDEX IF NOT EXISTS idx_conversation_sessions_last_activity ON conversation_sessions(last_activity_at DESC);

-- Glossary Terms
CREATE TABLE IF NOT EXISTS glossary_terms (
  term TEXT PRIMARY KEY,
  definition TEXT NOT NULL,
  category TEXT NOT NULL
);

-- Quick Tap Buttons
CREATE TABLE IF NOT EXISTS quick_tap_buttons (
  id TEXT PRIMARY KEY,
  child_profile_id TEXT NOT NULL REFERENCES child_profiles(id) ON DELETE CASCADE,
  event_type TEXT NOT NULL,
  label TEXT NOT NULL,
  emoji TEXT,
  order_index INTEGER NOT NULL,
  created_at BIGINT NOT NULL,
  synced INTEGER NOT NULL DEFAULT 0
);

CREATE INDEX IF NOT EXISTS idx_quick_tap_buttons_child_profile ON quick_tap_buttons(child_profile_id);
CREATE INDEX IF NOT EXISTS idx_quick_tap_buttons_order ON quick_tap_buttons(order_index);

-- Sync Metadata
CREATE TABLE IF NOT EXISTS sync_metadata (
  key TEXT PRIMARY KEY,
  value TEXT NOT NULL
);

-- Voice Log Corrections (for ML training data)
CREATE TABLE IF NOT EXISTS voice_log_corrections (
  id TEXT PRIMARY KEY,
  child_profile_id TEXT NOT NULL REFERENCES child_profiles(id) ON DELETE CASCADE,
  transcript_snippet TEXT NOT NULL,
  full_transcript TEXT NOT NULL,
  ai_event_type TEXT NOT NULL,
  ai_emoji TEXT NOT NULL,
  ai_valence TEXT NOT NULL,
  ai_description TEXT NOT NULL,
  user_event_type TEXT NOT NULL,
  user_emoji TEXT NOT NULL,
  user_valence TEXT NOT NULL,
  user_description TEXT,
  correction_type TEXT NOT NULL,
  created_at BIGINT NOT NULL
);

CREATE INDEX IF NOT EXISTS idx_voice_log_corrections_child_profile ON voice_log_corrections(child_profile_id);
CREATE INDEX IF NOT EXISTS idx_voice_log_corrections_created_at ON voice_log_corrections(created_at DESC);

-- Behaviors (Rewards System)
CREATE TABLE IF NOT EXISTS behaviors (
  id TEXT PRIMARY KEY,
  child_profile_id TEXT NOT NULL REFERENCES child_profiles(id) ON DELETE CASCADE,
  title TEXT NOT NULL,
  emoji TEXT NOT NULL,
  point_value INTEGER NOT NULL,
  category TEXT NOT NULL,
  -- 'morning' | 'afternoon' | 'night' | 'none' (or NULL, same as 'none') -
  -- used only for default Quick Log ordering, see RewardsTabScreen.tsx.
  time_of_day TEXT,
  time_window_start TEXT,
  time_window_end TEXT,
  limit_frequency TEXT,
  limit_max_count INTEGER,
  exit_criteria TEXT,
  notes TEXT,
  archived INTEGER NOT NULL DEFAULT 0,
  created_at BIGINT NOT NULL,
  updated_at BIGINT NOT NULL,
  synced INTEGER NOT NULL DEFAULT 0
);

CREATE INDEX IF NOT EXISTS idx_behaviors_child_profile ON behaviors(child_profile_id);
CREATE INDEX IF NOT EXISTS idx_behaviors_synced ON behaviors(synced);

-- Rewards (Rewards System)
CREATE TABLE IF NOT EXISTS rewards (
  id TEXT PRIMARY KEY,
  child_profile_id TEXT NOT NULL REFERENCES child_profiles(id) ON DELETE CASCADE,
  title TEXT NOT NULL,
  emoji TEXT NOT NULL,
  point_cost INTEGER NOT NULL,
  availability_type TEXT,
  availability_consecutive_days INTEGER,
  parent_approval_required INTEGER NOT NULL DEFAULT 0,
  archived INTEGER NOT NULL DEFAULT 0,
  created_at BIGINT NOT NULL,
  updated_at BIGINT NOT NULL,
  synced INTEGER NOT NULL DEFAULT 0
);

CREATE INDEX IF NOT EXISTS idx_rewards_child_profile ON rewards(child_profile_id);
CREATE INDEX IF NOT EXISTS idx_rewards_synced ON rewards(synced);

-- Point Events (Rewards System)
CREATE TABLE IF NOT EXISTS point_events (
  id TEXT PRIMARY KEY,
  child_profile_id TEXT NOT NULL REFERENCES child_profiles(id) ON DELETE CASCADE,
  type TEXT NOT NULL,
  behavior_id TEXT REFERENCES behaviors(id) ON DELETE SET NULL,
  reward_id TEXT REFERENCES rewards(id) ON DELETE SET NULL,
  point_value INTEGER NOT NULL,
  timestamp BIGINT NOT NULL,
  notes TEXT,
  parent_id TEXT,
  created_at BIGINT NOT NULL,
  synced INTEGER NOT NULL DEFAULT 0,
  local_date TEXT,
  -- Freezes the behavior's/reward's emoji+title onto this row at write
  -- time, so deleting the source Behavior/Reward later (behavior_id/
  -- reward_id above are ON DELETE SET NULL) no longer breaks the
  -- historical display of past logs - it can fall back to these columns
  -- instead of needing the source row to still exist.
  snapshot_emoji TEXT,
  snapshot_label TEXT
);

CREATE INDEX IF NOT EXISTS idx_point_events_child_profile ON point_events(child_profile_id);
CREATE INDEX IF NOT EXISTS idx_point_events_timestamp ON point_events(timestamp DESC);
CREATE INDEX IF NOT EXISTS idx_point_events_type ON point_events(type);
CREATE INDEX IF NOT EXISTS idx_point_events_synced ON point_events(synced);
CREATE INDEX IF NOT EXISTS idx_point_events_local_date ON point_events(local_date);

-- Saved Places (Family Location Tracking - see
-- .kiro/specs/family-location-tracking/)
CREATE TABLE IF NOT EXISTS saved_places (
  id TEXT PRIMARY KEY,
  child_profile_id TEXT NOT NULL REFERENCES child_profiles(id) ON DELETE CASCADE,
  name TEXT NOT NULL,
  -- 'home' | 'family_visit' | 'vacation' | 'camp_or_school_trip' | 'other'
  place_type TEXT NOT NULL,
  region_hint TEXT,
  latitude REAL,
  longitude REAL,
  -- Optional Parent-chosen emoji override shown instead of the
  -- PlaceType's default icon (see getSavedPlaceIcon in
  -- mobile/services/location-service.ts) - purely cosmetic, never
  -- required.
  custom_emoji TEXT,
  created_at BIGINT NOT NULL,
  updated_at BIGINT NOT NULL
);

CREATE INDEX IF NOT EXISTS idx_saved_places_child_profile ON saved_places(child_profile_id);

-- Location Periods (Family Location Tracking)
CREATE TABLE IF NOT EXISTS location_periods (
  id TEXT PRIMARY KEY,
  child_profile_id TEXT NOT NULL REFERENCES child_profiles(id) ON DELETE CASCADE,
  -- 'child' | 'mom' | 'dad' - fixed to exactly 3 household members, see
  -- Requirement 9.4 (Non-Goals) in the spec's requirements.md
  household_member TEXT NOT NULL,
  saved_place_id TEXT NOT NULL REFERENCES saved_places(id) ON DELETE CASCADE,
  -- 'YYYY-MM-DD' local-date strings, matching events.local_date's convention
  start_date TEXT NOT NULL,
  end_date TEXT,
  created_at BIGINT NOT NULL,
  updated_at BIGINT NOT NULL
);

CREATE INDEX IF NOT EXISTS idx_location_periods_child_profile ON location_periods(child_profile_id);
CREATE INDEX IF NOT EXISTS idx_location_periods_saved_place ON location_periods(saved_place_id);
CREATE INDEX IF NOT EXISTS idx_location_periods_member ON location_periods(household_member);

-- Household Location Settings (Family Location Tracking) - one row per
-- child profile, holding each HouseholdMember's designated Home_Place.
-- Three nullable FK columns (Option A in design.md's "Home Place
-- storage" section) rather than a flag-per-row table, so "exactly one
-- Home_Place per household member" is enforced by the column being
-- singular, not a list.
CREATE TABLE IF NOT EXISTS household_location_settings (
  child_profile_id TEXT PRIMARY KEY REFERENCES child_profiles(id) ON DELETE CASCADE,
  child_home_place_id TEXT REFERENCES saved_places(id) ON DELETE SET NULL,
  mom_home_place_id TEXT REFERENCES saved_places(id) ON DELETE SET NULL,
  dad_home_place_id TEXT REFERENCES saved_places(id) ON DELETE SET NULL
);

-- Day Mood - one row per (child_profile_id, date_key), tracking both the
-- auto-computed mood (from that day's events) and an optional Parent
-- override that takes precedence for display. Ported from the original
-- web app's DayMood model (src/models/day-mood.ts), which was never
-- carried over when the Today tab was rebuilt for React Native - the
-- mood override had NO persistence at all until this table existed,
-- silently reverting to the auto-computed mood every time the screen
-- regained focus.
CREATE TABLE IF NOT EXISTS day_moods (
  id TEXT PRIMARY KEY,
  child_profile_id TEXT NOT NULL REFERENCES child_profiles(id) ON DELETE CASCADE,
  date_key TEXT NOT NULL,
  auto_mood TEXT NOT NULL,
  override_mood TEXT,
  updated_at BIGINT NOT NULL,
  UNIQUE (child_profile_id, date_key)
);

CREATE INDEX IF NOT EXISTS idx_day_moods_child_profile ON day_moods(child_profile_id);

-- Enable Row Level Security (RLS) on all tables
-- We'll configure the actual policies later after setting up authentication

ALTER TABLE child_profiles ENABLE ROW LEVEL SECURITY;
ALTER TABLE events ENABLE ROW LEVEL SECURITY;
ALTER TABLE diary_entries ENABLE ROW LEVEL SECURITY;
ALTER TABLE photos ENABLE ROW LEVEL SECURITY;
ALTER TABLE documents ENABLE ROW LEVEL SECURITY;
ALTER TABLE relationship_persons ENABLE ROW LEVEL SECURITY;
ALTER TABLE context_entries ENABLE ROW LEVEL SECURITY;
ALTER TABLE insights ENABLE ROW LEVEL SECURITY;
ALTER TABLE strategies ENABLE ROW LEVEL SECURITY;
ALTER TABLE conversation_sessions ENABLE ROW LEVEL SECURITY;
ALTER TABLE glossary_terms ENABLE ROW LEVEL SECURITY;
ALTER TABLE quick_tap_buttons ENABLE ROW LEVEL SECURITY;
ALTER TABLE sync_metadata ENABLE ROW LEVEL SECURITY;
ALTER TABLE voice_log_corrections ENABLE ROW LEVEL SECURITY;
ALTER TABLE behaviors ENABLE ROW LEVEL SECURITY;
ALTER TABLE rewards ENABLE ROW LEVEL SECURITY;
ALTER TABLE point_events ENABLE ROW LEVEL SECURITY;
ALTER TABLE saved_places ENABLE ROW LEVEL SECURITY;
ALTER TABLE location_periods ENABLE ROW LEVEL SECURITY;
ALTER TABLE household_location_settings ENABLE ROW LEVEL SECURITY;
ALTER TABLE day_moods ENABLE ROW LEVEL SECURITY;
-- households/household_members: same permissive-for-now treatment as
-- every other table, purely so the security scanner doesn't flag these
-- two new tables too. Nothing in the app reads/writes them yet - real
-- policies for these (and everything else) come in a later step of
-- .kiro/specs/supabase-rls-hardening/ once Supabase Auth exists.
ALTER TABLE households ENABLE ROW LEVEL SECURITY;
ALTER TABLE household_members ENABLE ROW LEVEL SECURITY;

-- --- HISTORICAL - SUPERSEDED, kept for context only ---
-- The permissive policies originally created here ("Enable all
-- operations for now", USING (true)) are what .kiro/specs/
-- supabase-rls-hardening/ replaced. Do NOT re-run these -
-- see "CURRENT POLICIES" below for what's actually live.
--
-- One important caveat discovered while doing that replacement: this
-- file is NOT a reliable record of the live database's actual state.
-- Confirmed via a full pg_class/pg_policies audit that (a) most tables
-- had RLS genuinely DISABLED at the table level despite every
-- `ALTER TABLE ... ENABLE ROW LEVEL SECURITY` above, and (b) the live
-- policy name on many tables was actually "Enable all for now" (no
-- "operations"), not what's written here. Keep this in mind before
-- trusting this file for any future schema work - verify against the
-- live database first.

-- --- CURRENT POLICIES (as of the RLS hardening migration) ---
--
-- Helper functions - SECURITY DEFINER so they bypass RLS internally
-- when checking household_members/child_profiles. This is required:
-- an early version of these policies joined household_members
-- directly inline, which caused "infinite recursion detected in
-- policy for relation household_members" on EVERY table whose policy
-- joins through it, for EVERY request regardless of auth state (not
-- an access-control outcome - a structural bug). These functions are
-- the fix and the only safe way to reference household_members from
-- another table's policy.
CREATE OR REPLACE FUNCTION is_household_member(target_household_id uuid)
RETURNS boolean
LANGUAGE sql
SECURITY DEFINER
STABLE
SET search_path = public
AS $$
  SELECT EXISTS (
    SELECT 1 FROM household_members hm
    WHERE hm.household_id = target_household_id
      AND hm.user_id = auth.uid()
  );
$$;

CREATE OR REPLACE FUNCTION can_access_child_profile(target_child_profile_id text)
RETURNS boolean
LANGUAGE sql
SECURITY DEFINER
STABLE
SET search_path = public
AS $$
  SELECT EXISTS (
    SELECT 1 FROM child_profiles cp
    JOIN household_members hm ON hm.household_id = cp.household_id
    WHERE cp.id = target_child_profile_id
      AND hm.user_id = auth.uid()
  );
$$;

-- By default Postgres grants EXECUTE on a new function to PUBLIC
-- (every role, including anon) - flagged by Supabase's Security
-- Advisor ("Public Can Execute SECURITY DEFINER Function"). An
-- unauthenticated caller gets nothing useful either way (auth.uid()
-- is null, so the function always returns false regardless of
-- input), but there's no reason to leave PUBLIC access open when
-- closing it costs nothing. `authenticated` still needs EXECUTE -
-- every table's policy above calls these functions on the caller's
-- behalf, which requires the caller's role to have this grant.
REVOKE EXECUTE ON FUNCTION is_household_member(uuid) FROM PUBLIC;
REVOKE EXECUTE ON FUNCTION can_access_child_profile(text) FROM PUBLIC;
GRANT EXECUTE ON FUNCTION is_household_member(uuid) TO authenticated;
GRANT EXECUTE ON FUNCTION can_access_child_profile(text) TO authenticated;

-- household_members, households, child_profiles - use is_household_member()
CREATE POLICY "household members can see their own household's members" ON household_members
  FOR ALL USING (is_household_member(household_members.household_id)) WITH CHECK (is_household_member(household_members.household_id));
CREATE POLICY "household members can access their own household" ON households
  FOR ALL USING (is_household_member(households.id)) WITH CHECK (is_household_member(households.id));
CREATE POLICY "household members can access child_profiles" ON child_profiles
  FOR ALL USING (is_household_member(child_profiles.household_id)) WITH CHECK (is_household_member(child_profiles.household_id));

-- All child-profile-scoped tables - use can_access_child_profile()
CREATE POLICY "household members can access events" ON events FOR ALL USING (can_access_child_profile(events.child_profile_id)) WITH CHECK (can_access_child_profile(events.child_profile_id));
CREATE POLICY "household members can access diary_entries" ON diary_entries FOR ALL USING (can_access_child_profile(diary_entries.child_profile_id)) WITH CHECK (can_access_child_profile(diary_entries.child_profile_id));
CREATE POLICY "household members can access photos" ON photos FOR ALL USING (can_access_child_profile(photos.child_profile_id)) WITH CHECK (can_access_child_profile(photos.child_profile_id));
CREATE POLICY "household members can access documents" ON documents FOR ALL USING (can_access_child_profile(documents.child_profile_id)) WITH CHECK (can_access_child_profile(documents.child_profile_id));
CREATE POLICY "household members can access relationship_persons" ON relationship_persons FOR ALL USING (can_access_child_profile(relationship_persons.child_profile_id)) WITH CHECK (can_access_child_profile(relationship_persons.child_profile_id));
CREATE POLICY "household members can access context_entries" ON context_entries FOR ALL USING (can_access_child_profile(context_entries.child_profile_id)) WITH CHECK (can_access_child_profile(context_entries.child_profile_id));
CREATE POLICY "household members can access insights" ON insights FOR ALL USING (can_access_child_profile(insights.child_profile_id)) WITH CHECK (can_access_child_profile(insights.child_profile_id));
CREATE POLICY "household members can access strategies" ON strategies FOR ALL USING (can_access_child_profile(strategies.child_profile_id)) WITH CHECK (can_access_child_profile(strategies.child_profile_id));
CREATE POLICY "household members can access conversation_sessions" ON conversation_sessions FOR ALL USING (can_access_child_profile(conversation_sessions.child_profile_id)) WITH CHECK (can_access_child_profile(conversation_sessions.child_profile_id));
CREATE POLICY "household members can access quick_tap_buttons" ON quick_tap_buttons FOR ALL USING (can_access_child_profile(quick_tap_buttons.child_profile_id)) WITH CHECK (can_access_child_profile(quick_tap_buttons.child_profile_id));
CREATE POLICY "household members can access voice_log_corrections" ON voice_log_corrections FOR ALL USING (can_access_child_profile(voice_log_corrections.child_profile_id)) WITH CHECK (can_access_child_profile(voice_log_corrections.child_profile_id));
CREATE POLICY "household members can access behaviors" ON behaviors FOR ALL USING (can_access_child_profile(behaviors.child_profile_id)) WITH CHECK (can_access_child_profile(behaviors.child_profile_id));
CREATE POLICY "household members can access rewards" ON rewards FOR ALL USING (can_access_child_profile(rewards.child_profile_id)) WITH CHECK (can_access_child_profile(rewards.child_profile_id));
CREATE POLICY "household members can access point_events" ON point_events FOR ALL USING (can_access_child_profile(point_events.child_profile_id)) WITH CHECK (can_access_child_profile(point_events.child_profile_id));
CREATE POLICY "household members can access saved_places" ON saved_places FOR ALL USING (can_access_child_profile(saved_places.child_profile_id)) WITH CHECK (can_access_child_profile(saved_places.child_profile_id));
CREATE POLICY "household members can access location_periods" ON location_periods FOR ALL USING (can_access_child_profile(location_periods.child_profile_id)) WITH CHECK (can_access_child_profile(location_periods.child_profile_id));
CREATE POLICY "household members can access household_location_settings" ON household_location_settings FOR ALL USING (can_access_child_profile(household_location_settings.child_profile_id)) WITH CHECK (can_access_child_profile(household_location_settings.child_profile_id));

-- day_moods: table does NOT actually exist yet in the live database
-- (confirmed via `SELECT to_regclass('public.day_moods')` returning
-- NULL) despite being defined earlier in this file - that migration
-- was never applied. No policy to create until it is. Not part of
-- this security fix; tracked separately.

-- glossary_terms, sync_metadata: NOT household-scoped (neither has a
-- child_profile_id or household_id column - glossary_terms is shared
-- reference content keyed by `term`, sync_metadata is a single global
-- key/value row). Open to any authenticated user, but still closed to
-- the anon key.
CREATE POLICY "authenticated users can access glossary_terms" ON glossary_terms FOR ALL TO authenticated USING (true) WITH CHECK (true);
CREATE POLICY "authenticated users can access sync_metadata" ON sync_metadata FOR ALL TO authenticated USING (true) WITH CHECK (true);

-- Table-level grants for the `authenticated` role (see
-- .kiro/specs/supabase-rls-hardening/ task 3) - discovered missing only
-- once a real Supabase Auth session was first tested: every request
-- before that point used the anon key with no session, so it always
-- ran as the `anon` Postgres role, which has always had these grants.
-- `authenticated` never had, which is checked BEFORE RLS policies are
-- even evaluated - without this, every table above returns
-- "permission denied" (Postgres 42501) for any signed-in request
-- regardless of how permissive its RLS policy is.
GRANT SELECT, INSERT, UPDATE, DELETE ON ALL TABLES IN SCHEMA public TO authenticated;
GRANT USAGE, SELECT ON ALL SEQUENCES IN SCHEMA public TO authenticated;
ALTER DEFAULT PRIVILEGES IN SCHEMA public GRANT SELECT, INSERT, UPDATE, DELETE ON TABLES TO authenticated;
ALTER DEFAULT PRIVILEGES IN SCHEMA public GRANT USAGE, SELECT ON SEQUENCES TO authenticated;

-- Same missing-grant issue, discovered again for `service_role` while
-- doing task 5 (switching scripts/ off the anon key) - this project
-- never explicitly granted table privileges to any role except
-- `anon`. service_role is meant to bypass RLS, but GRANT is a
-- separate permission layer checked before RLS even applies - without
-- this, every local script using the service role key (backup,
-- restore, backfills) got "permission denied for table X" on every
-- table.
GRANT SELECT, INSERT, UPDATE, DELETE ON ALL TABLES IN SCHEMA public TO service_role;
GRANT USAGE, SELECT ON ALL SEQUENCES IN SCHEMA public TO service_role;
ALTER DEFAULT PRIVILEGES IN SCHEMA public GRANT SELECT, INSERT, UPDATE, DELETE ON TABLES TO service_role;
ALTER DEFAULT PRIVILEGES IN SCHEMA public GRANT USAGE, SELECT ON SEQUENCES TO service_role;
