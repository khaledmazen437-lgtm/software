const assert = require('assert');
const fs = require('fs');
const path = require('path');
const { spawn } = require('child_process');

const PORT = 3458;
const BASE = `http://127.0.0.1:${PORT}`;

async function waitForServer(retries = 20) {
  for (let i = 0; i < retries; i++) {
    try {
      const res = await fetch(`${BASE}/api/auth/me`);
      if (res.ok) return;
    } catch {}
    await new Promise((r) => setTimeout(r, 250));
  }
  throw new Error('Server did not start in time');
}

async function runTests() {
  const server = spawn('node', ['server.js'], {
    env: { ...process.env, PORT: String(PORT) },
    stdio: 'inherit',
  });

  try {
    await waitForServer();
    console.log('1. Server started.');

    // Static assets
    for (const asset of ['/', '/logo.png', '/app.js', '/styles.css']) {
      const r = await fetch(`${BASE}${asset}`);
      assert.strictEqual(r.status, 200, `Asset ${asset} must return 200`);
    }
    console.log('2. Static assets (HTML, CSS, JS, Logo) verified.');

    // Auth protection & login
    let res = await fetch(`${BASE}/api/students`);
    assert.strictEqual(res.status, 401);

    res = await fetch(`${BASE}/api/login`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ password: 'admin123' }),
    });
    assert.strictEqual(res.status, 200);
    const cookie = res.headers.get('set-cookie').split(';')[0];
    console.log('3. Auth protection & login verified.');

    // Template download
    res = await fetch(`${BASE}/api/template/excel`, { headers: { Cookie: cookie } });
    assert.strictEqual(res.status, 200);
    const tplBuf = await res.arrayBuffer();
    assert.ok(tplBuf.byteLength > 1000, 'Template Excel must be non-empty');
    console.log('4. Excel template download verified.');

    // Manual student add
    res = await fetch(`${BASE}/api/students/manual`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json', Cookie: cookie },
      body: JSON.stringify({
        student_group: '1',
        name: 'مازن خالد احمد السعيد',
        team_number: '100',
        is_transfer: false,
        submitted_sheet: true,
      }),
    });
    assert.strictEqual(res.status, 200);
    console.log('5. Manual student add verified.');

    // Excel responses upload
    const fileBuf = fs.readFileSync(path.join(__dirname, 'sample-responses.xlsx'));
    const form = new FormData();
    form.append(
      'file',
      new Blob([fileBuf], {
        type: 'application/vnd.openxmlformats-officedocument.spreadsheetml.sheet',
      }),
      'sample-responses.xlsx'
    );
    res = await fetch(`${BASE}/api/upload`, {
      method: 'POST',
      headers: { Cookie: cookie },
      body: form,
    });
    const uploadData = await res.json();
    assert.strictEqual(res.status, 200);
    assert.strictEqual(uploadData.importedCount, 5, 'Should deduplicate 6 rows into 5 students');
    console.log('6. Excel upload & deduplication verified.');

    // Webhook with new question phrasing
    res = await fetch(`${BASE}/api/auth/me`, { headers: { Cookie: cookie } });
    const me = await res.json();
    const secret = me.settings.webhook_secret;

    res = await fetch(`${BASE}/api/webhook/google-form`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json', 'x-webhook-secret': secret },
      body: JSON.stringify({
        'جروب الطالب': '4',
        'الاسم رباعي': 'كريم محمود حسن',
        'رقم التيم': '9',
        'هل أنت محول؟': 'لا',
        'هل سلمت الشيت بس ومعملتش مشروع؟': 'نعم',
      }),
    });
    assert.strictEqual(res.status, 200);
    console.log('7. Google Form webhook with new sheet-only wording verified.');

    // Verify students list
    res = await fetch(`${BASE}/api/students`, { headers: { Cookie: cookie } });
    let data = await res.json();
    assert.strictEqual(data.students.length, 7);
    const karim = data.students.find((s) => s.name === 'كريم محمود حسن');
    assert.strictEqual(karim.student_group, '4');
    assert.strictEqual(karim.submitted_sheet, 1);

    // Grade save & validation
    res = await fetch(`${BASE}/api/grades/save`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json', Cookie: cookie },
      body: JSON.stringify({ updates: [{ student_id: karim.student_id, grade: -5, notes: '' }] }),
    });
    assert.strictEqual(res.status, 400);

    res = await fetch(`${BASE}/api/grades/save`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json', Cookie: cookie },
      body: JSON.stringify({
        updates: [{ student_id: karim.student_id, grade: 25, notes: 'ممتاز' }],
      }),
    });
    assert.strictEqual(res.status, 200);
    console.log('8. Grade saving & negative-value rejection verified.');

    // Filtered Excel export
    res = await fetch(`${BASE}/api/export/excel`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json', Cookie: cookie },
      body: JSON.stringify({ student_ids: [karim.student_id] }),
    });
    assert.strictEqual(res.status, 200);
    const exportBuf = await res.arrayBuffer();
    assert.ok(exportBuf.byteLength > 1000);
    console.log('9. Filtered Excel export verified.');

    // Delete single student
    res = await fetch(`${BASE}/api/students/${encodeURIComponent(karim.student_id)}`, {
      method: 'DELETE',
      headers: { Cookie: cookie },
    });
    assert.strictEqual(res.status, 200);

    // Delete all students (leaves DB clean)
    res = await fetch(`${BASE}/api/students`, {
      method: 'DELETE',
      headers: { Cookie: cookie },
    });
    assert.strictEqual(res.status, 200);

    res = await fetch(`${BASE}/api/students`, { headers: { Cookie: cookie } });
    data = await res.json();
    assert.strictEqual(data.students.length, 0);
    console.log('10. Delete single & delete all verified (DB clean).');

    console.log('ALL 10 E2E TESTS PASSED!');
  } finally {
    server.kill();
  }
}

runTests().catch((err) => {
  console.error('TEST FAILED:', err);
  process.exit(1);
});
