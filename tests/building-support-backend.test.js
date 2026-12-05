"use strict";

const test = require("node:test"), assert = require("node:assert/strict");
const fs = require("node:fs"), path = require("node:path"), os = require("node:os"), http = require("node:http"), crypto = require("node:crypto");
const { once } = require("node:events");
const auth = require(process.env.HR_BUILDING_SUPPORT_AUTH_MODULE || "../server/auth-service");
const { createMySQLAuthStore } = require(process.env.HR_BUILDING_SUPPORT_STORE_MODULE || "../server/mysql-auth-store");
const actor = { role: "building_support", username: "support", name: "合成综合岗", employeeId: 3, buildings: ["楼A"] };
const admin = { role: "admin", username: "admin" };
function leave(id, employeeId, overrides = {}) {
  return { id, employeeId, type: "personal", startDate: "2026-12-04T09:00", endDate: "2026-12-04T12:00", days: 1, hours: 0, reason: "合成请假", status: "pending", ...overrides };
}
function snapshot() {
  return { ...auth.emptySnapshot(), revision: 7,
    employees: [
      { id: 1, employeeNo: "0001", name: "本楼员工", building: "楼A", region: "北区", phone: "13800000001", email: "a@example.com", resumeData: "synthetic-a", internalFlag: "keep" },
      { id: 2, employeeNo: "0002", name: "其他楼员工", building: "楼B", region: "南区", phone: "13800000002", resumeData: "synthetic-b" },
      { id: 3, employeeNo: "0003", name: "合成综合岗", building: "楼B", region: "南区", phone: "13800000003" },
      { id: 4, employeeNo: "0004", name: "同楼员工", building: "楼A", region: "北区", phone: "13800000004" }
    ],
    overtime: [
      { id: 11, employeeId: 1, date: "2026-12-04", hours: 2, overtimeType: "fee", status: "approved", otPay: 99 },
      { id: 12, employeeId: 2, date: "2026-12-04", hours: 20, overtimeType: "compensatory", status: "approved" },
      { id: 13, employeeId: 3, date: "2026-12-04", hours: 8, overtimeType: "compensatory", status: "approved" }
    ],
    leaveRequests: [leave(21, 1), leave(22, 2), leave(23, 3), leave(24, 4, { approvalStage: "regional", approvalHistory: [{ stage: "leader", decision: "approved" }] }), leave(25, 1, { status: "approved", approvalStage: "complete" }), leave(26, 1, { status: "rejected", approvalStage: "complete" }), leave(27, 4, { approvalStage: "leader", approvalHistory: [{ stage: "leader", decision: "rejected" }] })],
    attendance: [{ id: 31, employeeId: 1, date: "2026-12-04", checkIn: "09:00" }],
    performance: [{ id: 41, employeeId: 1, score: 80 }],
    updateLogs: [{ id: 51, building: "楼A", employeeName: "internal log" }],
    settlements: [{ id: 61, totalFee: 999, records: [{ employeeId: 1, otPay: 999 }] }],
    compTimeHistory: [{ key: "own-opening", employeeId: 3, type: "opening", date: "2026-11-30", hours: 2, sourceId: "", note: "own note" }, { key: "foreign-opening", employeeId: 1, type: "opening", date: "2026-11-30", hours: 20, sourceId: "", note: "not the support account's hours" }],
    approvalOutbox: [{ id: "synthetic-blocked", status: "blocked", employeeId: 1, deliveries: {} }],
    privateMetadata: { preserve: true }
  };
}
function denied(source, change) {
  const original = structuredClone(source), incoming = auth.scopedSnapshot(source, actor);
  change(incoming);
  assert.throws(() => auth.mergeSnapshot(source, incoming, actor), error => error.status === 403);
  assert.deepEqual(source, original);
}

test("building support sees assigned-building personnel and leave, but only their own overtime and hour history", () => {
  const source = snapshot(), scoped = auth.scopedSnapshot(source, actor);
  assert.deepEqual(scoped.employees.map(employee => employee.id), [1, 3, 4]);
  assert.equal(scoped.employees[0].resumeData, "synthetic-a");
  assert.equal(scoped.employees[0].internalFlag, undefined);
  assert.deepEqual(scoped.overtime.map(record => record.id), [13]);
  assert.deepEqual(scoped.leaveRequests.map(record => record.id), [21, 23, 24, 25, 26, 27]);
  assert.deepEqual(scoped.compTimeHistory.map(record => record.employeeId), [3]);
  for (const key of ["attendance", "performance", "settlements", "updateLogs"]) assert.deepEqual(scoped[key], []);
  assert.equal(scoped.approvalOutbox, undefined); assert.equal(scoped.privateMetadata, undefined);
  assert.doesNotMatch(JSON.stringify(scoped), /其他楼员工|synthetic-b|not the support account/);
  const unrelatedTitle = auth.scopedSnapshot(source, { role: "user", employeeId: 2, name: "综合岗", buildings: ["楼A"] });
  assert.deepEqual(unrelatedTitle.employees.map(employee => employee.id), [2]);
});
test("building support edits existing in-scope profiles while preserving system fields and every out-of-scope profile", () => {
  const source = snapshot(), incoming = auth.scopedSnapshot(source, actor);
  incoming.employees[0].email = "updated@example.com"; incoming.employees[0].employeeNo = "00001";
  incoming.employees.find(employee => employee.id === 3).email = "own@example.com";
  incoming.updateLogs.push({ id: 999, building: "楼A", action: "update", employeeName: "synthetic client-derived log" });
  const result = auth.mergeSnapshot(source, incoming, actor);
  assert.equal(result.employees.find(employee => employee.id === 1).email, "updated@example.com");
  assert.equal(result.employees.find(employee => employee.id === 1).employeeNo, "00001");
  assert.equal(result.employees.find(employee => employee.id === 1).internalFlag, "keep");
  assert.equal(result.employees.find(employee => employee.id === 3).email, "own@example.com");
  assert.deepEqual(result.employees.find(employee => employee.id === 2), source.employees[1]);
  assert.deepEqual(result.updateLogs, source.updateLogs); assert.deepEqual(result.privateMetadata, source.privateMetadata);
  assert.deepEqual(result.settlements, source.settlements);
  assert.deepEqual(result.compTimeHistory, source.compTimeHistory); assert.deepEqual(result.approvalOutbox, source.approvalOutbox);
  assert.equal(result.revision, source.revision + 1);
});
test("building support cannot create, delete, transfer personnel or forge privileged profile metadata", () => {
  const source = snapshot();
  for (const change of [
    incoming => incoming.employees.push({ id: 99, name: "forged", building: "楼A" }),
    incoming => { incoming.employees = incoming.employees.filter(employee => employee.id !== 1); },
    incoming => { incoming.employees[0].building = "楼B"; },
    incoming => { incoming.employees.find(employee => employee.id === 3).building = "楼A"; },
    incoming => incoming.employees.push({ ...source.employees[1], building: "楼A" }),
    incoming => { incoming.employees[0].role = "admin"; },
    incoming => { incoming.employees[0].internalFlag = "forged"; },
    incoming => { incoming.employees.find(employee => employee.id === 3).phone = "13800000009"; }
  ]) denied(source, change);
});
test("unchanged nullable and legacy profile fields do not block leave edits, while actual attachment clearing is supported", () => {
  const source = snapshot();
  Object.assign(source.employees[0], { resumeData: null, resumeName: null, credentialData: null, credentialName: null, gender: 1 });
  delete source.employees[0].email;
  const incoming = auth.scopedSnapshot(source, actor); incoming.leaveRequests[0].reason = "only leave changed";
  const result = auth.mergeSnapshot(source, incoming, actor);
  assert.deepEqual(result.employees[0], source.employees[0]); assert.equal(result.leaveRequests[0].reason, "only leave changed");
  const removed = auth.scopedSnapshot(snapshot(), actor); removed.employees[0].resumeData = null; removed.employees[0].resumeName = null;
  const cleared = auth.mergeSnapshot(snapshot(), removed, actor);
  assert.equal(cleared.employees[0].resumeData, null); assert.equal(cleared.employees[0].resumeName, null);
  const partial = auth.scopedSnapshot(source, actor); partial.employees[0] = { id: 1, email: "new@example.com" };
  const saved = auth.mergeSnapshot(source, partial, actor);
  assert.equal(saved.employees[0].name, source.employees[0].name); assert.equal(saved.employees[0].gender, 1); assert.equal(saved.employees[0].email, "new@example.com");
  const invalid = auth.scopedSnapshot(source, actor); invalid.employees[0].name = "";
  assert.throws(() => auth.mergeSnapshot(source, invalid, actor), error => error.status === 400);
});
test("support writes require the current revision and cannot overwrite a newer personnel or approval scope", () => {
  const source = snapshot();
  for (const value of [undefined, null, "7", 6]) {
    const incoming = auth.scopedSnapshot(source, actor); if (value === undefined) delete incoming.revision; else incoming.revision = value;
    assert.throws(() => auth.mergeSnapshot(source, incoming, actor), error => error.status === 409);
  }
});
test("building support edits only existing unreviewed leader-stage leave without changing its identity or approval", () => {
  const source = snapshot(), incoming = auth.scopedSnapshot(source, actor);
  Object.assign(incoming.leaveRequests[0], { type: "welfareAnnual", startDate: "2026-12-04T10:05", endDate: "2026-12-04T16:35", days: 1, reason: "合成修改" });
  const result = auth.mergeSnapshot(source, incoming, actor), saved = result.leaveRequests.find(record => record.id === 21);
  assert.equal(saved.type, "welfareAnnual"); assert.equal(saved.startDate, "2026-12-04T10:05"); assert.equal(saved.status, "pending");
  assert.equal(saved.employeeId, 1); assert.deepEqual(result.leaveRequests.find(record => record.id === 22), source.leaveRequests[1]);
  for (const id of [23, 24, 25, 26, 27]) denied(source, payload => { payload.leaveRequests.find(record => record.id === id).reason = "not allowed"; });
  for (const change of [
    payload => { payload.leaveRequests[0].status = "approved"; },
    payload => { payload.leaveRequests[0].approvalStage = "regional"; },
    payload => { payload.leaveRequests[0].approvalHistory = [{ role: "admin" }]; },
    payload => { payload.leaveRequests[0].employeeId = 4; },
    payload => { payload.leaveRequests = payload.leaveRequests.filter(record => record.id !== 21); },
    payload => payload.leaveRequests.push(leave(999, 1)),
    payload => payload.leaveRequests.push(leave(22, 2))
  ]) denied(source, change);
});
test("normal own applications remain possible while own overtime editing and attendance management remain forbidden", () => {
  const source = snapshot(), incoming = auth.scopedSnapshot(source, actor);
  incoming.overtime.push({ id: 99, employeeId: 3, date: "2026-12-04", hours: 2, overtimeType: "fee", status: "pending" });
  incoming.leaveRequests.push(leave(100, 3));
  const saved = auth.mergeSnapshot(source, incoming, actor);
  assert.equal(saved.overtime.find(record => record.id === 99).approvalStage, "leader"); assert.equal(saved.leaveRequests.find(record => record.id === 100).status, "pending");
  for (const change of [
    payload => { payload.overtime[0].hours = 99; },
    payload => { payload.overtime = []; },
    payload => payload.overtime.push({ ...source.overtime[0] }),
    payload => payload.overtime.push({ id: 101, employeeId: 1, date: "2026-12-04", hours: 2, status: "pending" }),
    payload => payload.attendance.push({ id: 101, employeeId: 1, date: "2026-12-04" }),
    payload => payload.performance.push({ id: 101, employeeId: 1, score: 99 })
  ]) denied(source, change);
});

const password = "synthetic-support-password-2026", salt = "synthetic-support-salt", passwordHash = crypto.scryptSync(password, salt, 64).toString("hex");
async function fixture(t) {
  const directory = fs.mkdtempSync(path.join(os.tmpdir(), "hr-building-support-"));
  const accounts = { admin: { role: "admin", name: "管理员" }, support: actor, user: { role: "user", employeeId: 1, name: "本楼员工" } };
  fs.writeFileSync(path.join(directory, "auth-users.json"), JSON.stringify(Object.fromEntries(Object.entries(accounts).map(([username, user]) => [username, { ...user, passwordHash, passwordSalt: salt }]))));
  fs.writeFileSync(path.join(directory, "organization-settings.json"), JSON.stringify({ schemaVersion: 1, revision: 0, options: { buildings: ["楼A", "楼B", "空楼C"] }, buildingLeaders: [] }));
  let current = snapshot(), writes = 0;
  const service = auth.createAuthService({ dataDir: directory, readSnapshot: async () => structuredClone(current), writeSnapshot: async next => { writes++; current = structuredClone(next); } });
  const server = http.createServer(async (req, res) => { if (!(await service.handle(req, res, new URL(req.url, "http://localhost").pathname))) { res.writeHead(404); res.end(); } });
  server.listen(0, "127.0.0.1"); await once(server, "listening");
  t.after(async () => { server.closeAllConnections(); await new Promise(resolve => server.close(resolve)); const target = path.resolve(directory); assert.equal(path.dirname(target), path.resolve(os.tmpdir())); assert.match(path.basename(target), /^hr-building-support-/); fs.rmSync(target, { recursive: true, force: true }); });
  const base = "http://127.0.0.1:" + server.address().port;
  async function request(url, method = "GET", body, cookie = "") {
    const response = await fetch(base + url, { method, headers: { ...(body === undefined ? {} : { "Content-Type": "application/json" }), ...(cookie ? { Cookie: cookie } : {}) }, ...(body === undefined ? {} : { body: JSON.stringify(body) }) });
    return { status: response.status, data: await response.json(), cookie: response.headers.get("set-cookie")?.split(";")[0] };
  }
  async function login(username) { const result = await request("/api/auth/login", "POST", { username, password }); assert.equal(result.status, 200); return result.cookie; }
  return { request, login, directory, get state() { return current; }, get writes() { return writes; } };
}
test("HTTP enforces support scope and denies export, approval, deletion, account grants and other management APIs", async t => {
  const f = await fixture(t), cookie = await f.login("support");
  const identity = await f.request("/api/auth/session", "GET", undefined, cookie);
  assert.equal(identity.data.user.role, "building_support"); assert.deepEqual(identity.data.user.buildings, ["楼A"]);
  const own = await f.request("/api/data/snapshot.json", "GET", undefined, cookie);
  assert.deepEqual(own.data.employees.map(employee => employee.id), [1, 3, 4]); assert.deepEqual(own.data.overtime.map(record => record.id), [13]);
  assert.equal((await f.request("/api/employees/export", "GET", undefined, cookie)).status, 403);
  assert.equal((await f.request("/api/auth/users", "GET", undefined, cookie)).status, 403);
  assert.equal((await f.request("/api/auth/users", "POST", { username: "forged", role: "admin", name: "forged", password }, cookie)).status, 403);
  assert.equal((await f.request("/api/approvals/leaveRequests/21", "POST", { decision: "approved", expectedRevision: f.state.revision }, cookie)).status, 403);
  assert.equal((await f.request("/api/approvals/notifications", "GET", undefined, cookie)).status, 403);
  assert.equal((await f.request("/api/auth/comp-time-import/preview", "POST", { rows: [] }, cookie)).status, 403);
  assert.equal((await f.request("/api/organization/settings", "POST", { revision: 0, options: {} }, cookie)).status, 403);
  const unsafe = structuredClone(own.data); unsafe.leaveRequests = unsafe.leaveRequests.filter(record => record.id !== 21);
  assert.equal((await f.request("/api/data/snapshot.json", "POST", unsafe, cookie)).status, 403); assert.equal(f.writes, 0);
  const valid = structuredClone(own.data); valid.employees[0].email = "api-update@example.com"; valid.leaveRequests[0].reason = "API合成修改";
  assert.equal((await f.request("/api/data/snapshot.json", "POST", valid, cookie)).status, 200); assert.equal(f.writes, 1);
  assert.equal(f.state.employees[0].email, "api-update@example.com"); assert.equal(f.state.leaveRequests[0].reason, "API合成修改");
});
test("only administrators can explicitly assign valid support buildings; titles and registration payloads never grant the role", async t => {
  const f = await fixture(t), cookie = await f.login("admin");
  const assignment = { username: "new-support", name: "合成综合岗乙", role: "building_support", password, employeeId: null };
  for (const buildings of [[], ["不存在楼栋"], [""], "楼A"]) assert.equal((await f.request("/api/auth/users", "POST", { ...assignment, buildings }, cookie)).status, 400);
  const created = await f.request("/api/auth/users", "POST", { ...assignment, buildings: ["楼A", "空楼C"] }, cookie);
  assert.equal(created.status, 200); assert.deepEqual(created.data.user.buildings, ["楼A", "空楼C"]); assert.deepEqual(created.data.user.regions, []);
  const account = JSON.parse(fs.readFileSync(path.join(f.directory, "auth-users.json"), "utf8"))["new-support"];
  assert.equal(account.role, "building_support"); assert.deepEqual(account.buildings, ["楼A", "空楼C"]);
  const registered = await f.request("/api/auth/register", "POST", { phone: "13800000009", password, role: "building_support", buildings: ["楼A"], employee: { name: "自填综合岗", position: "综合岗", building: "楼A" } });
  assert.equal(registered.status, 201); assert.equal(registered.data.user.role, "user"); assert.deepEqual(registered.data.user.buildings, []);
});
test("a saved scope or role reduction immediately changes the existing support session", async t => {
  const f = await fixture(t), adminCookie = await f.login("admin"), supportCookie = await f.login("support");
  assert.equal((await f.request("/api/auth/users", "POST", { username: "support", role: "building_support", buildings: ["楼B"] }, adminCookie)).status, 200);
  const scoped = await f.request("/api/data/snapshot.json", "GET", undefined, supportCookie);
  assert.deepEqual(scoped.data.employees.map(employee => employee.id), [2, 3]);
  assert.equal((await f.request("/api/auth/users", "POST", { username: "support", role: "user" }, adminCookie)).status, 200);
  const reduced = await f.request("/api/data/snapshot.json", "GET", undefined, supportCookie);
  assert.deepEqual(reduced.data.employees.map(employee => employee.id), [3]);
});
test("MySQL account serializer round-trips the support role and assigned buildings without a schema change", async () => {
  const database = { accounts: [], buildings: [], regions: [], revision: 0 }, observed = [];
  const engine = { connection: () => ({}), transaction: action => action(), query: async (sql, values = []) => {
    observed.push(sql);
    if (sql.startsWith("SELECT username,")) return [structuredClone(database.accounts).sort((a, b) => a.row_order - b.row_order), []];
    if (sql.startsWith("SELECT * FROM hr_account_buildings")) return [structuredClone(database.buildings), []];
    if (sql.startsWith("SELECT * FROM hr_account_regions")) return [structuredClone(database.regions), []];
    if (sql.startsWith("INSERT INTO hr_accounts ")) {
      const fields = ["username", "row_order", "name", "role", "employee_id", "phone", "password_hash", "password_salt", "created_at", "field_presence", "extra_fields"];
      const row = Object.fromEntries(fields.map((field, index) => [field, values[index]])), old = database.accounts.findIndex(account => account.username === row.username);
      if (old < 0) database.accounts.push(row); else database.accounts[old] = row;
    } else if (sql.startsWith("DELETE FROM hr_account_buildings")) database.buildings = database.buildings.filter(row => row.username !== values[0]);
    else if (sql.startsWith("DELETE FROM hr_account_regions")) database.regions = database.regions.filter(row => row.username !== values[0]);
    else if (sql.startsWith("INSERT INTO hr_account_buildings")) database.buildings.push({ username: values[0], ordinal: values[1], value: values[2] });
    else if (sql.startsWith("INSERT INTO hr_account_regions")) database.regions.push({ username: values[0], ordinal: values[1], value: values[2] });
    else if (sql.startsWith("UPDATE hr_auth_meta")) database.revision++;
    else throw new Error("Unexpected synthetic SQL: " + sql);
    return [[], []];
  } };
  const store = createMySQLAuthStore(engine), users = { support: { ...actor, passwordHash: "synthetic-hash", passwordSalt: "synthetic-salt", regions: [], privateExtra: "preserved" } };
  await store.writeUsers(users);
  assert.deepEqual({ ...await store.readUsers() }, users); assert.equal(database.accounts[0].role, "building_support");
  assert.deepEqual(database.buildings.map(row => row.value), ["楼A"]); assert.equal(database.revision, 1);
  users.support.role = "user"; users.support.buildings = [];
  await store.writeUsers(users);
  assert.deepEqual({ ...await store.readUsers() }, users); assert.deepEqual(database.buildings, []);
  assert.ok(observed.every(sql => !/CREATE TABLE|ALTER TABLE/.test(sql)));
});
