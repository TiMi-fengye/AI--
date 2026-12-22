"use strict";

// Historical applications use the existing application collections and approval state machine.
const crypto = require("node:crypto");
const { compTimeTotalsByEmployee, liveCompTimeTotalsByEmployee } = require("./comp-time-import");
const SIGNING_KEY = crypto.randomBytes(32);
const OVERTIME = { fee: "费用加班", compensatory: "调休加班" };
const LEAVE = {
  leave: "请假", compensatory: "调休请假", shift: "替班请假", statutoryAnnual: "法定年假",
  welfareAnnual: "福利年假", paidSick: "带薪病假", annual: "年假（外包人员）", sick: "病假（外包人员）",
  personal: "事假", marriage: "婚假", maternity: "产假", other: "其他"
};
const STATES = { approved: "已批准", rejected: "已拒绝", pending: "待审批" };
class RowError extends Error {
  constructor(message) { super(message); this.status = 400; }
}
function invalid(message) { throw new RowError(message); }
function text(value, field, max = 80) {
  if (value == null) return "";
  if (typeof value !== "string" || value.length > max || value.includes("\0")) invalid(field + "格式或长度无效");
  return value.trim();
}
function choice(value, labels, aliases, name) {
  const input = text(value, name).replace(/\(/g, "（").replace(/\)/g, "）");
  if (!input) invalid("请填写" + name);
  if (Object.hasOwn(aliases, input)) return aliases[input];
  for (const [code, label] of Object.entries(labels)) if (input === label || input === code) return code;
  invalid(name + "无效，请按模板说明填写");
}
function number(value, field) {
  const token = typeof value === "number" ? String(value) : text(value, field);
  if (!/^\d{1,6}(?:\.\d{1,2})?$/.test(token) || Number(token) <= 0) invalid(field + "须为正数，最多两位小数");
  return Number(token);
}
function indexPeople(employees) {
  const numbers = new Map(), phones = new Map(), ids = new Set(), repeated = new Set();
  for (const person of employees) {
    if (ids.has(person.id)) repeated.add(person.id);
    ids.add(person.id);
    for (const [map, value] of [[numbers, person.employeeNo], [phones, person.phone]]) {
      const key = String(value ?? "").trim();
      if (key) map.set(key, map.has(key) ? null : person);
    }
  }
  return raw => {
    const no = text(raw.employeeNo, "工号"), phone = text(raw.phone, "手机号", 11), name = text(raw.name, "姓名", 100);
    if (!no && !phone) invalid("须填写工号或手机号，不能只按姓名匹配");
    if (phone && !/^1[3-9]\d{9}$/.test(phone)) invalid("手机号须为有效的11位号码");
    if ((no && !numbers.get(no)) || (phone && !phones.get(phone))) invalid("工号或手机号未找到唯一人员");
    const person = numbers.get(no) || phones.get(phone);
    if (phone && phones.get(phone) !== person) invalid("工号和手机号属于不同人员");
    if (name && name !== String(person.name || "").trim()) invalid("姓名与匹配人员不一致");
    if (!Number.isSafeInteger(person.id) || person.id < 1 || repeated.has(person.id)) invalid("档案编号异常，请核对人员");
    return person;
  };
}
function businessRow(kind, raw, person, validateRequest) {
  const status = choice(raw.status, STATES, {
    "已通过": "approved", "审批通过": "approved", "同意": "approved", "通过": "approved", "最终批准": "approved",
    "拒绝": "rejected", "已驳回": "rejected", "驳回": "rejected", "未通过": "rejected", "审批拒绝": "rejected",
    "待审": "pending", "待审核": "pending", "待楼长审批": "pending"
  }, "审批状态");
  const item = { employeeId: person.id, reason: text(raw.reason, "原因", 2000), status,
    approvalStage: status === "pending" ? "leader" : "complete", approvalHistory: [] };
  if (kind === "overtime") {
    item.overtimeType = choice(raw.overtimeType, OVERTIME, { "费用": "fee", "调休": "compensatory" }, "加班类型");
    item.date = text(raw.date, "加班日期");
    item.hours = number(raw.hours, "加班小时数");
    if (item.date.startsWith("0000")) invalid("加班日期无效");
  } else {
    item.type = choice(raw.type, LEAVE, { "调休": "compensatory", "替班": "shift", "年假": "annual", "病假": "sick" }, "请假类型");
    item.startDate = text(raw.startDate, "开始时间").replace(" ", "T");
    item.endDate = text(raw.endDate, "结束时间").replace(" ", "T");
    item.days = (Date.parse(item.endDate.slice(0, 10)) - Date.parse(item.startDate.slice(0, 10))) / 86400000 + 1;
    item.hours = item.type === "compensatory" ? number(raw.hours, "调休小时数") : 0;
    if (item.type !== "compensatory" && raw.hours != null && !/^(?:0+(?:\.0+)?)?$/.test(String(raw.hours).trim())) invalid("非调休请假请留空调休小时数");
    if (item.type === "shift" && String(person.company || "").trim() !== "外包单位") invalid("替班请假仅限外包单位外派人员");
  }
  validateRequest(item, kind);
  if (kind === "leaveRequests" && raw.days != null && String(raw.days).trim() && number(raw.days, "请假天数") !== item.days) invalid("请假天数应按起止日期含首尾日计算");
  return item;
}
function businessKey(kind, row) {
  return JSON.stringify(kind === "overtime"
    ? [row.employeeId, row.overtimeType || "fee", row.date, Number(row.hours)]
    : [row.employeeId, row.type, row.startDate, row.endDate, Number(row.hours || 0)]);
}
function fingerprint(kind, item) {
  return crypto.createHash("sha256").update(JSON.stringify([kind, businessKey(kind, item), item.status, String(item.reason || "").trim()])).digest("hex");
}
function plan(snapshot, kind, rawRows, validateRequest) {
  if (!["overtime", "leaveRequests"].includes(kind)) invalid("导入类别无效");
  if (!Array.isArray(rawRows) || !rawRows.length || rawRows.length > 1000) invalid("每批须提供1至1000条申请");
  const match = indexPeople(snapshot.employees), ot = kind === "overtime";
  const sources = new Map(), seen = new Set(), business = new Map();
  function remember(item) {
    const meta = item.requestImport;
    if (meta?.sourceId) sources.set(meta.sourceId, meta.fingerprint);
    if (meta?.fingerprint) seen.add(meta.fingerprint);
    seen.add(fingerprint(kind, item));
    business.set(businessKey(kind, item), item);
  }
  for (const row of snapshot[kind]) remember(row);
  const history = compTimeTotalsByEmployee(snapshot.compTimeHistory), live = liveCompTimeTotalsByEmployee(snapshot);
  const cutoffs = new Map(), detail = new Map();
  for (const row of snapshot.compTimeHistory || []) {
    if (row.type === "opening") cutoffs.set(row.employeeId, row.date);
    else if (row.type === (ot ? "earned" : "used")) {
      if (!detail.has(row.employeeId)) detail.set(row.employeeId, []);
      detail.get(row.employeeId).push(row);
    }
  }
  const additions = [], balances = new Map();
  const rows = rawRows.map((raw, i) => {
    const result = { row: i + 1, status: "error", message: "" };
    try {
      if (!raw || typeof raw !== "object" || Array.isArray(raw)) invalid("申请行格式无效");
      const person = match(raw);
      result.employeeName = person.name || "";
      result.building = person.building || "";
      const item = businessRow(kind, raw, person, validateRequest);
      const sourceId = text(raw.sourceId, "原记录编号", 120), hash = fingerprint(kind, item);
      const start = ot ? item.date : item.startDate.slice(0, 10), end = ot ? start : item.endDate.slice(0, 10);
      const comp = (ot ? item.overtimeType : item.type) === "compensatory";
      result.requestStatus = STATES[item.status];
      result.type = ot ? OVERTIME[item.overtimeType] : LEAVE[item.type];
      result.duration = ot || comp ? item.hours + " 小时" : item.days + " 天";
      if (sourceId && sources.has(sourceId) && sources.get(sourceId) !== hash) invalid("原记录编号相同但内容不同，请核对");
      if (sourceId) sources.set(sourceId, hash);
      if (seen.has(hash)) return { ...result, status: "duplicate", message: "相同申请已存在，跳过" };
      if (business.has(businessKey(kind, item))) invalid("同一人员、类型和时段的申请状态或原因不一致，请核对");
      if (comp && item.status !== "rejected") {
        if (start <= cutoffs.get(person.id)) invalid("该申请已落在历史调休期初截止日内，请核对余额，避免重复入账");
        if ((detail.get(person.id) || []).some(row => row.date >= start && row.date <= end && Number(row.hours) === item.hours))
          invalid("与历史调休明细重叠，请核对后移除重复申请");
        if (item.status === "approved") {
          if (!balances.has(person.id)) {
            const h = history.get(person.id), l = live.get(person.id);
            const before = (h?.openingHours || 0) + (h?.earnedHours || 0) - (h?.usedHours || 0) + (l?.earnedHours || 0) - (l?.usedHours || 0);
            balances.set(person.id, { employeeName: person.name, before, delta: 0, affected: [] });
          }
          const balance = balances.get(person.id);
          balance.delta += Math.round(item.hours * 100) * (ot ? 1 : -1);
          balance.affected.push(result);
        }
      }
      item.requestImport = { sourceId, fingerprint: hash };
      remember(item);
      additions.push(item);
      result.status = "new";
      result.message = item.status === "pending" ? "进入楼长初审" : item.status === "rejected" ? "仅留档" : "计入已批准统计";
    } catch (error) {
      if (error.status !== 400) throw error;
      result.message = error.message;
    }
    return result;
  });
  const people = [];
  for (const { employeeName, before, delta, affected } of balances.values()) {
    const after = before + delta / 100;
    if (after < -0.001) for (const result of affected) Object.assign(result, { status: "error", message: "调休余额不足，请先核对已批准的调休加班或期初余额" });
    people.push({ employeeName, before: Number(before.toFixed(2)), after: Number(after.toFixed(2)) });
  }
  return { rows, people, additions };
}

function prepare(snapshot, kind, body, actor, preview, validateRequest, ensureBalance) {
  if (!preview && (!Number.isSafeInteger(body?.revision) || body.revision !== snapshot.revision)) {
    throw Object.assign(new Error("申请或人员资料已变化，请重新预览"), { status: 409 });
  }
  const token = crypto.createHmac("sha256", SIGNING_KEY).update(JSON.stringify([actor.username, kind, snapshot.revision, body?.rows])).digest("hex");
  if (!preview && body?.token !== token) invalid("导入内容已变化，请重新预览");
  const { rows, people, additions } = plan(snapshot, kind, body?.rows, validateRequest);
  const failed = rows.some(row => row.status === "error");
  if (preview) return { result: { revision: snapshot.revision, rows, people, token: failed ? null : token } };
  if (failed) invalid("请修正预览中的异常行后重新导入");
  const result = { revision: snapshot.revision, imported: additions.length, duplicates: rows.length - additions.length };
  if (!additions.length) return { result };
  const now = new Date().toISOString();
  let nextId = snapshot[kind].reduce((max, row) => Math.max(max, Number(row.id) + 1), Date.now());
  const months = new Set();
  for (const record of additions) {
    if (!Number.isSafeInteger(nextId)) invalid("现有申请编号异常，请核对");
    record.id = nextId++;
    record.createdAt = now;
    Object.assign(record.requestImport, { importedAt: now, importedBy: actor.username });
    if (record.status === "approved" && (kind === "overtime" ? record.overtimeType === "fee" : !["compensatory", "shift"].includes(record.type)))
      months.add((record.date || record.startDate).slice(0, 7));
  }
  const next = { ...snapshot, [kind]: snapshot[kind].concat(additions), revision: snapshot.revision + 1 };
  if (months.size) next.settlements = snapshot.settlements.filter(row => row.settlementType !== "overtime_leave" || !months.has(row.yearMonth));
  ensureBalance(next);
  result.revision = next.revision;
  return { result, next };
}
module.exports = { prepare, plan };

