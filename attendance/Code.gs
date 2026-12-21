/**
 * 점빵 공유달력 – Google Apps Script 백엔드 (Google 스프레드시트 연동)
 * -------------------------------------------------------------
 * 사용 방법
 * 1) Google 스프레드시트를 새로 만들고 이름을 지정합니다. (예: 점빵 공유달력)
 * 2) 상단 메뉴 [확장 프로그램] → [Apps Script]를 엽니다.
 * 3) 이 파일(Code.gs)의 내용을 전부 붙여넣고 저장합니다.
 * 4) [배포] → [새 배포] → 유형: 웹 앱 / 실행 계정: 나 / 액세스 권한: 모든 사용자
 *    로 설정해 배포한 뒤, 발급된 웹 앱 URL(…/exec)을 복사합니다.
 * 5) 점빵 공유달력 사이트의 [관리자 모드] → [설정]에 그 URL을 입력하거나,
 *    https://51do.github.io/51do/attendance/?api=웹앱URL 형태의 링크를 직원에게 공유합니다.
 *
 * - 시트 탭 「직원」, 「휴무신청」은 첫 요청 때 자동으로 만들어집니다.
 * - 관리자 PIN 초기값은 0000이며, 사이트의 [관리자 모드] → [설정]에서 바꿀 수 있습니다.
 * - 직원 휴무 신청/승인/반려, 직원 목록만 저장하는 단순한 구조입니다.
 */

var SHEET_EMPLOYEES = '직원';
var SHEET_LEAVES = '휴무신청';
var PROP_PIN = 'ADMIN_PIN';
var DEFAULT_PIN = '0000';

// joinDate(입사일)는 맨 뒤에 추가합니다. 기존 시트(6개 열)에 그대로 이어 붙일 수 있어 데이터가 밀리지 않습니다.
var EMP_HEADERS = ['id', 'name', 'store', 'status', 'memo', 'createdAt', 'joinDate'];
var LEAVE_HEADERS = [
  'id', 'employeeId', 'employeeName', 'type', 'startDate', 'endDate',
  'reason', 'status', 'rejectReason', 'source', 'createdAt', 'decidedAt'
];

var LEAVE_TYPES = ['휴무', '반차', '병가', '기타'];
var EMP_STATUSES = ['재직', '퇴사'];

// 예전 시트/옛 화면에서 '정기휴무'로 저장·전송된 값은 '휴무'로 정규화합니다. (명칭 통일)
function normalizeLeaveType_(type) {
  var t = String(type == null ? '' : type).trim();
  if (t === '정기휴무') return '휴무';
  return t;
}

/* ============================ 진입점 ============================ */

function doGet(e) {
  var param = (e && e.parameter) ? e.parameter : {};
  var data = parseData_(param.data);
  var result = handleRequest_(param.action, data);
  return respond_(result, param.callback);
}

function doPost(e) {
  var param = (e && e.parameter) ? e.parameter : {};
  var body = {};
  try {
    body = JSON.parse((e && e.postData && e.postData.contents) ? e.postData.contents : '{}');
  } catch (err) {
    body = {};
  }
  var action = body.action || param.action;
  var data = body.data || body || {};
  if (param.data) {
    var fromParam = parseData_(param.data);
    for (var k in fromParam) { if (!(k in data)) data[k] = fromParam[k]; }
  }
  var result = handleRequest_(action, data);
  return respond_(result, param.callback);
}

function parseData_(s) {
  if (!s) return {};
  try {
    var parsed = JSON.parse(s);
    return (parsed && typeof parsed === 'object') ? parsed : {};
  } catch (err) {
    return {};
  }
}

function respond_(result, callback) {
  var json = JSON.stringify(result);
  if (callback && /^[A-Za-z_$][0-9A-Za-z_$]*$/.test(callback)) {
    // JSONP: GitHub Pages(정적 사이트)에서 CORS 문제 없이 호출할 수 있게 해 줍니다.
    return ContentService
      .createTextOutput(callback + '(' + json + ');')
      .setMimeType(ContentService.MimeType.JAVASCRIPT);
  }
  return ContentService
    .createTextOutput(json)
    .setMimeType(ContentService.MimeType.JSON);
}

/* ============================ 요청 라우터 ============================ */

function handleRequest_(action, data) {
  try {
    switch (action) {
      case 'ping':
        return { ok: true, app: '점빵 공유달력', time: nowStr_() };
      case 'bootstrap':
        return bootstrap_(data || {});
      case 'requestLeave':
        return requestLeave_(data || {});
      case 'cancelLeave':
        return cancelLeave_(data || {});
      case 'verifyPin':
        return verifyPin_(data.pin)
          ? { ok: true }
          : { ok: false, error: '관리자 PIN이 올바르지 않습니다.' };
      case 'decideLeave':
        return decideLeave_(data || {});
      case 'adminAddLeave':
        return adminAddLeave_(data || {});
      case 'deleteLeave':
        return deleteLeave_(data || {});
      case 'addEmployee':
        return addEmployee_(data || {});
      case 'updateEmployee':
        return updateEmployee_(data || {});
      case 'deleteEmployee':
        return deleteEmployee_(data || {});
      case 'changePin':
        return changePin_(data || {});
      default:
        return { ok: false, error: '알 수 없는 요청입니다: ' + action };
    }
  } catch (err) {
    return { ok: false, error: String(err && err.message ? err.message : err) };
  }
}

/* ============================ 읽기 ============================ */

function bootstrap_(data) {
  // 입사일(joinDate)은 사장님(관리자 PIN 인증)에게만 내려줍니다.
  var isAdmin = verifyPin_(data && data.pin);
  var employees = getEmployees_();
  if (!isAdmin) {
    employees = employees.map(function (e) {
      var copy = {};
      for (var k in e) {
        if (k !== 'joinDate') copy[k] = e[k];
      }
      return copy;
    });
  }
  return {
    ok: true,
    employees: employees,
    leaves: getLeaves_(),
    pinIsDefault: pinIsDefault_(),
    serverTime: nowStr_(),
    app: '점빵 공유달력'
  };
}

function getEmployees_() {
  return getRows_(SHEET_EMPLOYEES, EMP_HEADERS);
}

function getLeaves_() {
  var leaves = getRows_(SHEET_LEAVES, LEAVE_HEADERS);
  for (var i = 0; i < leaves.length; i++) {
    leaves[i].type = normalizeLeaveType_(leaves[i].type);
  }
  return leaves;
}

/* ============================ 직원 휴무 신청 ============================ */

function requestLeave_(data) {
  return withLock_(function () {
    var employees = getEmployees_();
    var emp = findById_(employees, data.employeeId);
    if (!emp) return { ok: false, error: '직원 정보를 찾을 수 없습니다.' };
    if (emp.status === '퇴사') return { ok: false, error: '퇴사 처리된 직원은 휴무를 신청할 수 없습니다.' };

    var checked = validateLeaveFields_(data);
    if (!checked.ok) return checked;

    var leaves = getLeaves_();
    var conflict = findOwnConflict_(leaves, emp.id, checked.startDate, checked.endDate, '');
    if (conflict) {
      return {
        ok: false,
        error: (conflict.status === '승인' ? '이미 승인된 휴무와 겹칩니다. (' : '이미 대기 중인 휴무 신청과 겹칩니다. (')
          + conflict.startDate + ' ~ ' + conflict.endDate + ')'
      };
    }

    var id = newId_('l');
    appendRow_(SHEET_LEAVES, LEAVE_HEADERS, {
      id: id,
      employeeId: emp.id,
      employeeName: emp.name,
      type: checked.type,
      startDate: checked.startDate,
      endDate: checked.endDate,
      reason: checked.reason,
      status: '대기',
      rejectReason: '',
      source: '직원',
      createdAt: nowStr_(),
      decidedAt: ''
    });
    return { ok: true, id: id };
  });
}

function cancelLeave_(data) {
  return withLock_(function () {
    var sheetInfo = ensureSheet_(SHEET_LEAVES, LEAVE_HEADERS);
    var leaves = getLeaves_();
    var leave = findById_(leaves, data.id);
    if (!leave) return { ok: false, error: '휴무 신청을 찾을 수 없습니다.' };
    if (leave.status !== '대기') return { ok: false, error: '승인 대기 중인 신청만 취소할 수 있습니다.' };
    if (data.employeeId && leave.employeeId !== data.employeeId) {
      return { ok: false, error: '본인이 신청한 내역만 취소할 수 있습니다.' };
    }
    var row = findRowById_(sheetInfo.sheet, data.id);
    if (row > 1) sheetInfo.sheet.deleteRow(row);
    return { ok: true };
  });
}

/* ============================ 관리자 휴무 승인/반려 ============================ */

function decideLeave_(data) {
  if (!verifyPin_(data.pin)) return { ok: false, error: '관리자 PIN이 올바르지 않습니다.' };
  return withLock_(function () {
    var info = ensureSheet_(SHEET_LEAVES, LEAVE_HEADERS);
    var leaves = getLeaves_();
    var leave = findById_(leaves, data.id);
    if (!leave) return { ok: false, error: '휴무 신청을 찾을 수 없습니다.' };
    if (leave.status !== '대기') return { ok: false, error: '이미 처리된 신청입니다.' };

    var decision = String(data.decision || '');
    if (decision !== '승인' && decision !== '반려') {
      return { ok: false, error: '승인 또는 반려 중 하나를 선택하세요.' };
    }
    var rejectReason = String(data.rejectReason || '').trim().slice(0, 200);

    leave.status = decision;
    leave.rejectReason = decision === '반려' ? rejectReason : '';
    leave.decidedAt = nowStr_();
    updateRow_(info.sheet, info.sheet.getRange(2, 1, Math.max(info.sheet.getLastRow() - 1, 1), 1).getValues(), leave, LEAVE_HEADERS);
    return { ok: true, status: decision };
  });
}

function adminAddLeave_(data) {
  if (!verifyPin_(data.pin)) return { ok: false, error: '관리자 PIN이 올바르지 않습니다.' };
  return withLock_(function () {
    var emp = findById_(getEmployees_(), data.employeeId);
    if (!emp) return { ok: false, error: '직원 정보를 찾을 수 없습니다.' };
    if (emp.status === '퇴사') return { ok: false, error: '퇴사 처리된 직원에게는 휴무를 등록할 수 없습니다.' };

    var checked = validateLeaveFields_(data);
    if (!checked.ok) return checked;

    var leaves = getLeaves_();
    var conflict = findOwnConflict_(leaves, emp.id, checked.startDate, checked.endDate, '');
    if (conflict) {
      return {
        ok: false,
        error: (conflict.status === '승인' ? '이미 승인된 휴무가 있습니다. (' : '대기 중인 휴무 신청이 있습니다. 먼저 승인/반려 처리하세요. (')
          + conflict.startDate + ' ~ ' + conflict.endDate + ')'
      };
    }

    var id = newId_('l');
    appendRow_(SHEET_LEAVES, LEAVE_HEADERS, {
      id: id,
      employeeId: emp.id,
      employeeName: emp.name,
      type: checked.type,
      startDate: checked.startDate,
      endDate: checked.endDate,
      reason: checked.reason,
      status: '승인',
      rejectReason: '',
      source: '관리자',
      createdAt: nowStr_(),
      decidedAt: nowStr_()
    });
    return { ok: true, id: id };
  });
}

function deleteLeave_(data) {
  if (!verifyPin_(data.pin)) return { ok: false, error: '관리자 PIN이 올바르지 않습니다.' };
  return withLock_(function () {
    var info = ensureSheet_(SHEET_LEAVES, LEAVE_HEADERS);
    var leave = findById_(getLeaves_(), data.id);
    if (!leave) return { ok: false, error: '휴무 내역을 찾을 수 없습니다.' };
    var row = findRowById_(info.sheet, data.id);
    if (row > 1) info.sheet.deleteRow(row);
    return { ok: true };
  });
}

/* ============================ 직원 관리 ============================ */

function addEmployee_(data) {
  if (!verifyPin_(data.pin)) return { ok: false, error: '관리자 PIN이 올바르지 않습니다.' };
  return withLock_(function () {
    var name = String(data.name || '').trim();
    if (!name) return { ok: false, error: '직원 이름을 입력하세요.' };
    if (name.length > 30) return { ok: false, error: '이름은 30자 이내로 입력하세요.' };
    var store = String(data.store || '').trim() || '점빵스키';
    if (store.length > 40) return { ok: false, error: '매장명은 40자 이내로 입력하세요.' };
    var status = EMP_STATUSES.indexOf(String(data.status || '')) >= 0 ? String(data.status) : '재직';
    var memo = String(data.memo || '').trim().slice(0, 200);
    var joinRaw = String(data.joinDate || '').trim();
    var joinDate = normJoinDate_(joinRaw);
    if (joinRaw && !joinDate) return { ok: false, error: '입사일은 YYYY-MM-DD 형식으로 입력하세요.' };
    var employees = getEmployees_();
    if (employees.some(function (e) { return e.name === name; })) {
      return { ok: false, error: '같은 이름의 직원이 이미 있습니다.' };
    }
    var id = newId_('e');
    appendRow_(SHEET_EMPLOYEES, EMP_HEADERS, {
      id: id, name: name, store: store, status: status, memo: memo, createdAt: nowStr_(), joinDate: joinDate
    });
    return { ok: true, id: id };
  });
}

function updateEmployee_(data) {
  if (!verifyPin_(data.pin)) return { ok: false, error: '관리자 PIN이 올바르지 않습니다.' };
  return withLock_(function () {
    var info = ensureSheet_(SHEET_EMPLOYEES, EMP_HEADERS);
    var employees = getEmployees_();
    var emp = findById_(employees, data.id);
    if (!emp) return { ok: false, error: '직원 정보를 찾을 수 없습니다.' };

    var name = data.name !== undefined ? String(data.name || '').trim() : emp.name;
    if (!name) return { ok: false, error: '직원 이름을 입력하세요.' };
    if (name.length > 30) return { ok: false, error: '이름은 30자 이내로 입력하세요.' };
    if (employees.some(function (e) { return e.id !== emp.id && e.name === name; })) {
      return { ok: false, error: '같은 이름의 직원이 이미 있습니다.' };
    }
    var store = data.store !== undefined ? (String(data.store || '').trim() || '점빵스키') : (emp.store || '점빵스키');
    if (store.length > 40) return { ok: false, error: '매장명은 40자 이내로 입력하세요.' };
    var status = data.status !== undefined && EMP_STATUSES.indexOf(String(data.status)) >= 0 ? String(data.status) : (emp.status || '재직');
    var memo = data.memo !== undefined ? String(data.memo || '').trim().slice(0, 200) : (emp.memo || '');
    var joinRaw = data.joinDate !== undefined ? String(data.joinDate || '').trim() : String(emp.joinDate || '').trim();
    var joinDate = normJoinDate_(joinRaw);
    if (joinRaw && !joinDate) return { ok: false, error: '입사일은 YYYY-MM-DD 형식으로 입력하세요.' };
    var oldName = emp.name;

    emp.name = name;
    emp.store = store;
    emp.status = status;
    emp.memo = memo;
    emp.joinDate = joinDate;
    updateRow_(info.sheet, info.sheet.getRange(2, 1, Math.max(info.sheet.getLastRow() - 1, 1), 1).getValues(), emp, EMP_HEADERS);

    // 휴무신청 시트의 이름 스냅샷도 함께 갱신합니다.
    if (oldName !== name) {
      syncLeaveEmployeeName_(emp.id, name);
    }
    return { ok: true };
  });
}

function deleteEmployee_(data) {
  if (!verifyPin_(data.pin)) return { ok: false, error: '관리자 PIN이 올바르지 않습니다.' };
  return withLock_(function () {
    var empInfo = ensureSheet_(SHEET_EMPLOYEES, EMP_HEADERS);
    var emp = findById_(getEmployees_(), data.id);
    if (!emp) return { ok: false, error: '직원 정보를 찾을 수 없습니다.' };

    // 해당 직원의 휴무 내역도 함께 정리합니다.
    var leaveInfo = ensureSheet_(SHEET_LEAVES, LEAVE_HEADERS);
    var leaveSheet = leaveInfo.sheet;
    var last = leaveSheet.getLastRow();
    var removedLeaves = 0;
    if (last > 1) {
      var ids = leaveSheet.getRange(2, 2, last - 1, 1).getValues(); // employeeId 열
      for (var i = ids.length - 1; i >= 0; i--) {
        if (String(ids[i][0] || '').trim() === emp.id) {
          leaveSheet.deleteRow(i + 2);
          removedLeaves++;
        }
      }
    }

    var row = findRowById_(empInfo.sheet, emp.id);
    if (row > 1) empInfo.sheet.deleteRow(row);
    return { ok: true, removedLeaves: removedLeaves };
  });
}

function syncLeaveEmployeeName_(employeeId, name) {
  var info = ensureSheet_(SHEET_LEAVES, LEAVE_HEADERS);
  var sh = info.sheet;
  var last = sh.getLastRow();
  if (last < 2) return;
  var values = sh.getRange(2, 1, last - 1, LEAVE_HEADERS.length).getValues();
  var changed = false;
  for (var i = 0; i < values.length; i++) {
    if (String(values[i][1] || '').trim() === employeeId) {
      values[i][2] = name;
      changed = true;
    }
  }
  if (changed) {
    sh.getRange(2, 1, values.length, LEAVE_HEADERS.length).setValues(values);
  }
}

/* ============================ PIN ============================ */

function verifyPin_(pin) {
  return String(pin || '') === getPin_();
}

function getPin_() {
  var v = PropertiesService.getScriptProperties().getProperty(PROP_PIN);
  return v || DEFAULT_PIN;
}

function pinIsDefault_() {
  var v = PropertiesService.getScriptProperties().getProperty(PROP_PIN);
  return !v || v === DEFAULT_PIN;
}

function changePin_(data) {
  var current = String(data.currentPin || '');
  var next = String(data.newPin || '');
  if (!verifyPin_(current)) return { ok: false, error: '현재 관리자 PIN이 올바르지 않습니다.' };
  if (!/^\d{4,8}$/.test(next)) return { ok: false, error: '새 PIN은 숫자 4~8자리로 입력하세요.' };
  if (next === current) return { ok: false, error: '새 PIN은 현재 PIN과 달라야 합니다.' };
  PropertiesService.getScriptProperties().setProperty(PROP_PIN, next);
  return { ok: true };
}

/* ============================ 검증 도우미 ============================ */

function validateLeaveFields_(data) {
  var type = normalizeLeaveType_(data.type);
  if (LEAVE_TYPES.indexOf(type) < 0) return { ok: false, error: '휴무 유형을 선택하세요.' };

  var startDate = normDate_(data.startDate);
  var endDate = normDate_(data.endDate || data.startDate);
  if (!startDate || !endDate) return { ok: false, error: '휴무 날짜를 올바르게 입력하세요.' };
  if (endDate < startDate) return { ok: false, error: '종료일은 시작일보다 빠를 수 없습니다.' };

  var span = daysBetween_(startDate, endDate);
  if (span > 62) return { ok: false, error: '휴무 기간은 최대 62일까지 신청할 수 있습니다.' };

  if (type === '반차') {
    if (startDate !== endDate) return { ok: false, error: '반차는 하루만 신청할 수 있습니다.' };
  }

  var reason = String(data.reason || '').trim();
  if (reason.length > 300) reason = reason.slice(0, 300);

  return { ok: true, type: type, startDate: startDate, endDate: endDate, reason: reason };
}

function findOwnConflict_(leaves, employeeId, startDate, endDate, ignoreId) {
  for (var i = 0; i < leaves.length; i++) {
    var l = leaves[i];
    if (!l || !l.id || l.id === ignoreId) continue;
    if (l.employeeId !== employeeId) continue;
    if (l.status !== '대기' && l.status !== '승인') continue;
    if (l.startDate <= endDate && startDate <= l.endDate) return l;
  }
  return null;
}

function normDate_(s) {
  var t = String(s || '').trim();
  if (!/^\d{4}-\d{2}-\d{2}$/.test(t)) return '';
  var p = t.split('-').map(Number);
  var d = new Date(p[0], p[1] - 1, p[2]);
  if (d.getFullYear() !== p[0] || d.getMonth() !== p[1] - 1 || d.getDate() !== p[2]) return '';
  return t;
}

function normJoinDate_(value) {
  var t = String(value || '').trim();
  if (!t) return '';
  return normDate_(t);
}

function daysBetween_(startDate, endDate) {
  var a = dateToUtc_(startDate);
  var b = dateToUtc_(endDate);
  return Math.round((b - a) / 86400000);
}

function dateToUtc_(s) {
  var p = s.split('-').map(Number);
  return Date.UTC(p[0], p[1] - 1, p[2]);
}

/* ============================ 시트 도우미 ============================ */

function ss_() {
  var ss = SpreadsheetApp.getActiveSpreadsheet();
  if (!ss) {
    throw new Error('Google 스프레드시트에 연결된 Apps Script에서 실행해야 합니다. (확장 프로그램 → Apps Script)');
  }
  return ss;
}

function ensureSheet_(name, headers) {
  var ss = ss_();
  var sh = ss.getSheetByName(name);
  if (!sh) {
    sh = ss.insertSheet(name);
  }
  if (sh.getLastRow() === 0) {
    sh.getRange(1, 1, 1, headers.length).setValues([headers]);
    sh.getRange(1, 1, 1, headers.length)
      .setFontWeight('bold')
      .setBackground('#e2e8f0');
    sh.setFrozenRows(1);
    // 날짜/문자열이 시트에서 날짜 타입으로 바뀌지 않도록 전체 열을 텍스트 형식으로 둡니다.
    sh.getRange(1, 1, Math.max(sh.getMaxRows(), 2), headers.length).setNumberFormat('@');
    try {
      for (var c = 1; c <= headers.length; c++) {
        sh.setColumnWidth(c, c === 1 ? 110 : 150);
      }
    } catch (err) { /* 너비 조정 실패는 무시 */ }
  } else {
    // 기존 시트에 뒤에 새 열(joinDate)이 생겼어도 데이터가 밀리지 않게 빈 헤더 칸만 채웁니다.
    ensureHeaders_(sh, headers);
  }
  return { sheet: sh };
}

function ensureHeaders_(sh, headers) {
  var cur = sh.getRange(1, 1, 1, headers.length).getValues()[0];
  var next = [];
  var changed = false;
  for (var i = 0; i < headers.length; i++) {
    var v = String(cur[i] === null || cur[i] === undefined ? '' : cur[i]).trim();
    if (v === '') {
      next.push(headers[i]);
      changed = true;
    } else {
      next.push(v);
    }
  }
  if (!changed) return;
  sh.getRange(1, 1, 1, headers.length).setValues([next]);
  sh.getRange(1, 1, 1, headers.length)
    .setFontWeight('bold')
    .setBackground('#e2e8f0');
  try {
    for (var c = 0; c < headers.length; c++) {
      var cv = String(cur[c] === null || cur[c] === undefined ? '' : cur[c]).trim();
      if (cv === '') {
        sh.getRange(1, c + 1, Math.max(sh.getMaxRows(), 2), 1).setNumberFormat('@');
        sh.setColumnWidth(c + 1, 150);
      }
    }
  } catch (err) { /* 서식 조정 실패는 무시 */ }
  try { sh.setFrozenRows(1); } catch (err2) { /* 무시 */ }
}

function getRows_(name, headers) {
  var info = ensureSheet_(name, headers);
  var sh = info.sheet;
  var lastRow = sh.getLastRow();
  if (lastRow < 2) return [];
  var values = sh.getRange(2, 1, lastRow - 1, headers.length).getValues();
  var tz = tz_();
  var out = [];
  for (var r = 0; r < values.length; r++) {
    var row = values[r];
    if (String(row[0] || '').trim() === '') continue;
    var obj = {};
    for (var c = 0; c < headers.length; c++) {
      var h = headers[c];
      var v = row[c];
      if (v instanceof Date) {
        v = Utilities.formatDate(v, tz, (h === 'startDate' || h === 'endDate' || h === 'joinDate') ? 'yyyy-MM-dd' : 'yyyy-MM-dd HH:mm:ss');
      }
      obj[h] = (v === null || v === undefined) ? '' : String(v).trim();
    }
    out.push(obj);
  }
  return out;
}

function appendRow_(name, headers, obj) {
  var info = ensureSheet_(name, headers);
  var row = headers.map(function (h) { return (obj[h] === undefined || obj[h] === null) ? '' : obj[h]; });
  info.sheet.appendRow(row);
}

function updateRow_(sheet, idColumnValues, obj, headers) {
  var id = obj.id;
  var rowIndex = -1;
  for (var i = 0; i < idColumnValues.length; i++) {
    if (String(idColumnValues[i][0] || '').trim() === id) {
      rowIndex = i + 2;
      break;
    }
  }
  if (rowIndex < 2) throw new Error('수정할 행을 찾을 수 없습니다.');
  var row = headers.map(function (h) { return (obj[h] === undefined || obj[h] === null) ? '' : obj[h]; });
  sheet.getRange(rowIndex, 1, 1, headers.length).setValues([row]);
}

function findRowById_(sheet, id) {
  var last = sheet.getLastRow();
  if (last < 2) return -1;
  var ids = sheet.getRange(2, 1, last - 1, 1).getValues();
  for (var i = 0; i < ids.length; i++) {
    if (String(ids[i][0] || '').trim() === id) return i + 2;
  }
  return -1;
}

function findById_(list, id) {
  for (var i = 0; i < list.length; i++) {
    if (list[i] && list[i].id === id) return list[i];
  }
  return null;
}

/* ============================ 공통 도우미 ============================ */

function withLock_(fn) {
  var lock = LockService.getScriptLock();
  var locked = false;
  try {
    locked = lock.tryLock(20000);
    if (!locked) {
      lock.waitLock(20000);
      locked = true;
    }
    return fn();
  } finally {
    if (locked) {
      try { lock.releaseLock(); } catch (err) { /* 무시 */ }
    }
  }
}

function newId_(prefix) {
  return prefix + '_' + Utilities.getUuid().replace(/-/g, '').slice(0, 12);
}

function tz_() {
  try { return Session.getScriptTimeZone() || 'Asia/Seoul'; } catch (err) { return 'Asia/Seoul'; }
}

function nowStr_() {
  return Utilities.formatDate(new Date(), tz_(), 'yyyy-MM-dd HH:mm:ss');
}
