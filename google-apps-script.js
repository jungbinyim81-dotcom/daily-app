// ============================================
// Google Apps Script - 일일 체크리스트 API v4 (속도 개선)
// ============================================
// v4 변경 (2026-12-17):
//   - 조회: CacheService에 날짜별 데이터 캐시 → 시트를 매번 읽지 않음
//   - 저장: 행 1줄씩 삭제 → 연속 구간 한 번에 삭제(deleteRows), 캐시 즉시 갱신
//   - 날짜 변환/시간대 조회 메모화, 시트 수동 수정 시 onEdit로 캐시 무효화
//   - 트리거설치() 1회 실행 → 5시간마다 캐시 미리 채움(첫 조회도 빠르게)
// v3 변경: getChecklistRange(기간 조회, 통계용) 추가 / 구글 캘린더 연동 제거
// 업데이트 방법: script.google.com에서 기존 프로젝트 코드 전체 교체 후
//   배포 → 배포 관리 → 연필 아이콘 → 버전 "새 버전" → 배포 (URL 유지됨)
// ============================================
// 최초 설정 방법:
// 1. Google Sheets에서 새 스프레드시트 생성 ("일일체크리스트")
// 2. 확장 프로그램 → Apps Script 클릭
// 3. 이 코드 전체를 붙여넣기
// 4. 배포 → 새 배포 → 웹 앱 선택
//    - 실행 사용자: 나
//    - 액세스 권한: 모든 사용자 (또는 본인만)
// 5. 배포 후 나오는 URL을 PWA의 설정에 입력
// ============================================

// 시트 이름 상수
const CHECKLIST_SHEET = '체크리스트';
const MONTHLY_PLAN_SHEET = '월계획';

// 캐시 설정
const CACHE_TTL = 21600;              // 6시간 (CacheService 최대)
const CACHE_WINDOW_DAYS = 150;        // 최근 150일(+미래)만 캐시, 그보다 과거는 시트 직접 조회
const IDX_KEY = 'cl_idx_v4';          // { from: 'yyyy-MM-dd', dates: [데이터 있는 날짜들] }
const DAY_PREFIX = 'cl_d4:';          // 날짜별 항목 JSON
const MP_KEY = 'mp_all_v4';           // 월계획 전체 { 'yyyy-MM': [items] }

/**
 * 초기 시트 구조 세팅 (최초 1회 실행)
 */
function setupSheets() {
  const ss = SpreadsheetApp.getActiveSpreadsheet();

  // 체크리스트 시트 (8열: 날짜, 항목명, 완료여부, 타입, 순서, ID, 마감시간, 우선순위)
  let clSheet = ss.getSheetByName(CHECKLIST_SHEET);
  if (!clSheet) {
    clSheet = ss.insertSheet(CHECKLIST_SHEET);
    clSheet.getRange('A1:H1').setValues([['날짜', '항목명', '완료여부', '타입', '순서', 'ID', '마감시간', '우선순위']]);
    clSheet.getRange('A1:H1').setFontWeight('bold');
    clSheet.setFrozenRows(1);
  }

  // 월계획 시트
  let mpSheet = ss.getSheetByName(MONTHLY_PLAN_SHEET);
  if (!mpSheet) {
    mpSheet = ss.insertSheet(MONTHLY_PLAN_SHEET);
    mpSheet.getRange('A1:E1').setValues([['연월', '항목명', '완료여부', '순서', 'ID']]);
    mpSheet.getRange('A1:E1').setFontWeight('bold');
    mpSheet.setFrozenRows(1);
  }
}

// ==========================================
// 공용 유틸
// ==========================================
let TZ_ = null;
function tz() {
  return TZ_ || (TZ_ = Session.getScriptTimeZone());
}

/**
 * 날짜 셀 → 'yyyy-MM-dd' 변환기 (같은 값 반복 변환 방지 메모)
 */
function makeDateFormatter() {
  const memo = {};
  return function (v) {
    if (!v) return '';
    if (typeof v === 'string' && /^\d{4}-\d{2}-\d{2}$/.test(v)) return v;
    const d = v instanceof Date ? v : new Date(v);
    const t = d.getTime();
    if (isNaN(t)) return '';
    if (!(t in memo)) memo[t] = Utilities.formatDate(d, tz(), 'yyyy-MM-dd');
    return memo[t];
  };
}

/**
 * 연월 값 정규화 — 시트가 '2026-09'를 날짜로 자동변환해도 문자열 비교가 되도록
 */
function normalizeYearMonth(v) {
  if (!v) return '';
  if (v instanceof Date) return Utilities.formatDate(v, tz(), 'yyyy-MM');
  const s = String(v).trim();
  const m = s.match(/^(\d{4})[-./](\d{1,2})/);
  return m ? m[1] + '-' + m[2].padStart(2, '0') : s;
}

/**
 * 고유 ID 생성
 */
function generateId() {
  return Utilities.getUuid().substring(0, 8);
}

/**
 * ID 기준 중복 제거 (같은 ID면 뒤에 있는 행 = 최신이 이김)
 */
function dedupeById(items) {
  const map = {};
  const order = [];
  items.forEach(it => {
    const key = it.id || (it.name + '|' + (it.deadline || ''));
    if (!(key in map)) order.push(key);
    map[key] = it;
  });
  return order.map(k => map[k]);
}

/**
 * 시트 행 → 항목 객체
 */
function rowToItem(row) {
  return {
    name: row[1],
    done: row[2] === true || row[2] === 'TRUE',
    type: row[3] || '추가',
    order: row[4],
    id: row[5],
    deadline: row[6] ? (row[6] instanceof Date ? Utilities.formatDate(row[6], tz(), 'HH:mm') : String(row[6])) : null,
    priority: row[7] || null
  };
}

/**
 * 정렬: 1) 마감시간 이른 순(시간 없으면 아래) 2) 입력순 — 앱 화면 순서와 동일
 */
function sortItems(items) {
  const toMinutes = (t) => {
    if (!t) return Infinity;
    const m = String(t).match(/(\d{1,2}):(\d{2})/);
    if (!m) return Infinity;
    return parseInt(m[1], 10) * 60 + parseInt(m[2], 10);
  };
  return items.slice().sort((a, b) => {
    const da = toMinutes(a.deadline);
    const db = toMinutes(b.deadline);
    if (da !== db) return da - db;
    return (a.order || 0) - (b.order || 0);
  });
}

/**
 * 오늘로부터 N일 전 날짜 문자열
 */
function daysAgoStr(n) {
  const d = new Date();
  d.setDate(d.getDate() - n);
  return Utilities.formatDate(d, tz(), 'yyyy-MM-dd');
}

// ==========================================
// 체크리스트 시트 읽기 + 캐시
// ==========================================

/**
 * 시트 전체를 읽어 날짜별로 묶음 (from 이상 날짜만)
 */
function readDaysFromSheet(fromStr) {
  const sheet = SpreadsheetApp.getActiveSpreadsheet().getSheetByName(CHECKLIST_SHEET);
  const days = {};
  if (!sheet || sheet.getLastRow() < 2) return days;

  const lastCol = Math.max(sheet.getLastColumn(), 8);
  const data = sheet.getRange(2, 1, sheet.getLastRow() - 1, lastCol).getValues();
  const fmt = makeDateFormatter();
  data.forEach(row => {
    const d = fmt(row[0]);
    if (!d || (fromStr && d < fromStr)) return;
    (days[d] || (days[d] = [])).push(rowToItem(row));
  });
  Object.keys(days).forEach(d => { days[d] = dedupeById(days[d]); });
  return days;
}

/**
 * 캐시 재구성 (최근 CACHE_WINDOW_DAYS일). 저장과 경합하지 않도록 잠금 안에서 실행
 */
function rebuildCache() {
  const lock = LockService.getScriptLock();
  lock.waitLock(20000);
  try {
    const from = daysAgoStr(CACHE_WINDOW_DAYS);
    const days = readDaysFromSheet(from);
    const cache = CacheService.getScriptCache();
    const entries = {};
    Object.keys(days).forEach(d => { entries[DAY_PREFIX + d] = JSON.stringify(days[d]); });
    putAllChunked(cache, entries);
    // 인덱스는 마지막에 기록 (인덱스가 있으면 날짜 키도 있다는 보장)
    cache.put(IDX_KEY, JSON.stringify({ from: from, dates: Object.keys(days).sort() }), CACHE_TTL);
    return { from: from, days: days };
  } finally {
    lock.releaseLock();
  }
}

function putAllChunked(cache, entries) {
  const keys = Object.keys(entries);
  for (let i = 0; i < keys.length; i += 200) {
    const part = {};
    keys.slice(i, i + 200).forEach(k => { part[k] = entries[k]; });
    cache.putAll(part, CACHE_TTL);
  }
}

/**
 * start~end 기간의 날짜별 항목. 캐시 우선, 빠진 게 있으면 캐시 재구성
 */
function getDays(startStr, endStr) {
  const cache = CacheService.getScriptCache();
  const idxRaw = cache.get(IDX_KEY);

  if (idxRaw) {
    const idx = JSON.parse(idxRaw);
    if (startStr >= idx.from) {
      const need = idx.dates.filter(d => d >= startStr && d <= endStr);
      const got = need.length ? cache.getAll(need.map(d => DAY_PREFIX + d)) : {};
      if (need.every(d => got[DAY_PREFIX + d] != null)) {
        const out = {};
        need.forEach(d => { out[d] = JSON.parse(got[DAY_PREFIX + d]); });
        return out;
      }
    } else {
      // 캐시 범위보다 과거 → 시트 직접 조회 (드문 경우)
      return filterDays(readDaysFromSheet(startStr), startStr, endStr);
    }
  }

  if (startStr < daysAgoStr(CACHE_WINDOW_DAYS)) {
    return filterDays(readDaysFromSheet(startStr), startStr, endStr);
  }
  return filterDays(rebuildCache().days, startStr, endStr);
}

function filterDays(days, startStr, endStr) {
  const out = {};
  Object.keys(days).forEach(d => { if (d >= startStr && d <= endStr) out[d] = days[d]; });
  return out;
}

/**
 * 저장 후 해당 날짜 캐시 갱신 (인덱스가 있을 때만; 없으면 다음 조회 때 재구성)
 */
function updateDayCache(dateStr, items) {
  const cache = CacheService.getScriptCache();
  const idxRaw = cache.get(IDX_KEY);
  if (!idxRaw) return;
  const idx = JSON.parse(idxRaw);
  if (dateStr < idx.from) return;
  const set = new Set(idx.dates);
  if (items.length > 0) {
    cache.put(DAY_PREFIX + dateStr, JSON.stringify(items), CACHE_TTL);
    set.add(dateStr);
  } else {
    cache.remove(DAY_PREFIX + dateStr);
    set.delete(dateStr);
  }
  idx.dates = Array.from(set).sort();
  cache.put(IDX_KEY, JSON.stringify(idx), CACHE_TTL);
}

function clearChecklistCache() {
  CacheService.getScriptCache().remove(IDX_KEY);
}

// ==========================================
// 요청 처리
// ==========================================

/**
 * GET 요청 처리
 */
function doGet(e) {
  const action = e.parameter.action;
  let result;

  try {
    switch (action) {
      case 'getChecklist':
        result = getChecklist(e.parameter.date);
        break;
      case 'getChecklistRange':
        result = getChecklistRange(e.parameter.start, e.parameter.end);
        break;
      case 'getMonthlyPlan':
        result = getMonthlyPlan(e.parameter.yearMonth);
        break;
      case 'saveChecklist':
        result = saveChecklist(e.parameter.date, JSON.parse(e.parameter.items));
        break;
      case 'saveMonthlyPlan':
        result = saveMonthlyPlan(e.parameter.yearMonth, JSON.parse(e.parameter.items));
        break;
      case 'ping':
        result = { ok: true };
        break;
      default:
        result = { error: 'Unknown action: ' + action };
    }
  } catch (err) {
    result = { error: err.message };
  }

  return ContentService.createTextOutput(JSON.stringify(result))
    .setMimeType(ContentService.MimeType.JSON);
}

/**
 * POST 요청 처리
 */
function doPost(e) {
  let result;
  try {
    const body = JSON.parse(e.postData.contents);
    switch (body.action) {
      case 'saveChecklist':
        result = saveChecklist(body.date, body.items);
        break;
      case 'saveMonthlyPlan':
        result = saveMonthlyPlan(body.yearMonth, body.items);
        break;
      default:
        result = { error: 'Unknown action: ' + body.action };
    }
  } catch (err) {
    result = { error: err.message };
  }
  return ContentService.createTextOutput(JSON.stringify(result))
    .setMimeType(ContentService.MimeType.JSON);
}

/**
 * 특정 날짜 체크리스트
 */
function getChecklist(dateStr) {
  const days = getDays(dateStr, dateStr);
  return { date: dateStr, items: sortItems(days[dateStr] || []) };
}

/**
 * 기간 체크리스트 (통계용) — start~end 날짜의 모든 항목을 날짜별로 묶어 반환
 */
function getChecklistRange(startStr, endStr) {
  return { start: startStr, end: endStr, days: getDays(startStr, endStr) };
}

/**
 * 체크리스트 저장 (해당 날짜 전체 덮어쓰기, 8열)
 */
function saveChecklist(dateStr, items) {
  // 동시 저장 경합 방지 (연타 시 같은 날짜가 두 벌 저장되는 버그의 원인)
  const lock = LockService.getScriptLock();
  lock.waitLock(10000);
  try {
    return saveChecklistLocked(dateStr, items);
  } finally {
    lock.releaseLock();
  }
}

function saveChecklistLocked(dateStr, items) {
  const sheet = SpreadsheetApp.getActiveSpreadsheet().getSheetByName(CHECKLIST_SHEET);
  if (!sheet) {
    return { error: 'Sheet not found. Run setupSheets() first.' };
  }

  // 기존 해당 날짜 행 삭제 — 연속 구간 단위로 한 번에 (아래쪽부터)
  if (sheet.getLastRow() >= 2) {
    const data = sheet.getRange(2, 1, sheet.getLastRow() - 1, 1).getValues();
    const fmt = makeDateFormatter();
    const runs = [];   // [시작행, 개수]
    for (let i = 0; i < data.length; i++) {
      if (fmt(data[i][0]) !== dateStr) continue;
      const row = i + 2;
      const last = runs[runs.length - 1];
      if (last && last[0] + last[1] === row) last[1]++;
      else runs.push([row, 1]);
    }
    for (let r = runs.length - 1; r >= 0; r--) {
      sheet.deleteRows(runs[r][0], runs[r][1]);
    }
  }

  // 새 데이터 추가 (8열)
  const newRows = items.map((item, idx) => [
    dateStr,
    item.name,
    item.done || false,
    item.type || '추가',
    item.order !== undefined ? item.order : idx + 1,
    item.id || generateId(),
    item.deadline || '',
    item.priority || ''
  ]);
  if (newRows.length > 0) {
    sheet.getRange(sheet.getLastRow() + 1, 1, newRows.length, 8).setValues(newRows);
  }

  // 캐시 갱신 (조회 결과와 같은 형태로)
  updateDayCache(dateStr, dedupeById(newRows.map(r => ({
    name: r[1], done: r[2] === true, type: r[3], order: r[4], id: r[5],
    deadline: r[6] ? String(r[6]) : null, priority: r[7] || null
  }))));

  return { success: true, date: dateStr, count: items.length };
}

// ==========================================
// 월 계획
// ==========================================

/**
 * 월계획 시트 전체를 연월별로 읽기 (캐시)
 */
function readAllMonthlyPlans() {
  const cache = CacheService.getScriptCache();
  const raw = cache.get(MP_KEY);
  if (raw) return JSON.parse(raw);

  const sheet = SpreadsheetApp.getActiveSpreadsheet().getSheetByName(MONTHLY_PLAN_SHEET);
  const all = {};
  if (sheet && sheet.getLastRow() >= 2) {
    const data = sheet.getRange(2, 1, sheet.getLastRow() - 1, 5).getValues();
    data.forEach(row => {
      const ym = normalizeYearMonth(row[0]);
      if (!ym) return;
      (all[ym] || (all[ym] = [])).push({
        name: row[1],
        done: row[2] === true || row[2] === 'TRUE',
        order: row[3],
        id: row[4]
      });
    });
  }
  try { cache.put(MP_KEY, JSON.stringify(all), CACHE_TTL); } catch (e) {}  // 100KB 초과 시 캐시 생략
  return all;
}

/**
 * 월 계획 가져오기
 */
function getMonthlyPlan(yearMonth) {
  const all = readAllMonthlyPlans();
  const items = dedupeById(all[yearMonth] || [])
    .sort((a, b) => (a.order || 0) - (b.order || 0));
  return { yearMonth: yearMonth, items: items };
}

/**
 * 월 계획 저장 (해당 연월 전체 덮어쓰기)
 */
function saveMonthlyPlan(yearMonth, items) {
  const lock = LockService.getScriptLock();
  lock.waitLock(10000);
  try {
    return saveMonthlyPlanLocked(yearMonth, items);
  } finally {
    lock.releaseLock();
  }
}

function saveMonthlyPlanLocked(yearMonth, items) {
  const sheet = SpreadsheetApp.getActiveSpreadsheet().getSheetByName(MONTHLY_PLAN_SHEET);
  if (!sheet) {
    return { error: 'Monthly plan sheet not found. Run setupSheets() first.' };
  }

  // 기존 해당 연월 행 삭제 — 연속 구간 단위로 한 번에 (아래쪽부터)
  if (sheet.getLastRow() >= 2) {
    const data = sheet.getRange(2, 1, sheet.getLastRow() - 1, 1).getValues();
    const runs = [];
    for (let i = 0; i < data.length; i++) {
      if (normalizeYearMonth(data[i][0]) !== yearMonth) continue;
      const row = i + 2;
      const last = runs[runs.length - 1];
      if (last && last[0] + last[1] === row) last[1]++;
      else runs.push([row, 1]);
    }
    for (let r = runs.length - 1; r >= 0; r--) {
      sheet.deleteRows(runs[r][0], runs[r][1]);
    }
  }

  // 새 데이터 추가
  const newRows = items.map((item, idx) => [
    yearMonth,
    item.name,
    item.done || false,
    item.order !== undefined ? item.order : idx + 1,
    item.id || generateId()
  ]);
  if (newRows.length > 0) {
    const startRow = sheet.getLastRow() + 1;
    // 연월 열을 텍스트 서식으로 고정 — 날짜 자동변환 방지
    sheet.getRange(startRow, 1, newRows.length, 1).setNumberFormat('@');
    sheet.getRange(startRow, 1, newRows.length, 5).setValues(newRows);
  }

  // 캐시 갱신
  const cache = CacheService.getScriptCache();
  const raw = cache.get(MP_KEY);
  if (raw) {
    const all = JSON.parse(raw);
    if (newRows.length > 0) {
      all[yearMonth] = newRows.map(r => ({ name: r[1], done: r[2] === true, order: r[3], id: r[4] }));
    } else {
      delete all[yearMonth];
    }
    try { cache.put(MP_KEY, JSON.stringify(all), CACHE_TTL); } catch (e) { cache.remove(MP_KEY); }
  }

  return { success: true, yearMonth: yearMonth, count: items.length };
}

// ==========================================
// 캐시 관리 (트리거)
// ==========================================

/**
 * 시트를 직접 손으로 고치면 캐시 무효화 (단순 트리거, 설치 불필요)
 */
function onEdit(e) {
  try {
    const name = e && e.range ? e.range.getSheet().getName() : '';
    const cache = CacheService.getScriptCache();
    if (name === CHECKLIST_SHEET) cache.remove(IDX_KEY);
    else if (name === MONTHLY_PLAN_SHEET) cache.remove(MP_KEY);
  } catch (err) {}
}

/**
 * 캐시 미리 채우기 (5시간마다 자동 실행 → 6시간 캐시가 비지 않게)
 */
function warmCache() {
  rebuildCache();
  CacheService.getScriptCache().remove(MP_KEY);
  readAllMonthlyPlans();
}

/**
 * [최초 1회 수동 실행] 캐시 자동 채우기 트리거 설치
 */
function 트리거설치() {
  ScriptApp.getProjectTriggers()
    .filter(t => t.getHandlerFunction() === 'warmCache')
    .forEach(t => ScriptApp.deleteTrigger(t));
  ScriptApp.newTrigger('warmCache').timeBased().everyHours(5).create();
  warmCache();
  Logger.log('트리거 설치 + 캐시 채움 완료');
}

/**
 * 시트에 이미 쌓인 중복 행 일괄 청소 (Apps Script 편집기에서 수동 1회 실행)
 * 같은 (날짜, ID) 조합이 여러 행이면 마지막 행만 남김
 */
function cleanupDuplicates() {
  const sheet = SpreadsheetApp.getActiveSpreadsheet().getSheetByName(CHECKLIST_SHEET);
  if (!sheet || sheet.getLastRow() < 2) return;

  const lastCol = Math.max(sheet.getLastColumn(), 8);
  const data = sheet.getRange(2, 1, sheet.getLastRow() - 1, lastCol).getValues();
  const fmt = makeDateFormatter();
  const seen = {};
  const rowsToDelete = [];

  // 아래쪽(최신)부터 훑어서 처음 본 (날짜,ID)만 남기고 위쪽 중복은 삭제 대상
  for (let i = data.length - 1; i >= 0; i--) {
    if (!data[i][0]) continue;
    const key = fmt(data[i][0]) + '|' + (data[i][5] || (data[i][1] + '|' + data[i][6]));
    if (seen[key]) {
      rowsToDelete.push(i + 2);
    } else {
      seen[key] = true;
    }
  }

  // 행 번호 큰 것부터 삭제 (인덱스 밀림 방지)
  rowsToDelete.sort((a, b) => b - a);
  rowsToDelete.forEach(r => sheet.deleteRow(r));
  clearChecklistCache();
  Logger.log('중복 ' + rowsToDelete.length + '행 삭제 완료');
}

// (구글 캘린더 연동은 v3에서 제거됨 — 통계 분석으로 대체)
