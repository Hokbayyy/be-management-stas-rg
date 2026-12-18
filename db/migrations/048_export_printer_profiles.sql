CREATE TABLE IF NOT EXISTS export_printer_profiles (
  user_id TEXT PRIMARY KEY REFERENCES users(id) ON DELETE CASCADE,
  printer_name TEXT NOT NULL,
  position_title TEXT NOT NULL DEFAULT '',
  signature_png BYTEA
);
