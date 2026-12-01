"use strict";

const test = require("node:test"), assert = require("node:assert/strict"), crypto = require("node:crypto");
const { createMySQLStore } = require("../server/mysql-store");
const { DEVELOPMENT_TABLES, installDevelopmentSchema, verifyDevelopmentSchema } = require("../server/hr-development-schema");
const { createEmployee, readPeople, secureRecruitment, settings, createHRDevelopment } = require("../server/hr-development");
const { recruitment } = require("../server/hr-recruitment");
const { training, assignOnboarding } = require("../server/hr-training");

const admin = { username: "hr", role: "admin" };
const leader = { username: "leader-a", role: "leader", buildings: ["楼栋A"] };

test("module discovery is authenticated, feature flags are closed by default, and recruitment rejects an insecure or spoofed origin", async () => {
  assert.deepEqual(settings({}, {}), { recruitment: false, training: false, allowedBuildings: undefined });
  assert.throws(() => settings({ training: "yes" }, {}), /开关/);
  const tls = secureRecruitment({ headers: { "x-forwarded-proto": "https" }, socket: { remoteAddress: "203.0.113.50" } });
  assert.equal(tls, false);
  assert.equal(secureRecruitment({ headers: { "x-forwarded-proto": "https" }, socket: { remoteAddress: "127.0.0.1" } }), true);
  assert.equal(secureRecruitment({ headers: { host: "public.example", "x-forwarded-proto": "http" }, socket: { remoteAddress: "127.0.0.1" } }), false);
  const replies = [];
  const auth = { requireUser(req) { if (req.actor) return req.actor; throw Object.assign(new Error("登录"), { status: 401 }); } };
  const gateway = createHRDevelopment({ auth, enabled: settings({ recruitment: true, training: true }, {}),
    getStore: () => assert.fail("discovery and denied actions must not touch storage"),
    sendJson: (_, status, value) => replies.push([status, value]) });
  const req = { method: "GET", headers: { host: "public.example" }, socket: { remoteAddress: "203.0.113.50" } };
  const query = new URLSearchParams();
  assert.equal(await gateway.handle(req, {}, "/api/data/snapshot.json", query), false);
  await gateway.handle(req, {}, "/api/hr/features", query);
  await gateway.handle({ ...req, actor: admin }, {}, "/api/hr/features", query);
  await gateway.handle({ ...req, actor: admin }, {}, "/api/hr/recruitment/candidates", query);
  assert.deepEqual(replies.map(item => item[0]), [401, 200, 403]);
  assert.deepEqual(replies[1][1].features, { recruitment: false, training: true });
});

const enabled = process.env.HR_REQUIRE_MYSQL_TESTS === "true" || !!process.env.HR_TEST_MYSQL_URL;
test("real MySQL installs the additive schema and commits hire plus onboarding exactly once", { skip: !enabled }, async () => {
  assert.ok(process.env.HR_TEST_MYSQL_URL, "An isolated MySQL endpoint is required in CI");
  const url = new URL(process.env.HR_TEST_MYSQL_URL);
  assert.ok(["127.0.0.1", "localhost", "[::1]"].includes(url.hostname));
  const mysql = require(require.resolve("mysql2/promise", { paths: [require("node:path").join(__dirname, "../server")] }));
  const config = { host: url.hostname.replace(/^\[|\]$/g, ""), port: Number(url.port || 3306), user: decodeURIComponent(url.username),
    password: decodeURIComponent(url.password), supportBigNumbers: true, bigNumberStrings: true, charset: "utf8mb4" };
  const outside = await mysql.createConnection(config);
  const database = "hr_development_test_" + crypto.randomBytes(8).toString("hex");
  let pool;
  try {
    await outside.query(`CREATE DATABASE \`${database}\``);
    pool = mysql.createPool({ ...config, database });
    const db = createMySQLStore(pool);
    await db.migrateFromLegacy({ revision: 0, employees: [{ id: 42, name: "合成面试员", building: "楼栋A", status: "在职" }], attendance: [] });
    const connection = await pool.getConnection();
    try {
      await installDevelopmentSchema(connection);
      assert.deepEqual((await installDevelopmentSchema(connection)).tables, DEVELOPMENT_TABLES);
    } finally { connection.release(); }
    assert.equal((await verifyDevelopmentSchema(db)).schemaVersion, 1);
    const people = () => readPeople(db);
    const train = async (method, path, body, actor = admin) => (await training({ method, path, body, actor, db, readEmployees: people,
      allowedBuildings: ["楼栋A"] })).body;
    const recruit = async (method, path, body, actor = admin, onboarding = employee => assignOnboarding({ db, employee })) =>
      (await recruitment({ method, path, body, actor, db, readEmployees: people,
        readOrganization: async () => ({ buildings: ["楼栋A", "楼栋B"], regions: ["区域A"], departments: ["设施"], positions: ["运维"], companies: ["正式"] }),
        readInterviewers: async () => [{ ...leader, employeeId: 42 }], createEmployee: draft => createEmployee(db, draft), assignOnboarding: onboarding,
        allowedBuildings: ["楼栋A"] })).body;
    const { course } = await train("POST", ["courses"], { name: "安全作业", required: true, minutes: 60 });
    const { session } = await train("POST", ["sessions"], { courseId: course.id, name: "岗位入职", startDate: "2026-01-01", dueDate: "2099-12-31", onboarding: true,
      buildings: ["楼栋A"], positions: ["运维"] });
    await train("POST", ["sessions", session.id, "publish"], {});
    const demand = await recruit("POST", ["demands"], { building: "楼栋A", department: "设施", region: "区域A", position: "运维", quantity: 1, reason: "测试岗位" }, leader);
    await assert.rejects(recruit("GET", ["demands", demand.id], {}, { ...leader, buildings: ["楼栋B"] }), { status: 404 });
    await recruit("POST", ["demands", demand.id, "action"], { action: "submit" }, leader);
    await recruit("POST", ["demands", demand.id, "action"], { action: "approve" });
    const candidate = await recruit("POST", ["candidates"], { name: "合成候选人", phone: "13800000001" });
    const application = await recruit("POST", ["applications"], { demandId: demand.id, candidateId: candidate.id });
    const decision = (action, more, onboarding) => recruit("POST", ["applications", application.id, "action"], { action, ...more }, admin, onboarding);
    await decision("screen_pass");
    await decision("schedule_interview", { interviewerId: 42, interviewAt: "2026-12-01T09:30+08:00" });
    await decision("interview_feedback", { feedback: "合成反馈" });
    await decision("interview_pass");
    await decision("send_offer");
    await decision("accept_offer");
    await assert.rejects(decision("hire", {}, async () => { throw new Error("Synthetic onboarding failure"); }), /Synthetic/);
    assert.equal((await people()).length, 1);
    const [first, second] = await Promise.all([decision("hire"), decision("hire")]);
    assert.equal(first.employeeId, second.employeeId);
    const employees = await people();
    assert.equal(employees.length, 2);
    const employee = employees.find(row => row.id !== 42);
    assert.equal(employee.name, "合成候选人");
    const own = await train("GET", [], {}, { username: "employee", role: "user", employeeId: employee.id });
    assert.equal(own.records.length, 1);
    await train("PATCH", ["records", own.records[0].id], { status: "completed", minutes: 60 }, leader);
    await train("POST", ["sessions", session.id, "close"], {});
    const report = await train("GET", ["reports"]);
    assert.equal(report.summary.completed, 1);
    assert.equal(report.summary.confirmedMinutes, 60);
    assert.deepEqual((await db.read()).attendance, []);
  } finally {
    if (pool) await pool.end();
    await outside.query(`DROP DATABASE IF EXISTS \`${database}\``);
    await outside.end();
  }
});
