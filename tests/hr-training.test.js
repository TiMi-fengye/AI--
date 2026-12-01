"use strict";

const test = require("node:test");
const assert = require("node:assert/strict");
const { randomBytes } = require("node:crypto");
const { TRAINING_DDL, TRAINING_TABLES, training, assignOnboarding } = require("../server/hr-training");
const { createMySQLStore } = require("../server/mysql-store");

const now = new Date("2026-12-01T16:15:00.000Z");
const admin = { username: "admin-synthetic", role: "admin", employeeId: 10 };
const leader = { username: "leader-synthetic", role: "leader", buildings: ["甲楼"], employeeId: 20 };
const member = { username: "user-synthetic", role: "user", employeeId: 10 };
const employee = (id, values = {}) => ({ id, name: `测试人员${id}`, department: "设施部", building: "甲楼",
  position: "工程岗", status: "在职", createdAt: `identity-${id}`, ...values });
const status = code => error => error.status === code;
const request = (db, employees, config = {}) => async (method, path = [], body = {}, actor = admin, query = {}) => training({
  db, readEmployees: () => employees, now, actor, method, path, body, query: new URLSearchParams(query), ...config
});

test("training schema is independent of legacy sync, attendance and settlement tables", () => {
  assert.equal(TRAINING_DDL.length, TRAINING_TABLES.length);
  assert.deepEqual(TRAINING_DDL.map(statement => /^CREATE TABLE IF NOT EXISTS (hr_training_\w+)/.exec(statement)[1]), [...TRAINING_TABLES]);
  assert.match(TRAINING_DDL[2], /UNIQUE KEY uq_training_assignment \(session_id, employee_id\)/);
  assert.doesNotMatch(TRAINING_DDL.join("\n"), /(?:hr_attendance|hr_settlements|hr_employees)/);
});

test("pilot assignment options omit departed people, duplicate IDs, and other buildings", async () => {
  const roster = [employee(10, { employeeNo: "001", phone: "private" }), employee(20, { building: "乙楼" }), employee(30, { status: "离职" }),
    employee(40, { leaveDate: "2026-12-02" }), employee(50), employee("50", { name: "重复编号" })];
  const call = request(null, roster, { allowedBuildings: ["甲楼"] });
  assert.deepEqual((await call("GET", ["assignment-options"])).body, {
    employees: [{ id: 10, name: "测试人员10", building: "甲楼", department: "设施部", employeeNo: "001" }],
    buildings: ["甲楼"], departments: ["设施部"]
  });
  await assert.rejects(call("GET", ["assignment-options"], {}, leader), status(403));
});

test("onboarding applies building and position filters and is idempotent within a transaction", async () => {
  let transaction = false;
  const added = new Map();
  const db = {
    async transaction(action) { transaction = true; try { return await action(); } finally { transaction = false; } },
    async query(sql, args) {
      assert.equal(transaction, true);
      if (sql.startsWith("SELECT id,buildings,positions")) {
        assert.match(sql, /status='published' AND onboarding=1 AND due_date>=\? .*FOR UPDATE/);
        assert.deepEqual(args, ["2026-12-02"], "Shanghai calendar date");
        return [[{ id: "eligible", buildings: JSON.stringify(["甲楼"]), positions: ["工程岗"] },
          { id: "other-building", buildings: ["乙楼"], positions: [] }, { id: "other-position", buildings: [], positions: ["清洁岗"] }]];
      }
      if (sql.startsWith("SELECT employee_id")) {
        const [session, [id]] = args;
        assert.equal(session, "eligible");
        return [added.has(id) ? [{ employee_id: String(id) }] : []];
      }
      assert.match(sql, /^INSERT INTO hr_training_records/);
      const [[row]] = args;
      added.set(row[2], row);
      return [{ affectedRows: 1 }];
    }
  };
  assert.equal(await assignOnboarding({ db, employee: employee(10), now }), 1);
  assert.equal(await assignOnboarding({ db, employee: employee(10), now }), 0);
  assert.equal(await assignOnboarding({ db, employee: employee(20), now, allowedBuildings: ["乙楼"] }), 0);
  assert.equal(added.get(10)[5], "甲楼");
  assert.equal(added.get(10)[9], "pending");
  assert.equal(added.get(10)[10], 0);
});

test("reports scope unique current employee identity and use frozen organization with applicable denominators", async () => {
  const roster = [employee(10), employee(20), employee(30), employee("30"), employee(40, { building: "乙楼" })];
  const queries = [];
  const group = { building: "旧楼", department: "旧部", assigned: "5", participants: "4", completedParticipants: "1", completed: "1", absent: "1", pending: "1", exempt: "1", cancelled: "1",
    due: "3", overdue: "1", required: "3", requiredCompleted: "1", confirmedMinutes: "90" };
  let rows = [group, { ...group, grandTotal: "1" }];
  const db = { async query(sql, args) { queries.push([sql, args]); return [rows]; } };
  const call = request(db, roster, { allowedBuildings: ["甲楼"] });
  const { body } = await call("GET", ["reports"], {}, leader, { from: "2026-12-01", to: "2026-12-05", building: "旧楼" });
  assert.match(queries[0][0], /GROUP BY r.building,r.department/);
  assert.match(queries[0][0], /s\.start_date>=\?.*s\.start_date<=\?.*r\.building=\?/);
  assert.deepEqual(queries[0][1][4].map(pair => pair[0]), [10, 20]);
  assert.match(queries[0][1][4][0][1], /^[a-f0-9]{64}$/);
  assert.deepEqual(queries[0][1].slice(5), ["2026-12-01", "2026-12-05", "旧楼"]);
  assert.equal(body.summary.applicable, 3);
  assert.equal(body.summary.requiredCompletionRate, 1 / 3);
  assert.equal(body.summary.confirmedHours, 1.5);
  assert.equal(body.summary.participants, 4);
  assert.equal(body.summary.overdue, 1);
  assert.equal(body.groups[0].building, "旧楼");
  rows = [];
  const personal = (await call("GET", ["reports"], {}, admin, { personal: "1" })).body;
  assert.deepEqual(queries[1][1][4].map(pair => pair[0]), [10]);
  assert.equal(personal.summary.completionRate, null);
  assert.equal(personal.summary.requiredCompletionRate, null);
  await assert.rejects(call("GET", ["reports"], {}, admin, { from: "2026-02-30" }), status(400));
});

test("closed training corrections require an administrator, a final outcome, and an audit reason", async () => {
  const calls = [];
  const row = { id: "record", employee_id: "10", session_id: "class", session_status: "closed", status: "completed", minutes: "60", reason: "", session_minutes: 60 };
  const db = {
    transaction: action => action(),
    async query(sql, params) {
      calls.push([sql, params]);
      if (sql.includes("FROM hr_training_records r")) return [[{ ...row }]];
      return [{ affectedRows: 1 }];
    }
  };
  const call = request(db, [employee(10)]);
  await assert.rejects(call("PATCH", ["records", "record"], { status: "absent", reason: "复核" }, member), status(403));
  await assert.rejects(call("PATCH", ["records", "record"], { status: "absent", reason: "复核" }, leader), status(404));
  await assert.rejects(call("PATCH", ["records", "record"], { status: "absent" }), status(400));
  await assert.rejects(call("PATCH", ["records", "record"], { status: "pending", reason: "复核" }), status(409));
  assert.equal(calls.filter(([sql]) => /^(INSERT|UPDATE)/.test(sql)).length, 0);
  const { body } = await call("PATCH", ["records", "record"], { status: "exempt", reason: "复核通过" });
  assert.equal(body.record.status, "exempt");
  assert.equal(body.record.minutes, 0);
  const [update, audit] = calls.slice(-2);
  assert.match(update[0], /^UPDATE hr_training_records/);
  assert.match(audit[0], /^INSERT INTO hr_training_audit/);
  assert.deepEqual(audit[1], ["record", admin.username, "admin", "completed", "60", "", "exempt", 0, "复核通过", true, now.toISOString()]);
});

const mysqlConfigured = !!process.env.HR_TEST_MYSQL_URL;
const mysqlRequired = process.env.HR_REQUIRE_MYSQL_TESTS === "true";
test("MySQL training freezes published facts and persists scoped results, corrections, and onboarding", { skip: !mysqlConfigured && !mysqlRequired }, async () => {
  assert.ok(mysqlConfigured, "HR_TEST_MYSQL_URL is required for the MySQL integration job");
  const mysql = require(require.resolve("mysql2/promise", { paths: [require("node:path").join(__dirname, "../server")] }));
  const url = new URL(process.env.HR_TEST_MYSQL_URL);
  assert.ok(["localhost", "127.0.0.1", "[::1]"].includes(url.hostname), "Training integration only uses loopback MySQL");
  const options = { host: url.hostname.replace(/^\[|\]$/g, ""), port: Number(url.port || 3306), user: decodeURIComponent(url.username), password: decodeURIComponent(url.password), charset: "utf8mb4", connectionLimit: 4, supportBigNumbers: true, bigNumberStrings: true };
  const database = "hr_training_test_" + randomBytes(8).toString("hex");
  const root = mysql.createPool(options);
  let pool;
  try {
    await root.query(`CREATE DATABASE \`${database}\` CHARACTER SET utf8mb4 COLLATE utf8mb4_bin`);
    pool = mysql.createPool({ ...options, database });
    const db = createMySQLStore(pool);
    await db.migrateFromLegacy({ revision: 0, employees: [], attendance: [] });
    for (const ddl of TRAINING_DDL) await db.query(ddl);
    const roster = [employee(10), employee(20), employee(30, { building: "乙楼" }), employee(40), employee(40, { building: "乙楼" })];
    const call = request(db, roster, { allowedBuildings: ["甲楼"] });
    const { id: courseId } = (await call("POST", ["courses"], { name: "合成培训", required: true, minutes: 75 })).body.course;
    const { id: sessionId } = (await call("POST", ["sessions"], { courseId, name: "合成班次", startDate: "2026-12-01", dueDate: "2026-12-02", location: "合成场地", instructor: "合成讲师", onboarding: true, positions: ["工程岗"] })).body.session;
    await assert.rejects(call("POST", ["sessions", sessionId, "publish"], { employeeIds: [30] }), status(403));
    await assert.rejects(call("POST", ["sessions", sessionId, "publish"], { employeeIds: [40] }), status(400));
    const publish = await call("POST", ["sessions", sessionId, "publish"], { employeeIds: [10, 10], departments: ["设施部"] });
    assert.equal(publish.body.assigned, 2);
    assert.equal((await call("POST", ["sessions", sessionId, "assign"], { employeeIds: [10] })).body.assigned, 0);
    await call("PATCH", ["courses", courseId], { name: "调整后课程", minutes: 95, required: false });
    await assert.rejects(call("POST", ["sessions", sessionId, "close"]), status(409));

    const first = (await call("GET", [], {}, member)).body;
    assert.equal(first.records.length, 1);
    assert.equal(first.sessions[0].courseName, "合成培训");
    assert.equal(first.sessions[0].location, "合成场地");
    assert.equal(first.sessions[0].instructor, "合成讲师");
    assert.equal(first.sessions[0].required, true);
    const id = first.records[0].id;
    assert.equal((await call("GET", [], {}, admin, { personal: "1" })).body.records.length, 1);
    const result = await call("PATCH", ["records", id], { status: "completed" }, leader);
    assert.equal(result.body.record.minutes, 75);
    await assert.rejects(call("PATCH", ["records", id], { status: "exempt", reason: "测试" }, leader), status(403));

    roster[0].building = "乙楼";
    assert.equal((await call("GET", [], {}, leader)).body.records.some(row => row.id === id), false);
    roster[0].building = "甲楼";
    roster[0].department = "不同部门";
    assert.equal((await call("GET", [], {}, member)).body.records[0].department, "设施部");
    roster.push(employee("10", { createdAt: "other-person" }));
    assert.equal((await call("GET", [], {}, member)).body.records.length, 0);
    roster.shift();
    assert.equal((await call("GET", [], {}, member)).body.records.length, 0, "a reused ID cannot reveal the old employee record");
    const other = (await call("GET", [], {}, leader)).body.records.find(row => row.employeeId === 20);
    await call("PATCH", ["records", other.id], { status: "absent" }, leader);

    const hired = employee(50);
    const retry = () => assignOnboarding({ db, employee: hired, allowedBuildings: ["甲楼"], now });
    assert.deepEqual((await Promise.all([retry(), retry()])).sort(), [0, 1]);
    assert.equal(await assignOnboarding({ db, employee: hired, allowedBuildings: ["甲楼"], now }), 0);
    await assert.rejects(db.transaction(async () => {
      assert.equal(await assignOnboarding({ db, employee: employee(55), now }), 1);
      throw new Error("synthetic hire rollback");
    }), /synthetic hire rollback/);
    assert.equal((await call("GET", [])).body.records.some(row => row.employeeId === 55), false);
    assert.equal(await assignOnboarding({ db, employee: employee(60), now: new Date("2026-12-04T01:00:00Z") }), 0);
    const hireRecord = (await call("GET", [])).body.records.find(row => row.employeeId === hired.id);
    await call("PATCH", ["records", hireRecord.id], { status: "cancelled", reason: "合成原因" });
    const report = (await call("GET", ["reports"])).body;
    assert.equal(report.summary.confirmedMinutes, 75);
    assert.equal(report.summary.requiredCompletionRate, 0.5);
    assert.equal(report.summary.participants, 3);
    await call("POST", ["sessions", sessionId, "close"]);
    await assert.rejects(call("PATCH", ["records", other.id], { status: "completed", reason: "迟到更正" }, leader), status(403));
    await call("PATCH", ["records", id], { status: "exempt", reason: "复核培训材料" });
    const audit = (await call("GET", ["records", id, "audit"])).body.audit;
    assert.deepEqual(audit.map(entry => [entry.previousStatus, entry.status, entry.afterClose]), [["completed", "exempt", true], ["pending", "completed", false]]);
    assert.equal(await assignOnboarding({ db, employee: employee(70), now }), 0);

    roster.find(person => person.id === 20).department = "调整后部门";
    await call("PATCH", ["courses", courseId], { required: true });
    const nextSession = (await call("POST", ["sessions"], { courseId, startDate: "2026-12-03", dueDate: "2026-12-04" })).body.session;
    await call("POST", ["sessions", nextSession.id, "publish"], { employeeIds: [20] });
    const joined = (await call("GET", ["reports"])).body;
    assert.equal(joined.summary.assigned, 4);
    assert.equal(joined.summary.participants, 3, "historical department changes still count one person globally");
    assert.equal(joined.groups.reduce((total, group) => total + group.participants, 0), 4);
    assert.equal(joined.summary.required, 1, "the future mandatory assignment does not enter the current denominator");
    assert.deepEqual((await db.read()).attendance, []);
  } finally {
    if (pool) await pool.end();
    assert.match(database, /^hr_training_test_[a-f0-9]{16}$/);
    await root.query(`DROP DATABASE IF EXISTS \`${database}\``);
    await root.end();
  }
});
