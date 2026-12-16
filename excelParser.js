const XLSX = require('xlsx');
const crypto = require('crypto');

function normalizeArabicDigits(str) {
  const arabicDigits = '٠١٢٣٤٥٦٧٨٩';
  return String(str).replace(/[٠-٩]/g, (d) => String(arabicDigits.indexOf(d)));
}

function normalizeHeader(header) {
  return String(header || '')
    .trim()
    .toLowerCase()
    .replace(/[أإآ]/g, 'ا')
    .replace(/ة/g, 'ه')
    .replace(/ى/g, 'ي')
    .replace(/[؟?!:.,\-_]+/g, ' ')
    .replace(/\s+/g, ' ')
    .trim();
}

function parseYesNo(value) {
  if (typeof value === 'boolean') return value ? 1 : 0;
  if (typeof value === 'number') return value === 1 ? 1 : 0;
  const normalized = normalizeHeader(value);
  if (!normalized) return 0;
  const truthy = ['نعم', 'yes', 'y', 'true', '1', 'تم', 'سلمت', 'محول'];
  return truthy.includes(normalized) ? 1 : 0;
}

const HEADER_MATCHERS = {
  student_id: [
    'كود الطالب',
    'الكود',
    'student id',
    'student_id',
    'id',
    'code',
    'رقم الطالب',
  ],
  student_group: [
    'جروب الطالب',
    'رقم الجروب',
    'الجروب',
    'student group',
    'student_group',
    'group',
    'القسم',
    'section',
  ],
  name: [
    'اسماء اعضاء التيم',
    'اعضاء التيم',
    'اسماء التيم',
    'اسماء الطلاب',
    'team members',
    'members',
    'الاسم رباعي',
    'الاسم ثلاثي',
    'الاسم بالكامل',
    'الاسم',
    'اسم الطالب',
    'name',
    'full name',
    'student name',
  ],
  team_number: [
    'رقم التيم',
    'التيم',
    'team number',
    'team_number',
    'team',
  ],
  is_transfer: [
    'هل انت محول',
    'محول',
    'طالب محول',
    'is transfer',
    'transfer',
  ],
  submitted_sheet: [
    'هل سلمت الشيت بس ومعملتش مشروع',
    'سلمت الشيت بس ومعملتش مشروع',
    'سلم الشيت فقط',
    'شيت فقط',
    'بدون مشروع',
    'هل سلمت الشيت',
    'تسليم الشيت',
    'هل تم تسليم الشيت',
    'الشيت',
    'submitted sheet',
    'sheet',
  ],
  timestamp: ['الطابع الزمني', 'timestamp', 'time', 'date', 'التاريخ'],
};

function mapColumns(headers) {
  const mapping = {};
  for (const rawHeader of headers) {
    const norm = normalizeHeader(rawHeader);
    for (const [field, candidates] of Object.entries(HEADER_MATCHERS)) {
      if (mapping[field]) continue;
      if (candidates.some((c) => norm === normalizeHeader(c) || norm.includes(normalizeHeader(c)))) {
        mapping[field] = rawHeader;
        break;
      }
    }
  }
  return mapping;
}

function generateIdFromName(name) {
  return 's_' + crypto.createHash('md5').update(normalizeHeader(name)).digest('hex').slice(0, 12);
}

function findNameColumns(headers) {
  const nameCols = [];
  for (const rawHeader of headers) {
    const norm = normalizeHeader(rawHeader);
    if (
      HEADER_MATCHERS.name.some(
        (c) => norm === normalizeHeader(c) || norm.includes(normalizeHeader(c))
      )
    ) {
      nameCols.push(rawHeader);
    }
  }
  return nameCols;
}

function extractNamesFromRow(row, nameCols) {
  const names = [];
  for (const col of nameCols) {
    const raw = String(row[col] ?? '').trim();
    if (!raw) continue;
    const parts = raw
      .split(/[\r\n،,;]+/)
      .map((p) => p.replace(/^[\d\-•*.\s]+(?=\p{L})/u, '').trim())
      .filter(Boolean);
    names.push(...parts);
  }
  return names;
}

function parseExcelBuffer(buffer) {
  const workbook = XLSX.read(buffer, { type: 'buffer' });
  const firstSheetName = workbook.SheetNames[0];
  if (!firstSheetName) {
    throw new Error('ملف الإكسل فارغ ولا يحتوي على أي صفحات.');
  }

  const sheet = workbook.Sheets[firstSheetName];
  const rows = XLSX.utils.sheet_to_json(sheet, { defval: '' });

  if (!rows.length) {
    throw new Error('ملف الإكسل لا يحتوي على أي صفوف بيانات.');
  }

  const headers = Object.keys(rows[0]);
  const colMap = mapColumns(headers);
  const nameCols = findNameColumns(headers);

  if (!nameCols.length) {
    throw new Error('تعذر العثور على عمود الاسم (الاسم رباعي / أسماء أعضاء التيم). تأكد من عناوين الأعمدة.');
  }

  const studentMap = new Map();
  const skippedRows = [];

  rows.forEach((row, index) => {
    const names = extractNamesFromRow(row, nameCols);
    if (!names.length) {
      skippedRows.push({ row: index + 2, reason: 'الاسم مطلوب' });
      return;
    }

    const rawGroup = colMap.student_group ? String(row[colMap.student_group] ?? '').trim() : '';
    const student_group = normalizeArabicDigits(rawGroup);

    const rawTeam = colMap.team_number ? String(row[colMap.team_number] ?? '').trim() : '';
    const team_number =
      rawTeam === '-' || rawTeam === 'لا يوجد' ? '' : normalizeArabicDigits(rawTeam);
    const is_transfer = colMap.is_transfer ? parseYesNo(row[colMap.is_transfer]) : 0;
    const submitted_sheet = colMap.submitted_sheet ? parseYesNo(row[colMap.submitted_sheet]) : 0;

    names.forEach((name) => {
      let cleanId = '';
      if (names.length === 1 && colMap.student_id) {
        const rawId = normalizeArabicDigits(row[colMap.student_id] ?? '').trim().replace(/\s+/g, '');
        if (rawId && /^\d+$/.test(rawId)) {
          cleanId = rawId;
        }
      }
      if (!cleanId) {
        cleanId = generateIdFromName(name);
      }

      // Later rows naturally overwrite earlier rows (last response wins)
      studentMap.set(cleanId, {
        student_id: cleanId,
        name,
        student_group,
        team_number,
        is_transfer,
        submitted_sheet,
      });
    });
  });

  return {
    students: Array.from(studentMap.values()),
    skippedRows,
    totalRows: rows.length,
  };
}

function normalizeStudentRecord(rawObj) {
  const keys = Object.keys(rawObj || {});
  const colMap = mapColumns(keys);

  const nameKey = colMap.name || (rawObj.name !== undefined ? 'name' : null);
  if (!nameKey) {
    return { error: 'الاسم مطلوب.' };
  }

  const name = String(rawObj[nameKey] ?? '').trim();
  if (!name) {
    return { error: 'الاسم مطلوب.' };
  }

  const idKey = colMap.student_id || (rawObj.student_id !== undefined ? 'student_id' : null);
  let cleanId = '';
  if (idKey) {
    const rawId = normalizeArabicDigits(rawObj[idKey] ?? '').trim().replace(/\s+/g, '');
    if (rawId && /^\d+$/.test(rawId)) {
      cleanId = rawId;
    }
  }
  if (!cleanId) {
    cleanId = generateIdFromName(name);
  }

  const groupKey = colMap.student_group || (rawObj.student_group !== undefined ? 'student_group' : null);
  const student_group = groupKey ? normalizeArabicDigits(String(rawObj[groupKey] ?? '').trim()) : '';

  const teamKey = colMap.team_number || (rawObj.team_number !== undefined ? 'team_number' : null);
  const transferKey = colMap.is_transfer || (rawObj.is_transfer !== undefined ? 'is_transfer' : null);
  const sheetKey = colMap.submitted_sheet || (rawObj.submitted_sheet !== undefined ? 'submitted_sheet' : null);

  const rawTeam = teamKey ? String(rawObj[teamKey] ?? '').trim() : '';
  const team_number =
    rawTeam === '-' || rawTeam === 'لا يوجد' ? '' : normalizeArabicDigits(rawTeam);
  const is_transfer = transferKey ? parseYesNo(rawObj[transferKey]) : 0;
  const submitted_sheet = sheetKey ? parseYesNo(rawObj[sheetKey]) : 0;

  return {
    student: {
      student_id: cleanId,
      name,
      student_group,
      team_number,
      is_transfer,
      submitted_sheet,
    },
  };
}

module.exports = {
  parseExcelBuffer,
  normalizeStudentRecord,
};
