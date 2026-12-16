(() => {
  const state = {
    authenticated: false,
    settings: {
      course_name: 'Software Engineering',
      webhook_secret: '',
      google_sheet_url: '',
    },
    students: [],
    filters: {
      team: '',
      query: '',
      mode: 'all', // 'all' | 'transfer' | 'sheet'
    },
    expandedIds: new Set(),
    dirtyMap: new Map(), // student_id -> { grade, notes }
    invalidIds: new Set(),
  };

  // DOM Elements
  const loginView = document.getElementById('login-view');
  const appView = document.getElementById('app-view');
  const loginForm = document.getElementById('login-form');
  const loginPassword = document.getElementById('login-password');
  const loginError = document.getElementById('login-error');
  const loginCourseName = document.getElementById('login-course-name');
  const headerCourseName = document.getElementById('header-course-name');

  const statTotal = document.getElementById('stat-total');
  const statEvaluated = document.getElementById('stat-evaluated');
  const statRemaining = document.getElementById('stat-remaining');

  const searchTeamInput = document.getElementById('search-team');
  const searchQueryInput = document.getElementById('search-query');
  const segButtons = document.querySelectorAll('.seg-btn');
  const clearFiltersBtn = document.getElementById('clear-filters-btn');

  const saveGradesBtn = document.getElementById('save-grades-btn');
  const unsavedBadge = document.getElementById('unsaved-badge');
  const displayedCount = document.getElementById('displayed-count');
  const studentsTbody = document.getElementById('students-tbody');

  const exportExcelBtn = document.getElementById('export-excel-btn');
  const exportPdfBtn = document.getElementById('export-pdf-btn');
  const exportPngBtn = document.getElementById('export-png-btn');
  const exportStage = document.getElementById('export-stage');

  const openAddStudentsBtn = document.getElementById('open-add-students-btn');
  const syncGoogleBtn = document.getElementById('sync-google-btn');
  const openSettingsBtn = document.getElementById('open-settings-btn');
  const logoutBtn = document.getElementById('logout-btn');

  const modalTabBtns = document.querySelectorAll('.modal-tab');
  const manualStudentForm = document.getElementById('manual-student-form');
  const manualStudentGroup = document.getElementById('manual-student-group');
  const manualTeamNumber = document.getElementById('manual-team-number');
  const manualStudentName = document.getElementById('manual-student-name');
  const manualIsTransfer = document.getElementById('manual-is-transfer');
  const manualSubmittedSheet = document.getElementById('manual-submitted-sheet');
  const manualError = document.getElementById('manual-error');

  const importResponsesForm = document.getElementById('import-responses-form');
  const responsesFileInput = document.getElementById('responses-file-input');
  const responsesFileName = document.getElementById('responses-file-name');
  const importError = document.getElementById('import-error');

  const settingsForm = document.getElementById('settings-form');
  const settingCourseName = document.getElementById('setting-course-name');
  const settingSheetUrl = document.getElementById('setting-sheet-url');
  const settingWebhookSecret = document.getElementById('setting-webhook-secret');
  const webhookUrlDisplay = document.getElementById('webhook-url-display');
  const settingCurrentPass = document.getElementById('setting-current-pass');
  const settingNewPass = document.getElementById('setting-new-pass');
  const settingsError = document.getElementById('settings-error');
  const clearAllStudentsBtn = document.getElementById('clear-all-students-btn');

  const toastEl = document.getElementById('toast');
  let toastTimer = null;

  function showToast(message, type = 'success') {
    toastEl.textContent = message;
    toastEl.className = `toast toast-${type}`;
    clearTimeout(toastTimer);
    toastTimer = setTimeout(() => {
      toastEl.classList.add('hidden');
    }, 3200);
  }

  function escapeHtml(str) {
    return String(str ?? '')
      .replace(/&/g, '&amp;')
      .replace(/</g, '&lt;')
      .replace(/>/g, '&gt;')
      .replace(/"/g, '&quot;')
      .replace(/'/g, '&#39;');
  }

  function normalizeArabicDigits(str) {
    const arabicDigits = '٠١٢٣٤٥٦٧٨٩';
    return String(str).replace(/[٠-٩]/g, (d) => String(arabicDigits.indexOf(d)));
  }

  async function parseJsonSafe(res) {
    const text = await res.text();
    try {
      return JSON.parse(text);
    } catch {
      if (text.trim().startsWith('<')) {
        throw new Error(
          'الخادم (Backend) غير مشغّل على هذا الرابط. شغّل السيرفر بالأمر npm start وافتح http://localhost:3000'
        );
      }
      throw new Error('استجابة غير متوقعة من الخادم.');
    }
  }

  async function api(url, options = {}) {
    const res = await fetch(url, {
      credentials: 'same-origin',
      ...options,
    });
    if (res.status === 401 && url !== '/api/login') {
      state.authenticated = false;
      state.dirtyMap.clear();
      renderAuthView();
      throw new Error('انتهت الجلسة، يرجى تسجيل الدخول مجدداً.');
    }
    return res;
  }

  function updateCourseTitles() {
    const label = `مادة ${state.settings.course_name}`;
    loginCourseName.textContent = label;
    headerCourseName.textContent = label;
  }

  function renderAuthView() {
    updateCourseTitles();
    if (state.authenticated) {
      loginView.classList.add('hidden');
      appView.classList.remove('hidden');
    } else {
      appView.classList.add('hidden');
      loginView.classList.remove('hidden');
      loginPassword.value = '';
      loginError.classList.add('hidden');
    }
  }

  async function checkAuthAndLoad() {
    try {
      const res = await api('/api/auth/me');
      const data = await parseJsonSafe(res);
      state.authenticated = Boolean(data.authenticated);
      if (data.settings) state.settings = { ...state.settings, ...data.settings };
      renderAuthView();
      if (state.authenticated) {
        await loadStudents();
      }
    } catch (err) {
      console.error(err);
      renderAuthView();
      showToast(err.message || 'تعذر الاتصال بالخادم', 'error');
    }
  }

  async function loadStudents() {
    const res = await api('/api/students');
    const data = await parseJsonSafe(res);
    if (!res.ok) {
      showToast(data.error || 'تعذر تحميل الطلبة', 'error');
      return;
    }
    state.students = data.students || [];
    if (data.settings) state.settings = { ...state.settings, ...data.settings };
    state.dirtyMap.clear();
    state.invalidIds.clear();
    updateCourseTitles();
    updateSaveButton();
    updateSummary();
    renderTable();
  }

  function getEffectiveStudent(student) {
    const dirty = state.dirtyMap.get(student.student_id);
    if (!dirty) return student;
    return {
      ...student,
      grade: dirty.grade,
      notes: dirty.notes,
    };
  }

  function getFilteredStudents() {
    const teamFilter = normalizeArabicDigits(state.filters.team).trim().toLowerCase();
    const queryFilter = normalizeArabicDigits(state.filters.query).trim().toLowerCase();
    const mode = state.filters.mode;

    return state.students.filter((s) => {
      if (mode === 'transfer' && !s.is_transfer) return false;
      if (mode === 'sheet' && !s.submitted_sheet) return false;

      if (teamFilter) {
        const cleanFilter = teamFilter.replace(/^(تيم|جروب|team|group)\s*/i, '').trim();
        const t = String(s.team_number || '')
          .toLowerCase()
          .replace(/^(تيم|جروب|team|group)\s*/i, '')
          .trim();
        if (!t || t !== cleanFilter) return false;
      }

      if (queryFilter) {
        const nameMatch = String(s.name || '').toLowerCase().includes(queryFilter);
        const groupMatch = String(s.student_group || '').toLowerCase().includes(queryFilter);
        const idMatch = String(s.student_id || '').toLowerCase().includes(queryFilter);
        if (!nameMatch && !groupMatch && !idMatch) return false;
      }

      return true;
    });
  }

  function updateSummary() {
    const total = state.students.length;
    let evaluated = 0;
    for (const s of state.students) {
      const eff = getEffectiveStudent(s);
      if (eff.grade !== null && eff.grade !== undefined && String(eff.grade).trim() !== '') {
        evaluated++;
      }
    }
    statTotal.textContent = total;
    statEvaluated.textContent = evaluated;
    statRemaining.textContent = Math.max(0, total - evaluated);
  }

  function updateSaveButton() {
    const count = state.dirtyMap.size;
    saveGradesBtn.disabled = count === 0 || state.invalidIds.size > 0;
    if (count > 0) {
      unsavedBadge.textContent = count;
      unsavedBadge.classList.remove('hidden');
    } else {
      unsavedBadge.classList.add('hidden');
    }
  }

  function markDirty(studentId, field, value) {
    const original = state.students.find((s) => s.student_id === studentId);
    if (!original) return;

    const prev = state.dirtyMap.get(studentId) || {
      grade: original.grade,
      notes: original.notes || '',
    };

    const next = { ...prev, [field]: value };

    // Validate grade >= 0
    if (next.grade !== null && next.grade !== undefined && String(next.grade).trim() !== '') {
      const num = Number(next.grade);
      if (!Number.isFinite(num) || num < 0) {
        state.invalidIds.add(studentId);
      } else {
        state.invalidIds.delete(studentId);
      }
    } else {
      state.invalidIds.delete(studentId);
    }

    const origGradeStr =
      original.grade === null || original.grade === undefined ? '' : String(original.grade);
    const nextGradeStr =
      next.grade === null || next.grade === undefined ? '' : String(next.grade).trim();
    const origNotes = (original.notes || '').trim();
    const nextNotes = (next.notes || '').trim();

    if (origGradeStr === nextGradeStr && origNotes === nextNotes && !state.invalidIds.has(studentId)) {
      state.dirtyMap.delete(studentId);
    } else {
      state.dirtyMap.set(studentId, next);
    }

    const rowEl = document.querySelector(`tr[data-student-id="${CSS.escape(studentId)}"]`);
    if (rowEl) {
      rowEl.classList.toggle('is-dirty', state.dirtyMap.has(studentId));
      const inputEl = rowEl.querySelector('.grade-input');
      if (inputEl) {
        inputEl.classList.toggle('invalid', state.invalidIds.has(studentId));
      }
    }

    updateSummary();
    updateSaveButton();
  }

  function renderTable() {
    const filtered = getFilteredStudents();
    displayedCount.textContent = `عرض ${filtered.length} من ${state.students.length} طالب`;

    if (!state.students.length) {
      studentsTbody.innerHTML = `
        <tr>
          <td colspan="3" class="empty-state">
            لا توجد بيانات طلبة بعد. ستظهر الردود تلقائياً عند إرسالها من Google Form أو عبر زر <strong>"مزامنة Google Form"</strong>.
          </td>
        </tr>
      `;
      return;
    }

    if (!filtered.length) {
      studentsTbody.innerHTML = `
        <tr>
          <td colspan="3" class="empty-state">
            لا توجد نتائج مطابقة للبحث أو الفلتر الحالي.
          </td>
        </tr>
      `;
      return;
    }

    const htmlParts = [];

    for (const s of filtered) {
      const eff = getEffectiveStudent(s);
      const isDirty = state.dirtyMap.has(s.student_id);
      const isInvalid = state.invalidIds.has(s.student_id);
      const isExpanded = state.expandedIds.has(s.student_id);
      const hasNotes = Boolean((eff.notes || '').trim());
      const gradeVal =
        eff.grade !== null && eff.grade !== undefined ? String(eff.grade) : '';

      htmlParts.push(`
        <tr class="student-row ${isDirty ? 'is-dirty' : ''}" data-student-id="${escapeHtml(s.student_id)}">
          <td>
            <button type="button" class="student-name-btn" data-toggle-id="${escapeHtml(s.student_id)}">
              <span>${escapeHtml(s.name)}</span>
              ${hasNotes ? '<span class="note-indicator" title="يوجد ملاحظات"></span>' : ''}
            </button>
          </td>
          <td class="team-cell">
            ${
              s.team_number
                ? `<span class="team-badge">تيم ${escapeHtml(s.team_number)}</span>`
                : '<span class="team-empty">بدون تيم</span>'
            }
          </td>
          <td class="grade-cell">
            <input
              type="number"
              class="grade-input ${isInvalid ? 'invalid' : ''}"
              min="0"
              step="0.5"
              placeholder="الدرجة"
              value="${escapeHtml(gradeVal)}"
              data-grade-id="${escapeHtml(s.student_id)}"
              aria-label="درجة ${escapeHtml(s.name)}"
            />
          </td>
        </tr>
      `);

      if (isExpanded) {
        htmlParts.push(`
          <tr class="detail-row" data-detail-for="${escapeHtml(s.student_id)}">
            <td colspan="3">
              <div class="detail-box">
                <div class="detail-meta">
                  <span class="meta-pill">جروب الطالب: <strong>${escapeHtml(s.student_group || '—')}</strong></span>
                  ${s.is_transfer ? '<span class="meta-pill badge-transfer">طالب محول</span>' : ''}
                  ${
                    s.submitted_sheet
                      ? '<span class="meta-pill badge-sheet">سلم الشيت فقط (بدون مشروع)</span>'
                      : ''
                  }
                  <button type="button" class="btn btn-danger btn-sm" data-delete-id="${escapeHtml(s.student_id)}">حذف الطالب</button>
                </div>
                <div>
                  <label class="field-label">ملاحظات التقييم</label>
                  <textarea
                    class="notes-input"
                    placeholder="اكتب أي ملاحظات عن الطالب هنا..."
                    data-notes-id="${escapeHtml(s.student_id)}"
                  >${escapeHtml(eff.notes || '')}</textarea>
                </div>
              </div>
            </td>
          </tr>
        `);
      }
    }

    studentsTbody.innerHTML = htmlParts.join('');
  }

  // Table Event Delegation
  studentsTbody.addEventListener('click', async (e) => {
    const deleteBtn = e.target.closest('[data-delete-id]');
    if (deleteBtn) {
      const id = deleteBtn.getAttribute('data-delete-id');
      const target = state.students.find((s) => s.student_id === id);
      const ok = window.confirm(`هل أنت متأكد من حذف الطالب "${target ? target.name : ''}"؟`);
      if (!ok) return;
      try {
        const res = await api(`/api/students/${encodeURIComponent(id)}`, { method: 'DELETE' });
        const data = await parseJsonSafe(res);
        if (!res.ok) {
          showToast(data.error || 'تعذر حذف الطالب', 'error');
          return;
        }
        state.expandedIds.delete(id);
        state.dirtyMap.delete(id);
        state.invalidIds.delete(id);
        await loadStudents();
        showToast('تم حذف الطالب', 'success');
      } catch (err) {
        showToast(err.message || 'خطأ في الاتصال بالخادم', 'error');
      }
      return;
    }

    const btn = e.target.closest('[data-toggle-id]');
    if (!btn) return;
    const id = btn.getAttribute('data-toggle-id');
    if (state.expandedIds.has(id)) {
      state.expandedIds.delete(id);
    } else {
      state.expandedIds.add(id);
    }
    renderTable();
  });

  studentsTbody.addEventListener('input', (e) => {
    const gradeInput = e.target.closest('[data-grade-id]');
    if (gradeInput) {
      const id = gradeInput.getAttribute('data-grade-id');
      const val = gradeInput.value.trim();
      markDirty(id, 'grade', val === '' ? null : val);
      return;
    }

    const notesInput = e.target.closest('[data-notes-id]');
    if (notesInput) {
      const id = notesInput.getAttribute('data-notes-id');
      markDirty(id, 'notes', notesInput.value);
    }
  });

  // Search & Filters
  searchTeamInput.addEventListener('input', (e) => {
    state.filters.team = e.target.value;
    renderTable();
  });

  searchQueryInput.addEventListener('input', (e) => {
    state.filters.query = e.target.value;
    renderTable();
  });

  segButtons.forEach((btn) => {
    btn.addEventListener('click', () => {
      segButtons.forEach((b) => b.classList.remove('active'));
      btn.classList.add('active');
      state.filters.mode = btn.getAttribute('data-filter');
      renderTable();
    });
  });

  clearFiltersBtn.addEventListener('click', () => {
    state.filters = { team: '', query: '', mode: 'all' };
    searchTeamInput.value = '';
    searchQueryInput.value = '';
    segButtons.forEach((b) => b.classList.toggle('active', b.getAttribute('data-filter') === 'all'));
    renderTable();
  });

  // Save Grades
  saveGradesBtn.addEventListener('click', async () => {
    if (state.invalidIds.size > 0) {
      showToast('تأكد من أن جميع الدرجات صفراً أو أكثر', 'error');
      return;
    }
    if (state.dirtyMap.size === 0) return;

    const updates = [];
    for (const [student_id, vals] of state.dirtyMap.entries()) {
      updates.push({
        student_id,
        grade: vals.grade,
        notes: vals.notes,
      });
    }

    saveGradesBtn.disabled = true;
    try {
      const res = await api('/api/grades/save', {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({ updates }),
      });
      const data = await parseJsonSafe(res);
      if (!res.ok) {
        showToast(data.error || 'تعذر حفظ الدرجات', 'error');
        updateSaveButton();
        return;
      }

      for (const u of updates) {
        const target = state.students.find((s) => s.student_id === u.student_id);
        if (target) {
          target.grade =
            u.grade === null || u.grade === undefined || String(u.grade).trim() === ''
              ? null
              : Number(u.grade);
          target.notes = u.notes || '';
        }
      }
      state.dirtyMap.clear();
      state.invalidIds.clear();
      updateSummary();
      updateSaveButton();
      renderTable();
      showToast('تم الحفظ', 'success');
    } catch (err) {
      showToast(err.message || 'خطأ في الاتصال بالخادم', 'error');
      updateSaveButton();
    }
  });

  // Warn before leaving if unsaved changes exist
  window.addEventListener('beforeunload', (e) => {
    if (state.dirtyMap.size > 0) {
      e.preventDefault();
      e.returnValue = '';
    }
  });

  // Login & Logout
  loginForm.addEventListener('submit', async (e) => {
    e.preventDefault();
    loginError.classList.add('hidden');
    try {
      const res = await api('/api/login', {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({ password: loginPassword.value }),
      });
      const data = await parseJsonSafe(res);
      if (!res.ok) {
        loginError.textContent = data.error || 'فشل تسجيل الدخول';
        loginError.classList.remove('hidden');
        return;
      }
      state.authenticated = true;
      renderAuthView();
      await loadStudents();
    } catch (err) {
      loginError.textContent = err.message || 'تعذر الاتصال بالخادم';
      loginError.classList.remove('hidden');
    }
  });

  logoutBtn.addEventListener('click', async () => {
    if (state.dirtyMap.size > 0) {
      const ok = window.confirm('لديك درجات غير محفوظة. هل تريد الخروج بدون حفظ؟');
      if (!ok) return;
    }
    await api('/api/logout', { method: 'POST' });
    state.authenticated = false;
    state.dirtyMap.clear();
    renderAuthView();
  });

  // Sync from Google Form's linked Google Sheet
  syncGoogleBtn.addEventListener('click', async () => {
    if (!state.settings.google_sheet_url) {
      openSettingsModal();
      showToast('أضف رابط Google Sheet المرتبط بالفورم أو استخدم Webhook الربط التلقائي', 'error');
      return;
    }
    if (state.dirtyMap.size > 0) {
      const ok = window.confirm('لديك درجات غير محفوظة. يُفضل حفظها أولاً. هل تريد المتابعة؟');
      if (!ok) return;
    }

    syncGoogleBtn.disabled = true;
    try {
      const res = await api('/api/sync/google-sheet', { method: 'POST' });
      const data = await parseJsonSafe(res);
      if (!res.ok) {
        showToast(data.error || 'تعذر المزامنة مع Google Form', 'error');
        return;
      }
      await loadStudents();
      showToast(`تمت مزامنة ${data.importedCount} طالب من Google Form`, 'success');
    } catch (err) {
      showToast(err.message || 'خطأ في الاتصال بالخادم', 'error');
    } finally {
      syncGoogleBtn.disabled = false;
    }
  });

  // Modals
  function openModal(id) {
    document.getElementById(id).classList.remove('hidden');
  }

  function closeModal(id) {
    document.getElementById(id).classList.add('hidden');
  }

  // Add Students Modal & Tabs
  openAddStudentsBtn.addEventListener('click', () => {
    manualStudentForm.reset();
    importResponsesForm.reset();
    responsesFileName.textContent = 'اختر ملف ردود الفورم (.xlsx أو .csv)';
    manualError.classList.add('hidden');
    importError.classList.add('hidden');
    openModal('add-students-modal');
  });

  modalTabBtns.forEach((btn) => {
    btn.addEventListener('click', () => {
      const targetTab = btn.getAttribute('data-tab');
      modalTabBtns.forEach((b) => b.classList.remove('active'));
      btn.classList.add('active');
      manualStudentForm.classList.toggle('hidden', targetTab !== 'manual-tab');
      importResponsesForm.classList.toggle('hidden', targetTab !== 'import-tab');
    });
  });

  manualStudentForm.addEventListener('submit', async (e) => {
    e.preventDefault();
    manualError.classList.add('hidden');
    const submitBtn = document.getElementById('manual-submit-btn');
    submitBtn.disabled = true;
    try {
      const res = await api('/api/students/manual', {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({
          student_group: manualStudentGroup.value.trim(),
          name: manualStudentName.value.trim(),
          team_number: manualTeamNumber.value.trim(),
          is_transfer: manualIsTransfer.checked,
          submitted_sheet: manualSubmittedSheet.checked,
        }),
      });
      const data = await parseJsonSafe(res);
      if (!res.ok) {
        manualError.textContent = data.error || 'تعذر إضافة الطالب';
        manualError.classList.remove('hidden');
        return;
      }
      await loadStudents();
      manualStudentForm.reset();
      showToast('تم إضافة/تحديث الطالب بنجاح', 'success');
    } catch (err) {
      manualError.textContent = err.message || 'خطأ في الاتصال بالخادم';
      manualError.classList.remove('hidden');
    } finally {
      submitBtn.disabled = false;
    }
  });

  const dropzoneEl = document.querySelector('#import-responses-form .file-dropzone');
  if (dropzoneEl) {
    ['dragenter', 'dragover'].forEach((evt) => {
      dropzoneEl.addEventListener(evt, (e) => {
        e.preventDefault();
        e.stopPropagation();
        dropzoneEl.classList.add('is-dragover');
      });
    });

    ['dragleave', 'drop'].forEach((evt) => {
      dropzoneEl.addEventListener(evt, (e) => {
        e.preventDefault();
        e.stopPropagation();
        dropzoneEl.classList.remove('is-dragover');
      });
    });

    dropzoneEl.addEventListener('drop', (e) => {
      const files = e.dataTransfer && e.dataTransfer.files;
      if (files && files.length) {
        const dt = new DataTransfer();
        dt.items.add(files[0]);
        responsesFileInput.files = dt.files;
        responsesFileName.textContent = files[0].name;
      }
    });
  }

  responsesFileInput.addEventListener('change', () => {
    const f = responsesFileInput.files[0];
    responsesFileName.textContent = f ? f.name : 'اختر ملف ردود الفورم (.xlsx أو .csv)';
  });

  importResponsesForm.addEventListener('submit', async (e) => {
    e.preventDefault();
    importError.classList.add('hidden');
    const file = responsesFileInput.files[0];
    if (!file) return;

    const formData = new FormData();
    formData.append('file', file);
    const submitBtn = document.getElementById('import-submit-btn');
    submitBtn.disabled = true;

    try {
      const res = await api('/api/upload', {
        method: 'POST',
        body: formData,
      });
      const data = await parseJsonSafe(res);
      if (!res.ok) {
        importError.textContent = data.error || 'تعذر استيراد الملف';
        importError.classList.remove('hidden');
        return;
      }
      closeModal('add-students-modal');
      await loadStudents();
      showToast(`تم استيراد/تحديث ${data.importedCount} طالب بنجاح`, 'success');
    } catch (err) {
      importError.textContent = err.message || 'خطأ في الاتصال بالخادم';
      importError.classList.remove('hidden');
    } finally {
      submitBtn.disabled = false;
    }
  });

  document.querySelectorAll('[data-close-modal]').forEach((btn) => {
    btn.addEventListener('click', () => {
      closeModal(btn.getAttribute('data-close-modal'));
    });
  });

  function openSettingsModal() {
    settingCourseName.value = state.settings.course_name || '';
    settingSheetUrl.value = state.settings.google_sheet_url || '';
    settingWebhookSecret.value = state.settings.webhook_secret || '';
    webhookUrlDisplay.textContent = `${window.location.origin}/api/webhook/google-form`;
    settingCurrentPass.value = '';
    settingNewPass.value = '';
    settingsError.classList.add('hidden');
    openModal('settings-modal');
  }

  openSettingsBtn.addEventListener('click', openSettingsModal);

  settingsForm.addEventListener('submit', async (e) => {
    e.preventDefault();
    settingsError.classList.add('hidden');
    const payload = {
      course_name: settingCourseName.value.trim(),
      google_sheet_url: settingSheetUrl.value.trim(),
      webhook_secret: settingWebhookSecret.value.trim(),
      current_password: settingCurrentPass.value,
      new_password: settingNewPass.value,
    };

    try {
      const res = await api('/api/settings', {
        method: 'PUT',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify(payload),
      });
      const data = await parseJsonSafe(res);
      if (!res.ok) {
        settingsError.textContent = data.error || 'تعذر حفظ الإعدادات';
        settingsError.classList.remove('hidden');
        return;
      }
      state.settings = { ...state.settings, ...data.settings };
      updateCourseTitles();
      renderTable();
      closeModal('settings-modal');
      showToast('تم حفظ الإعدادات', 'success');
    } catch (err) {
      settingsError.textContent = err.message || 'خطأ في الاتصال';
      settingsError.classList.remove('hidden');
    }
  });

  clearAllStudentsBtn.addEventListener('click', async () => {
    const ok = window.confirm('هل أنت متأكد من مسح جميع الطلبة ودرجاتهم نهائياً؟ لا يمكن التراجع عن هذه الخطوة.');
    if (!ok) return;
    try {
      const res = await api('/api/students', { method: 'DELETE' });
      const data = await parseJsonSafe(res);
      if (!res.ok) {
        showToast(data.error || 'تعذر مسح البيانات', 'error');
        return;
      }
      state.expandedIds.clear();
      state.dirtyMap.clear();
      state.invalidIds.clear();
      closeModal('settings-modal');
      await loadStudents();
      showToast('تم مسح جميع البيانات', 'success');
    } catch (err) {
      showToast(err.message || 'خطأ في الاتصال بالخادم', 'error');
    }
  });

  // Export Helpers
  function getExportDescription() {
    const parts = [];
    if (state.filters.team.trim()) parts.push(`جروب: ${state.filters.team.trim()}`);
    if (state.filters.query.trim()) parts.push(`بحث: ${state.filters.query.trim()}`);
    if (state.filters.mode === 'transfer') parts.push('المحولين');
    if (state.filters.mode === 'sheet') parts.push('سلم الشيت فقط (بدون مشروع)');
    return parts.length ? parts.join(' | ') : 'جميع الطلبة';
  }

  function buildExportPageElement(rows, pageIndex, totalPages, startIndex) {
    const dateStr = new Date().toLocaleDateString('ar-EG', {
      year: 'numeric',
      month: 'long',
      day: 'numeric',
    });

    const pageEl = document.createElement('div');
    pageEl.className = 'export-page';

    const rowsHtml = rows
      .map((s, idx) => {
        const eff = getEffectiveStudent(s);
        const gradeText =
          eff.grade !== null && eff.grade !== undefined && String(eff.grade).trim() !== ''
            ? String(eff.grade)
            : '—';
        return `
          <tr>
            <td>${startIndex + idx + 1}</td>
            <td>${escapeHtml(s.student_group || '—')}</td>
            <td>${escapeHtml(s.name)}</td>
            <td>${escapeHtml(s.team_number || '—')}</td>
            <td>${s.is_transfer ? 'نعم' : 'لا'}</td>
            <td>${s.submitted_sheet ? 'نعم' : 'لا'}</td>
            <td><strong>${escapeHtml(gradeText)}</strong></td>
          </tr>
        `;
      })
      .join('');

    pageEl.innerHTML = `
      <div class="export-header">
        <div class="export-brand">
          <img src="/logo.png?v=2" class="export-logo" alt="شعار الكلية" />
          <div>
            <h2 class="export-title">كشف تقييم مناقشات مادة ${escapeHtml(state.settings.course_name)}</h2>
            <p class="export-subtitle">التصفية: ${escapeHtml(getExportDescription())}</p>
          </div>
        </div>
        <div class="export-meta">
          <div>التاريخ: ${escapeHtml(dateStr)}</div>
          <div>عدد الطلبة في القائمة: ${rows.length}</div>
        </div>
      </div>
      <table class="export-table">
        <thead>
          <tr>
            <th>#</th>
            <th>جروب الطالب</th>
            <th>الاسم</th>
            <th>التيم</th>
            <th>محول</th>
            <th>شيت بدون مشروع</th>
            <th>الدرجة</th>
          </tr>
        </thead>
        <tbody>
          ${rowsHtml}
        </tbody>
      </table>
      <div class="export-footer">
        <span>نظام تقييم مناقشات مادة ${escapeHtml(state.settings.course_name)}</span>
        <span>صفحة ${pageIndex + 1} من ${totalPages}</span>
      </div>
    `;

    return pageEl;
  }

  function chunkArray(arr, size) {
    const chunks = [];
    for (let i = 0; i < arr.length; i += size) {
      chunks.push(arr.slice(i, i + size));
    }
    return chunks;
  }

  // Export Excel
  exportExcelBtn.addEventListener('click', async () => {
    const filtered = getFilteredStudents();
    if (!filtered.length) {
      showToast('لا توجد بيانات لتصديرها', 'error');
      return;
    }

    if (state.dirtyMap.size > 0) {
      showToast('تنبيه: يتم تصدير الدرجات المحفوظة في قاعدة البيانات. احفظ تعديلاتك أولاً.', 'error');
      return;
    }

    try {
      const res = await api('/api/export/excel', {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({
          student_ids: filtered.map((s) => s.student_id),
        }),
      });
      if (!res.ok) {
        showToast('فشل تصدير ملف Excel', 'error');
        return;
      }
      const blob = await res.blob();
      const url = URL.createObjectURL(blob);
      const a = document.createElement('a');
      a.href = url;
      a.download = `grades-${new Date().toISOString().slice(0, 10)}.xlsx`;
      document.body.appendChild(a);
      a.click();
      a.remove();
      URL.revokeObjectURL(url);
    } catch (err) {
      showToast('حدث خطأ أثناء التصدير', 'error');
    }
  });

  // Export PDF (Multi-page RTL via html2canvas + jsPDF)
  exportPdfBtn.addEventListener('click', async () => {
    const filtered = getFilteredStudents();
    if (!filtered.length) {
      showToast('لا توجد بيانات لتصديرها', 'error');
      return;
    }
    if (!window.html2canvas || !window.jspdf) {
      showToast('جاري تحميل مكتبات التصدير، حاول بعد لحظة.', 'error');
      return;
    }

    exportPdfBtn.disabled = true;
    showToast('جاري تجهيز ملف PDF...', 'success');

    try {
      const pages = chunkArray(filtered, 22);
      const { jsPDF } = window.jspdf;
      const pdf = new jsPDF({ orientation: 'portrait', unit: 'mm', format: 'a4' });
      const pageWidth = pdf.internal.pageSize.getWidth();
      const pageHeight = pdf.internal.pageSize.getHeight();

      for (let i = 0; i < pages.length; i++) {
        exportStage.innerHTML = '';
        const pageEl = buildExportPageElement(pages[i], i, pages.length, i * 22);
        exportStage.appendChild(pageEl);

        const canvas = await window.html2canvas(pageEl, {
          scale: 2,
          useCORS: true,
          backgroundColor: '#ffffff',
        });

        const imgData = canvas.toDataURL('image/png');
        const imgHeight = (canvas.height * pageWidth) / canvas.width;
        const finalHeight = Math.min(imgHeight, pageHeight);

        if (i > 0) pdf.addPage();
        pdf.addImage(imgData, 'PNG', 0, 0, pageWidth, finalHeight);
      }

      pdf.save(`grades-${new Date().toISOString().slice(0, 10)}.pdf`);
    } catch (err) {
      console.error(err);
      showToast('تعذر إنشاء ملف PDF', 'error');
    } finally {
      exportStage.innerHTML = '';
      exportPdfBtn.disabled = false;
    }
  });

  // Export PNG
  exportPngBtn.addEventListener('click', async () => {
    const filtered = getFilteredStudents();
    if (!filtered.length) {
      showToast('لا توجد بيانات لتصديرها', 'error');
      return;
    }
    if (!window.html2canvas) {
      showToast('جاري تحميل مكتبة الصور، حاول بعد لحظة.', 'error');
      return;
    }

    exportPngBtn.disabled = true;
    showToast('جاري تجهيز الصورة...', 'success');

    try {
      const pages = chunkArray(filtered, 35);
      const dateStr = new Date().toISOString().slice(0, 10);

      for (let i = 0; i < pages.length; i++) {
        exportStage.innerHTML = '';
        const pageEl = buildExportPageElement(pages[i], i, pages.length, i * 35);
        exportStage.appendChild(pageEl);

        const canvas = await window.html2canvas(pageEl, {
          scale: 2,
          useCORS: true,
          backgroundColor: '#ffffff',
        });

        const url = canvas.toDataURL('image/png');
        const a = document.createElement('a');
        a.href = url;
        a.download =
          pages.length === 1
            ? `grades-${dateStr}.png`
            : `grades-${dateStr}-page-${i + 1}.png`;
        document.body.appendChild(a);
        a.click();
        a.remove();
      }
    } catch (err) {
      console.error(err);
      showToast('تعذر إنشاء الصورة', 'error');
    } finally {
      exportStage.innerHTML = '';
      exportPngBtn.disabled = false;
    }
  });

  // Init
  checkAuthAndLoad();
})();
