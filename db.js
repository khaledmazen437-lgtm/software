const path = require('path');
const fs = require('fs');
const crypto = require('crypto');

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

function sortStudents(list) {
  return list.sort((a, b) => {
    const aEmpty = !a.team_number ? 1 : 0;
    const bEmpty = !b.team_number ? 1 : 0;
    if (aEmpty !== bEmpty) return aEmpty - bEmpty;

    const aNum = Number(a.team_number);
    const bNum = Number(b.team_number);
    if (Number.isFinite(aNum) && Number.isFinite(bNum) && aNum !== bNum) {
      return aNum - bNum;
    }

    const teamCmp = String(a.team_number || '').localeCompare(String(b.team_number || ''));
    if (teamCmp !== 0) return teamCmp;

    return String(a.name || '').localeCompare(String(b.name || ''), 'ar');
  });
}

function getFirebaseCredential() {
  const raw = process.env.FIREBASE_SERVICE_ACCOUNT;
  if (raw && raw.trim()) {
    try {
      let trimmed = raw.trim();
      if (
        (trimmed.startsWith('"') && trimmed.endsWith('"')) ||
        (trimmed.startsWith("'") && trimmed.endsWith("'"))
      ) {
        trimmed = trimmed.slice(1, -1);
      }
      const parsed = JSON.parse(trimmed);
      if (parsed && typeof parsed.private_key === 'string') {
        parsed.private_key = parsed.private_key.replace(/\\n/g, '\n');
      }
      return parsed;
    } catch (err) {
      console.error('Invalid FIREBASE_SERVICE_ACCOUNT JSON:', err.message);
    }
  }
  const localKeyPath = path.join(__dirname, 'firebase-service-account.json');
  if (fs.existsSync(localKeyPath)) {
    return JSON.parse(fs.readFileSync(localKeyPath, 'utf8'));
  }
  return null;
}

function createFirestoreStorage(serviceAccount) {
  const admin = require('firebase-admin');
  if (!admin.apps.length) {
    admin.initializeApp({
      credential: admin.credential.cert(serviceAccount),
    });
  }
  const firestore = admin.firestore();
  const studentsCol = firestore.collection('students');
  const settingsDoc = firestore.collection('settings').doc('config');

  async function ensureSettings() {
    const snap = await settingsDoc.get();
    if (!snap.exists) {
      const defaultPassword = process.env.ADMIN_PASSWORD || 'admin123';
      const initial = {
        password_hash: hashPassword(defaultPassword),
        course_name: 'Software Engineering',
        webhook_secret: crypto.randomBytes(12).toString('hex'),
        google_sheet_url: '',
      };
      await settingsDoc.set(initial);
      return initial;
    }
    return snap.data();
  }

  return {
    mode: 'firestore',

    async getSettings() {
      return ensureSettings();
    },

    async updateSettings(fields) {
      await ensureSettings();
      await settingsDoc.set(fields, { merge: true });
      const snap = await settingsDoc.get();
      return snap.data();
    },

    async getStudents() {
      const snap = await studentsCol.get();
      const list = [];
      snap.forEach((doc) => {
        const d = doc.data();
        list.push({
          student_id: doc.id,
          name: d.name || '',
          student_group: d.student_group || '',
          team_number: d.team_number || '',
          is_transfer: d.is_transfer ? 1 : 0,
          submitted_sheet: d.submitted_sheet ? 1 : 0,
          grade: d.grade !== undefined && d.grade !== null ? d.grade : null,
          notes: d.notes || '',
          updated_at: d.updated_at || '',
        });
      });
      return sortStudents(list);
    },

    async upsertStudents(students) {
      const now = new Date().toISOString();
      // Firestore batch limit is 500 writes
      for (let i = 0; i < students.length; i += 450) {
        const chunk = students.slice(i, i + 450);
        const batch = firestore.batch();
        for (const s of chunk) {
          const ref = studentsCol.doc(String(s.student_id));
          // Merge without grade/notes so existing grades and notes are preserved
          batch.set(
            ref,
            {
              student_id: String(s.student_id),
              name: s.name,
              student_group: s.student_group || '',
              team_number: s.team_number || '',
              is_transfer: s.is_transfer ? 1 : 0,
              submitted_sheet: s.submitted_sheet ? 1 : 0,
              updated_at: now,
            },
            { merge: true }
          );
        }
        await batch.commit();
      }
    },

    async saveGrades(updates) {
      const now = new Date().toISOString();
      for (let i = 0; i < updates.length; i += 450) {
        const chunk = updates.slice(i, i + 450);
        const batch = firestore.batch();
        for (const u of chunk) {
          const ref = studentsCol.doc(String(u.student_id));
          batch.set(
            ref,
            {
              grade: u.grade,
              notes: u.notes,
              updated_at: now,
            },
            { merge: true }
          );
        }
        await batch.commit();
      }
    },

    async deleteStudent(studentId) {
      const ref = studentsCol.doc(String(studentId));
      const snap = await ref.get();
      if (!snap.exists) return false;
      await ref.delete();
      return true;
    },

    async deleteAllStudents() {
      const snap = await studentsCol.get();
      if (snap.empty) return;
      const docs = snap.docs;
      for (let i = 0; i < docs.length; i += 450) {
        const batch = firestore.batch();
        for (const d of docs.slice(i, i + 450)) {
          batch.delete(d.ref);
        }
        await batch.commit();
      }
    },
  };
}

function createMemoryFallbackStorage() {
  console.warn('Running with temporary in-memory storage. Configure FIREBASE_SERVICE_ACCOUNT for persistence.');
  let settings = {
    password_hash: hashPassword(process.env.ADMIN_PASSWORD || 'admin123'),
    course_name: 'Software Engineering',
    webhook_secret: crypto.randomBytes(12).toString('hex'),
    google_sheet_url: '',
  };
  const studentsMap = new Map();

  return {
    mode: 'memory',
    async getSettings() {
      return settings;
    },
    async updateSettings(fields) {
      settings = { ...settings, ...fields };
      return settings;
    },
    async getStudents() {
      return sortStudents(Array.from(studentsMap.values()));
    },
    async upsertStudents(students) {
      const now = new Date().toISOString();
      for (const s of students) {
        const prev = studentsMap.get(s.student_id) || {};
        studentsMap.set(s.student_id, {
          ...prev,
          student_id: s.student_id,
          name: s.name,
          student_group: s.student_group || '',
          team_number: s.team_number || '',
          is_transfer: s.is_transfer ? 1 : 0,
          submitted_sheet: s.submitted_sheet ? 1 : 0,
          grade: prev.grade !== undefined ? prev.grade : null,
          notes: prev.notes || '',
          updated_at: now,
        });
      }
    },
    async saveGrades(updates) {
      const now = new Date().toISOString();
      for (const u of updates) {
        const prev = studentsMap.get(u.student_id);
        if (prev) {
          prev.grade = u.grade;
          prev.notes = u.notes;
          prev.updated_at = now;
        }
      }
    },
    async deleteStudent(studentId) {
      return studentsMap.delete(String(studentId));
    },
    async deleteAllStudents() {
      studentsMap.clear();
    },
  };
}

function createSqliteStorage() {
  let DatabaseSync;
  try {
    ({ DatabaseSync } = require('node:sqlite'));
  } catch (err) {
    console.warn('node:sqlite unavailable in this runtime:', err.message);
    return createMemoryFallbackStorage();
  }
  const defaultSqlitePath = process.env.VERCEL
    ? path.join('/tmp', 'database.sqlite')
    : path.join(__dirname, 'database.sqlite');
  const DB_PATH = process.env.DB_PATH || defaultSqlitePath;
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

  const existingSettings = db.prepare('SELECT id, webhook_secret FROM settings WHERE id = 1').get();
  if (!existingSettings) {
    const defaultPassword = process.env.ADMIN_PASSWORD || 'admin123';
    db.prepare(
      'INSERT INTO settings (id, password_hash, course_name, webhook_secret, google_sheet_url) VALUES (1, ?, ?, ?, ?)'
    ).run(hashPassword(defaultPassword), 'Software Engineering', crypto.randomBytes(12).toString('hex'), '');
  } else if (!existingSettings.webhook_secret) {
    db.prepare('UPDATE settings SET webhook_secret = ? WHERE id = 1').run(
      crypto.randomBytes(12).toString('hex')
    );
  }

  return {
    mode: 'sqlite',
    _db: db,

    async getSettings() {
      return db.prepare('SELECT * FROM settings WHERE id = 1').get();
    },

    async updateSettings(fields) {
      const current = db.prepare('SELECT * FROM settings WHERE id = 1').get();
      const next = { ...current, ...fields };
      db.prepare(
        'UPDATE settings SET course_name = ?, google_sheet_url = ?, webhook_secret = ?, password_hash = ? WHERE id = 1'
      ).run(next.course_name, next.google_sheet_url, next.webhook_secret, next.password_hash);
      return db.prepare('SELECT * FROM settings WHERE id = 1').get();
    },

    async getStudents() {
      const rows = db
        .prepare(
          'SELECT student_id, name, student_group, team_number, is_transfer, submitted_sheet, grade, notes, updated_at FROM students'
        )
        .all();
      return sortStudents(rows);
    },

    async upsertStudents(students) {
      const now = new Date().toISOString();
      const stmt = db.prepare(`
        INSERT INTO students (student_id, name, student_group, team_number, is_transfer, submitted_sheet, updated_at)
        VALUES (?, ?, ?, ?, ?, ?, ?)
        ON CONFLICT(student_id) DO UPDATE SET
          name = excluded.name,
          student_group = excluded.student_group,
          team_number = excluded.team_number,
          is_transfer = excluded.is_transfer,
          submitted_sheet = excluded.submitted_sheet,
          updated_at = excluded.updated_at
      `);

      db.exec('BEGIN');
      try {
        for (const s of students) {
          stmt.run(
            s.student_id,
            s.name,
            s.student_group || '',
            s.team_number || '',
            s.is_transfer ? 1 : 0,
            s.submitted_sheet ? 1 : 0,
            now
          );
        }
        db.exec('COMMIT');
      } catch (err) {
        db.exec('ROLLBACK');
        throw err;
      }
    },

    async saveGrades(updates) {
      const now = new Date().toISOString();
      const stmt = db.prepare(`
        UPDATE students SET grade = ?, notes = ?, updated_at = ? WHERE student_id = ?
      `);
      db.exec('BEGIN');
      try {
        for (const u of updates) {
          stmt.run(u.grade, u.notes, now, u.student_id);
        }
        db.exec('COMMIT');
      } catch (err) {
        db.exec('ROLLBACK');
        throw err;
      }
    },

    async deleteStudent(studentId) {
      const info = db.prepare('DELETE FROM students WHERE student_id = ?').run(String(studentId));
      return info.changes > 0;
    },

    async deleteAllStudents() {
      db.exec('DELETE FROM students');
    },
  };
}

const firebaseCred = getFirebaseCredential();
let storage;
if (firebaseCred) {
  try {
    storage = createFirestoreStorage(firebaseCred);
  } catch (err) {
    console.error('Failed to initialize Firestore:', err.message);
    storage = createSqliteStorage();
  }
} else {
  storage = createSqliteStorage();
}

module.exports = {
  storage,
  hashPassword,
  verifyPassword,
};
