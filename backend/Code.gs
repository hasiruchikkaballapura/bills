/**
 * Bills Submission — BACKEND (STANDALONE Apps Script, department account) — multi-bill version
 * v3: 'Accounts Submission Date' (R) filled automatically when 'Submitted to Accounts' (Q) is ticked; Bill Photo is S.
 * Create at script.google.com > New project (NOT Extensions > Apps Script on the Sheet).
 * The form page itself is hosted on GitHub Pages:
 *   https://hasiruchikkaballapura.github.io/bills/
 * This script only receives data, writes to the sheet, saves photos and replies with JSON.
 *
 * The 4-digit access code is NOT in this file. Set it in:
 *   Project Settings (gear icon) > Script Properties > ACCESS_CODE
 *
 * Updating: this file lives in GitHub (repository hasiruchikkaballapura/bills, folder backend/).
 * A change merged on GitHub is sent here and launched as a New version automatically.
 * Do NOT edit this code in the Apps Script editor: the next update from GitHub would overwrite it.
 * NEVER use "New deployment" — it creates a new /exec URL and the form stops working.
 */

// ===== CONFIG =====
// The sheet and photo folder IDs are NOT written here (this code is public on GitHub).
// They live in Project Settings > Script Properties as SHEET_ID and PHOTO_FOLDER_ID.
const SCRIPT_PROPS = PropertiesService.getScriptProperties();
const SHEET_ID = SCRIPT_PROPS.getProperty('SHEET_ID') || '';
const PHOTO_FOLDER_ID = SCRIPT_PROPS.getProperty('PHOTO_FOLDER_ID') || '';
const SHEET_NAME = 'Bills_Submission';
const HOSTED_URL = 'https://hasiruchikkaballapura.github.io/bills/';
// ==================================

const HEADERS = [
  'Bill ID',               // A
  'Submission Date',       // B
  'Email',                 // C
  'Bill Type',             // D
  'Project Name',          // E
  'Vendor Name',           // F
  'Bill Number',           // G
  'Bill Date',             // H
  'Bill Amount',           // I
  'Payment Mode',          // J
  'Advance Sent By',       // K  (renamed from 'Advance Paid By')
  'Cash Paid By',          // L
  'Submitted By',          // M
  'Expense Description',   // N
  'Other Remarks',         // O
  'Reimbursement Date',    // P  (backend only)
  'Submitted to Accounts', // Q  (backend only, checkbox)
  'Accounts Submission Date', // R (backend only, filled when Q is ticked)
  'Bill Photo'             // S  (optional upload, Drive link)
];

const BILL_TYPES = ['Vendor', 'Cash', 'Indent'];
const PROJECTS = [
  'Watershed Development Project',
  'Roadside Plantation',
  'Community Plantation',
  'Regenerative Agriculture',
  'Hasiru Shaale',
  'Other'
];
const PAYMENT_MODES = ['Advance', 'Personal'];
const EMAIL_RE = /^[^\s@]+@[^\s@]+\.[^\s@]{2,}$/;

const MAX_SHORT = 200;            // names, numbers
const MAX_LONG = 2000;            // description, remarks
const MAX_PHOTO_CHARS = 8000000;  // ~6 MB of base64; compressed photos are far smaller
const MAX_BILLS = 10;             // bills per group
const MIN_DESC = 20;              // minimum characters in Expense Description
const MAX_TOTAL_PHOTO_CHARS = 9000000; // keeps one group well under Google's request limit
const MAX_RECEIPTS = 60;          // bills checked per 'My bills today' request
const UNLOCK_MAX_FAILS = 10;      // wrong codes allowed...
const UNLOCK_PAUSE_SECONDS = 900; // ...before unlocking pauses for 15 minutes

/* ================= ENTRY POINTS ================= */

function doGet(e) {
  // JSON only: this backend never shows pages. The form lives on GitHub Pages.
  return respond_(() => {
    const action = (e && e.parameter && e.parameter.action || '').trim();
    if (action === 'ping') return { time: new Date().toISOString() };
    return { message: 'Bills backend. Use the form at ' + HOSTED_URL };
  });
}

function doPost(e) {
  return respond_(() => {
    let body;
    try { body = JSON.parse(e.postData.contents); }
    catch (err) { throw new Error('Invalid request.'); }
    switch (body && body.action) {
      case 'unlock': return unlock_(body.code);
      case 'submit': return submit_(body.token, body.submissionId, body.data);
      case 'mybills': return myBills_(body.token, body.receipts);
      default: throw new Error('Unknown action.');
    }
  });
}

function respond_(fn) {
  let out;
  try {
    out = { ok: true, data: fn() };
  } catch (err) {
    out = { ok: false, error: String(err && err.message || err) };
    if (err && err.code) out.code = err.code;
  }
  return ContentService.createTextOutput(JSON.stringify(out))
    .setMimeType(ContentService.MimeType.JSON);
}

/* ================= ACCESS CODE ================= */

/** Checks the 4-digit code once per device and returns a device token to remember. */
function unlock_(code) {
  const cache = CacheService.getScriptCache();
  const fails = Number(cache.get('unlock_fails') || 0);
  if (fails >= UNLOCK_MAX_FAILS) {
    throw new Error('Too many wrong attempts. Please wait 15 minutes and try again.');
  }
  const real = accessCode_();
  if (String(code || '').trim() !== real) {
    cache.put('unlock_fails', String(fails + 1), UNLOCK_PAUSE_SECONDS);
    throw new Error('That code is not correct. Please check with your team.');
  }
  const nonce = Utilities.getUuid().replace(/-/g, '');
  return { token: nonce + '.' + sign_(nonce, real) };
}

/** Every submission carries the device token instead of the code. */
function checkToken_(token) {
  const parts = String(token || '').split('.');
  if (parts.length !== 2 || parts[1] !== sign_(parts[0], accessCode_())) {
    const err = new Error('Please enter the team access code again.');
    err.code = 'AUTH';
    throw err;
  }
}

function accessCode_() {
  const code = String(PropertiesService.getScriptProperties().getProperty('ACCESS_CODE') || '').trim();
  if (!/^\d{4}$/.test(code)) {
    throw new Error('The form is not set up yet (access code missing). Please contact the admin.');
  }
  return code;
}

/** Signature tied to the current code: changing ACCESS_CODE locks every device automatically. */
function sign_(nonce, code) {
  const props = PropertiesService.getScriptProperties();
  let salt = props.getProperty('TOKEN_SALT');
  if (!salt) {
    salt = Utilities.getUuid() + Utilities.getUuid();
    props.setProperty('TOKEN_SALT', salt);
  }
  const bytes = Utilities.computeHmacSha256Signature(nonce, salt + ':' + code);
  return Utilities.base64EncodeWebSafe(bytes).replace(/=+$/, '');
}

/* ================= SUBMIT (one group of bills) ================= */

function submit_(token, submissionId, d) {
  checkToken_(token);
  if (d && d.website) throw new Error('Submission rejected.'); // hidden spam trap
  const g = validateGroup_(d);
  const subId = String(submissionId || '').replace(/[^\w-]/g, '').slice(0, 64);
  if (!subId) throw new Error('Invalid request.');

  const cache = CacheService.getScriptCache();
  const lock = LockService.getScriptLock();
  lock.waitLock(28000);
  const savedFiles = [];
  try {
    // Same group sent twice (weak network, Submit tapped again): return the first result
    const seen = cache.get('sub_' + subId);
    if (seen) return JSON.parse(seen);

    const sh = ensureSheet_();
    const firstNo = nextBillNo_(sh);
    const now = new Date();
    const isCash = g.type === 'Cash';

    // 1) Save photos first. If any fails, remove the ones already saved and stop:
    //    no rows are written, so a group is saved completely or not at all.
    const ids = g.bills.map((b, i) => 'BILL-' + String(firstNo + i).padStart(4, '0'));
    const links = g.bills.map((b, i) => {
      if (!b.photo) return '';
      const f = savePhoto_(b.photo, ids[i]);
      savedFiles.push(f);
      return f.getUrl();
    });

    // 2) Write all rows in one go
    const rows = g.bills.map((b, i) => [
      ids[i],
      now,
      g.email,
      g.type,
      g.project,
      b.vendor,
      b.billNumber,
      b.billDate,
      b.amount,
      isCash ? b.paymentMode : '-',                                 // '-' = not applicable
      isCash && b.paymentMode === 'Advance' ? b.advanceSentBy : '-',
      isCash ? b.cashPaidBy : '-',
      g.submittedBy,
      b.description,
      b.remarks,
      isCash && b.paymentMode === 'Personal' ? '' : 'Done', // Reimbursement Date
      false,                                                // Submitted to Accounts
      '',                                                   // Accounts Submission Date
      links[i]                                              // Bill Photo
    ]);
    const start = sh.getLastRow() + 1;
    sh.getRange(start, 1, rows.length, HEADERS.length).setValues(rows);
    sh.getRange(start, 17, rows.length, 1).insertCheckboxes();
    // Centre the '-' in Payment Mode, Advance Sent By and Cash Paid By (J, K, L)
    sh.getRange(start, 10, rows.length, 3).setHorizontalAlignments(
      rows.map(r => [r[9], r[10], r[11]].map(v => v === '-' ? 'center' : 'left')));
    SpreadsheetApp.flush();

    const result = {
      bills: ids.map(id => ({ billId: id, receipt: receipt_(id) })),
      personal: isCash && g.bills.some(b => b.paymentMode === 'Personal')
    };
    cache.put('sub_' + subId, JSON.stringify(result), 21600); // remember for 6 hours
    return result;
  } catch (err) {
    savedFiles.forEach(f => { try { f.setTrashed(true); } catch (e) {} });
    throw err;
  } finally {
    lock.releaseLock();
  }
}

/* ================= MY BILLS TODAY ================= */

/** Receipt = stamp on a Bill ID that only this script can make. Proves the phone submitted it. */
function receipt_(billId) {
  return sign_('receipt:' + billId, 'receipts');
}

/** Reads back, from the sheet itself, the bills whose receipts this phone holds. */
function myBills_(token, receipts) {
  checkToken_(token);
  const wanted = {};
  (Array.isArray(receipts) ? receipts : []).slice(0, MAX_RECEIPTS).forEach(r => {
    const id = String(r && r.billId || '');
    if (/^BILL-\d{4,}$/.test(id) && String(r.receipt || '') === receipt_(id)) wanted[id] = true;
  });
  const want = Object.keys(wanted);
  if (!want.length) return { bills: [] };

  const sh = SpreadsheetApp.openById(SHEET_ID).getSheetByName(SHEET_NAME);
  if (!sh || sh.getLastRow() < 2) return { bills: [] };
  const tz = Session.getScriptTimeZone();
  const values = sh.getRange(2, 1, sh.getLastRow() - 1, 9).getValues(); // A..I
  const out = [];
  values.forEach(r => {
    if (!wanted[r[0]]) return;
    out.push({
      billId: r[0],
      time: r[1] instanceof Date ? Utilities.formatDate(r[1], tz, 'hh:mm a') : '',
      type: r[3],
      project: r[4],
      vendor: r[5],
      billNumber: String(r[6]),
      amount: Number(r[8]) || 0
    });
  });
  out.sort((a, b) => b.billId.localeCompare(a.billId)); // newest first
  return { bills: out };
}

/* ================= SHEET ================= */

const COL_TICK = 17;  // Q  Submitted to Accounts (checkbox)
const COL_TICK_DATE = 18;  // R  Accounts Submission Date

/** Returns the Bills_Submission tab, creating and formatting it if missing.
 *  Also upgrades an older layout: inserts the date column before Bill Photo (R -> S). */
function ensureSheet_() {
  const ss = SpreadsheetApp.openById(SHEET_ID);
  let sh = ss.getSheetByName(SHEET_NAME);
  if (sh && sh.getRange(1, 1).getValue() === HEADERS[0]) {
    // One-time rename of the column K header only. Existing rows are never touched.
    const k1 = sh.getRange(1, 11);
    if (k1.getValue() === 'Advance Paid By') k1.setValue(HEADERS[10]);

    // One-time: old layout had Bill Photo in R. Insert the date column before it;
    // Bill Photo and all its links move to S together.
    if (sh.getRange(1, COL_TICK_DATE).getValue() === 'Bill Photo') {
      sh.insertColumnBefore(COL_TICK_DATE);
      sh.getRange(1, COL_TICK_DATE).setValue(HEADERS[COL_TICK_DATE - 1])
        .setFontWeight('bold').setBackground('#8A5A12').setFontColor('#FFFFFF').setWrap(true);
      sh.getRange(2, COL_TICK_DATE, sh.getMaxRows() - 1, 1)
        .clearDataValidations().clearFormat().setNumberFormat('dd/MM/yyyy');
      sh.setColumnWidth(COL_TICK_DATE, 140);
    }
    if (sh.getRange(1, HEADERS.length).getValue() !== HEADERS[HEADERS.length - 1]) {
      sh.getRange(1, HEADERS.length)
        .setValue(HEADERS[HEADERS.length - 1])
        .setFontWeight('bold').setBackground('#1F4D3A').setFontColor('#FFFFFF');
    }
    return sh;
  }
  if (!sh) sh = ss.insertSheet(SHEET_NAME);

  sh.getRange(1, 1, 1, HEADERS.length)
    .setValues([HEADERS])
    .setFontWeight('bold')
    .setBackground('#1F4D3A')
    .setFontColor('#FFFFFF')
    .setWrap(true);
  sh.getRange(1, 16, 1, 3).setBackground('#8A5A12'); // backend-only columns P, Q, R

  sh.setFrozenRows(1);
  sh.setFrozenColumns(1);
  sh.getRange('B:B').setNumberFormat('dd/MM/yyyy HH:mm');
  sh.getRange('H:H').setNumberFormat('dd/MM/yyyy');
  sh.getRange('I:I').setNumberFormat('₹#,##0.00');
  sh.getRange('P:P').setNumberFormat('dd/MM/yyyy');
  sh.getRange('R:R').setNumberFormat('dd/MM/yyyy');
  sh.setColumnWidth(1, 100);
  sh.setColumnWidth(3, 220);
  sh.setColumnWidth(5, 200);
  sh.setColumnWidth(14, 260);
  sh.setColumnWidth(15, 200);
  sh.setColumnWidth(18, 140);
  sh.setColumnWidth(19, 220);
  return sh;
}

/* ================= DATE WHEN "SUBMITTED TO ACCOUNTS" IS TICKED ================= */

/** Run ONCE from the editor: moves Bill Photo to S, adds the date column in R,
 *  and switches on the automatic date. Safe to run again (never makes a second trigger). */
function setupDateColumn() {
  const sh = ensureSheet_();
  ScriptApp.getProjectTriggers()
    .filter(t => t.getHandlerFunction() === 'onTickEdit')
    .forEach(t => ScriptApp.deleteTrigger(t));
  ScriptApp.newTrigger('onTickEdit').forSpreadsheet(SHEET_ID).onEdit().create();
  Logger.log('Date column ready. R1 = "' + sh.getRange(1, COL_TICK_DATE).getValue() +
             '", S1 = "' + sh.getRange(1, COL_TICK_DATE + 1).getValue() + '". Automatic date is ON.');
}

/** Runs automatically whenever anyone edits the sheet.
 *  Ticked -> today's date in R. Unticked -> R cleared. Ticking many boxes at once works too. */
function onTickEdit(e) {
  if (!e || !e.range) return;
  const r = e.range, sh = r.getSheet();
  if (sh.getName() !== SHEET_NAME) return;
  const c1 = r.getColumn(), c2 = c1 + r.getNumColumns() - 1;
  if (COL_TICK < c1 || COL_TICK > c2) return;       // edit didn't touch column Q
  const top = Math.max(r.getRow(), 2), bottom = r.getRow() + r.getNumRows() - 1;
  if (bottom < top) return;                          // header row only

  const n = bottom - top + 1;
  const ticks = sh.getRange(top, COL_TICK, n, 1).getValues();
  const dates = sh.getRange(top, COL_TICK_DATE, n, 1);
  const cur = dates.getValues();
  const today = Utilities.formatDate(new Date(), 'Asia/Kolkata', 'yyyy-MM-dd');
  let changed = false;
  for (let i = 0; i < n; i++) {
    const on = ticks[i][0] === true;
    if (on && !cur[i][0]) { cur[i][0] = today; changed = true; }       // keep an existing date
    else if (!on && cur[i][0] !== '') { cur[i][0] = ''; changed = true; }
  }
  if (changed) dates.setValues(cur).setNumberFormat('dd/MM/yyyy');
}

/** Next free number for BILL-0001, BILL-0002 … based on the highest existing one. */
function nextBillNo_(sh) {
  const last = sh.getLastRow();
  let max = 0;
  if (last > 1) {
    sh.getRange(2, 1, last - 1, 1).getValues().forEach(r => {
      const n = parseInt(String(r[0]).replace('BILL-', ''), 10);
      if (n > max) max = n;
    });
  }
  return max + 1;
}

/* ================= VALIDATION ================= */

function validateGroup_(d) {
  if (!d || typeof d !== 'object') throw new Error('No data received.');

  const s = (v, max) => {
    const t = String(v == null ? '' : v).trim();
    if (t.length > max) throw new Error('One of the fields is too long. Please shorten it.');
    return safe_(t);
  };

  const g = {
    type: s(d.type, 20),
    project: s(d.project, MAX_SHORT),
    otherProject: s(d.otherProject, MAX_SHORT),
    count: s(d.count, 10),          // 'one' | 'multi'
    vendorMode: s(d.vendorMode, 10), // 'same' | 'diff'
    vendor: s(d.vendor, MAX_SHORT),
    submittedBy: s(d.submittedBy, MAX_SHORT),
    email: String(d.email || '').trim().toLowerCase().slice(0, MAX_SHORT)
  };

  if (BILL_TYPES.indexOf(g.type) < 0) throw new Error('Choose Vendor, Cash or Indent.');
  if (PROJECTS.indexOf(g.project) < 0) throw new Error('Choose a project.');
  if (g.project === 'Other') {
    if (!g.otherProject) throw new Error('Type the project name.');
    g.project = g.otherProject;
  }
  if (['one', 'multi'].indexOf(g.count) < 0) throw new Error('Choose one bill or multiple bills.');
  if (g.count === 'one') g.vendorMode = 'same';
  if (['same', 'diff'].indexOf(g.vendorMode) < 0) throw new Error('Choose same vendor or different vendors.');
  if (g.vendorMode === 'same' && !g.vendor) throw new Error('Vendor Name is required.');
  if (!g.submittedBy) throw new Error('Submitted by is required.');
  if (!EMAIL_RE.test(g.email)) throw new Error('Enter a valid email, like name@gmail.com.');

  const list = Array.isArray(d.bills) ? d.bills : [];
  if (!list.length) throw new Error('Add at least one bill.');
  if (g.count === 'one' && list.length !== 1) throw new Error('One bill was chosen, but more were sent.');
  if (list.length > MAX_BILLS) throw new Error('Up to ' + MAX_BILLS + ' bills per group.');

  let photoChars = 0;
  const seen = {};
  g.bills = list.map((x, i) => {
    const n = 'Bill ' + (i + 1) + ': ';
    x = x || {};
    const b = {
      vendor: g.vendorMode === 'diff' ? s(x.vendor, MAX_SHORT) : g.vendor,
      billNumber: s(x.billNumber, MAX_SHORT),
      paymentMode: s(x.paymentMode, 20),
      advanceSentBy: s(x.advanceSentBy, MAX_SHORT),
      cashPaidBy: s(x.cashPaidBy, MAX_SHORT),
      description: s(x.description, MAX_LONG),
      remarks: s(x.remarks, MAX_LONG)
    };
    if (!b.vendor) throw new Error(n + 'Vendor Name is required.');
    if (!b.billNumber) throw new Error(n + 'bill number is required.');

    const m = String(x.billDate || '').trim().match(/^(\d{4})-(\d{2})-(\d{2})$/);
    if (!m) throw new Error(n + 'bill date is required.');
    b.billDate = new Date(+m[1], +m[2] - 1, +m[3]);

    b.amount = Number(String(x.amount || '').trim());
    if (!isFinite(b.amount) || b.amount <= 0) throw new Error(n + 'enter an amount above zero.');
    b.amount = Math.round(b.amount * 100) / 100;

    if (g.type === 'Cash') {
      if (PAYMENT_MODES.indexOf(b.paymentMode) < 0) throw new Error(n + 'choose Advance or Personal.');
      if (b.paymentMode === 'Advance' && !b.advanceSentBy) throw new Error(n + 'Advance Sent By is required.');
      if (!b.cashPaidBy) throw new Error(n + 'Cash paid by is required.');
    }

    if (!b.description) throw new Error(n + 'expense description is required.');
    if (b.description.replace(/^'/, '').length < MIN_DESC) {
      throw new Error(n + 'describe the expense in a little more detail, like the example.');
    }

    const key = (b.vendor + '|' + b.billNumber).toLowerCase();
    if (seen[key]) throw new Error(n + 'same vendor and bill number as Bill ' + seen[key] + '.');
    seen[key] = i + 1;

    b.photo = null;
    if (x.photo) {
      const p = x.photo;
      if (!p.base64 || !/^image\/(jpeg|png|webp)$/.test(p.mimeType || '')) {
        throw new Error(n + 'photo could not be read. Try another photo or remove it.');
      }
      if (String(p.base64).length > MAX_PHOTO_CHARS) throw new Error(n + 'photo is too large.');
      photoChars += String(p.base64).length;
      b.photo = p;
    }
    return b;
  });
  if (photoChars > MAX_TOTAL_PHOTO_CHARS) {
    throw new Error('Too many large photos in one group. Submit some bills separately.');
  }
  return g;
}

/** Stops typed text starting with = + - @ from being read as a formula. */
function safe_(v) {
  return /^[=+\-@]/.test(v) ? "'" + v : v;
}

/* ================= PHOTOS ================= */

function savePhoto_(p, billId) {
  const ext = p.mimeType === 'image/png' ? '.png' : p.mimeType === 'image/webp' ? '.webp' : '.jpg';
  const blob = Utilities.newBlob(Utilities.base64Decode(p.base64), p.mimeType, billId + ext);
  return DriveApp.getFolderById(PHOTO_FOLDER_ID).createFile(blob);
}

/* ================= ADMIN HELPER ================= */

/** Run ONCE from the editor: puts a centred '-' in J, K, L of older rows where those
 *  columns don't apply. Only fills EMPTY cells; never changes anything already written. */
function fillDashes() {
  const sh = SpreadsheetApp.openById(SHEET_ID).getSheetByName(SHEET_NAME);
  const last = sh.getLastRow();
  if (last < 2) return;
  const rng = sh.getRange(2, 4, last - 1, 9);      // D (Bill Type) .. L (Cash Paid By)
  const v = rng.getValues();
  let filled = 0;
  for (let i = 0; i < v.length; i++) {
    if (!v[i][0]) continue;                          // skip blank rows
    const isCash = v[i][0] === 'Cash';
    const isAdvance = isCash && v[i][6] === 'Advance';
    const shouldDash = [!isCash, !isAdvance, !isCash]; // J, K, L
    for (let j = 0; j < 3; j++) {
      const col = 10 + j, cell = v[i][6 + j];
      if (shouldDash[j] && cell === '') {
        sh.getRange(i + 2, col).setValue('-').setHorizontalAlignment('center');
        filled++;
      }
    }
  }
  Logger.log('Dashes added: ' + filled);
}



/** Run once from the editor BEFORE deploying: checks the setup and grants permissions. */
function setup() { checkSetup(); }

function checkSetup() {
  if (!SHEET_ID || !PHOTO_FOLDER_ID) {
    Logger.log('IDS MISSING: add SHEET_ID and PHOTO_FOLDER_ID in Project Settings > Script Properties.');
    return;
  }
  const ss = SpreadsheetApp.openById(SHEET_ID);
  Logger.log('Sheet OK: ' + ss.getName());
  Logger.log('Photo folder OK: ' + DriveApp.getFolderById(PHOTO_FOLDER_ID).getName());
  Logger.log('Bills tab OK: ' + ensureSheet_().getName());
  try { accessCode_(); Logger.log('Access code OK (4 digits set).'); }
  catch (e) { Logger.log('ACCESS CODE MISSING: add ACCESS_CODE (4 digits) in Project Settings > Script Properties.'); }
}
