"use strict";

const test = require("node:test");
const assert = require("node:assert/strict");
const path = require("node:path");
const { planCompTimeImport, compTimeTotals, compTimeTotalsByEmployee, liveCompTimeTotals, liveCompTimeTotalsByEmployee, assertNoOpeningLiveOverlap } = require(process.env.HR_COMP_TIME_IMPORT_MODULE || path.join(__dirname, "../server/comp-time-import"));

function snapshot(extra = {}) {
  return { employees: [
    { id: 1, employeeNo: "00001", phone: "13800000001", name: "合成甲" },
    { id: 2, employeeNo: "B002", phone: "13800000002", name: "合成乙" },
    { id: 3, employeeNo: "00003", phone: "13800000003", name: "合成甲" }
  ], overtime: [], leaveRequests: [], compTimeHistory: [], ...extra };
}
function row(extra = {}) { return { employeeNo: "00001", type: "earned", date: "2026-12-01", hours: "2.50", ...extra }; }
let historyId = 0;
function history(extra = {}) { return { key: "synthetic-history-" + ++historyId, employeeId: 1, type: "earned", date: "2026-12-01", hours: 2.5, sourceId: "", note: "", ...extra }; }
function credit(extra = {}) { return { id: 1, employeeId: 1, date: "2026-12-01", hours: 2.5, overtimeType: "compensatory", status: "approved", ...extra }; }
function usage(extra = {}) { return { id: 1, employeeId: 1, startDate: "2026-12-02T09:00", endDate: "2026-12-02T10:30", hours: 1.5, type: "compensatory", status: "approved", ...extra }; }
const types = plan => plan.rows.map(item => item.status);

test("unique employee number or phone is authoritative, preserves leading zeros and checks an optional name", () => {
  const plan = planCompTimeImport(snapshot(), [row({ name: "合成甲" }), row({ employeeNo: "", phone: "13800000002", note: "phone" }), row({ phone: "13800000001", note: "both" })]);
  assert.deepEqual(types(plan), ["new", "new", "new"]);
  assert.deepEqual(plan.rows.map(item => item.employeeId), [1, 2, 1]);
  assert.equal(plan.rows[0].employeeNo, "00001"); assert.equal(plan.rows[0].row, 1);
  for (const malformed of [row({ employeeNo: "1" }), row({ employeeNo: "", name: "合成甲" }), row({ phone: "13800000002" }), row({ name: "合成乙" }), row({ employeeNo: 1 }), row({ phone: "1380000000" })]) {
    assert.equal(planCompTimeImport(snapshot(), [malformed]).rows[0].status, "error");
  }
});
test("duplicate employee numbers, duplicate phones, unknown identifiers and duplicate internal IDs fail closed", () => {
  for (const change of [state => { state.employees[1].employeeNo = "00001"; }, state => { state.employees[1].phone = "13800000001"; }, state => { state.employees[1].id = 1; }]) {
    const state = snapshot(); change(state);
    const plan = planCompTimeImport(state, [row({ phone: "13800000001" })]);
    assert.equal(plan.rows[0].status, "error"); assert.deepEqual(plan.newEntries, []);
  }
  assert.equal(planCompTimeImport(snapshot(), [row({ employeeNo: "unknown" })]).rows[0].status, "error");
});
test("batch, field lengths, real dates and exact two-decimal hour values are validated without coercing bad values", () => {
  for (const rows of [[], {}, Array.from({ length: 1001 }, () => row())]) assert.throws(() => planCompTimeImport(snapshot(), rows), error => error.status === 400);
  const invalid = [
    { date: "2026-02-29" }, { date: "2026-02-30" }, { date: "0000-01-01" }, { date: "2026-12-01T00:00" }, { date: "2026-13-01" },
    { hours: "1.001" }, { hours: -1 }, { hours: Infinity }, { hours: NaN }, { hours: true }, { hours: "1e2" }, { hours: "1,000" }, { hours: "" }, { hours: 0 }, { hours: 100000.01 },
    { type: "balance" }, { employeeNo: "x".repeat(81) }, { name: "x".repeat(101) }, { sourceId: "x".repeat(121) }, { note: "x".repeat(1001) }
  ];
  for (const extra of invalid) assert.equal(planCompTimeImport(snapshot(), [row(extra)]).rows[0].status, "error", JSON.stringify(extra));
  assert.equal(planCompTimeImport(snapshot(), [row({ type: "opening", hours: 0 })]).rows[0].status, "new");
  assert.equal(planCompTimeImport(snapshot(), [row({ date: "2028-02-29", hours: 0.1 })]).rows[0].status, "new");
});
test("same-batch opening is processed before all detail regardless of input order and cutoff day is inclusive", () => {
  const rows = [row({ type: "used", date: "2026-11-30", hours: 100 }), row({ type: "used", date: "2026-12-02", hours: 1.15 }), row({ type: "opening", date: "2026-11-30", hours: 5.5 }), row({ type: "earned", date: "2026-12-01", hours: 2.35 })];
  const first = planCompTimeImport(snapshot(), rows), reversed = planCompTimeImport(snapshot(), rows.slice().reverse());
  assert.ok(first.rows.every(item => item.status === "new")); assert.equal(first.rows[0].counted, false); assert.equal(first.rows[1].counted, true);
  assert.equal(first.people[0].afterHours, 6.7); assert.equal(reversed.people[0].afterHours, 6.7);
  assert.deepEqual(first.newEntries.map(item => item.key).sort(), reversed.newEntries.map(item => item.key).sort());
  assert.deepEqual(compTimeTotals(first.newEntries, 1), { openingHours: 5.5, earnedHours: 2.35, usedHours: 1.15 });
});
test("one opening per person supports exact reimport and rejects a different date or balance without overwriting", () => {
  const initial = planCompTimeImport(snapshot(), [row({ type: "opening", hours: 8, sourceId: "OPEN-1" }), row({ type: "opening", hours: "8.00", sourceId: "OPEN-2", note: "same balance" })]);
  assert.deepEqual(types(initial), ["new", "duplicate"]); assert.equal(initial.newEntries.length, 1);
  const state = snapshot({ compTimeHistory: initial.newEntries });
  const repeat = planCompTimeImport(state, [row({ type: "opening", hours: 8, note: "different import note" })]);
  assert.deepEqual(types(repeat), ["duplicate"]); assert.deepEqual(repeat.newEntries, []);
  for (const extra of [{ hours: 9 }, { date: "2026-12-02", hours: 8 }]) assert.equal(planCompTimeImport(state, [row({ type: "opening", ...extra })]).rows[0].status, "error");
  const conflict = planCompTimeImport(snapshot(), [row({ type: "opening", hours: 8 }), row({ type: "opening", hours: 9 })]);
  assert.deepEqual(types(conflict), ["error", "error"]); assert.equal(conflict.newEntries.length, 0);
});
test("explicit source IDs reject content conflicts and no-ID content fingerprints deduplicate stable normalized hours", () => {
  const initial = planCompTimeImport(snapshot(), [row({ sourceId: "SOURCE-1" }), row({ hours: 2.5, sourceId: "SOURCE-1" }), row({ date: "2026-12-02", note: "original" }), row({ date: "2026-12-02", hours: "2.50", note: "original" })]);
  assert.deepEqual(types(initial), ["new", "duplicate", "new", "duplicate"]); assert.equal(initial.newEntries.length, 2);
  const state = snapshot({ compTimeHistory: initial.newEntries });
  assert.deepEqual(types(planCompTimeImport(state, [row({ sourceId: "SOURCE-1" }), row({ date: "2026-12-02", note: "original", hours: 2.5 })])), ["duplicate", "duplicate"]);
  for (const extra of [{ hours: 3 }, { note: "changed" }, { employeeNo: "B002" }]) assert.equal(planCompTimeImport(state, [row({ sourceId: "SOURCE-1", ...extra })]).rows[0].status, "error");
  const batchConflict = planCompTimeImport(snapshot(), [row({ sourceId: "COLLISION" }), row({ employeeNo: "B002", sourceId: "COLLISION" })]);
  assert.deepEqual(types(batchConflict), ["error", "error"]); assert.deepEqual(batchConflict.newEntries, []);
  const numberless = planCompTimeImport(state, [row()]); assert.equal(numberless.rows[0].status, "duplicate");
});
test("a new opening cannot cover existing approved live accrual, consumption or a cross-cutoff leave", () => {
  const states = [snapshot({ overtime: [credit({ date: "2026-11-30" })] }), snapshot({ leaveRequests: [usage({ startDate: "2026-11-29T09:00", endDate: "2026-12-01T18:00" })] })];
  for (const state of states) {
    const plan = planCompTimeImport(state, [row({ type: "opening", date: "2026-11-30", hours: 8 })]);
    assert.equal(plan.rows[0].status, "error"); assert.match(plan.rows[0].message, /截止日.*重叠/); assert.equal(plan.newEntries.length, 0);
  }
  const later = snapshot({ overtime: [credit()], leaveRequests: [usage()] });
  const valid = planCompTimeImport(later, [row({ type: "opening", date: "2026-11-30", hours: 5 })]);
  assert.equal(valid.rows[0].status, "new"); assert.deepEqual(valid.people[0], { employeeId: 1, employeeName: "合成甲", beforeHours: 1, afterHours: 6 });
});
test("counted imported detail cannot duplicate approved live time even with a distinct source ID", () => {
  const state = snapshot({ overtime: [credit({ hours: 4 })], leaveRequests: [usage()] });
  for (const extra of [{ type: "earned", hours: 4, date: "2026-12-01" }, { type: "used", hours: 1.5, date: "2026-12-02" }]) {
    const plan = planCompTimeImport(state, [row({ ...extra, sourceId: "DISTINCT-ORIGINAL" })]);
    assert.equal(plan.rows[0].status, "error"); assert.match(plan.rows[0].message, /系统调休.*重复/);
  }
  const ignored = snapshot({ overtime: [credit({ status: "pending" }), credit({ status: "rejected" }), credit({ overtimeType: "fee" })], leaveRequests: [usage({ type: "annual" })] });
  assert.equal(planCompTimeImport(ignored, [row()]).rows[0].status, "new");
});
test("shared overlap assertion prevents future live approvals from double counting openings and historical detail", () => {
  const state = snapshot({ compTimeHistory: [history({ type: "opening", date: "2026-11-30", hours: 5 })], overtime: [credit({ date: "2026-11-30", status: "pending" })] });
  assert.equal(assertNoOpeningLiveOverlap(state), true); state.overtime[0].status = "approved";
  assert.throws(() => assertNoOpeningLiveOverlap(state), error => error.status === 400 && /截止日/.test(error.message));
  assert.equal(assertNoOpeningLiveOverlap(state, 2), true);
  const detailed = snapshot({ compTimeHistory: [history()], overtime: [credit()] });
  assert.throws(() => assertNoOpeningLiveOverlap(detailed), error => error.status === 400 && /重复/.test(error.message));
  const usageState = snapshot({ compTimeHistory: [history({ type: "opening", date: "2026-11-30", hours: 5 }), history({ type: "used", date: "2026-12-02", hours: 1.5 })], leaveRequests: [usage()] });
  assert.throws(() => assertNoOpeningLiveOverlap(usageState), error => error.status === 400 && /重复/.test(error.message));
});
test("history totals aggregate once per employee, honor each cutoff and sum hundredths without floating-point drift", () => {
  const items = [history({ type: "opening", date: "2026-11-30", hours: 5 }), history({ date: "2026-11-29", hours: 100 }), history({ type: "used", date: "2026-11-30", hours: 90 }), history({ hours: 0.1 }), history({ date: "2026-12-02", hours: 0.2 }), history({ type: "used", date: "2026-12-03", hours: 0.05 }), history({ employeeId: 2, type: "opening", date: "2026-11-30", hours: 3 }), history({ employeeId: 2, hours: 0.4 })];
  assert.deepEqual(compTimeTotals(items, 1), { openingHours: 5, earnedHours: 0.3, usedHours: 0.05 });
  assert.deepEqual(compTimeTotals(items), { openingHours: 8, earnedHours: 0.7, usedHours: 0.05 });
  const map = compTimeTotalsByEmployee(items); assert.equal(map.size, 2); assert.deepEqual(map.get(1), compTimeTotals(items, 1));
  assert.deepEqual(compTimeTotals(undefined), { openingHours: 0, earnedHours: 0, usedHours: 0 });
});
test("negative net balances remain visible and a repair batch must cover the whole deficit with the existing 0.001 tolerance", () => {
  const created = planCompTimeImport(snapshot(), [row({ type: "used", hours: 1 })]);
  assert.equal(created.rows[0].status, "error"); assert.equal(created.people[0].afterHours, -1); assert.deepEqual(created.newEntries, []);
  const state = snapshot({ compTimeHistory: [history({ type: "used", hours: 5 })] });
  const improving = planCompTimeImport(state, [row({ hours: 2, sourceId: "CREDIT" })]);
  assert.equal(improving.rows[0].status, "error"); assert.equal(improving.people[0].beforeHours, -5); assert.equal(improving.people[0].afterHours, -3);
  const repaired = planCompTimeImport(state, [row({ hours: 5, sourceId: "REPAIR" })]);
  assert.equal(repaired.rows[0].status, "new"); assert.equal(repaired.people[0].afterHours, 0);
  const worsening = planCompTimeImport(state, [row({ type: "used", date: "2026-12-02", hours: 1 })]);
  assert.equal(worsening.rows[0].status, "error"); assert.equal(worsening.people[0].afterHours, -6);
  const mixed = planCompTimeImport(snapshot(), [row({ hours: 1 }), row({ type: "used", date: "2026-12-02", hours: 2 })]);
  assert.deepEqual(types(mixed), ["error", "error"]); assert.equal(mixed.people[0].afterHours, -1);
  const tolerance = planCompTimeImport(snapshot({ overtime: [credit({ hours: 1.0095 })] }), [row({ type: "used", date: "2026-12-02", hours: 1.01 })]);
  assert.equal(tolerance.rows[0].status, "new"); assert.equal(tolerance.people[0].afterHours, -0.0005);
});
test("live totals retain legacy timeoff aliases, ignore non-final and fee records, and do not clamp consumption", () => {
  const state = snapshot({ overtime: [credit({ hours: 0.1 }), credit({ id: 2, date: "2026-12-02", hours: 0.2 }), credit({ id: 3, hours: 100, status: "pending" })], leaveRequests: [usage({ type: "timeoff", hours: 0.4 }), usage({ id: 2, type: "历史调休请假", hours: 0.1 }), usage({ id: 3, type: "shift", hours: 8 })] });
  assert.deepEqual(liveCompTimeTotals(state, 1), { earnedHours: 0.3, usedHours: 0.5 });
  assert.deepEqual(liveCompTimeTotals(state, 2), { earnedHours: 0, usedHours: 0 });
});
test("preview is pure, keeps earlier detail auditable and uses safe map lookups for prototype-looking identifiers", () => {
  const state = snapshot(); state.employees[0].employeeNo = "__proto__";
  const rows = [row({ employeeNo: "__proto__", type: "opening", date: "2026-11-30", hours: 3 }), row({ employeeNo: "__proto__", date: "2026-11-01", hours: 2, sourceId: "EARLIER" })];
  const before = JSON.stringify(state), inputs = JSON.stringify(rows), plan = planCompTimeImport(state, rows);
  assert.equal(JSON.stringify(state), before); assert.equal(JSON.stringify(rows), inputs); assert.equal(plan.rows[1].counted, false);
  assert.equal(plan.newEntries.length, 2); assert.equal(plan.newEntries.find(item => item.sourceId === "EARLIER").hours, 2);
  assert.deepEqual(Object.keys(plan.newEntries[0]).sort(), ["date", "employeeId", "hours", "key", "note", "sourceId", "type"]);
  assert.equal({}.employeeId, undefined);
});
test("malformed stored history fails explicitly while bad live dates mark only the affected employee rows", () => {
  for (const data of [null, {}, [history({ hours: "2.555" })], [history({ type: "opening" }), history({ type: "opening" })]]) assert.throws(() => compTimeTotals(data), error => error.status === 400);
  const original = history({ sourceId: "DUP" });
  assert.throws(() => compTimeTotals([original, { ...original, key: "other-key" }]), error => error.status === 400);
  const plan = planCompTimeImport(snapshot({ overtime: [credit({ date: "invalid" })] }), [row()]);
  assert.equal(plan.rows[0].status, "error"); assert.match(plan.rows[0].message, /系统调休.*异常/);
});
test("unrelated legacy live formats do not block imports and native hour precision is retained", () => {
  const state = snapshot({ overtime: [credit({ hours: "1.333" }), credit({ id: 2, employeeId: 2, date: "legacy format", hours: "2.555legacy" })] });
  const plan = planCompTimeImport(state, [row()]);
  assert.equal(plan.rows[0].status, "new"); assert.equal(plan.people[0].beforeHours, 1.333); assert.equal(plan.people[0].afterHours, 3.833);
  const mixed = planCompTimeImport(state, [row(), row({ employeeNo: "B002" })]);
  assert.deepEqual(types(mixed), ["new", "error"]); assert.equal(mixed.rows[1].employeeId, 2);
  const totals = liveCompTimeTotalsByEmployee(state);
  assert.deepEqual(totals.get(1), { earnedHours: 1.333, usedHours: 0 }); assert.deepEqual(totals.get(2), { earnedHours: 2.555, usedHours: 0 });
  assert.equal(assertNoOpeningLiveOverlap(state), true);
  assert.equal(assertNoOpeningLiveOverlap(state, 2), true);
  state.compTimeHistory.push(history({ date: "2026-12-02", hours: 1 }));
  assert.equal(assertNoOpeningLiveOverlap(state), true);
  state.compTimeHistory.push(history({ employeeId: 2, hours: 1 }));
  assert.throws(() => assertNoOpeningLiveOverlap(state), error => error.status === 400);
  assert.equal(assertNoOpeningLiveOverlap(state, 1), true);
  const invalidHours = planCompTimeImport(snapshot({ overtime: [credit({ employeeId: 2, hours: Infinity })] }), [row()]);
  assert.equal(invalidHours.rows[0].status, "new");
});
