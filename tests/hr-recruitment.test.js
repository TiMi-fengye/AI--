"use strict";

const test = require("node:test");
const assert = require("node:assert/strict");
const { randomUUID } = require("node:crypto");
const { recruitment, RECRUITMENT_DDL, RECRUITMENT_TABLES } = require("../server/hr-recruitment");

const admin = { role: "admin", username: "synthetic-hr" };
const leader = { role: "leader", username: "synthetic-lead", buildings: ["试验楼"], employeeId: 1 };
const regional = { role: "region_manager", username: "synthetic-region", regions: ["试验区域"] };
const org = { buildings: ["试验楼", "其他楼"], departments: ["试验部门"], positions: ["试验岗位"], regions: ["试验区域"] };
const demandInput = { building: "试验楼", region: "试验区域", department: "试验部门", position: "试验岗位", quantity: 1, reason: "合成需求" };
const interviewTime = "2026-12-01T01:00:00.000Z";
const appId = "10000000-0000-0000-0000-000000000001";
const demandId = "10000000-0000-0000-0000-000000000002";
const call = (options = {}) => recruitment({ method: "GET", path: ["demands"], actor: admin,
  readOrganization: async () => org, readEmployees: async () => [], readInterviewers: async () => [], ...options });
const status = expected => error => error.status === expected;

test("recruitment rejects unauthorized access, out-of-pilot writes and invalid uploads before touching SQL", async () => {
  const db = { query() { assert.fail("unexpected database access"); }, transaction: fn => fn() };
  await assert.rejects(call({ db, actor: { role: "user" } }), status(403));
  await assert.rejects(call({ db, actor: leader, path: ["candidates", randomUUID(), "attachments"] }), status(403));
  await assert.rejects(call({ db, actor: regional, path: ["applications"] }), status(403));
  await assert.rejects(call({ db, actor: leader, method: "POST", path: ["demands", demandId, "action"], body: { action: "approve" } }), status(403));
  await assert.rejects(call({ db, actor: leader, method: "POST", body: { ...demandInput, building: "其他楼" } }), status(403));
  await assert.rejects(call({ db, allowedBuildings: ["其他楼"], method: "POST", body: demandInput }), status(403));
  await assert.rejects(call({ db, method: "POST", body: { ...demandInput, quantity: "5000" } }), status(400));
  for (const [name, data] of [["file.exe", "WA=="], ["file.pdf", "WA=="], ["file.docx", "WA=="], ["file.txt", "/w=="], ["../file.txt", "WA=="], ["file.txt", "W==="]]) {
    await assert.rejects(call({ db, method: "POST", path: ["candidates", randomUUID(), "attachments"], body: { name, data } }), status(400));
  }
});

test("recruitment scopes interviewer lists and hides candidate phone from a leader", async () => {
  const statements = [];
  const db = { async query(sql, params) {
    statements.push({ sql, params });
    return [sql.startsWith("SELECT COUNT") ? [{ total: 1 }] : [{ id: appId, status: "interview", interviewerId: 1, employeeId: null, interviewAt: interviewTime }]];
  } };
  const result = await call({ db, actor: leader, path: ["applications"], allowedBuildings: ["试验楼"], query: new URLSearchParams({ q: "13000000001" }) });
  assert.equal(result.body.total, 1);
  assert.deepEqual(result.body.items[0].actions, ["interview_feedback"]);
  for (const statement of statements) {
    assert.match(statement.sql, /d\.building IN \(\?\).*d\.building IN \(\?\).*a\.interviewer_id = \?/s);
    assert.doesNotMatch(statement.sql, /c\.phone/);
    assert.deepEqual(statement.params.slice(0, 3), ["试验楼", "试验楼", 1]);
    assert.ok(statement.params.includes("13000000001"));
  }
});

test("recruitment disallows skipped stages, full quotas and ambiguous or implicit roster links", async () => {
  let application = { id: appId, demandId, status: "screening", candidatePhone: "13000000001", candidateName: "测试应聘者", interviewerId: null, employeeId: null };
  let demand = { id: demandId, status: "approved", quantity: 1, hiredCount: 0, ...demandInput };
  let employees = [];
  const db = { transaction: fn => fn(), async query(sql) {
    if (sql.startsWith("SELECT a.id,")) return [[application]];
    if (sql.startsWith("SELECT d.id,")) return [[demand]];
    assert.fail("unexpected mutation or roster lookup");
  } };
  const action = (action, body = {}) => call({ method: "POST", path: ["applications", appId, "action"], body: { action, ...body }, db,
    readEmployees: async () => employees, createEmployee() { assert.fail("unexpected roster creation"); } });
  await assert.rejects(action("send_offer"), status(409));
  await assert.rejects(action("hire"), status(409));
  await assert.rejects(action("reject"), status(400));
  application = { ...application, status: "awaiting_arrival" };
  demand = { ...demand, hiredCount: 1 };
  await assert.rejects(action("hire"), /名额已满/);
  demand = { ...demand, hiredCount: 0 };
  employees = [{ id: 1, phone: "+86 130-0000-0001" }];
  await assert.rejects(action("hire"), /明确选择/);
  employees.push({ id: 2, phone: 13000000001 });
  await assert.rejects(action("hire", { linkEmployeeId: 1 }), /重复手机号/);
  application = { ...application, status: "hired", employeeId: 42 };
  assert.equal((await action("hire")).body.employeeId, 42);
});

test("recruitment SQL persists stages, enforces private candidates and atomically fills a hire quota", {
  skip: !process.env.HR_TEST_MYSQL_URL
}, async () => {
  const mysql = require(require.resolve("mysql2/promise", { paths: [require("node:path").join(__dirname, "../server")] }));
  const { createMySQLStore } = require("../server/mysql-store");
  const url = new URL(process.env.HR_TEST_MYSQL_URL);
  assert.ok(["127.0.0.1", "[::1]", "localhost"].includes(url.hostname));
  const database = "hr_recruitment_test_" + randomUUID().replaceAll("-", "");
  const options = { host: url.hostname.replace(/^\[|\]$/g, ""), port: Number(url.port || 3306),
    user: decodeURIComponent(url.username), password: decodeURIComponent(url.password), charset: "utf8mb4", connectionLimit: 4 };
  const control = mysql.createPool(options);
  let pool;
  try {
    await control.query(`CREATE DATABASE \`${database}\` CHARACTER SET utf8mb4`);
    pool = mysql.createPool({ ...options, database });
    const db = createMySQLStore(pool);
    const interviewer = { id: 1, name: "合成面试人", building: "试验楼", status: "在职" };
    await db.migrateFromLegacy({ revision: 1, employees: [interviewer] });
    for (const sql of RECRUITMENT_DDL) await pool.query(sql);
    const [tables] = await pool.query("SHOW TABLES LIKE 'hr\\_recruitment\\_%'");
    assert.deepEqual(tables.map(row => Object.values(row)[0]).sort(), [...RECRUITMENT_TABLES].sort());
    let failOnboarding = true;
    const request = (method, path, body = {}, actor = admin, query = new URLSearchParams()) => call({ method, path, body, actor, db, query,
      readEmployees: async () => (await db.read()).employees, readInterviewers: async () => [leader],
      createEmployee: async draft => {
        const bundle = await db.read();
        const employee = { ...draft, id: bundle.employees.length + 1 };
        await db.write({ ...bundle, revision: bundle.revision + 1, employees: [...bundle.employees, employee] });
        return employee;
      }, assignOnboarding: async () => {
        if (failOnboarding) throw new Error("synthetic training failure");
        return 1;
      } });
    const demand = (await request("POST", ["demands"], demandInput, leader)).body;
    const demandAction = (action, reason, actor = admin) => request("POST", ["demands", demand.id, "action"], { action, reason }, actor);
    assert.equal((await demandAction("submit", "", leader)).body.status, "submitted");
    assert.equal((await demandAction("return", "合成修改意见")).body.status, "returned");
    await demandAction("submit", "", leader);
    await demandAction("approve");
    assert.equal((await request("GET", ["demands"], {}, regional)).body.total, 1);
    const people = [];
    for (const phone of ["13000000001", "13000000002"]) {
      const person = (await request("POST", ["candidates"], { name: "合成应聘者", phone })).body;
      people.push(person);
      const app = (await request("POST", ["applications"], { demandId: demand.id, candidateId: person.id })).body;
      const act = (action, fields, actor = admin) => request("POST", ["applications", app.id, "action"], { action, ...fields }, actor);
      await act("screen_pass");
      await act("schedule_interview", { interviewerId: interviewer.id, interviewAt: interviewTime });
      const feedback = await act("interview_feedback", { feedback: "合成反馈" }, leader);
      assert.equal(feedback.body.candidatePhone, undefined);
      await act("interview_pass");
      await act("send_offer");
      assert.equal((await act("accept_offer", { expectedArrivalDate: "2026-12-08" })).body.status, "awaiting_arrival");
      person.appId = app.id;
    }
    const [first, second] = people;
    const hire = person => request("POST", ["applications", person.appId, "action"], { action: "hire" });
    await assert.rejects(hire(first), /synthetic training failure/);
    assert.equal((await db.read()).employees.length, 1, "roster writes roll back when onboarding fails");
    failOnboarding = false;
    const results = await Promise.allSettled([hire(first), hire(second)]);
    assert.equal(results.filter(row => row.status === "fulfilled").length, 1);
    assert.equal(results.find(row => row.status === "rejected").reason.status, 409);
    const hired = results.find(row => row.status === "fulfilled").value.body;
    assert.equal(hired.status, "hired");
    assert.equal(hired.onboardingAssigned, 1);
    const retry = await hire(people.find(person => person.appId === hired.id));
    assert.equal(retry.body.employeeId, hired.employeeId);
    assert.equal((await db.read()).employees.length, 2);
    const attachment = (await request("POST", ["candidates", first.id, "attachments"], { name: "合成.txt", data: "eA==" })).body;
    await assert.rejects(request("GET", ["candidates", first.id, "attachments", attachment.id], {}, leader), status(403));
    assert.equal((await request("GET", ["candidates", first.id, "attachments", attachment.id])).body.data, "eA==");
    const report = (await request("GET", ["reports"])).body;
    assert.equal(report.demandCounts.approved, 1);
    assert.equal(report.applicationCounts.hired, 1);
    assert.equal(report.averageDaysToHire, 0);
  } finally {
    if (pool) await pool.end();
    assert.match(database, /^hr_recruitment_test_[a-f0-9]{32}$/);
    await control.query(`DROP DATABASE IF EXISTS \`${database}\``);
    await control.end();
  }
});
