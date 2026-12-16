const express = require('express');
const path = require('path');
const crypto = require('crypto');
const multer = require('multer');
const XLSX = require('xlsx');
const { storage, hashPassword, verifyPassword } = require('./db');
const { parseExcelBuffer, normalizeStudentRecord } = require('./excelParser');

const app = express();
const PORT = process.env.PORT || 3000;
const COOKIE_NAME = 'se_eval_session';

async function getSigningKey() {
  if (process.env.SESSION_SECRET) return process.env.SESSION_SECRET;
  const row = await storage.getSettings();
  return crypto
    .createHash('sha256')
    .update('se-eval-secret:' + (row ? row.password_hash : 'fallback'))
    .digest('hex');
}

async function signToken(payloadObj) {
  const payload = Buffer.from(JSON.stringify(payloadObj)).toString('base64url');
  const key = await getSigningKey();
  const sig = crypto.createHmac('sha256', key).update(payload).digest('base64url');
  return `${payload}.${sig}`;
}

async function verifyToken(token) {
  if (!token || !token.includes('.')) return null;
  const [payload, sig] = token.split('.');
  const key = await getSigningKey();
  const expectedSig = crypto
    .createHmac('sha256', key)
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

async function requireAuth(req, res, next) {
  try {
    const cookies = parseCookies(req);
    const session = await verifyToken(cookies[COOKIE_NAME]);
    if (!session || !session.auth) {
      return res.status(401).json({ error: 'غير مصرح. يرجى تسجيل الدخول أولاً.' });
    }
    req.session = session;
    next();
  } catch (err) {
    res.status(500).json({ error: 'خطأ في التحقق من الجلسة.' });
  }
}

async function getPublicSettings() {
  const row = await storage.getSettings();
  return {
    course_name: row?.course_name || 'Software Engineering',
    webhook_secret: row?.webhook_secret || '',
    google_sheet_url: row?.google_sheet_url || '',
  };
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

const upload = multer({
  storage: multer.memoryStorage(),
  limits: { fileSize: 10 * 1024 * 1024 },
});

// Auth endpoints
app.get('/api/auth/me', async (req, res) => {
  try {
    const cookies = parseCookies(req);
    const session = await verifyToken(cookies[COOKIE_NAME]);
    const settings = await getPublicSettings();
    res.json({
      authenticated: Boolean(session && session.auth),
      settings: session && session.auth ? settings : { course_name: settings.course_name },
      storageMode: storage.mode,
    });
  } catch (err) {
    res.status(500).json({ error: 'تعذر تحميل إعدادات الخادم.' });
  }
});

app.post('/api/login', async (req, res) => {
  try {
    const { password } = req.body || {};
    if (!password) {
      return res.status(400).json({ error: 'يرجى إدخال كلمة السر.' });
    }
    const settings = await storage.getSettings();
    if (!settings || !verifyPassword(String(password), settings.password_hash)) {
      return res.status(401).json({ error: 'كلمة السر غير صحيحة.' });
    }

    const token = await signToken({
      auth: true,
      iat: Date.now(),
      exp: Date.now() + 7 * 24 * 60 * 60 * 1000,
    });

    res.setHeader(
      'Set-Cookie',
      `${COOKIE_NAME}=${encodeURIComponent(token)}; HttpOnly; Path=/; SameSite=Lax; Max-Age=${7 * 24 * 60 * 60}`
    );
    res.json({ ok: true });
  } catch (err) {
    res.status(500).json({ error: 'تعذر تسجيل الدخول.' });
  }
});

app.post('/api/logout', (req, res) => {
  res.setHeader(
    'Set-Cookie',
    `${COOKIE_NAME}=; HttpOnly; Path=/; SameSite=Lax; Max-Age=0`
  );
  res.json({ ok: true });
});

// Students list
app.get('/api/students', requireAuth, async (req, res) => {
  try {
    const [students, settings] = await Promise.all([
      storage.getStudents(),
      getPublicSettings(),
    ]);
    res.json({ students, settings });
  } catch (err) {
    res.status(500).json({ error: 'تعذر تحميل الطلبة.' });
  }
});

// Delete a single student
app.delete('/api/students/:student_id', requireAuth, async (req, res) => {
  try {
    const id = String(req.params.student_id || '').trim();
    const deleted = await storage.deleteStudent(id);
    if (!deleted) {
      return res.status(404).json({ error: 'الطالب غير موجود.' });
    }
    res.json({ ok: true });
  } catch (err) {
    res.status(500).json({ error: 'تعذر حذف الطالب.' });
  }
});

// Delete all students
app.delete('/api/students', requireAuth, async (req, res) => {
  try {
    await storage.deleteAllStudents();
    res.json({ ok: true });
  } catch (err) {
    res.status(500).json({ error: 'تعذر مسح البيانات.' });
  }
});

// Add or update a single student manually
app.post('/api/students/manual', requireAuth, async (req, res) => {
  try {
    const result = normalizeStudentRecord(req.body || {});
    if (result.error) {
      return res.status(400).json({ error: result.error });
    }
    await storage.upsertStudents([result.student]);
    res.json({ ok: true, student: result.student });
  } catch (err) {
    res.status(500).json({ error: 'تعذر حفظ الطالب.' });
  }
});

// Import Google Form responses file (.xlsx / .xls / .csv)
app.post('/api/upload', requireAuth, upload.single('file'), async (req, res) => {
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
    await storage.upsertStudents(students);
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

// Google Form Webhook
app.post('/api/webhook/google-form', async (req, res) => {
  try {
    const settings = await storage.getSettings();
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

    await storage.upsertStudents(validStudents);
    res.json({ ok: true, importedCount: validStudents.length });
  } catch (err) {
    res.status(500).json({ error: 'حدث خطأ أثناء حفظ بيانات الفورم.' });
  }
});

// Sync directly from Google Form's linked Google Sheet URL
app.post('/api/sync/google-sheet', requireAuth, async (req, res) => {
  try {
    const settings = await getPublicSettings();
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

    await storage.upsertStudents(students);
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

// Save grades & notes
app.post('/api/grades/save', requireAuth, async (req, res) => {
  try {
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

    await storage.saveGrades(sanitized);
    res.json({ ok: true, savedCount: sanitized.length });
  } catch (err) {
    res.status(500).json({ error: 'تعذر حفظ الدرجات في قاعدة البيانات.' });
  }
});

// Update settings
app.put('/api/settings', requireAuth, async (req, res) => {
  try {
    const { course_name, google_sheet_url, webhook_secret, current_password, new_password } =
      req.body || {};
    const currentSettings = await storage.getSettings();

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
      if (
        !current_password ||
        !verifyPassword(String(current_password), currentSettings.password_hash)
      ) {
        return res.status(400).json({ error: 'كلمة السر الحالية غير صحيحة.' });
      }
      if (String(new_password).trim().length < 4) {
        return res.status(400).json({ error: 'كلمة السر الجديدة يجب أن تكون 4 أحرف على الأقل.' });
      }
      nextHash = hashPassword(String(new_password).trim());
      passwordChanged = true;
    }

    await storage.updateSettings({
      course_name: cleanCourse,
      google_sheet_url: cleanSheetUrl,
      webhook_secret: cleanSecret,
      password_hash: nextHash,
    });

    if (passwordChanged) {
      const token = await signToken({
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
      settings: await getPublicSettings(),
    });
  } catch (err) {
    res.status(500).json({ error: 'تعذر حفظ الإعدادات.' });
  }
});

// Export filtered students to Excel
app.post('/api/export/excel', requireAuth, async (req, res) => {
  try {
    const { student_ids } = req.body || {};
    const allStudents = await storage.getStudents();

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
      { wch: 20 },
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
    res.setHeader('Content-Disposition', `attachment; filename="grades-${dateStr}.xlsx"`);
    res.send(buf);
  } catch (err) {
    res.status(500).json({ error: 'تعذر تصدير ملف Excel.' });
  }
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
  ws['!cols'] = [{ wch: 14 }, { wch: 28 }, { wch: 12 }, { wch: 14 }, { wch: 26 }];
  XLSX.utils.book_append_sheet(wb, ws, 'الردود');
  const buf = XLSX.write(wb, { type: 'buffer', bookType: 'xlsx' });
  res.setHeader(
    'Content-Type',
    'application/vnd.openxmlformats-officedocument.spreadsheetml.sheet'
  );
  res.setHeader('Content-Disposition', 'attachment; filename="students-template.xlsx"');
  res.send(buf);
});

if (require.main === module) {
  app.listen(PORT, () => {
    console.log(`Server running at http://localhost:${PORT} (storage: ${storage.mode})`);
  });
}

module.exports = app;
