-- 046_event_portal.sql
-- STAS-RG Event Portal schema & non-breaking users extensions

-- 1. Extend users table for Event Portal (external participants, institution, verification)
ALTER TABLE users
  ADD COLUMN IF NOT EXISTS institution TEXT,
  ADD COLUMN IF NOT EXISTS is_verified BOOLEAN NOT NULL DEFAULT TRUE;

DO $$
DECLARE
  r RECORD;
BEGIN
  FOR r IN
    SELECT conname
    FROM pg_constraint
    WHERE conrelid = 'users'::regclass
      AND contype = 'c'
      AND pg_get_constraintdef(oid) ~* '\mrole\M'
  LOOP
    EXECUTE format('ALTER TABLE users DROP CONSTRAINT IF EXISTS %I', r.conname);
  END LOOP;

  ALTER TABLE users
    ADD CONSTRAINT users_role_check
    CHECK (role IN ('mahasiswa', 'dosen', 'operator', 'external'));
END
$$;

-- 2. Events table
CREATE TABLE IF NOT EXISTS events (
  id TEXT PRIMARY KEY,
  title TEXT NOT NULL,
  category TEXT NOT NULL CHECK (category IN ('Seminar', 'Workshop', 'Open Mind Session', 'Organisasi')),
  speaker TEXT,
  event_date TIMESTAMPTZ,
  location TEXT,
  quota INTEGER NOT NULL DEFAULT 100 CHECK (quota > 0),
  poster_url TEXT,
  cert_template_url TEXT,
  cert_name_pos_y DOUBLE PRECISION NOT NULL DEFAULT 0.54 CHECK (cert_name_pos_y >= 0.3 AND cert_name_pos_y <= 0.7),
  session_qr_token TEXT,
  status TEXT NOT NULL DEFAULT 'DRAFT' CHECK (status IN ('PUBLISHED', 'DRAFT')),
  description TEXT,
  organizer TEXT,
  format TEXT,
  facilities TEXT,
  schedule JSONB NOT NULL DEFAULT '[]'::jsonb,
  signer_name TEXT,
  signer_title TEXT,
  learning_hours TEXT,
  created_by TEXT REFERENCES users(id) ON DELETE SET NULL,
  created_at TIMESTAMPTZ NOT NULL DEFAULT NOW(),
  updated_at TIMESTAMPTZ NOT NULL DEFAULT NOW()
);

CREATE INDEX IF NOT EXISTS idx_events_status_date
  ON events (status, event_date ASC NULLS LAST);

-- 3. Event registrations table
CREATE TABLE IF NOT EXISTS event_registrations (
  id TEXT PRIMARY KEY,
  event_id TEXT NOT NULL REFERENCES events(id) ON DELETE CASCADE,
  user_id TEXT NOT NULL REFERENCES users(id) ON DELETE CASCADE,
  ticket_code TEXT NOT NULL UNIQUE,
  status TEXT NOT NULL DEFAULT 'REGISTERED' CHECK (status IN ('REGISTERED', 'ATTENDED')),
  registered_at TIMESTAMPTZ NOT NULL DEFAULT NOW(),
  check_in_time TIMESTAMPTZ,
  cert_published BOOLEAN NOT NULL DEFAULT FALSE,
  cert_published_at TIMESTAMPTZ,
  UNIQUE (event_id, user_id)
);

CREATE INDEX IF NOT EXISTS idx_event_registrations_event
  ON event_registrations (event_id, registered_at DESC);
CREATE INDEX IF NOT EXISTS idx_event_registrations_user
  ON event_registrations (user_id, registered_at DESC);
CREATE INDEX IF NOT EXISTS idx_event_registrations_ticket
  ON event_registrations (ticket_code);

-- 4. Support tickets (certificate correction / helpdesk)
CREATE TABLE IF NOT EXISTS support_tickets (
  id TEXT PRIMARY KEY,
  user_id TEXT NOT NULL REFERENCES users(id) ON DELETE CASCADE,
  certificate_code TEXT NOT NULL,
  description TEXT NOT NULL,
  status TEXT NOT NULL DEFAULT 'OPEN' CHECK (status IN ('OPEN', 'IN_PROGRESS', 'RESOLVED', 'CLOSED')),
  created_at TIMESTAMPTZ NOT NULL DEFAULT NOW(),
  updated_at TIMESTAMPTZ NOT NULL DEFAULT NOW()
);

CREATE INDEX IF NOT EXISTS idx_support_tickets_user_created
  ON support_tickets (user_id, created_at DESC);

-- 5. Certificate reminders (optional participant reminder toggle)
CREATE TABLE IF NOT EXISTS certificate_reminders (
  id TEXT PRIMARY KEY,
  user_id TEXT NOT NULL REFERENCES users(id) ON DELETE CASCADE,
  ticket_code TEXT NOT NULL,
  enabled BOOLEAN NOT NULL DEFAULT TRUE,
  created_at TIMESTAMPTZ NOT NULL DEFAULT NOW(),
  updated_at TIMESTAMPTZ NOT NULL DEFAULT NOW(),
  UNIQUE (user_id, ticket_code)
);

CREATE INDEX IF NOT EXISTS idx_certificate_reminders_user
  ON certificate_reminders (user_id);
