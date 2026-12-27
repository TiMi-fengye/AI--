"use strict";

const fs = require("node:fs");
const path = require("node:path");
const crypto = require("node:crypto");
const zlib = require("node:zlib");
const { isIP } = require("node:net");
const { promisify } = require("node:util");
const { isDeepStrictEqual } = require("node:util");
const { AsyncLocalStorage } = require("node:async_hooks");
const approvalWorkflow = require("./approval-workflow");
const { planCompTimeImport, compTimeTotalsByEmployee, liveCompTimeTotalsByEmployee, assertNoOpeningLiveOverlap } = require("./comp-time-import");
const { createApprovalSmsSender, deliverEvent } = require("./approval-notifications");
const scrypt = promisify(crypto.scrypt);
const COOKIE = "hr_session";
const SESSION_MS = 12 * 60 * 60 * 1000;
const PROFILE_FIELDS = ["name", "employeeNo", "gender", "position", "company", "personAttribute", "workAttribute", "department", "status", "region", "room", "building", "phone", "email", "joinDate", "leaveDate", "aiProfile", "resumeData", "resumeName", "credentialData", "credentialName", "_resumeText"];
const BUILDING_SUPPORT_PROFILE_FIELDS = new Set(["id", "createdAt", "updatedAt", ...PROFILE_FIELDS]);
const COLLECTIONS = ["employees", "attendance", "leaveRequests", "overtime", "settlements", "departments", "updateLogs", "performance"];
const PHONE = /^1[3-9]\d{9}$/;
const ORGANIZATION_OPTIONS = {
  companies: "company", personAttributes: "personAttribute", workAttributes: "workAttribute",
  positions: "position", departments: "department", statuses: "status",
  buildings: "building", regions: "region", rooms: "room"
};

class HttpError extends Error {
  constructor(status, message) { super(message); this.status = status; }
}
function fail(status, message) { throw new HttpError(status, message); }
function clone(value) { return JSON.parse(JSON.stringify(value)); }
function text(value) { return typeof value === "string" ? value.trim() : ""; }
function positiveId(value) { return Number.isSafeInteger(value) && value > 0; }
function emptySnapshot() {
  return { employees: [], attendance: [], leaveRequests: [], overtime: [], settlements: [], departments: [], updateLogs: [], performance: [], orgStructure: { id: 1, name: "组织架构", type: "company", children: [] }, revision: 0 };
}
function normalizeSnapshot(value) {
  const snapshot = { ...emptySnapshot(), ...(value || {}) };
  for (const key of COLLECTIONS) if (!Array.isArray(snapshot[key])) snapshot[key] = [];
  snapshot.revision = Number.isSafeInteger(snapshot.revision) ? snapshot.revision : 0;
  return snapshot;
}
function publicUser(username, user) {
  return { username, name: user.name || username, role: user.role, employeeId: user.employeeId || null, phone: user.phone || "", buildings: ["leader", "building_support"].includes(user.role) && Array.isArray(user.buildings) ? user.buildings.slice() : [], regions: user.role === "region_manager" && Array.isArray(user.regions) ? user.regions.slice() : [] };
}
function visibleEmployees(snapshot, user) {
  if (user.role === "admin") return snapshot.employees;
  if (user.role === "leader") return snapshot.employees.filter(e => user.buildings.includes(e.building) && !!e.building);
  if (user.role === "building_support") return snapshot.employees.filter(e => e.id === user.employeeId || (e.building && (user.buildings || []).includes(e.building)));
  if (user.role === "region_manager") return snapshot.employees.filter(e => e.id === user.employeeId || (e.region && (user.regions || []).includes(e.region)));
  return snapshot.employees.filter(e => e.id === user.employeeId);
}
function scopedSnapshot(input, user) {
  const snapshot = normalizeSnapshot(input);
  if (user.role === "admin") { const result = clone(snapshot); delete result.approvalOutbox; return result; }
  const employees = visibleEmployees(snapshot, user);
  const ids = new Set(employees.map(e => e.id));
  const result = emptySnapshot();
  result.employees = clone(employees);
  if (user.role === "region_manager") result.employees = result.employees.map(employee => employee.id === user.employeeId ? employee : Object.fromEntries(["id", "name", "department", "building", "region", "position"].filter(key => employee[key] !== undefined).map(key => [key, employee[key]])));
  if (user.role === "building_support") result.employees = result.employees.map(employee => employee.id === user.employeeId ? employee : Object.fromEntries(Object.entries(employee).filter(([key]) => BUILDING_SUPPORT_PROFILE_FIELDS.has(key))));
  result.overtime = clone(snapshot.overtime.filter(r => user.role === "building_support" ? r.employeeId === user.employeeId : ids.has(r.employeeId)));
  result.leaveRequests = clone(snapshot.leaveRequests.filter(r => ids.has(r.employeeId)));
  for (const list of [result.overtime, result.leaveRequests]) {
    for (const row of list) if (row.requestImport) row.requestImport = true;
  }
  if (Array.isArray(snapshot.compTimeHistory)) {
    result.compTimeHistory = snapshot.compTimeHistory
      .filter(row => user.role === "building_support" ? row.employeeId === user.employeeId : ids.has(row.employeeId))
      .map(({ employeeId, date, type, hours, note }) => ({ employeeId, date, type, hours, note: employeeId === user.employeeId ? note : "" }));
  }
  result.revision = snapshot.revision;
  if (user.role === "leader") {
    result.attendance = clone(snapshot.attendance.filter(r => ids.has(r.employeeId)));
    result.performance = clone(snapshot.performance.filter(r => ids.has(r.employeeId)));
    result.departments = [...new Set(employees.map(e => e.department).filter(Boolean))];
    result.updateLogs = clone(snapshot.updateLogs.filter(r => user.buildings.includes(r.building) && !!r.building));
    result.settlements = snapshot.settlements.filter(s => Array.isArray(s.records)).map(s => {
      const records = s.records.filter(r => ids.has(r.employeeId));
      const totalOtPay = records.reduce((sum, r) => sum + (Number(r.otPay) || 0), 0);
      const totalLvDeduct = records.reduce((sum, r) => sum + (Number(r.lvDeduct) || 0), 0);
      return { ...clone(s), records: clone(records), totalEmployees: records.length, totalOtPay, totalLvDeduct, totalFee: totalOtPay - totalLvDeduct };
    });
  } else {
    // 普通人员只接收个人资料和申请/小时数据，不传费用与其他管理模块内容。
    for (const record of result.overtime) { delete record.otPay; delete record.otRate; }
    for (const record of result.leaveRequests) { delete record.lvDeduct; delete record.lvRate; }
  }
  return result;
}
function profileData(input, allowed = PROFILE_FIELDS) {
  const output = {};
  for (const field of allowed) {
    if (Object.prototype.hasOwnProperty.call(input, field)) {
      if (typeof input[field] !== "string") fail(400, "人员表单字段格式错误");
      const max = field === "employeeNo" ? 80 : (field.endsWith("Data") ? 8 * 1024 * 1024 : (field === "_resumeText" || field === "aiProfile" ? 50000 : 1000));
      if (input[field].length > max) fail(400, "人员表单字段内容过长");
      output[field] = input[field].trim();
    }
  }
  if (output.email && !/^[^\s@]+@[^\s@]+\.[^\s@]+$/.test(output.email)) fail(400, "邮箱格式不正确");
  if (output.phone && !PHONE.test(output.phone)) fail(400, "请输入有效的11位手机号");
  return output;
}
function validateRows(rows, label, employeeIds) {
  const ids = new Set();
  for (const row of rows) {
    if (!row || typeof row !== "object" || !positiveId(row.id) || ids.has(row.id)) fail(400, label + "编号无效或重复");
    ids.add(row.id);
    if (employeeIds && !employeeIds.has(row.employeeId)) fail(403, "记录关联了无权访问的人员");
  }
}
function leaveTimestamp(value) {
  if (typeof value !== "string" || !/^\d{4}-\d{2}-\d{2}(?:T\d{2}:\d{2})?$/.test(value) || value.slice(0, 4) === "0000") return null;
  // Treat the supplied components as wall-clock values; do not apply the host timezone.
  const date = new Date(value.length === 10 ? value + "T00:00:00.000Z" : value + ":00.000Z");
  return Number.isFinite(date.getTime()) && date.toISOString().slice(0, value.length) === value ? date.getTime() : null;
}
function validateRequest(record, kind) {
  if (!["pending", "approved", "rejected"].includes(record.status)) fail(400, "申请状态无效");
  if (kind === "overtime") {
    const date = new Date(record.date);
    if (!/^\d{4}-\d{2}-\d{2}$/.test(record.date || "") || !Number.isFinite(date.getTime()) || date.toISOString().slice(0, 10) !== record.date || !Number.isFinite(Number(record.hours)) || Number(record.hours) <= 0 || Number(record.hours) > 24) fail(400, "加班日期或小时数无效");
    if (!["fee", "compensatory"].includes(record.overtimeType || "fee")) fail(400, "加班类型无效");
  } else {
    if (!["leave", "compensatory", "shift", "sick", "personal", "annual", "statutoryAnnual", "welfareAnnual", "paidSick", "marriage", "maternity", "other"].includes(record.type)) fail(400, "请假类型无效");
    const start = leaveTimestamp(record.startDate), end = leaveTimestamp(record.endDate);
    if (start === null || end === null || record.startDate.length !== record.endDate.length || end < start || (record.startDate.length > 10 && end === start)) fail(400, "请假起止日期或时间无效");
    if (!Number.isFinite(Number(record.days)) || Number(record.days) <= 0 || Number(record.days) > 3660) fail(400, "请假天数无效");
    if (record.type === "compensatory" && (!Number.isFinite(Number(record.hours)) || Number(record.hours) <= 0)) fail(400, "调休小时数无效");
  }
}
function requestBusinessData(record, kind) {
  const fields = kind === "overtime" ? ["id", "employeeId", "date", "hours", "reason", "status", "overtimeType"] : ["id", "employeeId", "type", "startDate", "endDate", "days", "hours", "reason", "status"];
  const result = {};
  for (const key of fields) if (record[key] !== undefined) result[key] = record[key];
  // 旧数据可能没有这些缺省字段。浏览器计算费用不会形成业务内容变更。
  if (kind === "overtime") result.overtimeType = result.overtimeType || "fee";
  result.reason = result.reason || "";
  if (result.hours !== undefined) result.hours = Number(result.hours) || 0;
  if (kind === "leaveRequests") { result.hours = Number(result.hours) || 0; result.days = Number(result.days) || 0; }
  return result;
}
function ensureBalance(snapshot) {
  const balance = new Map();
  const historyTotals = compTimeTotalsByEmployee(snapshot.compTimeHistory);
  if (historyTotals.size) {
    const ids = new Set(snapshot.employees.map(employee => employee.id));
    const liveTotals = liveCompTimeTotalsByEmployee(snapshot);
    for (const [employeeId, totals] of historyTotals) {
      if (!ids.has(employeeId)) fail(409, "人员仍关联历史调休记录，无法删除人员档案");
      const live = liveTotals.get(employeeId);
      const remaining = totals.openingHours + totals.earnedHours - totals.usedHours + (live?.earnedHours || 0) - (live?.usedHours || 0);
      if (!Number.isFinite(remaining) || remaining < -0.001) fail(400, "已批准的调休小时数超过可用余额");
    }
    assertNoOpeningLiveOverlap(snapshot);
  }
  for (const row of snapshot.overtime) if (!historyTotals.has(row.employeeId) && row.status === "approved" && row.overtimeType === "compensatory") balance.set(row.employeeId, (balance.get(row.employeeId) || 0) + (Number(row.hours) || 0));
  for (const row of snapshot.leaveRequests) if (!historyTotals.has(row.employeeId) && row.status === "approved" && row.type === "compensatory") balance.set(row.employeeId, (balance.get(row.employeeId) || 0) - (Number(row.hours) || 0));
  if ([...balance.values()].some(value => value < -0.001)) fail(400, "已批准的调休小时数超过可用余额");
}
function mergeBuildingSupportSnapshot(current, incoming, user) {
  const visible = visibleEmployees(current, user), ids = new Set(visible.map(employee => employee.id));
  const buildings = Array.isArray(user.buildings) ? user.buildings : [];
  validateRows(incoming.employees, "人员");
  if (incoming.employees.length !== visible.length || incoming.employees.some(employee => !ids.has(employee.id))) fail(403, "综合岗只能编辑授权楼栋的既有人员，不能新增或删除人员");
  const next = clone(current);
  for (const employee of incoming.employees) {
    const old = current.employees.find(row => row.id === employee.id);
    if (Object.hasOwn(employee, "building") && employee.building !== old.building && (text(employee.building) || text(old.building))) fail(403, "综合岗不能迁入、迁出或变更人员楼栋");
    if (employee.id === user.employeeId && employee.phone !== undefined && employee.phone !== old.phone) fail(403, "登录手机号请联系管理员变更");
    for (const field of Object.keys(employee)) if (!PROFILE_FIELDS.includes(field) && field !== "id" && field !== "updatedAt" && !isDeepStrictEqual(employee[field], old[field])) fail(403, "综合岗无权修改人员的系统字段");
    const changes = Object.fromEntries(PROFILE_FIELDS.filter(field => Object.hasOwn(employee, field) && !isDeepStrictEqual(employee[field], old[field]) && !(old[field] == null && employee[field] === "") && !(field === "building" && !text(employee[field]) && !text(old[field]))).map(field => [field, employee[field]]));
    const cleared = {};
    for (const field of ["resumeData", "resumeName", "credentialData", "credentialName"]) if (changes[field] === null) { cleared[field] = null; delete changes[field]; }
    const profile = { ...profileData(changes), ...cleared };
    if (Object.hasOwn(profile, "name") && !text(profile.name)) fail(400, "姓名不能为空");
    if (Object.keys(profile).length) next.employees = next.employees.map(row => row.id === employee.id ? { ...row, ...profile, updatedAt: new Date().toISOString() } : row);
  }
  for (const key of ["attendance", "performance"]) {
    if (incoming[key] !== undefined && (!Array.isArray(incoming[key]) || incoming[key].length)) fail(403, "综合岗无权维护考勤或绩效记录");
  }
  for (const key of ["overtime", "leaveRequests"]) {
    if (incoming[key] === undefined) continue;
    const rows = incoming[key];
    if (!Array.isArray(rows)) fail(400, "申请记录格式无效");
    validateRows(rows, key, key === "overtime" ? new Set(user.employeeId ? [user.employeeId] : []) : ids);
    const oldRows = current[key], visibleOld = oldRows.filter(row => key === "overtime" ? row.employeeId === user.employeeId : ids.has(row.employeeId));
    const retained = new Set(rows.map(row => row.id));
    if (visibleOld.some(row => !retained.has(row.id))) fail(403, "综合岗不能删除已有申请");
    const oldById = new Map(oldRows.map(row => [row.id, row]));
    for (const row of rows) {
      const old = oldById.get(row.id);
      if (old) {
        if (!visibleOld.some(record => record.id === old.id) || row.employeeId !== old.employeeId) fail(403, "综合岗不能变更申请人员或维护其他楼栋记录");
        const changed = !isDeepStrictEqual(requestBusinessData(row, key), requestBusinessData(old, key));
        const employee = current.employees.find(person => person.id === old.employeeId);
        const editable = key === "leaveRequests" && old.status === "pending" && (old.approvalStage == null || old.approvalStage === "leader") && (old.approvalHistory == null || Array.isArray(old.approvalHistory) && !old.approvalHistory.length) && employee && employee.building && buildings.includes(employee.building);
        if (changed && !editable) fail(403, "综合岗只能编辑本楼栋尚未初审的请假申请");
        if (changed) {
          validateRequest(row, key);
          next[key] = next[key].map(record => record.id === row.id ? { ...record, ...requestBusinessData(row, key) } : record);
        }
      } else {
        if (row.employeeId !== user.employeeId || row.status !== "pending") fail(403, "综合岗只能为自己提交新的待审批申请");
        validateRequest(row, key);
        next[key].push({ ...requestBusinessData(row, key), status: "pending", approvalStage: "leader", approvalHistory: [], createdAt: new Date().toISOString() });
      }
    }
  }
  ensureBalance(next);
  next.revision = current.revision + 1;
  return next;
}
const PROFILE_FILES = ["resumeData", "credentialData", "_resumeText"];
function deferredView(input, user) {
  // Always apply role and field restrictions before exposing even file presence.
  const result = scopedSnapshot(input, user);
  for (const employee of result.employees) {
    delete employee._deferredFiles;
    const keys = PROFILE_FILES.filter(key => typeof employee[key] === "string" && employee[key]);
    if (keys.length) employee._deferredFiles = keys;
    for (const key of keys) delete employee[key];
  }
  return result;
}
function retainFiles(input, incoming, user) {
  if (!Array.isArray(incoming?.employees)) return;
  const current = normalizeSnapshot(input);
  const allowed = new Map(visibleEmployees(current, user).map(employee => [employee.id, employee]));
  for (const employee of incoming.employees) {
    if (!employee || !Object.hasOwn(employee, "_deferredFiles")) continue;
    const saved = allowed.get(employee.id);
    if (!saved || (user.role === "region_manager" && user.employeeId !== employee.id)) fail(403, "无权保留此人员附件");
    if (incoming.revision !== current.revision) fail(409, "数据已更新，请刷新后重试");
    if (!Array.isArray(employee._deferredFiles) || employee._deferredFiles.length > PROFILE_FILES.length) fail(400, "附件信息无效");
    for (const key of employee._deferredFiles) {
      if (!PROFILE_FILES.includes(key)) fail(400, "附件字段无效");
      if (Object.hasOwn(employee, key)) continue; // Explicit replace or delete.
      if (typeof saved[key] !== "string" || !saved[key]) fail(409, "人员附件已变化，请刷新后重试");
      employee[key] = saved[key];
    }
    delete employee._deferredFiles;
  }
}
function mergeSnapshot(input, incoming, user) {
  const current = normalizeSnapshot(input);
  if (!incoming || !Array.isArray(incoming.employees)) fail(400, "快照格式无效");
  if (incoming.revision !== undefined && incoming.revision !== current.revision) fail(409, "数据已更新，请刷新后重试");
  if (user.role === "building_support" && !Number.isSafeInteger(incoming.revision)) fail(409, "综合岗保存须携带当前数据版本，请刷新后重试");
  incoming = approvalWorkflow.protectSnapshot(current, incoming);
  // Only the import endpoint may write source identifiers and operator metadata.
  for (const kind of ["overtime", "leaveRequests"]) {
    if (!Array.isArray(incoming[kind])) continue;
    const original = new Map(current[kind].map(row => [row.id, row]));
    for (const row of incoming[kind]) {
      const saved = original.get(row.id);
      if (saved?.requestImport) {
        if (saved.employeeId !== row.employeeId) fail(403, "不能变更导入申请的人员");
        row.requestImport = saved.requestImport;
      } else delete row.requestImport;
    }
  }
  if (user.role === "building_support") return mergeBuildingSupportSnapshot(current, incoming, user);
  if (user.role === "region_manager") {
    const visible = scopedSnapshot(current, user);
    const sameRecords = (first, second, key) => first.length === second.length && first.every(record => second.some(old => old.id === record.id && isDeepStrictEqual(requestBusinessData(record, key), requestBusinessData(old, key))));
    const foreignEmployees = visible.employees.filter(employee => employee.id !== user.employeeId);
    const supplied = incoming.employees.filter(employee => employee.id !== user.employeeId);
    if (supplied.length !== foreignEmployees.length || supplied.some(employee => !foreignEmployees.some(old => old.id === employee.id && isDeepStrictEqual(employee, old)))) fail(403, "区域经理只能维护本人资料，不能维护区域人员");
    for (const key of ["overtime", "leaveRequests"]) {
      if (Array.isArray(incoming[key]) && !sameRecords(incoming[key].filter(record => record.employeeId !== user.employeeId), visible[key].filter(record => record.employeeId !== user.employeeId), key)) fail(403, "区域经理只能通过审批操作处理区域申请");
    }
    if ((incoming.attendance || []).length || (incoming.performance || []).length) fail(403, "区域经理无权维护考勤或绩效");
    const own = { ...incoming, employees: incoming.employees.filter(employee => employee.id === user.employeeId), attendance: [], performance: [] };
    for (const key of ["overtime", "leaveRequests"]) if (Array.isArray(own[key])) own[key] = own[key].filter(record => record.employeeId === user.employeeId);
    return mergeSnapshot(current, own, { ...user, role: "user" });
  }
  if (user.role === "admin") {
    const next = normalizeSnapshot(incoming);
    delete next.compTimeHistory;
    if (Array.isArray(current.compTimeHistory)) next.compTimeHistory = current.compTimeHistory;
    validateRows(next.employees, "人员");
    next.employees = next.employees.map(employee => ({ ...employee, ...profileData(employee, ["employeeNo"]) }));
    const ids = new Set(next.employees.map(e => e.id));
    for (const key of ["attendance", "overtime", "leaveRequests"]) validateRows(next[key], key, ids);
    for (const key of ["overtime", "leaveRequests"]) next[key].forEach(r => validateRequest(r, key));
    ensureBalance(next);
    next.revision = current.revision + 1;
    return next;
  }
  const next = clone(current);
  const visible = visibleEmployees(current, user);
  const ids = new Set(visible.map(e => e.id));
  const allIds = new Set(current.employees.map(e => e.id));
  validateRows(incoming.employees, "人员");
  if (user.role === "user") {
    if (incoming.employees.length !== visible.length || incoming.employees.some(e => !ids.has(e.id))) fail(403, "只能维护自己的人员资料，不能新建或删除人员");
    for (const employee of incoming.employees) {
      const old = current.employees.find(e => e.id === employee.id);
      if (employee.phone !== undefined && employee.phone !== old.phone) fail(403, "登录手机号请联系管理员变更");
      const profile = profileData(employee);
      if (!text(profile.name)) fail(400, "姓名不能为空");
      next.employees = next.employees.map(e => e.id === old.id ? { ...e, ...profile, updatedAt: new Date().toISOString() } : e);
    }
  } else {
    for (const employee of incoming.employees) {
      if (!user.buildings.includes(employee.building) || !employee.building) fail(403, "只能维护所负责楼栋内的人员");
      if (allIds.has(employee.id) && !ids.has(employee.id)) fail(403, "不能维护其他楼栋人员");
      if (!text(employee.name)) fail(400, "姓名不能为空");
    }
    next.employees = current.employees.filter(e => !ids.has(e.id)).concat(incoming.employees.map(e => {
      const old = current.employees.find(item => item.id === e.id);
      return { ...(old || {}), ...profileData(e), id: e.id, createdAt: old ? old.createdAt : new Date().toISOString(), updatedAt: new Date().toISOString() };
    }));
  }
  const newIds = new Set(incoming.employees.map(e => e.id));
  for (const key of ["overtime", "leaveRequests", "attendance", "performance"]) {
    const rows = incoming[key];
    if (!Array.isArray(rows)) continue;
    validateRows(rows, key, newIds);
    const oldRows = current[key];
    if (user.role === "user") {
      if (key === "attendance" || key === "performance") {
        if (rows.length) fail(403, "无权修改此模块");
        continue;
      }
      const ownOld = oldRows.filter(r => ids.has(r.employeeId));
      const byId = new Map(rows.map(r => [r.id, r]));
      if (ownOld.some(r => !byId.has(r.id))) fail(403, "不能删除已有申请");
      for (const record of ownOld) {
        if (!isDeepStrictEqual(requestBusinessData(record, key), requestBusinessData(byId.get(record.id), key))) fail(403, "不能修改或审批已有申请");
      }
      const oldIds = new Set(oldRows.map(r => r.id));
      const additions = rows.filter(r => !ownOld.some(old => old.id === r.id));
      for (const record of additions) {
        if (oldIds.has(record.id)) fail(403, "申请编号冲突，请重试");
        if (record.employeeId !== user.employeeId || record.status !== "pending") fail(403, "只能为自己提交待审批申请");
        validateRequest(record, key);
      }
      next[key] = oldRows.concat(additions.map(record => ({ ...requestBusinessData(record, key), status: "pending", approvalStage: "leader", approvalHistory: [], createdAt: new Date().toISOString() })));
    } else {
      for (const row of rows) {
        const old = oldRows.find(r => r.id === row.id);
        if (old && !ids.has(old.employeeId)) fail(403, "不能修改其他楼栋记录");
        if (key === "overtime" || key === "leaveRequests") validateRequest(row, key);
      }
      next[key] = oldRows.filter(r => !ids.has(r.employeeId)).concat(clone(rows));
    }
  }
  // 考勤、加班和请假记录仅管理员可删除，不能通过移除人员间接删除。
  const keptIds = new Set(next.employees.map(e => e.id));
  for (const key of ["overtime", "leaveRequests", "attendance"]) {
    const keptRecords = new Set(next[key].map(r => r.id));
    if (current[key].some(r => !keptRecords.has(r.id) || (allIds.has(r.employeeId) && !keptIds.has(r.employeeId)))) fail(403, "仅管理员可删除考勤、加班或请假记录；关联人员请联系管理员处理");
  }
  // 历史孤儿考勤记录保留原样，绩效仍沿用原来的人员清理规则。
  next.performance = next.performance.filter(r => keptIds.has(r.employeeId));
  ensureBalance(next);
    next.settlements = []; // 派生结算缓存失效，按保留的业务数据重新计算。
  next.revision = current.revision + 1;
  return next;
}
function acceptsGzip(value) {
  if (typeof value !== "string") return false;
  let explicit = null, wildcard = null;
  for (const entry of value.toLowerCase().split(",")) {
    const parts = entry.trim().split(";").map(part => part.trim());
    if (!["gzip", "*"].includes(parts[0])) continue;
    let quality = 1;
    if (parts.length > 1) {
      const match = parts.length === 2 && /^q=(0(?:\.\d{0,3})?|1(?:\.0{0,3})?)$/.exec(parts[1]);
      quality = match ? Number(match[1]) : 0;
    }
    if (parts[0] === "gzip") explicit = explicit === null ? quality : Math.min(explicit, quality);
    else wildcard = wildcard === null ? quality : Math.min(wildcard, quality);
  }
  return (explicit === null ? wildcard : explicit) > 0;
}
let jsonGzipInFlight = 0;
function sendJson(res, status, value) {
  if (res.destroyed || res.writableEnded) return;
  const body = JSON.stringify(value);
  const vary = String(res.getHeader && res.getHeader("Vary") || "").split(",").map(item => item.trim()).filter(Boolean);
  if (!vary.some(item => item === "*" || item.toLowerCase() === "accept-encoding")) vary.push("Accept-Encoding");
  const headers = { "Content-Type": "application/json; charset=utf-8", "Cache-Control": "no-store", "X-Content-Type-Options": "nosniff", Vary: vary.join(", ") };
  // Authentication and role-scoped business responses never receive validators
  // or enter the shared static cache, even when their wire body is compressed.
  if (typeof res.removeHeader === "function") { res.removeHeader("ETag"); res.removeHeader("Last-Modified"); }
  const finish = (data, compressed) => {
    if (res.destroyed || res.writableEnded || res.headersSent) return;
    res.writeHead(status, { ...headers, ...(compressed ? { "Content-Encoding": "gzip" } : {}), "Content-Length": Buffer.byteLength(data) });
    res.end(res.req && res.req.method === "HEAD" ? undefined : data);
  };
  if (Buffer.byteLength(body) < 1024 || !acceptsGzip(res.req && res.req.headers["accept-encoding"]) || jsonGzipInFlight >= 4) {
    finish(body, false); return;
  }
  jsonGzipInFlight++;
  zlib.gzip(body, { level: zlib.constants.Z_BEST_SPEED }, (error, compressed) => {
    jsonGzipInFlight--;
    if (error) {
      console.warn("JSON response compression failed; using the original response");
      finish(body, false);
    } else finish(compressed, true);
  });
}
function readJson(req, limit = 20 * 1024 * 1024) {
  return new Promise((resolve, reject) => {
    let size = 0, chunks = [], oversized = false;
    req.on("data", chunk => {
      size += chunk.length;
      if (size > limit) { if (!oversized) reject(new HttpError(413, "请求内容过大")); oversized = true; chunks = []; }
      else if (!oversized) chunks.push(chunk);
    });
    req.on("end", () => {
      if (oversized) return;
      try { const value = chunks.length ? JSON.parse(Buffer.concat(chunks).toString("utf8")) : {}; if (!value || typeof value !== "object" || Array.isArray(value)) throw new Error(); resolve(value); }
      catch { reject(new HttpError(400, "请求 JSON 格式错误")); }
    });
    req.on("error", reject);
  });
}
function checkOrigin(req) {
  if (["GET", "HEAD", "OPTIONS"].includes(req.method)) return;
  if (req.headers["sec-fetch-site"] === "cross-site") fail(403, "不接受跨站请求");
  if (req.headers.origin) {
    let origin; try { origin = new URL(req.headers.origin); } catch { fail(403, "请求来源无效"); }
    if (origin.host.toLowerCase() !== String(req.headers.host || "").toLowerCase()) fail(403, "不接受跨站请求");
  }
  if (!String(req.headers["content-type"] || "").toLowerCase().startsWith("application/json")) fail(415, "请使用 application/json 请求");
}
function isLocalSetup(req) {
  const local = address => ["127.0.0.1", "::1", "::ffff:127.0.0.1"].includes(address);
  let hostname; try { hostname = new URL("http://" + req.headers.host).hostname; } catch { return false; }
  return local(req.socket.remoteAddress) && ["localhost", "127.0.0.1", "[::1]"].includes(hostname) && (!req.headers["x-forwarded-for"] || String(req.headers["x-forwarded-for"]).split(",").every(address => local(address.trim())));
}
async function hashPassword(password) {
  const salt = crypto.randomBytes(16).toString("hex");
  return { salt, hash: (await scrypt(password, salt, 64)).toString("hex") };
}
async function validPassword(password, user) {
  if (!user || !user.passwordHash || !user.passwordSalt) return false;
  const actual = await scrypt(password, user.passwordSalt, 64);
  const expected = Buffer.from(user.passwordHash, "hex");
  return expected.length === actual.length && crypto.timingSafeEqual(expected, actual);
}
function validatePassword(password, minimum = 8) {
  if (typeof password !== "string" || password.length < minimum || password.length > 256) fail(400, "密码长度应为" + minimum + "至256位");
}
function writeAtomic(file, value) {
  fs.mkdirSync(path.dirname(file), { recursive: true });
  const temp = file + ".tmp";
  fs.writeFileSync(temp, JSON.stringify(value, null, 2), { mode: 0o600 });
  fs.renameSync(temp, file);
}
function organizationStrings(values, label) {
  if (!Array.isArray(values) || values.length > 1000 || values.some(value => typeof value !== "string" || value.length > 200)) fail(400, label + "选项格式无效");
  return [...new Set(values.map(value => value.trim()).filter(Boolean))];
}
const PERSONNEL_EXPORT_FIELDS = [
  ["employeeNo", "工号"], ["name", "姓名"], ["gender", "性别"],
  ["position", "工作岗位"], ["company", "人员性质"], ["personAttribute", "人员属性"],
  ["workAttribute", "工作属性"], ["department", "部门"], ["status", "状态"],
  ["region", "区域"], ["room", "机房"], ["building", "楼栋"],
  ["phone", "手机号"], ["email", "邮箱"], ["joinDate", "入职日期"],
  ["leaveDate", "离职日期"], ["aiProfile", "人员简介"], ["resumeName", "简历文件名"],
  ["credentialName", "证件文件名"], ["_resumeText", "简历提取文本"]
];
function personnelExport(input, actor) {
  const snapshot = normalizeSnapshot(input);
  const fields = PERSONNEL_EXPORT_FIELDS.map(([key, label]) => ({ key, label }));
  const buildings = actor.role === "leader" && Array.isArray(actor.buildings)
    ? [...new Set(actor.buildings.filter(building => typeof building === "string" && building.trim()))] : [];
  const rows = actor.role === "admin" ? snapshot.employees
    : snapshot.employees.filter(employee => employee && typeof employee.building === "string" && employee.building.trim() && buildings.includes(employee.building));
  const employees = rows.filter(employee => employee && typeof employee === "object" && !Array.isArray(employee)).map(employee => {
    const result = { id: positiveId(employee.id) ? employee.id : null };
    for (const { key } of fields) {
      const value = employee[key];
      // Export only scalar form values. Unknown and nested legacy metadata must
      // never expose credentials or arbitrary business objects in the download.
      result[key] = typeof value === "string" ? value
        : typeof value === "number" && Number.isFinite(value) ? String(value)
        : typeof value === "boolean" ? String(value) : "";
    }
    for (const key of ["resumeData", "credentialData"]) result[key] = typeof employee[key] === "string" ? employee[key] : "";
    return result;
  });
  return { ok: true, generatedAt: new Date().toISOString(), scope: { role: actor.role, buildings }, fields, employees };
}
function organizationSettings(value) {
  if (!value || typeof value !== "object" || Array.isArray(value) || (value.schemaVersion !== undefined && value.schemaVersion !== 1)) fail(400, "组织配置格式无效");
  if (value.revision !== undefined && (!Number.isSafeInteger(value.revision) || value.revision < 0)) fail(400, "组织配置版本无效");
  if (value.options !== undefined && (!value.options || typeof value.options !== "object" || Array.isArray(value.options))) fail(400, "组织下拉选项格式无效");
  const options = {};
  for (const key of Object.keys(ORGANIZATION_OPTIONS)) {
    if (value.options && Object.prototype.hasOwnProperty.call(value.options, key)) options[key] = organizationStrings(value.options[key], key);
  }
  const result = { schemaVersion: 1, revision: value.revision || 0, options };
  if (Object.prototype.hasOwnProperty.call(value, "buildingLeaders")) {
    if (!Array.isArray(value.buildingLeaders) || value.buildingLeaders.length > 1000) fail(400, "楼栋负责人格式无效");
    const seen = new Set();
    result.buildingLeaders = value.buildingLeaders.map(row => {
      if (!row || typeof row !== "object" || Array.isArray(row) || typeof row.building !== "string" || !row.building.trim() || row.building.length > 200 || seen.has(row.building.trim())) fail(400, "楼栋负责人格式无效或楼栋重复");
      const leaders = Array.isArray(row.leaders) ? organizationStrings(row.leaders, "楼栋负责人").join("、") : row.leaders;
      if (typeof leaders !== "string" || leaders.length > 2000) fail(400, "楼栋负责人名称格式无效");
      seen.add(row.building.trim());
      return { building: row.building.trim(), leaders: leaders.trim() };
    });
  }
  return result;
}
function createAuthService({ dataDir, readSnapshot, writeSnapshot, registerEmployee = null, smsVerification = null, approvalSms = {}, approvalSmsSender = null, authStore = null, isReadOnly = () => false, storageStatus = () => null }) {
  const userFile = path.join(dataDir, "auth-users.json");
  const organizationFile = path.join(dataDir, "organization-settings.json");
  let users = Object.create(null);
  if (!authStore) {
    try { const data = JSON.parse(fs.readFileSync(userFile, "utf8")); for (const [key, user] of Object.entries(data)) users[key] = user; }
    catch (error) { if (error.code !== "ENOENT") throw new Error("账号文件无法读取，请检查备份和文件权限"); }
  }
  const userContext = new AsyncLocalStorage();
  function currentUsers() { return userContext.getStore()?.users || users; }
  async function refreshUsers() {
    if (!authStore) return;
    const fresh = await authStore.readUsers();
    const context = userContext.getStore();
    if (context) context.users = fresh;
    else users = fresh;
  }
  async function withRequestContext(action) {
    if (userContext.getStore()) return action();
    const state = { users: authStore ? await authStore.readUsers() : users, dirty: false };
    return userContext.run(state, action);
  }
  function writable() { if (isReadOnly()) fail(503, "数据库迁移校验中，系统暂为只读，请稍后重试"); }
  const sessions = new Map(), attempts = new Map();
  const sms = smsVerification || { required: false, configured: false };
  const approvalSender = approvalSmsSender || createApprovalSmsSender(approvalSms);
  let notificationsRunning = false, notificationResumeTimer = null;
  function scheduleNotifications() {
    if (isReadOnly()) {
      if (!notificationResumeTimer) { notificationResumeTimer = setTimeout(() => { notificationResumeTimer = null; scheduleNotifications(); }, 1000); notificationResumeTimer.unref?.(); }
      return;
    }
    if (notificationsRunning) return;
    notificationsRunning = true;
    setImmediate(async () => {
      let completed = false;
      try {
        const snapshot = await serialized(() => readSnapshot({ fileToken: "present" }));
        for (const source of snapshot.approvalOutbox || []) {
          if (source.status !== "pending" && !(source.status === "blocked" && approvalSender)) continue;
          const event = clone(source);
          const checkedSender = approvalSender && (async message => {
            writable();
            const fresh = authStore ? await authStore.readUsers() : currentUsers();
            if (!Object.values(fresh).some(account => account.role === "region_manager" && (account.regions || []).includes(event.region) && account.phone === message.phone)) fail(403, "通知收件权限已变化");
            return approvalSender(message);
          });
          await deliverEvent(event, currentUsers(), checkedSender, async () => serialized(async () => {
            const latest = normalizeSnapshot(await readSnapshot());
            if (!(latest.approvalOutbox || []).some(row => row.id === event.id)) throw new Error("Notification queue record was removed");
            latest.approvalOutbox = latest.approvalOutbox.map(row => row.id === event.id ? clone(event) : row);
            latest.revision++;
            await writeSnapshot(latest);
          }));
        }
        completed = true;
      } catch (_) { /* Pending entries remain durable for explicit retry/restart. */ }
      finally {
        notificationsRunning = false;
        if (completed) {
          try {
            const latest = await serialized(() => readSnapshot({ fileToken: "present" }));
            if ((latest.approvalOutbox || []).some(event => event.status === "pending")) scheduleNotifications();
          } catch (_) { /* No notification is removed on storage errors. */ }
        }
      }
    });
  }
  let queue = Promise.resolve();
  function serialized(action) {
    const outer = userContext.getStore();
    const task = queue.then(async () => {
      if (!authStore) return action();
      let committed;
      const result = await authStore.transaction(async () => {
        const state = { users: await authStore.readUsers(), dirty: false };
        const value = await userContext.run(state, action);
        if (state.dirty) { writable(); await authStore.writeUsers(state.users); }
        committed = state.users;
        return value;
      });
      users = committed;
      if (outer) outer.users = committed;
      return result;
    });
    queue = task.catch(() => {});
    return task;
  }
  function saveUsers() {
    writable();
    if (authStore) {
      const state = userContext.getStore();
      if (!state) throw new Error("Account writes require the shared SQL unit of work");
      state.dirty = true;
    } else writeAtomic(userFile, currentUsers());
  }
  function setupRequired() { return !Object.values(currentUsers()).some(u => u.role === "admin"); }
  function getUser(req) {
    const cookie = String(req.headers.cookie || "").split(";").map(part => part.trim()).find(part => part.startsWith(COOKIE + "="));
    if (!cookie) return null;
    const token = cookie.substring(COOKIE.length + 1);
    const session = sessions.get(token);
    if (!session) return null;
    if (session.expires <= Date.now() || !Object.prototype.hasOwnProperty.call(currentUsers(), session.username)) { sessions.delete(token); return null; }
    const account = currentUsers()[session.username];
    if (session.passwordHash !== account.passwordHash || session.passwordSalt !== account.passwordSalt) { sessions.delete(token); return null; }
    return publicUser(session.username, account);
  }
  function startSession(req, res, username) {
    for (const [token, session] of sessions) if (session.expires < Date.now()) sessions.delete(token);
    const token = crypto.randomBytes(32).toString("hex");
    const account = currentUsers()[username];
    sessions.set(token, { username, expires: Date.now() + SESSION_MS, passwordHash: account.passwordHash, passwordSalt: account.passwordSalt });
    const secure = req.socket.encrypted || String(req.headers["x-forwarded-proto"] || "").split(",")[0].trim() === "https";
    res.setHeader("Set-Cookie", COOKIE + "=" + token + "; HttpOnly; SameSite=Lax; Path=/; Max-Age=" + SESSION_MS / 1000 + (secure ? "; Secure" : ""));
  }
  function invalidateUser(username) { for (const [token, session] of sessions) if (session.username === username) sessions.delete(token); }
  function rateLimit(req, key, max, windowMs = 10 * 60 * 1000) {
    const id = String(req.socket.remoteAddress) + ":" + key;
    const now = Date.now();
    for (const [key, value] of attempts) if (value.until < now) attempts.delete(key);
    const attempt = attempts.get(id) || { count: 0, until: now + windowMs };
    if (++attempt.count > max) fail(429, "操作过于频繁，请稍后重试");
    attempts.set(id, attempt);
  }
  function requireUser(req) { const user = getUser(req); if (!user) fail(401, "请先登录"); return user; }
  function requireAdmin(req) { const user = requireUser(req); if (user.role !== "admin") fail(403, "仅管理员可执行此操作"); return user; }
  function smsAddress(req) {
    const peer = String(req.socket.remoteAddress || "");
    // Only the existing local reverse proxy is trusted. Its appended rightmost
    // address cannot be replaced by an arbitrary client X-Forwarded-For prefix.
    if (["127.0.0.1", "::1", "::ffff:127.0.0.1"].includes(peer)) {
      const forwarded = String(req.headers["x-forwarded-for"] || "");
      if (forwarded.length <= 512) {
        const address = forwarded.split(",").pop().trim();
        if (isIP(address)) return address;
      }
    }
    return peer || "unknown";
  }
  function verifySms(phone, purpose, body) {
    if (!sms.required) return null;
    if (!sms.configured) fail(503, "短信服务尚未配置，请联系管理员");
    return sms.verify({ phone, purpose, challengeId: body.smsChallengeId, code: body.smsCode });
  }
  async function readOrganization() {
    if (authStore) return organizationSettings(await authStore.readOrganization());
    try { return organizationSettings(JSON.parse(fs.readFileSync(organizationFile, "utf8"))); }
    catch (error) {
      if (error.code === "ENOENT") return { schemaVersion: 1, revision: 0, options: {} };
      // Invalid private configuration must fail closed, never overwrite it with inferred values.
      throw new Error("组织配置文件无法读取，请检查备份和文件权限");
    }
  }
  async function organizationView(actor) {
    const configured = await readOrganization();
    const complete = Object.keys(ORGANIZATION_OPTIONS).every(key => Object.hasOwn(configured.options, key));
    if (!actor && complete) return { schemaVersion: 1, revision: configured.revision, options: configured.options, buildingLeaders: [] };
    const snapshot = normalizeSnapshot(await readSnapshot({ directory: true, fileToken: "present" }));
    await refreshUsers();
    if (authStore && actor) actor = currentUsers()[actor.username] ? publicUser(actor.username, currentUsers()[actor.username]) : null;
    const options = {};
    for (const [key, field] of Object.entries(ORGANIZATION_OPTIONS)) {
      // Explicitly configured lists are authoritative, including unused or empty options.
      // Only missing lists are derived from existing business values.
      if (Object.hasOwn(configured.options, key)) { options[key] = configured.options[key].slice(); continue; }
      const inferred = (key === "departments" ? snapshot.departments : []).concat(snapshot.employees.map(employee => employee[field]));
      options[key] = [...new Set(inferred.filter(value => typeof value === "string" && value.trim()).map(value => value.trim()))];
    }
    const assigned = new Map(), directory = new Map(snapshot.employees.map(row => [row.id, row]));
    // Current authorized accounts are the only display source. Historical manual
    // names remain in the private backup/configuration but are never displayed.
    // Registration and login do not grant a role or derive one from a job title.
    for (const account of Object.values(currentUsers())) if (account.role === "leader" && Array.isArray(account.buildings)) {
      const employee = positiveId(account.employeeId) ? directory.get(account.employeeId) : null;
      const name = text(employee && employee.name) || text(account.name);
      if (!name) continue;
      for (const building of account.buildings) {
        if (typeof building !== "string" || !building.trim()) continue;
        const names = assigned.get(building.trim()) || new Set();
        names.add(name);
        assigned.set(building.trim(), names);
      }
    }
    let buildingLeaders = [...assigned].map(([building, names]) => ({ building, leaders: [...names].join("、") }));
    if (actor && ["leader", "building_support"].includes(actor.role)) {
      options.buildings = [...new Set((actor.buildings || []).filter(building => typeof building === "string" && building.trim()))];
      buildingLeaders = actor.role === "leader" ? buildingLeaders.filter(row => options.buildings.includes(row.building)) : [];
    } else if (!actor || actor.role !== "admin") buildingLeaders = [];
    return { schemaVersion: 1, revision: configured.revision, options, buildingLeaders: clone(buildingLeaders) };
  }
  async function handleRequest(req, res, url) {
    if (!(url.startsWith("/api/auth/") || url.startsWith("/api/approvals/") || url === "/api/data/snapshot.json" || url === "/api/organization/options" || url === "/api/organization/settings" || url === "/api/employees/export")) return false;
    try {
      checkOrigin(req);
      if (!["GET", "HEAD"].includes(req.method)) writable();
      if (url.startsWith("/api/approvals/")) requireUser(req);
      const approvalMatch = /^\/api\/approvals\/(overtime|leaveRequests)\/([1-9][0-9]*)$/.exec(url);
      const retryMatch = /^\/api\/approvals\/notifications\/([a-f0-9-]{36})\/retry$/.exec(url);
      const requestImport = /^\/api\/auth\/request-import\/(overtime|leaveRequests)(\/preview)?$/.exec(url);
      if (requestImport && req.method === "POST") {
        requireAdmin(req);
        const body = await readJson(req, 5 * 1024 * 1024);
        const result = await serialized(async () => {
          const actor = requireAdmin(req);
          const snapshot = normalizeSnapshot(await readSnapshot());
          const prepared = require("./request-import").prepare(snapshot, requestImport[1], body, actor,
            !!requestImport[2], validateRequest, ensureBalance);
          if (prepared.next) {
            requireAdmin(req);
            writable();
            await writeSnapshot(prepared.next);
          }
          return prepared.result;
        });
        sendJson(res, 200, { ok: true, ...result });
        return true;
      }
      const compTimePreview = url === "/api/auth/comp-time-import/preview";
      if ((compTimePreview || url === "/api/auth/comp-time-import") && req.method === "POST") {
        requireAdmin(req);
        const body = await readJson(req, 5 * 1024 * 1024);
        const result = await serialized(async () => {
          const actor = requireAdmin(req);
          const snapshot = normalizeSnapshot(await readSnapshot());
          if (!compTimePreview && (!body || !Number.isSafeInteger(body.revision) || body.revision !== snapshot.revision)) {
            fail(409, "人员或调休数据已更新，请重新预览");
          }
          const plan = planCompTimeImport(snapshot, body && body.rows);
          if (compTimePreview) return { revision: snapshot.revision, rows: plan.rows, people: plan.people };
          if (plan.rows.some(row => row.status === "error")) fail(400, "请修正预览中的异常行后重新导入");
          const imported = plan.newEntries.length;
          const duplicates = plan.rows.filter(row => row.status === "duplicate").length;
          if (imported) {
            const importedAt = new Date().toISOString();
            const entries = plan.newEntries.map(entry => ({ ...entry, importedAt, importedBy: actor.username }));
            snapshot.compTimeHistory = [...(snapshot.compTimeHistory || []), ...entries];
            snapshot.revision++;
            writable();
            await writeSnapshot(snapshot);
          }
          return { revision: snapshot.revision, imported, duplicates };
        });
        sendJson(res, 200, { ok: true, ...result });
      } else if (approvalMatch && req.method === "POST") {
        requireUser(req);
        const body = await readJson(req, 4096);
        const result = await serialized(async () => {
          const actor = requireUser(req), snapshot = normalizeSnapshot(await readSnapshot());
          if (!Number.isSafeInteger(body.expectedRevision) || body.expectedRevision !== snapshot.revision) fail(409, "数据已更新，请刷新后重试审批");
          const result = approvalWorkflow.transition(snapshot, approvalMatch[1], Number(approvalMatch[2]), actor, body.decision);
          ensureBalance(result.snapshot);
          if (result.notification) {
            const managers = Object.values(currentUsers()).filter(user => user.role === "region_manager" && Array.isArray(user.regions) && user.regions.includes(result.notification.region));
            if (!approvalSender || !managers.length) { result.notification.status = "blocked"; result.notification.reason = !approvalSender ? "sms_not_configured" : "no_region_manager"; }
          }
          await writeSnapshot(result.snapshot);
          return result;
        });
        const record = result.record.requestImport ? { ...result.record, requestImport: true } : result.record;
        sendJson(res, 200, { ok: true, revision: result.snapshot.revision, record, notification: result.notification && approvalWorkflow.publicNotification(result.notification) });
        scheduleNotifications();
      } else if (url === "/api/approvals/notifications" && req.method === "GET") {
        requireUser(req);
        await queue;
        await refreshUsers();
        const snapshot = normalizeSnapshot(await readSnapshot()), query = new URL(req.url, "http://localhost").searchParams;
        await refreshUsers();
        const actor = requireUser(req);
        if (!["admin", "leader", "region_manager"].includes(actor.role)) fail(403, "无权查看审批短信状态");
        const kind = query.get("kind"), id = query.get("id");
        const events = (snapshot.approvalOutbox || []).filter(event => {
          if (kind && event.kind !== kind || id && String(event.recordId) !== id) return false;
          const employee = snapshot.employees.find(row => row.id === event.employeeId);
          return actor.role === "admin" || actor.role === "region_manager" && (actor.regions || []).includes(event.region) || actor.role === "leader" && employee && employee.building && actor.buildings.includes(employee.building);
        });
        sendJson(res, 200, { ok: true, notifications: events.map(approvalWorkflow.publicNotification) });
      } else if (retryMatch && req.method === "POST") {
        requireAdmin(req); rateLimit(req, "approval-retry", 10);
        const body = await readJson(req, 4096);
        await serialized(async () => {
          requireAdmin(req);
          const snapshot = normalizeSnapshot(await readSnapshot()), event = (snapshot.approvalOutbox || []).find(row => row.id === retryMatch[1]);
          if (!event) fail(404, "通知记录不存在");
          if (event.status === "sent") fail(409, "通知已发送，无需重试");
          if (notificationsRunning && Object.values(event.deliveries).some(row => row.status === "sending")) fail(409, "通知正在发送，请稍后核对结果");
          if (event.status === "uncertain" && body.confirmDuplicateRisk !== true) fail(409, "发送结果不确定，重试可能重复；请核对后明确确认");
          for (const [key, row] of Object.entries(event.deliveries)) if (row.status !== "sent") delete event.deliveries[key];
          event.status = "pending"; event.reason = ""; event.updatedAt = new Date().toISOString(); snapshot.revision++;
          await writeSnapshot(snapshot);
        });
        sendJson(res, 200, { ok: true }); scheduleNotifications();
      } else if (url === "/api/employees/export" && req.method === "GET") {
        const initialActor = requireUser(req);
        if (!["admin", "leader"].includes(initialActor.role)) fail(403, "仅管理员和楼长可导出人员信息");
        await queue;
        await refreshUsers();
        const snapshot = await readSnapshot();
        await refreshUsers();
        // A queue/read wait may outlive a changed assignment or deleted session.
        // Use current server permissions, never client filters or cached roles.
        const actor = requireUser(req);
        if (!["admin", "leader"].includes(actor.role)) fail(403, "仅管理员和楼长可导出人员信息");
        sendJson(res, 200, personnelExport(snapshot, actor));
      } else if (url === "/api/organization/options" && req.method === "GET") {
        await queue;
        await refreshUsers();
        const view = await organizationView(getUser(req));
        sendJson(res, 200, { ok: true, options: view.options });
      } else if (url === "/api/organization/settings" && req.method === "GET") {
        requireUser(req);
        await queue;
        await refreshUsers();
        sendJson(res, 200, { ok: true, ...(await organizationView(requireUser(req))) });
      } else if (url === "/api/organization/settings" && req.method === "POST") {
        requireAdmin(req);
        const body = await readJson(req, 1024 * 1024);
        if (!Number.isSafeInteger(body.revision) || body.revision < 0) fail(400, "请携带当前组织配置版本");
        if (Object.prototype.hasOwnProperty.call(body, "buildingLeaders")) fail(400, "楼长名单由账号权限自动同步，请在账号与人员权限中维护");
        if (!Object.prototype.hasOwnProperty.call(body, "options")) fail(400, "请提供组织配置内容");
        await serialized(async () => {
          requireAdmin(req);
          const current = await readOrganization();
          if (body.revision !== current.revision) fail(409, "组织配置已更新，请刷新后重试");
          const incoming = organizationSettings(body);
          const next = organizationSettings({ ...current, options: { ...current.options, ...incoming.options }, revision: current.revision + 1 });
          writable();
          if (authStore) await authStore.writeOrganization(next);
          else writeAtomic(organizationFile, next);
        });
        sendJson(res, 200, { ok: true, ...(await organizationView(requireAdmin(req))) });
      } else if (url === "/api/auth/status" && req.method === "GET") sendJson(res, 200, {
        ok: true, setupRequired: setupRequired(), setupAllowed: isLocalSetup(req),
        smsVerificationRequired: !!sms.required, smsConfigured: !!sms.configured, storage: storageStatus()
      });
      else if (url === "/api/auth/sms-code" && req.method === "POST") {
        const body = await readJson(req, 4096);
        if (!sms.required || !sms.configured) fail(503, "短信服务尚未配置，请联系管理员");
        const result = await sms.requestCode({ phone: text(body.phone), purpose: body.purpose, ip: smsAddress(req) });
        sendJson(res, 200, { ok: true, challengeId: result.challengeId, expiresIn: result.expiresIn, retryAfter: result.retryAfter });
      }
      else if (url === "/api/auth/session" && req.method === "GET") sendJson(res, 200, { ok: true, user: getUser(req) });
      else if (url === "/api/auth/setup" && req.method === "POST") {
        if (!isLocalSetup(req)) fail(403, "请在服务器本机使用 localhost 完成管理员初始化");
        const body = await readJson(req, 4096);
        await serialized(async () => {
          if (!setupRequired()) fail(409, "管理员已初始化，请直接登录");
          validatePassword(body.password, 12);
          const password = await hashPassword(body.password);
          users.admin = { name: "管理员", role: "admin", passwordHash: password.hash, passwordSalt: password.salt, createdAt: new Date().toISOString() };
          saveUsers();
        });
        startSession(req, res, "admin"); sendJson(res, 201, { ok: true, user: publicUser("admin", users.admin) });
      } else if (url === "/api/auth/register" && req.method === "POST") {
        rateLimit(req, "register", 20);
        const body = await readJson(req);
        const phone = text(body.phone);
        if (!PHONE.test(phone)) fail(400, "请输入有效的11位手机号");
        validatePassword(body.password);
        if (!body.employee || typeof body.employee !== "object" || Array.isArray(body.employee)) fail(400, "请填写添加人员信息表单");
        const employee = profileData(body.employee);
        if (!employee.name) fail(400, "请填写姓名");
        if (employee.phone && employee.phone !== phone) fail(400, "人员手机号必须与注册手机号一致");
        employee.phone = phone;
        const password = await hashPassword(body.password);
        await serialized(async () => {
          if (Object.prototype.hasOwnProperty.call(currentUsers(), phone) || Object.values(currentUsers()).some(u => u.phone === phone)) fail(409, "该手机号已注册，请直接登录");
          const smsTicket = verifySms(phone, "register", body);
          const createdAt = new Date().toISOString();
          const record = { ...employee, createdAt, registrationSource: "phone" };
          let id = authStore && registerEmployee ? await registerEmployee(record) : null;
          let snapshot;
          if (id === null) {
            snapshot = normalizeSnapshot(await readSnapshot());
            if (snapshot.employees.some(e => e.phone === phone)) fail(409, "该手机号已有人员档案，请联系管理员绑定账号");
            id = snapshot.employees.reduce((max, e) => Math.max(max, Number(e.id) + 1 || 1), Date.now());
            snapshot.employees.push({ ...record, id });
            snapshot.revision++;
          }
          currentUsers()[phone] = { name: employee.name, phone, employeeId: id, role: "user", buildings: [], passwordHash: password.hash, passwordSalt: password.salt, createdAt };
          try { saveUsers(); if (snapshot) await writeSnapshot(snapshot); }
          catch (error) { delete currentUsers()[phone]; saveUsers(); throw error; }
          if (smsTicket) sms.consume(smsTicket);
        });
        startSession(req, res, phone); sendJson(res, 201, { ok: true, user: publicUser(phone, currentUsers()[phone]) });
      } else if (url === "/api/auth/login" && req.method === "POST") {
        const body = await readJson(req, 4096), username = text(body.username);
        rateLimit(req, "login-total", 100);
        rateLimit(req, "login:" + username, 15);
        if (!username || typeof body.password !== "string" || body.password.length > 256 || username.length > 100) fail(400, "账号或密码格式错误");
        await serialized(async () => {
          const key = Object.prototype.hasOwnProperty.call(currentUsers(), username) ? username : Object.keys(currentUsers()).find(key => currentUsers()[key].phone === username);
          const user = key ? currentUsers()[key] : null;
          if (!(await validPassword(body.password, user))) fail(401, "手机号、账号或密码不正确");
          // A phone-bound ordinary/leader account cannot bypass SMS by using
          // an old username alias. Non-phone administrator accounts retain
          // their management login while the SMS service is being configured.
          let smsTicket = null;
          if (sms.required) {
            if (PHONE.test(username)) smsTicket = verifySms(username, "login", body);
            else if (user.role !== "admin") fail(400, "请使用绑定手机号和短信验证码登录");
          }
          startSession(req, res, key);
          if (smsTicket) sms.consume(smsTicket);
          sendJson(res, 200, { ok: true, user: publicUser(key, user) });
        });
      } else if (url === "/api/auth/logout" && req.method === "POST") {
        const cookie = String(req.headers.cookie || "").split(";").map(part => part.trim()).find(part => part.startsWith(COOKIE + "="));
        if (cookie) sessions.delete(cookie.substring(COOKIE.length + 1));
        res.setHeader("Set-Cookie", COOKIE + "=; HttpOnly; SameSite=Lax; Path=/; Max-Age=0");
        sendJson(res, 200, { ok: true });
      } else if (url === "/api/auth/password" && req.method === "POST") {
        const current = requireUser(req), body = await readJson(req, 4096);
        rateLimit(req, "password:" + current.username, 15);
        validatePassword(body.newPassword, current.role === "admin" ? 12 : 8);
        await serialized(async () => {
          if (typeof body.oldPassword !== "string" || !(await validPassword(body.oldPassword, currentUsers()[current.username]))) fail(400, "原密码错误");
          const password = await hashPassword(body.newPassword);
          currentUsers()[current.username].passwordHash = password.hash; currentUsers()[current.username].passwordSalt = password.salt; saveUsers();
          invalidateUser(current.username);
        });
        startSession(req, res, current.username); sendJson(res, 200, { ok: true });
      } else if (url === "/api/auth/users" && req.method === "GET") {
        requireAdmin(req);
        const result = Object.create(null); for (const [key, user] of Object.entries(currentUsers())) result[key] = { ...publicUser(key, user), createdAt: user.createdAt };
        sendJson(res, 200, { ok: true, users: result });
      } else if (url === "/api/auth/legacy-backup" && req.method === "POST") {
        const actor = requireUser(req);
        rateLimit(req, "legacy-backup:" + actor.username, 5, 60 * 60 * 1000);
        const body = await readJson(req);
        if (!body.snapshot || !Array.isArray(body.snapshot.employees)) fail(400, "旧资料快照格式无效");
        // 只保存该浏览器上传的独立恢复副本，不写入在线资料和账号。
        const snapshot = {};
        for (const key of [...COLLECTIONS, "orgStructure", "exportedAt"]) if (body.snapshot[key] !== undefined) snapshot[key] = body.snapshot[key];
        if (body.users && typeof body.users === "object" && !Array.isArray(body.users)) {
          const entries = Object.entries(body.users);
          if (entries.length > 200) fail(400, "旧账号数量超过单次备份上限，请联系管理员");
          snapshot.legacyUsers = Object.create(null);
          for (const [username, old] of entries) {
            if (!/^[a-zA-Z0-9_@.\-\u4e00-\u9fa5]{1,80}$/.test(username) || ["__proto__", "constructor", "prototype"].includes(username) || !old || typeof old !== "object") continue;
            if (typeof old.password !== "string" || !old.password || old.password.length > 256 || old.authType === "wechat" || old.authType === "feishu") continue;
            const password = await hashPassword(old.password);
            snapshot.legacyUsers[username] = {
              username, name: text(old.name).slice(0, 100) || username,
              role: ["admin", "leader", "user"].includes(old.role) ? old.role : "user",
              employeeId: positiveId(old.employeeId) ? old.employeeId : null,
              phone: PHONE.test(text(old.phone)) ? text(old.phone) : (PHONE.test(username) ? username : ""),
              buildings: Array.isArray(old.buildings) ? [...new Set(old.buildings.filter(b => typeof b === "string" && b.trim() && b.length <= 100).map(b => b.trim()))].slice(0, 100) : [],
              passwordHash: password.hash, passwordSalt: password.salt
            };
          }
        }
        await serialized(async () => {
          // 每个账号最多保留五份，文件名不暴露账号或手机号；旧版本按最早写入顺序轮换。
          const backupDir = path.join(dataDir, "legacy-browser-backup-" + crypto.createHash("sha256").update(actor.username).digest("hex").slice(0, 24));
          fs.mkdirSync(backupDir, { recursive: true });
          const candidates = Array.from({ length: 5 }, (_, i) => path.join(backupDir, "snapshot-" + i + ".json"));
          const target = candidates.find(file => !fs.existsSync(file)) || candidates.sort((a, b) => fs.statSync(a).mtimeMs - fs.statSync(b).mtimeMs)[0];
          writeAtomic(target, snapshot);
        });
        sendJson(res, 201, { ok: true });
      } else if (url === "/api/auth/users" && req.method === "POST") {
        const actor = requireAdmin(req), body = await readJson(req, 16384);
        const username = text(body.username);
        if (!/^[a-zA-Z0-9_@.\-\u4e00-\u9fa5]{1,80}$/.test(username) || ["__proto__", "constructor", "prototype"].includes(username)) fail(400, "账号格式无效");
        await serialized(async () => {
          requireAdmin(req);
          const old = currentUsers()[username];
          const role = body.role === undefined && old ? old.role : body.role;
          if (!["admin", "leader", "building_support", "region_manager", "user"].includes(role)) fail(400, "角色无效");
          if (username === actor.username && role !== "admin") fail(400, "不能取消当前管理员权限");
          if (username === "admin" && role !== "admin") fail(400, "默认管理员角色不能更改");
          const name = body.name === undefined && old ? old.name : text(body.name);
          if (!name || name.length > 100) fail(400, "请填写姓名");
          let phone = body.phone === undefined && old ? old.phone || "" : text(body.phone);
          if (phone && !PHONE.test(phone)) fail(400, "手机号格式不正确");
          if (phone && Object.entries(currentUsers()).some(([key, user]) => key !== username && (key === phone || user.phone === phone))) fail(409, "手机号已被其他账号使用");
          let employeeId = body.employeeId === undefined && old ? old.employeeId : body.employeeId;
          if (employeeId === "" || employeeId === null) employeeId = null;
          const snapshot = normalizeSnapshot(await readSnapshot());
          if (employeeId != null && (!positiveId(employeeId) || !snapshot.employees.some(e => e.id === employeeId))) fail(400, "绑定的人员不存在");
          if (employeeId && Object.entries(currentUsers()).some(([key, user]) => key !== username && user.employeeId === employeeId)) fail(409, "该人员已有绑定账号");
          const employee = employeeId ? snapshot.employees.find(e => e.id === employeeId) : null;
          if (!phone && employee && PHONE.test(text(employee.phone))) phone = text(employee.phone);
          if (PHONE.test(username)) {
            if (phone && phone !== username) fail(400, "手机号登录账号须与账号手机号一致");
            phone = username;
          }
          if (old && old.phone && phone !== old.phone) fail(400, "暂不支持更换已有账号的登录手机号，请保留原手机号");
          if (employee && phone && !employee.phone) fail(400, "请先在所选人员档案中填写相同的手机号，再关联登录账号");
          if (employee && employee.phone && phone && employee.phone !== phone) fail(400, "登录手机号与所选人员档案手机号不一致，请核对关联人员");
          if (phone && Object.entries(currentUsers()).some(([key, user]) => key !== username && (key === phone || user.phone === phone))) fail(409, "手机号已被其他账号使用");
          const buildings = ["leader", "building_support"].includes(role) ? (body.buildings === undefined && old ? old.buildings || [] : body.buildings) : [];
          if (!Array.isArray(buildings) || buildings.some(b => typeof b !== "string" || !b.trim() || b.length > 100) || (["leader", "building_support"].includes(role) && !buildings.length)) fail(400, role === "building_support" ? "请为综合岗分配负责楼栋" : "请为楼长分配负责楼栋");
          if (role === "building_support") {
            const configured = await readOrganization();
            const valid = Object.hasOwn(configured.options, "buildings") ? configured.options.buildings : snapshot.employees.map(person => person.building).filter(Boolean);
            if (buildings.some(building => !valid.includes(building.trim()))) fail(400, "请为综合岗选择组织配置中有效的楼栋");
          }
          const regions = role === "region_manager" ? (body.regions === undefined && old ? old.regions || [] : body.regions) : [];
          if (!Array.isArray(regions) || regions.some(region => typeof region !== "string" || !region.trim() || region.length > 100) || (role === "region_manager" && !regions.length)) fail(400, "请为区域经理分配负责区域");
          if (role === "region_manager" && !PHONE.test(phone)) fail(400, "请为区域经理填写有效的短信接收手机号");
          const user = { ...(old || {}), name, phone, role, employeeId: employeeId || null, buildings: [...new Set(buildings.map(b => b.trim()))], regions: [...new Set(regions.map(region => region.trim()))], createdAt: old ? old.createdAt : new Date().toISOString() };
          if (body.password) { validatePassword(body.password, role === "admin" ? 12 : 8); const password = await hashPassword(body.password); user.passwordHash = password.hash; user.passwordSalt = password.salt; }
          else if (!old) fail(400, "新账号必须设置密码");
          currentUsers()[username] = user; saveUsers();
          if (body.password) invalidateUser(username);
        });
        if (body.password && username === actor.username) startSession(req, res, username);
        sendJson(res, 200, { ok: true, user: publicUser(username, currentUsers()[username]) });
      } else if (url.startsWith("/api/auth/users/") && req.method === "DELETE") {
        const actor = requireAdmin(req), username = decodeURIComponent(url.substring("/api/auth/users/".length));
        if (username === "admin" || username === actor.username) fail(400, "不能删除默认管理员或当前账号");
        await serialized(async () => { requireAdmin(req); if (!Object.prototype.hasOwnProperty.call(currentUsers(), username)) fail(404, "账号不存在"); delete currentUsers()[username]; saveUsers(); invalidateUser(username); });
        sendJson(res, 200, { ok: true });
      } else if (url === "/api/auth/profile-file" && req.method === "GET") {
        requireUser(req);
        const params = new URL(req.url, "http://localhost").searchParams;
        const id = Number(params.get("id")), key = params.get("field");
        if (!positiveId(id) || !PROFILE_FILES.includes(key)) fail(400, "附件请求无效");
        await queue;
        const snapshot = await readSnapshot({ fileEmployeeId: id });
        await refreshUsers();
        const rows = scopedSnapshot({ employees: snapshot?.employees || [] }, requireUser(req)).employees.filter(row => row.id === id);
        if (rows.length !== 1 || typeof rows[0][key] !== "string" || !rows[0][key]) fail(404, "附件不存在或无权访问");
        if (String(snapshot.revision) !== params.get("revision")) fail(409, "资料已更新，请刷新后重试");
        sendJson(res, 200, { ok: true, revision: snapshot.revision, value: rows[0][key] });
      } else if (url === "/api/data/snapshot.json" && req.method === "GET") {
        requireUser(req);
        await queue;
        await refreshUsers();
        const compact = req.headers["x-hr-files"] === "deferred-v1";
        const snapshot = await readSnapshot(compact ? { fileToken: "present" } : undefined);
        await refreshUsers();
        sendJson(res, 200, (compact ? deferredView : scopedSnapshot)(snapshot, requireUser(req)));
      } else if ((url === "/api/data/snapshot.json" || url === "/api/auth/profile-sync") && req.method === "POST") {
        const user = requireUser(req), incoming = await readJson(req);
        const result = await serialized(async () => {
          // 进入写队列后重新读取权限，避免排队期间已被撤权的请求继续写入。
          const currentUser = requireUser(req);
          const fileToken = req.headers["x-hr-files"] === "deferred-v1" ? crypto.randomUUID() : undefined;
          const current = await readSnapshot({ fileToken });
          retainFiles(current, incoming, currentUser);
          const next = mergeSnapshot(current, incoming, currentUser);
          const byId = new Map(next.employees.map(employee => [employee.id, employee]));
          for (const account of Object.values(currentUsers())) {
            const employee = byId.get(account.employeeId);
            if (employee && account.phone && String(employee.phone || "") !== account.phone) fail(403, "请通过账号管理变更登录手机号");
          }
          await writeSnapshot(next, { fileToken });
          let namesChanged = false;
          for (const account of Object.values(currentUsers())) {
            const employee = byId.get(account.employeeId);
            if (employee && employee.name && employee.name !== account.name) { account.name = employee.name; namesChanged = true; }
          }
          if (namesChanged) saveUsers();
          return next;
        });
        sendJson(res, 200, { ok: true, status: "ok", revision: result.revision, user: getUser(req) });
      } else sendJson(res, 405, { ok: false, message: "不支持的请求方式或接口" });
    } catch (error) {
      const retryAfter = Number.isFinite(error.retryAfter) && error.retryAfter > 0 && error.retryAfter <= 86400 ? Math.ceil(error.retryAfter) : null;
      if (retryAfter) res.setHeader("Retry-After", String(retryAfter));
      sendJson(res, error.status || 500, {
        ok: false, status: "error", message: error.status ? error.message : "服务器处理失败，请稍后重试",
        ...(retryAfter ? { retryAfter } : {})
      });
    }
    return true;
  }
  async function handle(req, res, url) {
    if (!(url.startsWith("/api/auth/") || url.startsWith("/api/approvals/") || url === "/api/data/snapshot.json" || url === "/api/organization/options" || url === "/api/organization/settings" || url === "/api/employees/export")) return false;
    try { return await withRequestContext(() => handleRequest(req, res, url)); }
    catch (_) { sendJson(res, 503, { ok: false, message: "数据库服务暂不可用，请联系管理员" }); return true; }
  }
  scheduleNotifications();
  return { handle, getUser, requireUser, requireAdmin, checkOrigin, serialized, refreshUsers, withRequestContext };
}

// 静态服务只开放应用资源，任何服务端配置、数据、隐藏路径均不能直接下载。
function staticFile(root, requestPath) {
  let decoded; try { decoded = decodeURIComponent(requestPath); } catch { return null; }
  if (decoded.includes("\\") || decoded.includes("\0") || decoded.split("/").some(part => part.startsWith("."))) return null;
  const allowed = /^\/(?:index\.html|login\.html|status\.html|manifest\.json|sw\.js|icon-(?:192|512)\.png|login-bg\.png|(?:js|css)\/[\w.-]+\.(?:js|css))$/;
  if (!allowed.test(decoded)) return null;
  const file = path.resolve(root, "." + decoded);
  return file.startsWith(path.resolve(root) + path.sep) ? file : null;
}

module.exports = { createAuthService, emptySnapshot, scopedSnapshot, mergeSnapshot, staticFile, readJson, sendJson, writeAtomic, HttpError, acceptsGzip };
