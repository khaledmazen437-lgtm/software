const express = require('express');
const path = require('path');
const crypto = require('crypto');
const multer = require('multer');
const XLSX = require('xlsx');
const { db, hashPassword, verifyPassword } = require('./db');
const { parseExcelBuffer, normalizeStudentRecord } = require('./excelParser');

const app = express();
const PORT = process.env.PORT || 3000;
const COOKIE_NAME = 'se_eval_session';

function getSigningKey() {
  if (process.env.SESSION_SECRET) return process.env.SESSION_SECRET;
  const row = db.prepare('SELECT password_hash FROM settings WHERE id = 1').get();
  return crypto
    .createHash('sha256')
    .update('se-eval-secret:' + (row ? row.password_hash : 'fallback'))
    .digest('hex');
}

function signToken(payloadObj) {
  const payload = Buffer.from(JSON.stringify(payloadObj)).toString('base64url');
  const sig = crypto.createHmac('sha256', getSigningKey()).update(payload).digest('base64url');
  return `${payload}.${sig}`;
}

function verifyToken(token) {
  if (!token || !token.includes('.')) return null;
  const [payload, sig] = token.split('.');
  const expectedSig = crypto
    .createHmac('sha256', getSigningKey())
    .update(payload)
    .digest('base64url');
  const sigBuf = Buffer.from(sig);
  const expBuf = Buffer.from(expectedSig);
  if (sigBuf.length !== expBuf.length || !crypto.timingSafeEqual(sigBuf, expBuf)) {
    return null;
  }
  try {
    const data = JSON.parse(Buffer.from(payload, 'base64url').toString('utf8'));
    if (data.exp && Date.now() > data.exp) return null;
    return data;
  } catch {
    return null;
  }
}

function parseCookies(req) {
  const header = req.headers.cookie || '';
  const cookies = {};
  for (const part of header.split(';')) {
    const idx = part.indexOf('=');
    if (idx === -1) continue;
    const key = part.slice(0, idx).trim();
    const val = decodeURIComponent(part.slice(idx + 1).trim());
    cookies[key] = val;
  }
  return cookies;
}

function requireAuth(req, res, next) {
  const cookies = parseCookies(req);
  const session = verifyToken(cookies[COOKIE_NAME]);
  if (!session || !session.auth) {
    return res.status(401).json({ error: 'غير مصرح. يرجى تسجيل الدخول أولاً.' });
  }
  req.session = session;
  next();
}

function getPublicSettings() {
  return (
    db
      .prepare('SELECT course_name, webhook_secret, google_sheet_url FROM settings WHERE id = 1')
      .get() || {
      course_name: 'Software Engineering',
      webhook_secret: '',
      google_sheet_url: '',
    }
  );
}

function upsertStudents(students) {
  const now = new Date().toISOString();
  const upsertStmt = db.prepare(`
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
      upsertStmt.run(
        s.student_id,
        s.name,
        s.student_group || '',
        s.team_number,
        s.is_transfer,
        s.submitted_sheet,
        now
      );
    }
    db.exec('COMMIT');
  } catch (err) {
    db.exec('ROLLBACK');
    throw err;
  }
}

function extractGoogleSheetExportUrl(rawUrl) {
  const trimmed = String(rawUrl || '').trim();
  if (!trimmed) return null;
  const match = trimmed.match(/\/spreadsheets\/d\/([a-zA-Z0-9-_]+)/);
  if (match) {
    return `https://docs.google.com/spreadsheets/d/${match[1]}/export?format=xlsx`;
  }
  if (trimmed.includes('export?format=') || trimmed.includes('output=csv')) {
    return trimmed;
  }
  return null;
}

app.use(express.json({ limit: '5mb' }));
app.use(express.static(path.join(__dirname, 'public')));

// Auth endpoints
app.get('/api/auth/me', (req, res) => {
  const cookies = parseCookies(req);
  const session = verifyToken(cookies[COOKIE_NAME]);
  const settings = getPublicSettings();
  res.json({
    authenticated: Boolean(session && session.auth),
    settings: session && session.auth ? settings : { course_name: settings.course_name },
  });
});

app.post('/api/login', (req, res) => {
  const { password } = req.body || {};
  if (!password) {
    return res.status(400).json({ error: 'يرجى إدخال كلمة السر.' });
  }
  const settings = db.prepare('SELECT password_hash FROM settings WHERE id = 1').get();
  if (!settings || !verifyPassword(String(password), settings.password_hash)) {
    return res.status(401).json({ error: 'كلمة السر غير صحيحة.' });
  }

  const token = signToken({
    auth: true,
    iat: Date.now(),
    exp: Date.now() + 7 * 24 * 60 * 60 * 1000,
  });

  res.setHeader(
    'Set-Cookie',
    `${COOKIE_NAME}=${encodeURIComponent(token)}; HttpOnly; Path=/; SameSite=Lax; Max-Age=${7 * 24 * 60 * 60}`
  );
  res.json({ ok: true });
});

app.post('/api/logout', (req, res) => {
  res.setHeader(
    'Set-Cookie',
    `${COOKIE_NAME}=; HttpOnly; Path=/; SameSite=Lax; Max-Age=0`
  );
  res.json({ ok: true });
});

// Students list
app.get('/api/students', requireAuth, (req, res) => {
  const students = db
    .prepare(
      `SELECT student_id, name, student_group, team_number, is_transfer, submitted_sheet, grade, notes, updated_at
       FROM students
       ORDER BY
         CASE WHEN team_number = '' OR team_number IS NULL THEN 1 ELSE 0 END,
         CAST(team_number AS INTEGER),
         team_number,
         name COLLATE NOCASE`
    )
    .all();

  res.json({ students, settings: getPublicSettings() });
});

// Delete a single student
app.delete('/api/students/:student_id', requireAuth, (req, res) => {
  const id = String(req.params.student_id || '').trim();
  const info = db.prepare('DELETE FROM students WHERE student_id = ?').run(id);
  if (info.changes === 0) {
    return res.status(404).json({ error: 'الطالب غير موجود.' });
  }
  res.json({ ok: true });
});

// Delete all students
app.delete('/api/students', requireAuth, (req, res) => {
  db.exec('DELETE FROM students');
  res.json({ ok: true });
});

const upload = multer({
  storage: multer.memoryStorage(),
  limits: { fileSize: 10 * 1024 * 1024 },
});

// Add or update a single student manually
app.post('/api/students/manual', requireAuth, (req, res) => {
  const result = normalizeStudentRecord(req.body || {});
  if (result.error) {
    return res.status(400).json({ error: result.error });
  }
  upsertStudents([result.student]);
  res.json({ ok: true, student: result.student });
});

// Import Google Form responses file (.xlsx / .xls / .csv)
app.post('/api/upload', requireAuth, upload.single('file'), (req, res) => {
  try {
    if (!req.file) {
      return res.status(400).json({ error: 'يرجى اختيار ملف ردود الفورم أولاً.' });
    }
    const { students, skippedRows, totalRows } = parseExcelBuffer(req.file.buffer);
    if (!students.length) {
      return res.status(400).json({
        error: 'لم يتم العثور على أي طلبة صالحين في الملف.',
        skippedRows,
      });
    }
    upsertStudents(students);
    res.json({
      ok: true,
      importedCount: students.length,
      totalRows,
      skippedCount: skippedRows.length,
    });
  } catch (err) {
    res.status(400).json({ error: err.message || 'تعذر قراءة الملف.' });
  }
});

// Google Form Webhook (receives live submissions from Google Apps Script)
app.post('/api/webhook/google-form', (req, res) => {
  const settings = db.prepare('SELECT webhook_secret FROM settings WHERE id = 1').get();
  const expectedSecret = settings ? settings.webhook_secret : '';
  const providedSecret =
    req.headers['x-webhook-secret'] ||
    req.query.secret ||
    (req.body && req.body.secret) ||
    '';

  if (!expectedSecret || String(providedSecret) !== String(expectedSecret)) {
    return res.status(401).json({ error: 'مفتاح الربط (Webhook Secret) غير صحيح.' });
  }

  const payload = req.body || {};
  const rawRows = Array.isArray(payload.rows) ? payload.rows : [payload];
  const validStudents = [];
  const errors = [];

  for (const row of rawRows) {
    const result = normalizeStudentRecord(row);
    if (result.error) {
      errors.push(result.error);
    } else {
      validStudents.push(result.student);
    }
  }

  if (!validStudents.length) {
    return res.status(400).json({
      error: errors[0] || 'لم يتم استلام بيانات طالب صالحة من Google Form.',
    });
  }

  upsertStudents(validStudents);
  res.json({ ok: true, importedCount: validStudents.length });
});

// Sync directly from Google Form's linked Google Sheet URL
app.post('/api/sync/google-sheet', requireAuth, async (req, res) => {
  try {
    const settings = getPublicSettings();
    const targetUrl = (req.body && req.body.google_sheet_url) || settings.google_sheet_url;
    const exportUrl = extractGoogleSheetExportUrl(targetUrl);

    if (!exportUrl) {
      return res.status(400).json({
        error: 'يرجى إضافة رابط Google Sheet المرتبط بالفورم في الإعدادات أولاً.',
      });
    }

    const response = await fetch(exportUrl);
    if (!response.ok) {
      return res.status(400).json({
        error: 'تعذر قراءة الشيت من Google. تأكد أن الشيت متاح للعرض (Anyone with the link).',
      });
    }

    const arrayBuffer = await response.arrayBuffer();
    const { students, skippedRows, totalRows } = parseExcelBuffer(Buffer.from(arrayBuffer));

    if (!students.length) {
      return res.status(400).json({ error: 'لم يتم العثور على طلبة صالحين في ردود الفورم.' });
    }

    upsertStudents(students);
    res.json({
      ok: true,
      importedCount: students.length,
      totalRows,
      skippedCount: skippedRows.length,
    });
  } catch (err) {
    res.status(500).json({ error: err.message || 'حدث خطأ أثناء المزامنة مع Google Form.' });
  }
});

// Save grades & notes (no max_grade cap, only >= 0)
app.post('/api/grades/save', requireAuth, (req, res) => {
  const { updates } = req.body || {};
  if (!Array.isArray(updates) || !updates.length) {
    return res.status(400).json({ error: 'لا توجد تعديلات للحفظ.' });
  }

  const sanitized = [];
  for (const item of updates) {
    const studentId = String(item.student_id || '').trim();
    if (!studentId) continue;

    let gradeVal = null;
    if (item.grade !== null && item.grade !== undefined && String(item.grade).trim() !== '') {
      const num = Number(item.grade);
      if (!Number.isFinite(num) || num < 0) {
        return res.status(400).json({
          error: `الدرجة للطالب (${studentId}) يجب أن تكون صفراً أو أكثر.`,
        });
      }
      gradeVal = Math.round(num * 100) / 100;
    }

    const notesVal = typeof item.notes === 'string' ? item.notes.trim() : '';
    sanitized.push({ student_id: studentId, grade: gradeVal, notes: notesVal });
  }

  const now = new Date().toISOString();
  const updateStmt = db.prepare(`
    UPDATE students
    SET grade = ?, notes = ?, updated_at = ?
    WHERE student_id = ?
  `);

  db.exec('BEGIN');
  try {
    for (const u of sanitized) {
      updateStmt.run(u.grade, u.notes, now, u.student_id);
    }
    db.exec('COMMIT');
  } catch (err) {
    db.exec('ROLLBACK');
    return res.status(500).json({ error: 'تعذر حفظ الدرجات في قاعدة البيانات.' });
  }

  res.json({ ok: true, savedCount: sanitized.length });
});

// Update settings
app.put('/api/settings', requireAuth, (req, res) => {
  const { course_name, google_sheet_url, webhook_secret, current_password, new_password } =
    req.body || {};
  const currentSettings = db.prepare('SELECT * FROM settings WHERE id = 1').get();

  const cleanCourse =
    typeof course_name === 'string' && course_name.trim()
      ? course_name.trim()
      : currentSettings.course_name;

  const cleanSheetUrl =
    typeof google_sheet_url === 'string'
      ? google_sheet_url.trim()
      : currentSettings.google_sheet_url;

  const cleanSecret =
    typeof webhook_secret === 'string' && webhook_secret.trim()
      ? webhook_secret.trim()
      : currentSettings.webhook_secret;

  let nextHash = currentSettings.password_hash;
  let passwordChanged = false;

  if (new_password && String(new_password).trim()) {
    if (!current_password || !verifyPassword(String(current_password), currentSettings.password_hash)) {
      return res.status(400).json({ error: 'كلمة السر الحالية غير صحيحة.' });
    }
    if (String(new_password).trim().length < 4) {
      return res.status(400).json({ error: 'كلمة السر الجديدة يجب أن تكون 4 أحرف على الأقل.' });
    }
    nextHash = hashPassword(String(new_password).trim());
    passwordChanged = true;
  }

  db.prepare(
    'UPDATE settings SET course_name = ?, google_sheet_url = ?, webhook_secret = ?, password_hash = ? WHERE id = 1'
  ).run(cleanCourse, cleanSheetUrl, cleanSecret, nextHash);

  if (passwordChanged) {
    const token = signToken({
      auth: true,
      iat: Date.now(),
      exp: Date.now() + 7 * 24 * 60 * 60 * 1000,
    });
    res.setHeader(
      'Set-Cookie',
      `${COOKIE_NAME}=${encodeURIComponent(token)}; HttpOnly; Path=/; SameSite=Lax; Max-Age=${7 * 24 * 60 * 60}`
    );
  }

  res.json({
    ok: true,
    settings: getPublicSettings(),
  });
});

// Export filtered students to Excel
app.post('/api/export/excel', requireAuth, (req, res) => {
  const { student_ids } = req.body || {};
  const allStudents = db
    .prepare(
      `SELECT student_id, name, student_group, team_number, is_transfer, submitted_sheet, grade, notes
       FROM students
       ORDER BY
         CASE WHEN team_number = '' OR team_number IS NULL THEN 1 ELSE 0 END,
         CAST(team_number AS INTEGER),
         team_number,
         name COLLATE NOCASE`
    )
    .all();

  let exportList = allStudents;
  if (Array.isArray(student_ids)) {
    const idSet = new Set(student_ids.map(String));
    exportList = allStudents.filter((s) => idSet.has(String(s.student_id)));
  }

  const sheetData = exportList.map((s, idx) => ({
    '#': idx + 1,
    'جروب الطالب': s.student_group || '—',
    'الاسم': s.name,
    'رقم التيم': s.team_number || 'بدون تيم',
    'محول': s.is_transfer ? 'نعم' : 'لا',
    'سلم الشيت بدون مشروع': s.submitted_sheet ? 'نعم' : 'لا',
    'الدرجة': s.grade !== null && s.grade !== undefined ? s.grade : '',
    'الملاحظات': s.notes || '',
  }));

  const wb = XLSX.utils.book_new();
  wb.Workbook = { Views: [{ RTL: true }] };
  const ws = XLSX.utils.json_to_sheet(sheetData);
  ws['!cols'] = [
    { wch: 5 },
    { wch: 15 },
    { wch: 30 },
    { wch: 14 },
    { wch: 10 },
    { wch: 12 },
    { wch: 10 },
    { wch: 30 },
  ];
  XLSX.utils.book_append_sheet(wb, ws, 'تقييم المناقشات');

  const buf = XLSX.write(wb, { type: 'buffer', bookType: 'xlsx' });
  const dateStr = new Date().toISOString().slice(0, 10);
  res.setHeader(
    'Content-Type',
    'application/vnd.openxmlformats-officedocument.spreadsheetml.sheet'
  );
  res.setHeader(
    'Content-Disposition',
    `attachment; filename="grades-${dateStr}.xlsx"`
  );
  res.send(buf);
});

// Download ready-to-fill Excel template
app.get('/api/template/excel', requireAuth, (req, res) => {
  const rows = [
    {
      'جروب الطالب': '1',
      'الاسم رباعي': 'مثال: أحمد محمد علي حسن',
      'رقم التيم': '5',
      'هل أنت محول؟': 'لا',
      'هل سلمت الشيت بس ومعملتش مشروع؟': 'نعم',
    },
  ];
  const wb = XLSX.utils.book_new();
  wb.Workbook = { Views: [{ RTL: true }] };
  const ws = XLSX.utils.json_to_sheet(rows);
  ws['!cols'] = [{ wch: 14 }, { wch: 28 }, { wch: 12 }, { wch: 14 }, { wch: 16 }];
  XLSX.utils.book_append_sheet(wb, ws, 'الردود');
  const buf = XLSX.write(wb, { type: 'buffer', bookType: 'xlsx' });
  res.setHeader(
    'Content-Type',
    'application/vnd.openxmlformats-officedocument.spreadsheetml.sheet'
  );
  res.setHeader('Content-Disposition', 'attachment; filename="students-template.xlsx"');
  res.send(buf);
});

app.listen(PORT, () => {
  console.log(`Server running at http://localhost:${PORT}`);
});
