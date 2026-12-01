"use strict";

const { createHash, randomUUID } = require("node:crypto");

const TRAINING_TABLES = Object.freeze([
  "hr_training_courses", "hr_training_sessions", "hr_training_records", "hr_training_audit"
]);
const TRAINING_DDL = Object.freeze([
  `CREATE TABLE IF NOT EXISTS hr_training_courses (
    id CHAR(36) CHARACTER SET ascii COLLATE ascii_bin NOT NULL PRIMARY KEY,
    name VARCHAR(200) NOT NULL, description VARCHAR(2000) NOT NULL,
    minutes SMALLINT UNSIGNED NOT NULL, required TINYINT(1) NOT NULL
  ) ENGINE=InnoDB DEFAULT CHARSET=utf8mb4 COLLATE=utf8mb4_bin`,
  `CREATE TABLE IF NOT EXISTS hr_training_sessions (
    id CHAR(36) CHARACTER SET ascii COLLATE ascii_bin NOT NULL PRIMARY KEY,
    course_id CHAR(36) CHARACTER SET ascii COLLATE ascii_bin NOT NULL,
    name VARCHAR(200) NOT NULL, course_name VARCHAR(200) NOT NULL,
    course_description VARCHAR(2000) NOT NULL, minutes SMALLINT UNSIGNED NOT NULL,
    required TINYINT(1) NOT NULL, status ENUM('draft','published','closed') NOT NULL,
    location VARCHAR(255) NOT NULL, instructor VARCHAR(255) NOT NULL,
    start_date CHAR(10) CHARACTER SET ascii NOT NULL, due_date CHAR(10) CHARACTER SET ascii NOT NULL,
    onboarding TINYINT(1) NOT NULL, buildings JSON NOT NULL, positions JSON NOT NULL,
    published_at CHAR(24) CHARACTER SET ascii NULL, closed_at CHAR(24) CHARACTER SET ascii NULL,
    KEY idx_training_onboarding (status, onboarding, due_date), KEY idx_training_start (start_date),
    FOREIGN KEY (course_id) REFERENCES hr_training_courses (id)
  ) ENGINE=InnoDB DEFAULT CHARSET=utf8mb4 COLLATE=utf8mb4_bin`,
  `CREATE TABLE IF NOT EXISTS hr_training_records (
    id CHAR(36) CHARACTER SET ascii COLLATE ascii_bin NOT NULL PRIMARY KEY,
    session_id CHAR(36) CHARACTER SET ascii COLLATE ascii_bin NOT NULL,
    employee_id BIGINT UNSIGNED NOT NULL, employee_key CHAR(64) CHARACTER SET ascii COLLATE ascii_bin NOT NULL,
    employee_name VARCHAR(255) NOT NULL, building VARCHAR(255) NOT NULL, department VARCHAR(255) NOT NULL,
    region VARCHAR(255) NOT NULL, position VARCHAR(255) NOT NULL,
    status ENUM('pending','completed','absent','cancelled','exempt') NOT NULL,
    minutes SMALLINT UNSIGNED NOT NULL, reason VARCHAR(1000) NOT NULL,
    assigned_at CHAR(24) CHARACTER SET ascii NOT NULL, updated_at CHAR(24) CHARACTER SET ascii NOT NULL,
    UNIQUE KEY uq_training_assignment (session_id, employee_id),
    KEY idx_training_employee (employee_id, employee_key), KEY idx_training_pending (session_id, status),
    KEY idx_training_assigned (assigned_at, id), FOREIGN KEY (session_id) REFERENCES hr_training_sessions (id)
  ) ENGINE=InnoDB DEFAULT CHARSET=utf8mb4 COLLATE=utf8mb4_bin`,
  `CREATE TABLE IF NOT EXISTS hr_training_audit (
    id BIGINT UNSIGNED NOT NULL AUTO_INCREMENT PRIMARY KEY,
    record_id CHAR(36) CHARACTER SET ascii COLLATE ascii_bin NOT NULL,
    actor VARCHAR(100) NOT NULL, actor_role VARCHAR(24) NOT NULL,
    previous_status VARCHAR(12) NOT NULL, previous_minutes SMALLINT UNSIGNED NOT NULL,
    previous_reason VARCHAR(1000) NOT NULL, status VARCHAR(12) NOT NULL,
    minutes SMALLINT UNSIGNED NOT NULL, reason VARCHAR(1000) NOT NULL,
    after_close TINYINT(1) NOT NULL, changed_at CHAR(24) CHARACTER SET ascii NOT NULL,
    KEY idx_training_audit_record (record_id, id), FOREIGN KEY (record_id) REFERENCES hr_training_records (id)
  ) ENGINE=InnoDB DEFAULT CHARSET=utf8mb4 COLLATE=utf8mb4_bin`
]);

const shanghaiDay = new Intl.DateTimeFormat("sv-SE", { timeZone: "Asia/Shanghai", year: "numeric", month: "2-digit", day: "2-digit" });
const statuses = new Set(["pending", "completed", "absent", "cancelled", "exempt"]);
const leaderStatuses = new Set(["pending", "completed", "absent"]);
const recordPageSize = 500;

function requireValue(condition, status, message) {
  if (!condition) throw Object.assign(new Error(message), { status });
}

function checkedText(value, field, max, required = false) {
  requireValue(typeof value === "string" && value.trim().length <= max && (!required || value.trim()), 400, `${field}格式无效`);
  return value.trim();
}

function checkedBoolean(value, field) {
  requireValue(typeof value === "boolean", 400, `${field}格式无效`);
  return value;
}

function checkedMinutes(value, minimum = 0) {
  requireValue(Number.isSafeInteger(value) && value >= minimum && value <= 1440, 400, "培训时长须为有效分钟数");
  return value;
}

function checkedDate(value, field) {
  const date = new Date(typeof value === "string" ? `${value}T00:00:00.000Z` : NaN);
  requireValue(typeof value === "string" && /^\d{4}-\d{2}-\d{2}$/.test(value) && Number.isFinite(date.getTime()) && date.toISOString().startsWith(value), 400, `${field}格式无效`);
  return value;
}

function checkedLabels(value, field) {
  requireValue(Array.isArray(value) && value.length <= 500, 400, `${field}选项格式无效`);
  return [...new Set(value.map(item => checkedText(item, field, 255, true)))];
}

function employeeId(value) {
  const id = typeof value === "string" && /^[1-9]\d*$/.test(value) ? Number(value) : value;
  return Number.isSafeInteger(id) && id > 0 ? id : null;
}

function staffById(employees) {
  const staff = new Map();
  for (const employee of employees) {
    const id = employeeId(employee?.id);
    if (id) staff.set(id, staff.has(id) ? null : employee);
  }
  return staff;
}

function identityKey(employee) {
  // Modern records have a creation timestamp. For legacy records require their
  // original identifying details to match, even after a legacy ID is reused.
  const marker = typeof employee.createdAt === "string" && employee.createdAt.trim()
    ? ["created", employee.createdAt]
    : ["legacy", employee.name ?? "", employee.employeeNo ?? "", employee.joinDate ?? ""];
  return createHash("sha256").update(JSON.stringify([employeeId(employee.id), ...marker])).digest("hex");
}

function activeEmployee(employee, today) {
  return employee.status !== "离职" && !(employee.leaveDate && employee.leaveDate <= today);
}

function selectable(employee, today, allowedBuildings) {
  return activeEmployee(employee, today) && (!allowedBuildings || allowedBuildings.includes(employee.building));
}

function buildingAccess(actor, employee) {
  return actor.role === "leader" && Boolean(employee.building) && actor.buildings?.includes(employee.building);
}

function currentScope(actor, staff, allowedBuildings, personal) {
  const scope = new Map();
  for (const [id, employee] of staff) {
    if (!employee || (allowedBuildings && !allowedBuildings.includes(employee.building))) continue;
    const canRecord = !personal && buildingAccess(actor, employee);
    if (canRecord || id === employeeId(actor.employeeId)) scope.set(id, { key: identityKey(employee), canRecord });
  }
  return scope;
}

function scopeCondition(scope) {
  if (scope === null) return ["1=1", []];
  if (!scope.size) return ["1=0", []];
  const tuples = [...scope].map(([id, value]) => [id, value.key]);
  return ["(r.employee_id,r.employee_key) IN (?)", [tuples]];
}

function jsonArray(value) {
  return typeof value === "string" ? JSON.parse(value) : value;
}

function courseView(row) {
  return { id: row.id, name: row.name, description: row.description, minutes: Number(row.minutes), required: Boolean(Number(row.required)) };
}

function sessionView(row, admin, today) {
  const session = {
    id: row.id, courseId: row.course_id, name: row.name, courseName: row.course_name,
    courseDescription: row.course_description, minutes: Number(row.minutes), required: Boolean(Number(row.required)),
    status: row.status, startDate: row.start_date, dueDate: row.due_date, location: row.location, instructor: row.instructor,
    onboarding: Boolean(Number(row.onboarding)), buildings: admin ? jsonArray(row.buildings) : [], positions: admin ? jsonArray(row.positions) : [],
    publishedAt: row.published_at, closedAt: row.closed_at, canAssign: admin && openForAssignment(row, today)
  };
  if (admin) session.pendingCount = Number(row.pending_count || 0);
  return session;
}

function recordView(row, scope) {
  const employee = scope?.get(Number(row.employee_id));
  const canRecord = scope === null || (employee?.canRecord === true && row.session_status === "published" && leaderStatuses.has(row.status));
  return {
    id: row.id, sessionId: row.session_id, employeeId: Number(row.employee_id), employeeName: row.employee_name,
    building: row.building, department: row.department, region: row.region, position: row.position,
    status: row.status, minutes: Number(row.minutes), reason: row.reason,
    assignedAt: row.assigned_at, updatedAt: row.updated_at, canRecord
  };
}

function auditView(row) {
  return {
    id: String(row.id), actor: row.actor, role: row.actor_role,
    previousStatus: row.previous_status, previousMinutes: Number(row.previous_minutes), previousReason: row.previous_reason,
    status: row.status, minutes: Number(row.minutes), reason: row.reason,
    afterClose: Boolean(Number(row.after_close)), changedAt: row.changed_at
  };
}

async function requireCourse(db, id) {
  const [[row]] = await db.query("SELECT * FROM hr_training_courses WHERE id=?", [id]);
  requireValue(row, 404, "培训课程不存在");
  return row;
}

async function requireSession(db, id) {
  const [[row]] = await db.query("SELECT * FROM hr_training_sessions WHERE id=? FOR UPDATE", [id]);
  requireValue(row, 404, "培训班次不存在");
  return row;
}

async function saveCourse(db, body, id) {
  const current = id ? await requireCourse(db, id) : {};
  const name = checkedText(body.name ?? current.name, "课程名称", 200, true);
  const description = checkedText(body.description ?? current.description ?? "", "课程描述", 2000);
  const minutes = checkedMinutes(body.minutes ?? Number(current.minutes), 1);
  const required = checkedBoolean(body.required ?? Boolean(Number(current.required)), "必修设置");
  const key = id || randomUUID();
  if (id) await db.query("UPDATE hr_training_courses SET name=?,description=?,minutes=?,required=? WHERE id=?", [name, description, minutes, required, key]);
  else await db.query("INSERT INTO hr_training_courses (name,description,minutes,required,id) VALUES (?,?,?,?,?)", [name, description, minutes, required, key]);
  return { status: id ? 200 : 201, body: { course: { id: key, name, description, minutes, required } } };
}

async function saveSession(db, body, id, today) {
  const current = id ? await requireSession(db, id) : {};
  requireValue(!id || current.status === "draft", 409, "仅可修改草稿班次");
  const courseId = checkedText(body.courseId ?? current.course_id, "培训课程", 36, true);
  const course = await requireCourse(db, courseId);
  const session = {
    id: id || randomUUID(), course_id: courseId,
    name: checkedText(body.name ?? current.name ?? course.name, "班次名称", 200, true),
    course_name: course.name, course_description: course.description, minutes: course.minutes, required: course.required,
    location: checkedText(body.location ?? current.location ?? "", "培训地点", 255),
    instructor: checkedText(body.instructor ?? current.instructor ?? "", "培训讲师", 255),
    start_date: checkedDate(body.startDate ?? current.start_date, "开始日期"), due_date: checkedDate(body.dueDate ?? current.due_date, "截止日期"),
    onboarding: checkedBoolean(body.onboarding ?? Boolean(Number(current.onboarding)), "入职培训设置"),
    buildings: checkedLabels(body.buildings ?? jsonArray(current.buildings) ?? [], "楼栋"),
    positions: checkedLabels(body.positions ?? jsonArray(current.positions) ?? [], "岗位"),
    status: "draft", published_at: null, closed_at: null
  };
  requireValue(session.start_date <= session.due_date, 400, "截止日期不可早于开始日期");
  const params = [session.course_id, session.name, session.course_name, session.course_description, session.minutes, session.required, session.start_date,
    session.due_date, session.location, session.instructor, session.onboarding, JSON.stringify(session.buildings), JSON.stringify(session.positions), session.id];
  if (id) await db.query(`UPDATE hr_training_sessions SET course_id=?,name=?,course_name=?,course_description=?,minutes=?,required=?,
    start_date=?,due_date=?,location=?,instructor=?,onboarding=?,buildings=?,positions=? WHERE id=?`, params);
  else await db.query(`INSERT INTO hr_training_sessions (course_id,name,course_name,course_description,minutes,required,start_date,due_date,
    location,instructor,onboarding,buildings,positions,id,status) VALUES (?,?,?,?,?,?,?,?,?,?,?,?,?,?,'draft')`, params);
  return { status: id ? 200 : 201, body: { session: sessionView(session, true, today) } };
}

function openForAssignment(session, today) {
  return session.status === "published" && session.due_date >= today;
}

function assignmentTargets(body, staff, today, allowedBuildings) {
  const explicit = body.employeeIds ?? [];
  requireValue(Array.isArray(explicit) && explicit.length <= 10000, 400, "参训人员列表格式无效");
  const ids = new Set(explicit.map(employeeId));
  const buildings = new Set(checkedLabels(body.buildings ?? [], "楼栋"));
  const departments = new Set(checkedLabels(body.departments ?? [], "部门"));
  for (const id of ids) {
    const employee = staff.get(id);
    requireValue(employee && activeEmployee(employee, today), 400, "指定的参训人员不存在、已离职或编号重复");
    requireValue(!allowedBuildings || allowedBuildings.includes(employee.building), 403, "参训人员超出已启用的楼栋范围");
  }
  const result = [];
  for (const [id, employee] of staff) {
    if (employee && selectable(employee, today, allowedBuildings) && (ids.has(id) || buildings.has(employee.building) || departments.has(employee.department))) result.push(employee);
  }
  return result;
}

function employeeLabel(value) {
  return typeof value === "string" ? [...value].slice(0, 255).join("") : "";
}

async function assignmentOptions(loadStaff, today, allowedBuildings) {
  const employees = [];
  for (const [id, employee] of await loadStaff()) {
    if (!employee || !selectable(employee, today, allowedBuildings)) continue;
    const { name, building, department, employeeNo } = employee;
    employees.push({ id, name: employeeLabel(name), building: employeeLabel(building), department: employeeLabel(department), employeeNo: employeeLabel(employeeNo) });
  }
  const options = key => [...new Set(employees.map(employee => employee[key]).filter(Boolean))].sort((a, b) => a.localeCompare(b, "zh-CN"));
  return { body: { employees, buildings: options("building"), departments: options("department") } };
}

async function insertAssignments(db, sessionId, employees, stamp) {
  if (!employees.length) return 0;
  const ids = employees.map(employee => employeeId(employee.id));
  const [rows] = await db.query("SELECT employee_id FROM hr_training_records WHERE session_id=? AND employee_id IN (?)", [sessionId, ids]);
  const assigned = new Set(rows.map(row => Number(row.employee_id)));
  const additions = employees.filter(employee => !assigned.has(employeeId(employee.id)));
  for (let offset = 0; offset < additions.length; offset += 200) {
    const values = additions.slice(offset, offset + 200).map(employee => [randomUUID(), sessionId, employeeId(employee.id), identityKey(employee),
      employeeLabel(employee.name), employeeLabel(employee.building), employeeLabel(employee.department), employeeLabel(employee.region),
      employeeLabel(employee.position), "pending", 0, "", stamp, stamp]);
    await db.query(`INSERT INTO hr_training_records (id,session_id,employee_id,employee_key,employee_name,building,department,region,position,status,
      minutes,reason,assigned_at,updated_at) VALUES ?`, [values]);
  }
  return additions.length;
}

async function pendingCount(db, id) {
  const [[row]] = await db.query("SELECT COUNT(*) AS total FROM hr_training_records WHERE session_id=? AND status='pending'", [id]);
  return Number(row.total);
}

async function sessionAction(db, id, action, body, loadStaff, allowedBuildings, today, stamp) {
  const session = await requireSession(db, id);
  if (action === "close") {
    requireValue(session.status === "published", 409, "仅可结案已发布的班次");
    requireValue(await pendingCount(db, id) === 0, 409, "请先确认所有学员的培训结果");
    await db.query("UPDATE hr_training_sessions SET status='closed',closed_at=? WHERE id=?", [stamp, id]);
    return { body: { session: sessionView({ ...session, status: "closed", closed_at: stamp }, true, today) } };
  }

  const publishing = action === "publish";
  if (publishing) {
    requireValue(session.status === "draft", 409, "仅可发布草稿班次");
    requireValue(session.due_date >= today, 409, "已超过班次截止日期");
  } else requireValue(openForAssignment(session, today), 409, "仅可为未到期的已发布班次补充学员");

  const targets = assignmentTargets(body, await loadStaff(), today, allowedBuildings);
  requireValue(targets.length || (publishing && Boolean(Number(session.onboarding))), 400, "请选择至少一名符合条件的参训人员");
  if (publishing) {
    const course = await requireCourse(db, session.course_id);
    await db.query("UPDATE hr_training_sessions SET status='published',published_at=?,course_name=?,course_description=?,minutes=?,required=? WHERE id=?",
      [stamp, course.name, course.description, course.minutes, course.required, id]);
    Object.assign(session, { status: "published", published_at: stamp, course_name: course.name, course_description: course.description, minutes: course.minutes, required: course.required });
  }
  const assigned = await insertAssignments(db, id, targets, stamp);
  session.pending_count = await pendingCount(db, id);
  return { body: { session: sessionView(session, true, today), assigned } };
}

async function recordResult(db, id, body, actor, loadScope, stamp) {
  const [[row]] = await db.query(`SELECT r.*,s.status AS session_status,s.minutes AS session_minutes FROM hr_training_records r
    JOIN hr_training_sessions s ON s.id=r.session_id WHERE r.id=? FOR UPDATE`, [id]);
  const scope = await loadScope();
  const employee = scope?.get(Number(row?.employee_id));
  requireValue(row && (scope === null || employee?.key === row.employee_key), 404, "培训记录不存在");
  requireValue(scope === null || employee?.canRecord, 403, "只能为所负责楼栋的人员登记培训结果");
  requireValue(row.session_status !== "draft", 409, "班次发布后才能登记结果");

  const status = body.status;
  const closed = row.session_status === "closed";
  requireValue(statuses.has(status), 400, "培训结果无效");
  if (scope !== null) {
    requireValue(!closed, 403, "结案后仅管理员可更正培训结果");
    requireValue(leaderStatuses.has(status) && leaderStatuses.has(row.status), 403, "取消和免修由管理员处理");
  }
  requireValue(!closed || status !== "pending", 409, "结案后须保留最终结果");
  const reason = checkedText(body.reason ?? "", "培训结果原因", 1000, closed || status === "exempt" || status === "cancelled");
  if (status !== "completed") requireValue(body.minutes === undefined || body.minutes === 0, 400, "仅完成记录可确认培训学时");
  const minutes = status === "completed" ? checkedMinutes(body.minutes ?? Number(row.session_minutes), 1) : 0;
  if (status !== row.status || minutes !== Number(row.minutes) || reason !== row.reason) {
    await db.query("UPDATE hr_training_records SET status=?,minutes=?,reason=?,updated_at=? WHERE id=?", [status, minutes, reason, stamp, id]);
    await db.query(`INSERT INTO hr_training_audit (record_id,actor,actor_role,previous_status,previous_minutes,previous_reason,status,minutes,reason,
      after_close,changed_at) VALUES (?,?,?,?,?,?,?,?,?,?,?)`, [id, actor.username, actor.role, row.status, row.minutes, row.reason, status, minutes, reason, closed, stamp]);
    Object.assign(row, { status, minutes, reason, updated_at: stamp });
  }
  return { body: { record: recordView(row, scope) } };
}

async function catalog(db, scope, query, today) {
  const admin = scope === null;
  const [predicate, predicateValues] = scopeCondition(scope);
  const page = query.has("page") ? Number(query.get("page")) : 1;
  requireValue(Number.isSafeInteger(page) && page >= 1 && page <= 100000, 400, "培训记录页码无效");
  const sessionId = query.get("sessionId");
  const filter = sessionId ? " AND r.session_id=?" : "";
  const [sessionRows] = await db.query(`SELECT s.*${admin ? ", (SELECT COUNT(*) FROM hr_training_records r WHERE r.session_id=s.id AND r.status='pending') AS pending_count" : ""}
    FROM hr_training_sessions s WHERE ${admin ? "1=1" : `s.status<>'draft' AND EXISTS (SELECT 1 FROM hr_training_records r WHERE r.session_id=s.id AND ${predicate})`}
    ORDER BY s.start_date DESC,s.id`, predicateValues);
  const [records] = await db.query(`SELECT r.*,s.status AS session_status FROM hr_training_records r JOIN hr_training_sessions s ON s.id=r.session_id
    WHERE ${predicate}${filter} ORDER BY r.assigned_at DESC,r.id LIMIT ? OFFSET ?`,
    [...predicateValues, ...(sessionId ? [sessionId] : []), recordPageSize + 1, (page - 1) * recordPageSize]);
  const [courses] = admin ? await db.query("SELECT * FROM hr_training_courses ORDER BY name,id") : [[]];
  return { body: { courses: courses.map(courseView), sessions: sessionRows.map(row => sessionView(row, admin, today)),
    records: records.slice(0, recordPageSize).map(row => recordView(row, scope)), recordPage: { page, hasMore: records.length > recordPageSize },
    capabilities: { manage: admin, record: admin || [...scope.values()].some(value => value.canRecord) } } };
}

const countFields = ["assigned", "participants", "completedParticipants", "completed", "absent", "pending", "exempt", "cancelled", "due", "overdue", "required", "requiredCompleted", "confirmedMinutes"];

function withRates(counts) {
  const applicable = counts.assigned - counts.cancelled - counts.exempt;
  return { ...counts, applicable, completionRate: applicable ? counts.completed / applicable : null,
    requiredCompletionRate: counts.required ? counts.requiredCompleted / counts.required : null,
    confirmedHours: Math.round(counts.confirmedMinutes * 100 / 60) / 100 };
}

async function report(db, scope, query, today) {
  const [predicate, values] = scopeCondition(scope);
  const conditions = [predicate];
  const from = query.has("from") ? checkedDate(query.get("from"), "开始日期") : null;
  const to = query.has("to") ? checkedDate(query.get("to"), "结束日期") : null;
  requireValue(!from || !to || from <= to, 400, "结束日期不可早于开始日期");
  for (const [column, condition, value] of [["s.start_date", ">=", from], ["s.start_date", "<=", to],
    ["r.building", "=", query.get("building")], ["r.department", "=", query.get("department")]]) {
    if (value) { conditions.push(`${column}${condition}?`); values.push(checkedText(value, "统计筛选项", 255)); }
  }
  const [rows] = await db.query(`SELECT r.building,r.department,GROUPING(r.building) AS grandTotal,
    COUNT(*) AS assigned,COUNT(DISTINCT r.employee_key) AS participants,
    COUNT(DISTINCT CASE WHEN r.status='completed' THEN r.employee_key END) AS completedParticipants,SUM(r.status='completed') AS completed,
    SUM(r.status='absent') AS absent,SUM(r.status='pending') AS pending,SUM(r.status='exempt') AS exempt,SUM(r.status='cancelled') AS cancelled,
    SUM(s.due_date<=? AND r.status NOT IN ('exempt','cancelled')) AS due,SUM(s.due_date<? AND r.status='pending') AS overdue,
    SUM(s.due_date<=? AND s.required=1 AND r.status NOT IN ('exempt','cancelled')) AS required,
    SUM(s.due_date<=? AND s.required=1 AND r.status='completed') AS requiredCompleted,
    SUM(CASE WHEN r.status='completed' THEN r.minutes ELSE 0 END) AS confirmedMinutes
    FROM hr_training_records r JOIN hr_training_sessions s ON s.id=r.session_id WHERE ${conditions.join(" AND ")}
    GROUP BY r.building,r.department WITH ROLLUP HAVING GROUPING(r.building)=GROUPING(r.department)
    ORDER BY r.building,r.department`, [today, today, today, today, ...values]);
  const totals = row => withRates(Object.fromEntries(countFields.map(field => [field, Number(row?.[field] ?? 0)])));
  const groups = rows.filter(row => !Number(row.grandTotal)).map(row => ({ building: row.building, department: row.department, ...totals(row) }));
  return { body: { summary: totals(rows.find(row => Number(row.grandTotal))), groups } };
}

async function assignOnboarding({ db, employee, allowedBuildings, now = new Date() }) {
  const today = shanghaiDay.format(now);
  if (!employeeId(employee?.id) || !selectable(employee, today, allowedBuildings)) return 0;
  return db.transaction(async () => {
    const [sessions] = await db.query("SELECT id,buildings,positions FROM hr_training_sessions WHERE status='published' AND onboarding=1 AND due_date>=? ORDER BY id FOR UPDATE", [today]);
    let assigned = 0;
    for (const session of sessions) {
      const buildings = jsonArray(session.buildings);
      const positions = jsonArray(session.positions);
      if ((!buildings.length || buildings.includes(employee.building)) && (!positions.length || positions.includes(employee.position))) {
        assigned += await insertAssignments(db, session.id, [employee], now.toISOString());
      }
    }
    return assigned;
  });
}

async function training({ method, path, query = new URLSearchParams(), body = {}, actor, db, readEmployees, allowedBuildings, now = new Date() }) {
  const [resource, id, action] = path;
  const listing = method === "GET" && path.length === 0;
  const reporting = method === "GET" && resource === "reports" && path.length === 1;
  const options = method === "GET" && resource === "assignment-options" && path.length === 1;
  const audit = method === "GET" && resource === "records" && Boolean(id) && action === "audit" && path.length === 3;
  const editing = method === "PATCH" && resource === "records" && Boolean(id) && path.length === 2;
  const defining = ["courses", "sessions"].includes(resource) && ((method === "POST" && path.length === 1) || (method === "PATCH" && path.length === 2));
  const transition = method === "POST" && resource === "sessions" && Boolean(id) && ["publish", "assign", "close"].includes(action) && path.length === 3;
  if (!(listing || reporting || options || audit || editing || defining || transition)) return null;

  requireValue(actor, 401, "请先登录");
  const admin = actor.role === "admin";
  requireValue(admin || !(audit || options || defining || transition), 403, "仅管理员可维护培训配置和查看审计");
  if (editing) requireValue(admin || actor.role === "leader", 403, "无权登记培训结果");

  const today = shanghaiDay.format(now);
  const stamp = now.toISOString();
  const personal = (listing || reporting) && query.get("personal") === "1";
  const loadStaff = async () => staffById(await readEmployees());
  const loadScope = async () => admin && !personal ? null : currentScope(actor, await loadStaff(), admin ? undefined : allowedBuildings, personal);
  if (listing) return catalog(db, await loadScope(), query, today);
  if (reporting) return report(db, await loadScope(), query, today);
  if (options) return assignmentOptions(loadStaff, today, allowedBuildings);
  if (audit) {
    const [[record]] = await db.query("SELECT id FROM hr_training_records WHERE id=?", [id]);
    requireValue(record, 404, "培训记录不存在");
    const [rows] = await db.query("SELECT * FROM hr_training_audit WHERE record_id=? ORDER BY id DESC", [id]);
    return { body: { audit: rows.map(auditView) } };
  }
  requireValue(body && typeof body === "object" && !Array.isArray(body), 400, "培训请求格式无效");
  return db.transaction(async () => {
    if (editing) return recordResult(db, id, body, actor, loadScope, stamp);
    if (transition) return sessionAction(db, id, action, body, loadStaff, allowedBuildings, today, stamp);
    if (resource === "courses") return saveCourse(db, body, id);
    return saveSession(db, body, id, today);
  });
}

module.exports = { TRAINING_DDL, TRAINING_TABLES, assignOnboarding, training };
