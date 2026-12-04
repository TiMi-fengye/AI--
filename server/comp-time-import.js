"use strict";

const crypto = require("node:crypto");
const TYPES = new Set(["opening", "earned", "used"]);
const MAX_HOURS = 100000;

class CompTimeImportError extends Error {
  constructor(message) { super(message); this.name = "CompTimeImportError"; this.status = 400; }
}
function invalid(message) { throw new CompTimeImportError(message); }
function identifier(value) { return Number.isSafeInteger(value) && value > 0; }
function text(value, label, maximum, optional = true) {
  if (value === undefined || value === null) value = "";
  if (typeof value !== "string") invalid(label + "须为文本");
  const normalized = value.trim();
  if ((!optional && !normalized) || normalized.length > maximum || /[\u0000-\u0008\u000b\u000c\u000e-\u001f\u007f]/.test(normalized)) invalid(label + "为空、过长或含无效字符");
  return normalized;
}
function date(value) {
  if (typeof value !== "string" || !/^\d{4}-\d{2}-\d{2}$/.test(value) || value.startsWith("0000")) invalid("日期须为有效的YYYY-MM-DD");
  const parsed = new Date(value + "T00:00:00.000Z");
  if (!Number.isFinite(parsed.getTime()) || parsed.toISOString().slice(0, 10) !== value) invalid("日期不存在");
  return value;
}
function cents(value, allowZero) {
  if (typeof value !== "number" && typeof value !== "string") invalid("小时数须为数字");
  const literal = typeof value === "string" ? value.trim() : String(value);
  if (literal.length > 32 || !/^\d+(?:\.\d{1,2})?$/.test(literal)) invalid("小时数须为最多两位小数的非负数");
  const parts = literal.split("."), amount = Number(parts[0]) * 100 + Number((parts[1] || "").padEnd(2, "0"));
  if (!Number.isSafeInteger(amount) || amount > MAX_HOURS * 100 || amount < (allowZero ? 0 : 1)) invalid("期初小时数须在0至100000之间，明细须大于0且不超过100000");
  return amount;
}
function hours(value) { return value / 100; }
function sum(first, second) {
  const result = first + second;
  if (!Number.isSafeInteger(result)) invalid("小时数合计超出安全范围，请分段核对数据");
  return result;
}
// Live legacy records already accept native parseFloat values, including more
// than two decimals. Do not round those records to the import's hundredths.
function addHours(first, second) {
  if (!Number.isFinite(first) || !Number.isFinite(second)) return first + second;
  function parts(value) {
    const [coefficient, exponent = "0"] = Math.abs(value).toString().split("e");
    const [whole, fraction = ""] = coefficient.split(".");
    let units = BigInt(whole + fraction) * (value < 0 ? -1n : 1n), scale = fraction.length - Number(exponent);
    if (scale < 0) { units *= 10n ** BigInt(-scale); scale = 0; }
    return { units, scale };
  }
  const a = parts(first), b = parts(second), scale = Math.max(a.scale, b.scale);
  const units = a.units * 10n ** BigInt(scale - a.scale) + b.units * 10n ** BigInt(scale - b.scale);
  const digits = (units < 0 ? -units : units).toString().padStart(scale + 1, "0");
  return Number((units < 0 ? "-" : "") + (scale ? digits.slice(0, -scale) + "." + digits.slice(-scale) : digits));
}
function fingerprint(entry) { return crypto.createHash("sha256").update(JSON.stringify([entry.employeeId, entry.type, entry.date, entry.cents, entry.note])).digest("hex"); }
function key(entry) { return entry.sourceId ? "source:" + crypto.createHash("sha256").update(entry.sourceId).digest("hex") : "content:" + fingerprint(entry); }
function signature(entry) { return JSON.stringify([entry.employeeId, entry.type, entry.date, entry.cents, entry.sourceId, entry.note]); }
function entry(raw) {
  if (!raw || typeof raw !== "object" || Array.isArray(raw) || !identifier(raw.employeeId) || !TYPES.has(raw.type)) invalid("已有历史调休记录的人员或类型异常，请先核对");
  const result = { employeeId: raw.employeeId, type: raw.type, date: date(raw.date), cents: cents(raw.hours, raw.type === "opening"), sourceId: text(raw.sourceId, "原记录编号", 120), note: text(raw.note, "备注", 1000) };
  result.key = typeof raw.key === "string" && raw.key ? raw.key : key(result);
  return result;
}
function historyRows(history) {
  if (history === undefined) return [];
  if (!Array.isArray(history)) invalid("已有历史调休数据不是有效列表，请先核对");
  const rows = history.map(entry), keys = new Set(), sources = new Set(), openings = new Set();
  for (const row of rows) {
    if (keys.has(row.key) || row.sourceId && sources.has(row.sourceId)) invalid("已有历史调休记录存在重复编号，请先核对");
    keys.add(row.key); if (row.sourceId) sources.add(row.sourceId);
    if (row.type === "opening") {
      if (openings.has(row.employeeId)) invalid("同一人员已有多条期初余额，请先核对");
      openings.add(row.employeeId);
    }
  }
  return rows;
}
function aggregate(rows) {
  const openings = new Map(), result = new Map();
  for (const row of rows) if (row.type === "opening") openings.set(row.employeeId, row);
  for (const row of rows) {
    if (!result.has(row.employeeId)) result.set(row.employeeId, { opening: 0, earned: 0, used: 0 });
    const totals = result.get(row.employeeId), opening = openings.get(row.employeeId);
    if (row.type === "opening") totals.opening = row.cents;
    else if (!opening || row.date > opening.date) totals[row.type] = sum(totals[row.type], row.cents);
  }
  return result;
}
function compTimeTotalsByEmployee(history) {
  return new Map([...aggregate(historyRows(history))].map(([id, totals]) => [id, { openingHours: hours(totals.opening), earnedHours: hours(totals.earned), usedHours: hours(totals.used) }]));
}
function compTimeTotals(history, employeeId) {
  const grouped = aggregate(historyRows(history));
  const selected = employeeId == null ? [...grouped.values()] : [grouped.get(employeeId)].filter(Boolean);
  const result = selected.reduce((total, item) => ({ opening: sum(total.opening, item.opening), earned: sum(total.earned, item.earned), used: sum(total.used, item.used) }), { opening: 0, earned: 0, used: 0 });
  return { openingHours: hours(result.opening), earnedHours: hours(result.earned), usedHours: hours(result.used) };
}
function liveRecords(snapshot) {
  const result = [];
  for (const [collection, type] of [["overtime", "earned"], ["leaveRequests", "used"]]) {
    for (const row of Array.isArray(snapshot[collection]) ? snapshot[collection] : []) {
      if (!row || row.status !== "approved") continue;
      const leaveType = String(row.type || "").toLowerCase();
      if (type === "earned" ? String(row.overtimeType || "fee") !== "compensatory" : !(leaveType === "compensatory" || leaveType === "timeoff" || leaveType.includes("调休"))) continue;
      result.push({ employeeId: row.employeeId, type, hours: parseFloat(row.hours) || 0, source: row });
    }
  }
  return result;
}
function liveEntries(snapshot, employeeIds, issues) {
  const result = [];
  for (const item of liveRecords(snapshot)) {
    if (employeeIds && !employeeIds.has(item.employeeId) || item.hours === 0) continue;
    try {
      if (!Number.isFinite(item.hours)) invalid("该人员的系统调休小时数异常，请先核对");
      const row = item.source;
      const day = item.type === "earned" ? date(row.date) : date(typeof row.startDate === "string" ? row.startDate.slice(0, 10) : row.startDate);
      const end = item.type === "used" ? date(typeof row.endDate === "string" ? row.endDate.slice(0, 10) : row.endDate) : day;
      if (end < day) invalid("该人员的系统调休起止日期异常，请先核对");
      result.push({ employeeId: item.employeeId, type: item.type, date: day, endDate: end, hours: item.hours });
    } catch (error) {
      if (!(error instanceof CompTimeImportError) || !issues) throw error;
      issues.set(item.employeeId, "该人员的系统调休日期或小时数异常，请先核对后再导入");
    }
  }
  return result;
}
function liveAggregate(rows) {
  const result = new Map();
  for (const row of rows) {
    if (!result.has(row.employeeId)) result.set(row.employeeId, { earned: 0, used: 0 });
    const totals = result.get(row.employeeId); totals[row.type] = addHours(totals[row.type], row.hours);
  }
  return result;
}
function liveCompTimeTotals(snapshot, employeeId) {
  const selected = liveRecords(snapshot || {}).filter(row => employeeId == null || row.employeeId === employeeId);
  const result = selected.reduce((total, row) => ({ ...total, [row.type]: addHours(total[row.type], row.hours) }), { earned: 0, used: 0 });
  return { earnedHours: result.earned, usedHours: result.used };
}
function liveCompTimeTotalsByEmployee(snapshot) {
  return new Map([...liveAggregate(liveRecords(snapshot || {}))].map(([id, totals]) => [id, { earnedHours: totals.earned, usedHours: totals.used }]));
}
function tuple(row) { return JSON.stringify([row.employeeId, row.type, row.date, row.cents === undefined ? row.hours : hours(row.cents)]); }
function overlapMessage(history, live, employeeId) {
  const openings = new Map(history.filter(row => row.type === "opening").map(row => [row.employeeId, row]));
  const details = new Set(history.filter(row => row.type !== "opening" && (!openings.has(row.employeeId) || row.date > openings.get(row.employeeId).date)).map(tuple));
  for (const row of live) {
    if (employeeId != null && row.employeeId !== employeeId) continue;
    const opening = openings.get(row.employeeId);
    if (opening && row.date <= opening.date) return "期初截止日与已批准的系统调休记录重叠；请核对截止日或移除重复历史后再处理";
    if (details.has(tuple(row))) return "历史明细与已批准的系统调休记录重复；请核对并移除重复历史或更正日期后再处理";
  }
  return "";
}
function assertNoOpeningLiveOverlap(snapshot, employeeId) {
  const history = historyRows(snapshot.compTimeHistory), historicalIds = new Set(history.map(row => row.employeeId));
  const ids = employeeId == null ? historicalIds : new Set(historicalIds.has(employeeId) ? [employeeId] : []);
  const message = overlapMessage(history, liveEntries(snapshot, ids), employeeId);
  if (message) invalid(message);
  return true;
}
function persisted(row) { return { key: row.key, employeeId: row.employeeId, type: row.type, date: row.date, hours: hours(row.cents), sourceId: row.sourceId, note: row.note }; }

function planCompTimeImport(snapshot, inputRows) {
  if (!snapshot || !Array.isArray(snapshot.employees)) invalid("人员资料尚未加载，请刷新后重试");
  if (!Array.isArray(inputRows) || !inputRows.length || inputRows.length > 1000) invalid("每批须提供1至1000行历史调休记录");
  const history = historyRows(snapshot.compTimeHistory), historyTotals = aggregate(history);
  const liveTotals = liveAggregate(liveRecords(snapshot));
  const employeeNumbers = new Map(), phones = new Map(), idCounts = new Map();
  for (const person of snapshot.employees) {
    if (!person || typeof person !== "object") continue;
    idCounts.set(person.id, (idCounts.get(person.id) || 0) + 1);
    for (const [field, index] of [["employeeNo", employeeNumbers], ["phone", phones]]) {
      const value = person[field] == null ? "" : String(person[field]).trim();
      if (value) index.set(value, (index.get(value) || []).concat(person));
    }
  }
  const people = new Map();
  const candidates = inputRows.map((raw, index) => {
    const preview = { row: index + 1, status: "error", message: "", employeeId: null, employeeName: "", type: "", date: "", hours: 0, counted: false };
    const candidate = { preview, entry: null };
    try {
      if (!raw || typeof raw !== "object" || Array.isArray(raw)) invalid("记录须为表格中的一行");
      const employeeNo = text(raw.employeeNo, "工号", 80), phone = text(raw.phone, "手机号", 11), name = text(raw.name, "姓名", 100);
      if (!employeeNo && !phone) invalid("须填写工号或手机号，不能仅按姓名匹配");
      if (phone && !/^1[3-9]\d{9}$/.test(phone)) invalid("手机号须为有效的11位号码");
      const numbered = employeeNo ? employeeNumbers.get(employeeNo) || [] : null, called = phone ? phones.get(phone) || [] : null;
      if (numbered && numbered.length !== 1 || called && called.length !== 1) invalid("工号或手机号未找到唯一人员，请核对未知、重复或歧义标识");
      const person = (numbered || called)[0];
      if (numbered && called && numbered[0] !== called[0]) invalid("工号与手机号不属于同一人员");
      if (!identifier(person.id) || idCounts.get(person.id) !== 1) invalid("人员内部编号异常或重复，请联系管理员核对");
      preview.employeeId = person.id; preview.employeeName = String(person.name || "").trim();
      if (person.employeeNo != null && String(person.employeeNo).trim()) preview.employeeNo = String(person.employeeNo).trim();
      people.set(person.id, person);
      if (name && name !== preview.employeeName) invalid("姓名与工号或手机号匹配的人员不一致");
      const type = text(raw.type, "记录类型", 20, false);
      if (!TYPES.has(type)) invalid("记录类型须为opening、earned或used");
      const item = { employeeId: person.id, type, date: date(raw.date), cents: cents(raw.hours, type === "opening"), sourceId: text(raw.sourceId, "原记录编号", 120), note: text(raw.note, "备注", 1000) };
      item.key = key(item); candidate.entry = item;
      Object.assign(preview, { type, date: item.date, hours: hours(item.cents), status: "new", message: "待导入" });
    } catch (error) { if (!(error instanceof CompTimeImportError)) throw error; preview.message = error.message; }
    return candidate;
  });
  const fail = (candidate, message) => { candidate.preview.status = "error"; candidate.preview.message = message; candidate.preview.counted = false; };
  const duplicate = (candidate, message = "相同记录已存在，本次不重复计入") => { candidate.preview.status = "duplicate"; candidate.preview.message = message; };
  const liveIssues = new Map(), live = liveEntries(snapshot, new Set(people.keys()), liveIssues);
  for (const candidate of candidates) if (liveIssues.has(candidate.preview.employeeId)) fail(candidate, liveIssues.get(candidate.preview.employeeId));
  const sources = new Map(history.filter(row => row.sourceId).map(row => [row.sourceId, row]));
  const sourceGroups = new Map();
  for (const candidate of candidates) if (candidate.entry?.sourceId) sourceGroups.set(candidate.entry.sourceId, (sourceGroups.get(candidate.entry.sourceId) || []).concat(candidate));
  for (const [sourceId, group] of sourceGroups) {
    const signatures = new Set(group.map(candidate => signature(candidate.entry))), existing = sources.get(sourceId);
    if (signatures.size > 1 || existing && !signatures.has(signature(existing))) for (const candidate of group) fail(candidate, "原记录编号相同但人员、类型、日期、小时或备注不同，请核对冲突");
  }
  const existingOpenings = new Map(history.filter(row => row.type === "opening").map(row => [row.employeeId, row])), openingGroups = new Map();
  for (const candidate of candidates) if (candidate.preview.status !== "error" && candidate.entry.type === "opening") openingGroups.set(candidate.entry.employeeId, (openingGroups.get(candidate.entry.employeeId) || []).concat(candidate));
  const proposed = [], byKey = new Map(history.map(row => [row.key, row])), byContent = new Map();
  function register(item) {
    byKey.set(item.key, item); if (item.sourceId) sources.set(item.sourceId, item);
    const fingerprintKey = fingerprint(item); byContent.set(fingerprintKey, (byContent.get(fingerprintKey) || []).concat(item));
  }
  for (const row of history) register(row);
  for (const [id, group] of openingGroups) {
    const existing = existingOpenings.get(id), values = new Set(group.map(candidate => candidate.entry.date + ":" + candidate.entry.cents));
    if (values.size > 1 || existing && !values.has(existing.date + ":" + existing.cents)) { for (const candidate of group) fail(candidate, "同一人员只能保留一条期初余额，截止日或余额不同请先核对"); continue; }
    if (existing) { for (const candidate of group) duplicate(candidate, "该人员相同期初余额已存在，本次不重复导入"); continue; }
    const selected = group.slice().sort((a, b) => Number(!a.entry.sourceId) - Number(!b.entry.sourceId) || a.preview.row - b.preview.row)[0];
    const message = overlapMessage(history.concat(selected.entry), live, id);
    if (message) { for (const candidate of group) fail(candidate, message); continue; }
    proposed.push(selected); register(selected.entry);
    for (const candidate of group) if (candidate !== selected) duplicate(candidate, "本批已包含该人员的相同期初余额");
  }
  const openings = new Map(history.concat(proposed.map(candidate => candidate.entry)).filter(row => row.type === "opening").map(row => [row.employeeId, row]));
  const liveKeys = new Set(live.map(tuple));
  const details = candidates.filter(candidate => candidate.preview.status !== "error" && candidate.entry.type !== "opening").sort((a, b) => Number(!a.entry.sourceId) - Number(!b.entry.sourceId) || a.preview.row - b.preview.row);
  for (const candidate of details) {
    const item = candidate.entry, existing = item.sourceId && sources.get(item.sourceId) || byKey.get(item.key);
    const equivalent = byContent.get(fingerprint(item)) || [];
    if (existing) { if (signature(existing) === signature(item)) duplicate(candidate); else fail(candidate, "原记录编号或指纹冲突，请核对数据"); continue; }
    if ((!item.sourceId && equivalent.length) || equivalent.some(row => !row.sourceId)) { duplicate(candidate); continue; }
    const counted = !openings.has(item.employeeId) || item.date > openings.get(item.employeeId).date;
    if (counted && liveKeys.has(tuple(item))) { fail(candidate, "该明细与已批准的系统调休记录重复，请核对原记录后再导入"); continue; }
    proposed.push(candidate); register(item);
  }
  for (const candidate of candidates) {
    if (candidate.preview.status === "error") continue;
    const opening = openings.get(candidate.entry.employeeId);
    candidate.preview.counted = candidate.entry.type === "opening" || !opening || candidate.entry.date > opening.date;
    if (candidate.preview.status === "new" && !candidate.preview.counted) candidate.preview.message = "将保留明细；已包含在期初截止余额内，不再次计入";
  }
  // Existing opening/live conflicts are also refused when adding new detail.
  for (const id of people.keys()) {
    const message = overlapMessage(history, live, id);
    if (message) for (const candidate of candidates) if (candidate.preview.employeeId === id && candidate.preview.status !== "error") fail(candidate, message);
  }
  const validProposed = proposed.filter(candidate => candidate.preview.status === "new");
  const afterTotals = aggregate(history.concat(validProposed.map(candidate => candidate.entry))), affected = [];
  const net = (historical, system) => addHours(addHours(hours(sum(sum(historical?.opening || 0, historical?.earned || 0), -(historical?.used || 0))), system?.earned || 0), -(system?.used || 0));
  for (const [id, person] of people) {
    const before = net(historyTotals.get(id), liveTotals.get(id)), after = net(afterTotals.get(id), liveTotals.get(id));
    if (!Number.isFinite(before) || !Number.isFinite(after)) {
      for (const candidate of candidates) if (candidate.preview.employeeId === id) fail(candidate, "该人员的系统调休合计不是有限数值，请先核对");
      continue;
    }
    affected.push({ employeeId: id, employeeName: String(person.name || "").trim(), beforeHours: before, afterHours: after });
    if (after < -0.001) for (const candidate of validProposed) if (candidate.entry.employeeId === id) fail(candidate, "导入后该人员调休净余额仍为负数，请在同一批补齐期初或增加记录后重试");
  }
  return { rows: candidates.map(candidate => candidate.preview), people: affected, newEntries: proposed.filter(candidate => candidate.preview.status === "new").map(candidate => persisted(candidate.entry)) };
}

module.exports = { CompTimeImportError, planCompTimeImport, compTimeTotals, compTimeTotalsByEmployee, liveCompTimeTotals, liveCompTimeTotalsByEmployee, assertNoOpeningLiveOverlap };
