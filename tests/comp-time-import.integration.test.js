"use strict";

const test = require("node:test");
const assert = require("node:assert/strict");
const fs = require("node:fs");
const os = require("node:os");
const path = require("node:path");
const crypto = require("node:crypto");
const http = require("node:http");
const vm = require("node:vm");
const { once } = require("node:events");
const { createAuthService, emptySnapshot } = require(process.env.HR_COMP_TIME_AUTH_TEST_MODULE || "../server/auth-service");

const previewPath = "/api/auth/comp-time-import/preview";
const importPath = "/api/auth/comp-time-import";
const snapshotPath = "/api/data/snapshot.json";
const records = [
  { employeeNo: "0001", type: "opening", date: "2026-11-10", hours: 5.25 },
  { phone: "13800000001", type: "earned", date: "2026-11-09", hours: 3, note: "合成 <old>" },
  { employeeNo: "0001", type: "used", date: "2026-11-12", hours: 1.1, sourceId: "T-01" },
  { employeeNo: "0002", type: "earned", date: "2026-11-12", hours: 7, note: "合成其他人员记录" }
];

async function fixture(t) {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), "hr-comp-time-"));
  const password = "synthetic-comp-time-password", salt = "synthetic-comp-time-salt";
  const passwordHash = crypto.scryptSync(password, salt, 64).toString("hex");
  const accounts = {
    admin: { role: "admin" },
    alpha: { role: "user", employeeId: 1 },
    beta: { role: "user", employeeId: 2 },
    leader: { role: "leader", buildings: ["A"] }
  };
  fs.writeFileSync(path.join(dir, "auth-users.json"), JSON.stringify(Object.fromEntries(
    Object.entries(accounts).map(([username, account]) => [username, { ...account, passwordSalt: salt, passwordHash }])
  )));
  let current = {
    ...emptySnapshot(), revision: 5,
    employees: [
      { id: 1, employeeNo: "0001", name: "合成人员甲", phone: "13800000001", building: "A", region: "一区" },
      { id: 2, employeeNo: "0002", name: "合成人员乙", phone: "13800000002", building: "B", region: "二区" }
    ],
    leaveRequests: [
      { id: 4, employeeId: 1, type: "compensatory", startDate: "2026-11-13T09:00", endDate: "2026-11-13T10:30", status: "pending", hours: 1.5, days: 1 },
      { id: 5, employeeId: 1, type: "compensatory", startDate: "2026-11-09T09:00", endDate: "2026-11-09T10:30", status: "pending", hours: 1.5, days: 1 }
    ]
  };
  let writes = 0;
  const service = createAuthService({
    dataDir: dir, readSnapshot: async () => structuredClone(current),
    writeSnapshot: async result => { writes++; current = structuredClone(result); }
  });
  const server = http.createServer((req, res) => service.handle(req, res, new URL(req.url, "http://localhost").pathname));
  server.listen(0, "127.0.0.1");
  await once(server, "listening");
  t.after(async () => {
    server.closeAllConnections();
    await new Promise(resolve => server.close(resolve));
    fs.rmSync(dir, { recursive: true, force: true });
  });
  async function request(route, body, cookie) {
    const headers = cookie ? { Cookie: cookie } : {};
    if (body !== undefined) headers["Content-Type"] = "application/json";
    const response = await fetch("http://127.0.0.1:" + server.address().port + route, {
      method: body === undefined ? "GET" : "POST", body: JSON.stringify(body), headers
    });
    return { status: response.status, data: await response.json(), cookie: response.headers.get("set-cookie")?.split(";")[0] };
  }
  return {
    request, get writes() { return writes; }, get snapshot() { return current; },
    async login(username) {
      const result = await request("/api/auth/login", { username, password });
      assert.equal(result.status, 200, JSON.stringify(result.data));
      return result.cookie;
    }
  };
}

test("preview is read-only and commit revalidates permission, revision, identity and idempotency", async t => {
  const f = await fixture(t);
  const admin = await f.login("admin");
  const alpha = await f.login("alpha");
  const leader = await f.login("leader");
  for (const endpoint of [previewPath, importPath]) {
    const body = { rows: records, revision: 5 };
    assert.equal((await f.request(endpoint, body)).status, 401);
    for (const cookie of [alpha, leader]) assert.equal((await f.request(endpoint, body, cookie)).status, 403);
  }
  const badRows = [...records, { ...records[0], employeeNo: "不存在" }];
  const bad = await f.request(previewPath, { rows: badRows }, admin);
  assert.equal(bad.status, 200);
  assert.equal(bad.data.rows.at(-1).status, "error");
  assert.equal((await f.request(importPath, { rows: badRows, revision: 5 }, admin)).status, 400);
  const preview = await f.request(previewPath, { rows: records }, admin);
  assert.equal(preview.status, 200);
  assert.equal(preview.data.revision, 5);
  assert.deepEqual(preview.data.rows.map(row => row.status), ["new", "new", "new", "new"]);
  assert.equal(preview.data.rows[1].counted, false);
  assert.equal(preview.data.people.find(row => row.employeeId === 1).afterHours, 4.15);
  assert.equal(f.writes, 0);
  const committed = await f.request(importPath, { rows: records, revision: 5 }, admin);
  assert.deepEqual(committed.data, { ok: true, revision: 6, imported: 4, duplicates: 0 });
  assert.equal(f.writes, 1);
  assert.equal(f.snapshot.approvalOutbox, undefined);
  assert.equal(f.snapshot.overtime.length, 0);
  assert.equal(f.snapshot.leaveRequests[0].status, "pending");
  assert.equal((await f.request(importPath, { rows: records, revision: 5 }, admin)).status, 409);
  const retry = await f.request(importPath, { rows: records, revision: 6 }, admin);
  assert.deepEqual(retry.data, { ok: true, revision: 6, imported: 0, duplicates: 4 });
  assert.equal(f.writes, 1);
});

test("authenticated reads are scoped and only confirmed imports can change the historical ledger", async t => {
  const f = await fixture(t);
  const admin = await f.login("admin");
  const alpha = await f.login("alpha");
  const beta = await f.login("beta");
  const leader = await f.login("leader");
  assert.equal((await f.request(importPath, { rows: records, revision: 5 }, admin)).status, 200);
  const personal = (await f.request(snapshotPath, undefined, alpha)).data;
  assert.deepEqual(personal.compTimeHistory.map(row => row.employeeId), [1, 1, 1]);
  assert.equal(personal.compTimeHistory.find(row => row.type === "earned").note, "合成 <old>");
  assert.ok(personal.compTimeHistory.every(row => !("key" in row) && !("importedBy" in row) && !("sourceId" in row)));
  const other = (await f.request(snapshotPath, undefined, beta)).data;
  assert.deepEqual(other.compTimeHistory.map(row => row.employeeId), [2]);
  const building = (await f.request(snapshotPath, undefined, leader)).data;
  assert.deepEqual(building.compTimeHistory.map(row => row.employeeId), [1, 1, 1]);
  assert.ok(building.compTimeHistory.every(row => row.note === ""));
  const originalHistory = structuredClone(f.snapshot.compTimeHistory);
  const adminSnapshot = (await f.request(snapshotPath, undefined, admin)).data;
  adminSnapshot.compTimeHistory = [];
  assert.equal((await f.request(snapshotPath, adminSnapshot, admin)).status, 200);
  assert.deepEqual(f.snapshot.compTimeHistory, originalHistory);
  const preCutoff = await f.request("/api/approvals/leaveRequests/5", { decision: "approved", expectedRevision: 7 }, admin);
  assert.equal(preCutoff.status, 400);
  assert.equal(f.snapshot.revision, 7);
  const current = await f.request("/api/approvals/leaveRequests/4", { decision: "approved", expectedRevision: 7 }, admin);
  assert.equal(current.status, 200, JSON.stringify(current.data));
  assert.equal(f.snapshot.leaveRequests[0].status, "approved");

  const local = (await f.request(snapshotPath, undefined, alpha)).data;
  const context = vm.createContext({
    Auth: { currentUser: () => ({ employeeId: 1 }), canAccessEmployee: id => id === 1 },
    localStorage: { getItem: () => null, removeItem() {}, setItem() {} },
    sessionStorage: { removeItem() {} }
  });
  for (const file of ["store", "my-hours"]) vm.runInContext(fs.readFileSync(path.join(__dirname, "../js", file + ".js"), "utf8"), context);
  context.payload = local;
  const checked = vm.runInContext(`
    Store._memoryOnly = true;
    Store._hydrate(payload);
    const node = {};
    MyHours.render(node);
    ({
      balance: Store.getTimeBalance(1).remainingHours, html: node.innerHTML,
      saved: Store.exportSnapshot()
    })
  `, context);
  assert.equal(checked.balance, 2.65);
  assert.match(checked.html, /历史调休记录/);
  assert.match(checked.html, /已含在期初余额/);
  assert.match(checked.html, /&lt;old&gt;/);
  assert.doesNotMatch(checked.html, /<old>|合成其他人员记录/);
  assert.equal(checked.saved.compTimeHistory, undefined);
  assert.equal(vm.runInContext("Store.clearSessionData(); Store.getCompTimeHistory(1).length", context), 0);
});
