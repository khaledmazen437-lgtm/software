const path = require('path');
const crypto = require('crypto');
const { DatabaseSync } = require('node:sqlite');

const DB_PATH = process.env.DB_PATH || path.join(__dirname, 'database.sqlite');
const db = new DatabaseSync(DB_PATH);

db.exec('PRAGMA journal_mode = WAL;');

db.exec(`
  CREATE TABLE IF NOT EXISTS students (
    student_id TEXT PRIMARY KEY,
    name TEXT NOT NULL,
    student_group TEXT DEFAULT '',
    team_number TEXT DEFAULT '',
    is_transfer INTEGER NOT NULL DEFAULT 0,
    submitted_sheet INTEGER NOT NULL DEFAULT 0,
    grade REAL DEFAULT NULL,
    notes TEXT NOT NULL DEFAULT '',
    updated_at TEXT NOT NULL
  );

  CREATE TABLE IF NOT EXISTS settings (
    id INTEGER PRIMARY KEY CHECK (id = 1),
    password_hash TEXT NOT NULL,
    course_name TEXT NOT NULL DEFAULT 'Software Engineering',
    webhook_secret TEXT NOT NULL DEFAULT '',
    google_sheet_url TEXT NOT NULL DEFAULT ''
  );
`);

// Migrate older tables if columns are missing
const studentCols = db.prepare('PRAGMA table_info(students)').all().map((c) => c.name);
if (!studentCols.includes('student_group')) {
  db.exec("ALTER TABLE students ADD COLUMN student_group TEXT NOT NULL DEFAULT ''");
}
const cols = db.prepare('PRAGMA table_info(settings)').all().map((c) => c.name);
if (!cols.includes('webhook_secret')) {
  db.exec("ALTER TABLE settings ADD COLUMN webhook_secret TEXT NOT NULL DEFAULT ''");
}
if (!cols.includes('google_sheet_url')) {
  db.exec("ALTER TABLE settings ADD COLUMN google_sheet_url TEXT NOT NULL DEFAULT ''");
}

function hashPassword(password) {
  const salt = crypto.randomBytes(16).toString('hex');
  const derived = crypto.scryptSync(password, salt, 64).toString('hex');
  return `${salt}:${derived}`;
}

function verifyPassword(password, storedHash) {
  if (!storedHash || !storedHash.includes(':')) return false;
  const [salt, keyHex] = storedHash.split(':');
  const keyBuf = Buffer.from(keyHex, 'hex');
  const derivedBuf = crypto.scryptSync(password, salt, 64);
  if (keyBuf.length !== derivedBuf.length) return false;
  return crypto.timingSafeEqual(keyBuf, derivedBuf);
}

// Initialize default settings if empty
const existingSettings = db.prepare('SELECT id, webhook_secret FROM settings WHERE id = 1').get();
if (!existingSettings) {
  const defaultPassword = process.env.ADMIN_PASSWORD || 'admin123';
  const defaultHash = hashPassword(defaultPassword);
  const defaultSecret = crypto.randomBytes(12).toString('hex');
  db.prepare(
    'INSERT INTO settings (id, password_hash, course_name, webhook_secret, google_sheet_url) VALUES (1, ?, ?, ?, ?)'
  ).run(defaultHash, 'Software Engineering', defaultSecret, '');
} else if (!existingSettings.webhook_secret) {
  const defaultSecret = crypto.randomBytes(12).toString('hex');
  db.prepare('UPDATE settings SET webhook_secret = ? WHERE id = 1').run(defaultSecret);
}

module.exports = {
  db,
  hashPassword,
  verifyPassword,
};
