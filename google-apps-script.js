/**
 * Google Apps Script لربط Google Form مباشرة بالخادم (Backend)
 * -----------------------------------------------------------
 * طريقة التفعيل:
 * 1. افتح Google Form -> اضغط على الثلاث نقاط (More) -> محرر النصوص البرمجية (Script editor).
 * 2. الصق هذا الكود وعدّل SERVER_URL و WEBHOOK_SECRET.
 * 3. من قائمة Triggers (المشغلات) أضف مشغل جديد:
 *    - Choose which function to run: onFormSubmit
 *    - Select event source: From form
 *    - Select event type: On form submit
 */

const SERVER_URL = 'https://YOUR-DOMAIN-OR-NGROK/api/webhook/google-form';
const WEBHOOK_SECRET = 'YOUR_WEBHOOK_SECRET_FROM_SETTINGS';

function onFormSubmit(e) {
  const itemResponses = e.response.getItemResponses();
  const payload = {};

  itemResponses.forEach(function (itemResponse) {
    const title = itemResponse.getItem().getTitle();
    const answer = itemResponse.getResponse();
    payload[title] = answer;
  });

  UrlFetchApp.fetch(SERVER_URL, {
    method: 'post',
    contentType: 'application/json',
    headers: {
      'x-webhook-secret': WEBHOOK_SECRET,
    },
    payload: JSON.stringify(payload),
    muteHttpExceptions: true,
  });
}

