"use strict";

const { randomUUID } = require("node:crypto");

const RECRUITMENT_TABLES = Object.freeze([
  "hr_recruitment_demands", "hr_recruitment_candidates", "hr_recruitment_applications",
  "hr_recruitment_attachments", "hr_recruitment_audit"
]);

const RECRUITMENT_DDL = Object.freeze([
  `CREATE TABLE IF NOT EXISTS hr_recruitment_demands (
    id CHAR(36) PRIMARY KEY, building VARCHAR(80) NOT NULL, region VARCHAR(80) NOT NULL,
    department VARCHAR(80) NOT NULL, position VARCHAR(80) NOT NULL, company VARCHAR(80) NOT NULL,
    expected_arrival CHAR(10) NULL, quantity SMALLINT UNSIGNED NOT NULL,
    reason TEXT NOT NULL, status VARCHAR(20) NOT NULL, created_by VARCHAR(191) NOT NULL,
    created_at CHAR(24) NOT NULL, updated_at CHAR(24) NOT NULL,
    INDEX (building, status), INDEX (region, status), INDEX (created_at, id)
  ) ENGINE=InnoDB DEFAULT CHARSET=utf8mb4 COLLATE=utf8mb4_bin`,
  `CREATE TABLE IF NOT EXISTS hr_recruitment_candidates (
    id CHAR(36) PRIMARY KEY, name VARCHAR(80) NOT NULL, phone VARCHAR(18) NOT NULL UNIQUE,
    source VARCHAR(100) NOT NULL, notes TEXT NOT NULL, created_at CHAR(24) NOT NULL,
    updated_at CHAR(24) NOT NULL, INDEX (created_at, id)
  ) ENGINE=InnoDB DEFAULT CHARSET=utf8mb4 COLLATE=utf8mb4_bin`,
  `CREATE TABLE IF NOT EXISTS hr_recruitment_applications (
    id CHAR(36) PRIMARY KEY, demand_id CHAR(36) NOT NULL, candidate_id CHAR(36) NOT NULL,
    status VARCHAR(20) NOT NULL, interviewer_id BIGINT UNSIGNED NULL, interview_at CHAR(24) NULL,
    feedback TEXT NULL, offer_sent_at CHAR(24) NULL, expected_arrival_date CHAR(10) NULL,
    employee_id BIGINT UNSIGNED NULL UNIQUE, hired_at CHAR(24) NULL,
    onboarding_assigned INT UNSIGNED NULL, created_at CHAR(24) NOT NULL, updated_at CHAR(24) NOT NULL,
    UNIQUE (demand_id, candidate_id), INDEX (demand_id, status), INDEX (candidate_id),
    INDEX (interviewer_id, status), INDEX (created_at, id),
    FOREIGN KEY (demand_id) REFERENCES hr_recruitment_demands (id),
    FOREIGN KEY (candidate_id) REFERENCES hr_recruitment_candidates (id)
  ) ENGINE=InnoDB DEFAULT CHARSET=utf8mb4 COLLATE=utf8mb4_bin`,
  `CREATE TABLE IF NOT EXISTS hr_recruitment_attachments (
    id CHAR(36) PRIMARY KEY, candidate_id CHAR(36) NOT NULL, name VARCHAR(180) NOT NULL,
    mime VARCHAR(100) NOT NULL, size INT UNSIGNED NOT NULL, contents MEDIUMBLOB NOT NULL,
    created_at CHAR(24) NOT NULL, INDEX (candidate_id, created_at),
    FOREIGN KEY (candidate_id) REFERENCES hr_recruitment_candidates (id)
  ) ENGINE=InnoDB DEFAULT CHARSET=utf8mb4 COLLATE=utf8mb4_bin`,
  `CREATE TABLE IF NOT EXISTS hr_recruitment_audit (
    id CHAR(36) PRIMARY KEY, entity VARCHAR(16) NOT NULL, entity_id CHAR(36) NOT NULL,
    action VARCHAR(32) NOT NULL, from_status VARCHAR(20) NULL, to_status VARCHAR(20) NULL,
    reason TEXT NOT NULL, actor VARCHAR(191) NOT NULL, created_at CHAR(24) NOT NULL,
    INDEX (entity, entity_id, created_at, id)
  ) ENGINE=InnoDB DEFAULT CHARSET=utf8mb4 COLLATE=utf8mb4_bin`
]);

const DEMAND_FIELDS = `d.id, d.building, d.region, d.department, d.position, d.company, d.expected_arrival AS expectedArrival, d.quantity, d.reason, d.status,
  d.created_by AS createdBy, d.created_at AS createdAt, d.updated_at AS updatedAt,
  (SELECT COUNT(*) FROM hr_recruitment_applications h WHERE h.demand_id = d.id AND h.status = 'hired') AS hiredCount`;
const CANDIDATE_FIELDS = "c.id, c.name, c.phone, c.source, c.notes, c.created_at AS createdAt, c.updated_at AS updatedAt";
const APPLICATION_FIELDS = `a.id, a.demand_id AS demandId, a.candidate_id AS candidateId, c.name AS candidateName,
  d.building, d.region, d.department, d.position, d.company, a.status, a.interviewer_id AS interviewerId,
  a.interview_at AS interviewAt, a.feedback, a.offer_sent_at AS offerSentAt, a.expected_arrival_date AS expectedArrivalDate,
  a.employee_id AS employeeId, a.onboarding_assigned AS onboardingAssigned, a.created_at AS createdAt, a.updated_at AS updatedAt`;
const DEMANDS = "hr_recruitment_demands d";
const CANDIDATES = "hr_recruitment_candidates c";
const APPLICATIONS = `hr_recruitment_applications a JOIN ${DEMANDS} ON d.id = a.demand_id JOIN ${CANDIDATES} ON c.id = a.candidate_id`;
const APPROVED_DEMAND = `(d.status = 'approved' OR (d.status = 'closed' AND EXISTS (
  SELECT 1 FROM hr_recruitment_audit da WHERE da.entity = 'demand' AND da.entity_id = d.id AND da.action = 'approve'
)))`;
const DEMAND_STATES = ["draft", "submitted", "approved", "returned", "closed"];
const ACTIVE_STATES = ["screening", "interview", "offer", "awaiting_arrival"];
const APPLICATION_STATES = [...ACTIVE_STATES, "hired", "rejected", "withdrawn", "no_show"];
const ATTACHMENT_FIELDS = "id, name, mime, size, created_at AS createdAt";
const ATTACHMENT_MAX = 2 * 1024 * 1024;
const attachmentTypes = {
  pdf: "application/pdf",
  docx: "application/vnd.openxmlformats-officedocument.wordprocessingml.document",
  txt: "text/plain;charset=utf-8"
};

function fail(status, message) { throw Object.assign(new Error(message), { status }); }
function need(condition, status, message) { if (!condition) fail(status, message); }
function text(value, label, max, required = false) {
  if (value === undefined || value === null) value = "";
  need(typeof value === "string" && value.length <= max && !/[\u0000-\u0008\u000b\u000c\u000e-\u001f\u007f]/.test(value), 400, `${label}最多${max}个字符`);
  const trimmed = value.trim();
  need(!required || trimmed, 400, `请填写${label}`);
  return trimmed;
}
function number(value, label, max = Number.MAX_SAFE_INTEGER) {
  const parsed = typeof value === "string" && /^\d+$/.test(value) ? Number(value) : value;
  need(Number.isSafeInteger(parsed) && parsed > 0 && parsed <= max, 400, `${label}无效`);
  return parsed;
}
function identifier(value, label) {
  need(typeof value === "string" && /^[0-9a-f]{8}(?:-[0-9a-f]{4}){3}-[0-9a-f]{12}$/.test(value), 400, `${label}编号无效`);
  return value;
}
function list(value) { return Array.isArray(value) ? value : []; }
function now() { return new Date().toISOString(); }
function localDate() { return new Date(Date.now() + 8 * 60 * 60 * 1000).toISOString().slice(0, 10); }
function date(value, label) {
  const parsed = typeof value === "string" && /^\d{4}-\d{2}-\d{2}$/.test(value) ? new Date(`${value}T00:00:00.000Z`) : null;
  need(parsed && Number.isFinite(parsed.getTime()) && parsed.toISOString().slice(0, 10) === value, 400, `${label}无效`);
  return value;
}
function optionalDate(value, label) { return value == null || value === "" ? null : date(value, label); }
function interviewTime(value) {
  need(typeof value === "string" && /^\d{4}-\d{2}-\d{2}T(?:[01]\d|2[0-3]):[0-5]\d(?::[0-5]\d(?:\.\d{1,3})?)?(?:Z|[+-]\d{2}:\d{2})$/.test(value), 400, "面试时间无效");
  date(value.slice(0, 10), "面试日期");
  const time = new Date(value);
  need(Number.isFinite(time.getTime()) && /^\d{4}-/.test(time.toISOString()), 400, "面试时间无效");
  return time.toISOString();
}
function normalizedPhone(value) {
  if (typeof value !== "string" && !Number.isSafeInteger(value)) return "";
  const phone = String(value).trim().replace(/[\s()-]/g, "").replace(/^(?:\+86|0086|86)(?=1[3-9]\d{9}$)/, "");
  return /^1[3-9]\d{9}$/.test(phone) ? phone : "";
}
function rosterCandidates(phone, employees) {
  return employees.filter(employee => normalizedPhone(employee.phone) === phone);
}
function condition(where, values, clause, ...params) { where.push(clause); values.push(...params); }
function inCondition(where, values, column, choices) {
  if (choices.length === 0) { where.push("1 = 0"); return; }
  condition(where, values, `${column} IN (${choices.map(() => "?").join(",")})`, ...choices);
}
function predicate(where) { return where.length ? ` WHERE ${where.join(" AND ")}` : ""; }

function demandActions(demand, actor) {
  const admin = actor.role === "admin";
  if (!admin && !(actor.role === "leader" && demand.createdBy === actor.username)) return [];
  if (["draft", "returned"].includes(demand.status)) return ["edit", "submit", "close"];
  if (admin && demand.status === "submitted") return ["approve", "return", "close"];
  return admin && demand.status === "approved" ? ["close"] : [];
}

function applicationActions(application, actor) {
  if (actor.role !== "admin") {
    return application.status === "interview" && application.interviewAt ? ["interview_feedback"] : [];
  }
  const ends = ["reject", "withdraw"];
  switch (application.status) {
  case "screening": return ["screen_pass", ...ends];
  case "interview": return ["schedule_interview", ...(application.interviewAt ? ["interview_feedback"] : []), ...(application.feedback ? ["interview_pass"] : []), ...ends];
  case "offer": return [application.offerSentAt ? "accept_offer" : "send_offer", ...ends];
  case "awaiting_arrival": return ["hire", "no_show", ...ends];
  default: return [];
  }
}

function isDocx(contents) {
  if (contents.length < 22 || contents.readUInt32LE(0) !== 0x04034b50) return false;
  const earliest = Math.max(0, contents.length - 22 - 65535);
  for (let end = contents.length - 22; end >= earliest; end--) {
    if (contents.readUInt32LE(end) !== 0x06054b50 || end + 22 + contents.readUInt16LE(end + 20) !== contents.length) continue;
    const count = contents.readUInt16LE(end + 10);
    let offset = contents.readUInt32LE(end + 16);
    if (contents.readUInt32LE(end + 4) !== 0 || contents.readUInt16LE(end + 8) !== count || count > 4096
      || offset + contents.readUInt32LE(end + 12) !== end) return false;
    const required = new Set(["[Content_Types].xml", "word/document.xml"]);
    for (let index = 0; index < count; index++) {
      if (offset + 46 > end || contents.readUInt32LE(offset) !== 0x02014b50) return false;
      const nameLength = contents.readUInt16LE(offset + 28);
      const next = offset + 46 + nameLength + contents.readUInt16LE(offset + 30) + contents.readUInt16LE(offset + 32);
      if (next > end || (contents.readUInt16LE(offset + 8) & 1)) return false;
      const name = contents.toString("utf8", offset + 46, offset + 46 + nameLength);
      if (name.toLowerCase().includes("vbaproject")) return false;
      required.delete(name);
      offset = next;
    }
    return offset === end && required.size === 0;
  }
  return false;
}

function attachment(body) {
  const name = text(body.name, "附件名称", 180, true);
  need(!/[\\/:*?"<>|\r\n\t]/.test(name), 400, "附件名称无效");
  const extension = /\.([a-z]+)$/i.exec(name)?.[1].toLowerCase();
  need(Object.hasOwn(attachmentTypes, extension), 400, "附件仅支持 PDF、DOCX 或 TXT");
  const data = body.data;
  need(typeof data === "string" && data.length > 0, 400, "附件内容无效");
  need(data.length <= Math.ceil(ATTACHMENT_MAX / 3) * 4, 413, "单个附件最多 2 MiB");
  need(/^[A-Za-z0-9+/]+={0,2}$/.test(data), 400, "附件内容无效");
  const contents = Buffer.from(data, "base64");
  need(contents.toString("base64") === data, 400, "附件内容无效");
  need(contents.length <= ATTACHMENT_MAX, 413, "单个附件最多 2 MiB");
  if (extension === "pdf") need(contents.subarray(0, 5).toString("ascii") === "%PDF-", 400, "附件内容与 PDF 格式不符");
  if (extension === "docx") need(isDocx(contents), 400, "附件内容与 DOCX 格式不符");
  if (extension === "txt") {
    let decoded;
    try { decoded = new TextDecoder("utf-8", { fatal: true }).decode(contents); }
    catch (_) { fail(400, "TXT 附件必须使用 UTF-8 编码"); }
    need(!/[\u0000-\u0008\u000b\u000c\u000e-\u001f\u007f]/.test(decoded), 400, "附件内容与 TXT 格式不符");
  }
  return { name, mime: attachmentTypes[extension], size: contents.length, contents };
}

async function recruitment({ method, path, query = new URLSearchParams(), body = {}, actor, db,
  readEmployees, readOrganization, readInterviewers, createEmployee, assignOnboarding, allowedBuildings }) {
  const [resource, reference, subresource, child] = path;
  const roles = ["admin", "leader", "region_manager"];
  need(actor && roles.includes(actor.role), 403, "无权访问招聘管理");
  const admin = actor.role === "admin";
  const leader = actor.role === "leader";
  const pilot = Array.isArray(allowedBuildings) ? allowedBuildings : null;
  const rows = async (sql, args = []) => (await db.query(sql, args))[0];
  const record = (body, status = 200) => ({ status, body });

  function demandScope(where, values) {
    if (pilot) inCondition(where, values, "d.building", pilot);
    if (leader) inCondition(where, values, "d.building", list(actor.buildings));
    if (actor.role === "region_manager") {
      inCondition(where, values, "d.region", list(actor.regions).filter(Boolean));
      where.push(APPROVED_DEMAND);
    }
  }
  function candidateScope(where, values) {
    if (!pilot) return;
    const noApplication = "NOT EXISTS (SELECT 1 FROM hr_recruitment_applications ac WHERE ac.candidate_id = c.id)";
    if (pilot.length === 0) { where.push("1 = 0"); return; }
    condition(where, values, `(${noApplication} OR EXISTS (SELECT 1 FROM hr_recruitment_applications ac JOIN ${DEMANDS} ON ac.demand_id = d.id
      WHERE ac.candidate_id = c.id AND d.building IN (${pilot.map(() => "?").join(",")})))`, ...pilot);
  }
  function requireAdmin() { need(admin, 403, "仅人事管理员可操作"); }
  function checkBuilding(building) {
    need((!pilot || pilot.includes(building)) && (!leader || list(actor.buildings).includes(building)), 403, "无权操作此楼栋招聘需求");
  }
  async function single(fields, table, where, values, message, lock) {
    const [row] = await rows(`SELECT ${fields} FROM ${table}${predicate(where)}${lock ? " FOR UPDATE" : ""}`, values);
    need(row, 404, message);
    return row;
  }
  async function demand(id, lock = false) {
    const where = ["d.id = ?"], values = [identifier(id, "招聘需求")];
    demandScope(where, values);
    const row = await single(DEMAND_FIELDS, DEMANDS, where, values, "找不到招聘需求", lock);
    return { ...row, hiredCount: Number(row.hiredCount), actions: demandActions(row, actor) };
  }
  async function candidate(id, lock = false) {
    const where = ["c.id = ?"], values = [identifier(id, "候选人")];
    candidateScope(where, values);
    return single(CANDIDATE_FIELDS, CANDIDATES, where, values, "找不到候选人", lock);
  }
  function applicationScope(where, values) {
    demandScope(where, values);
    if (leader) condition(where, values, "a.interviewer_id = ?", Number(actor.employeeId) || 0);
  }
  function applicationDTO(row) {
    return { ...row, interviewerId: row.interviewerId === null ? null : Number(row.interviewerId),
      employeeId: row.employeeId === null ? null : Number(row.employeeId), actions: applicationActions(row, actor) };
  }
  function applicationFields() {
    return admin ? APPLICATION_FIELDS + ", c.phone AS candidatePhone" : APPLICATION_FIELDS;
  }
  async function application(id, lock = false) {
    const where = ["a.id = ?"], values = [identifier(id, "应聘记录")];
    applicationScope(where, values);
    return applicationDTO(await single(applicationFields(), APPLICATIONS, where, values, "找不到应聘记录", lock));
  }
  async function applicationDetail(id) {
    const current = await application(id);
    if (!admin || current.status !== "awaiting_arrival") return record(current);
    const matches = rosterCandidates(current.candidatePhone, await readEmployees());
    const matchingEmployees = matches.filter(employee => !pilot || pilot.includes(employee.building)).map(employee => ({
      id: employee.id, name: employee.name, building: employee.building, region: employee.region, department: employee.department,
      position: employee.position, company: employee.company, status: employee.status, employeeNo: employee.employeeNo
    }));
    return record({ ...current, matchingEmployees, matchingEmployeeCount: matches.length });
  }
  async function page(fields, table, alias, where, values, convert = row => row) {
    const page = number(query.get("page") || 1, "页码", 10000);
    const limit = number(query.get("limit") || 20, "每页条数", 100);
    const filter = predicate(where);
    const [count] = await rows(`SELECT COUNT(*) AS total FROM ${table}${filter}`, values);
    const items = await rows(`SELECT ${fields} FROM ${table}${filter} ORDER BY ${alias}.created_at DESC, ${alias}.id DESC LIMIT ? OFFSET ?`, [...values, limit, (page - 1) * limit]);
    return record({ items: items.map(convert), total: Number(count.total), page, limit });
  }
  function filterStatus(where, values, column, statuses) {
    const status = query.get("status");
    if (!status) return;
    need(statuses.includes(status), 400, "状态筛选值无效");
    condition(where, values, `${column} = ?`, status);
  }
  function filterKeyword(where, values, columns) {
    const keyword = text(query.get("q"), "关键词", 80);
    if (keyword) condition(where, values, `(${columns.map(column => `LOCATE(?, ${column}) > 0`).join(" OR ")})`, ...columns.map(() => keyword));
  }
  async function audit(entity, id, action, from, to, reason = "") {
    await rows("INSERT INTO hr_recruitment_audit (id, entity, entity_id, action, from_status, to_status, reason, actor, created_at) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?)",
      [randomUUID(), entity, id, action, from, to, reason, actor.username, now()]);
  }
  async function auditTrail(entity, id) {
    if (entity === "demand") {
      need(admin || leader, 403, "无权查看需求操作历史");
      await demand(id);
    }
    if (entity === "application") await application(id);
    if (entity === "candidate") await candidate(id);
    const interviewOnly = entity === "application" && leader ? " AND action IN ('schedule_interview', 'interview_feedback')" : "";
    return record({ items: await rows(`SELECT id, action, from_status AS fromStatus, to_status AS toStatus, reason, actor, created_at AS createdAt
      FROM hr_recruitment_audit WHERE entity = ? AND entity_id = ?${interviewOnly} ORDER BY created_at DESC, id DESC LIMIT 200`, [entity, id]) });
  }
  async function organization() {
    const org = await readOrganization();
    return Object.fromEntries(["buildings", "regions", "departments", "positions", "companies"].map(key => [key, list(org[key])]));
  }
  async function interviewers(building) {
    const eligible = await readInterviewers();
    const byId = new Map();
    for (const user of eligible) {
      const ids = byId.get(Number(user.employeeId)) || [];
      byId.set(Number(user.employeeId), ids.concat(user.role === "admin" ? [true] : list(user.buildings)));
    }
    const employees = await readEmployees();
    const counts = new Map();
    for (const employee of employees) counts.set(Number(employee.id), 1 + (counts.get(Number(employee.id)) || 0));
    return employees.filter(employee => Number.isSafeInteger(Number(employee.id)) && Number(employee.id) > 0 && counts.get(Number(employee.id)) === 1
      && employee.status !== "离职" && employee.building && (!building || employee.building === building)
      && (!pilot || pilot.includes(employee.building))
      && byId.get(Number(employee.id))?.some(scope => scope === true || scope === employee.building))
      .map(employee => ({ id: Number(employee.id), name: employee.name, building: employee.building }));
  }
  async function metadata() {
    const org = await organization();
    org.buildings = org.buildings.filter(building => (!pilot || pilot.includes(building)) && (!leader || list(actor.buildings).includes(building)));
    if (actor.role === "region_manager") org.regions = org.regions.filter(region => list(actor.regions).includes(region));
    return record({ ...org, interviewers: admin ? await interviewers() : [] });
  }
  async function demandInput(value) {
    const building = text(value.building, "楼栋", 80, true);
    const region = text(value.region, "区域", 80);
    const department = text(value.department, "部门", 80, true);
    const position = text(value.position, "岗位", 80, true);
    const company = text(value.company, "人员性质", 80);
    const expectedArrival = optionalDate(value.expectedArrival, "预计到岗日期");
    const quantity = number(value.quantity, "需求人数", 500);
    const reason = text(value.reason, "招聘原因", 1500, true);
    checkBuilding(building);
    const org = await organization();
    need(org.buildings.includes(building), 400, "请选择组织设置中的楼栋");
    need(!region || org.regions.includes(region), 400, "请选择组织设置中的区域");
    need(org.departments.includes(department), 400, "请选择组织设置中的部门");
    need(org.positions.includes(position), 400, "请选择组织设置中的岗位");
    need(!company || org.companies.includes(company), 400, "请选择组织设置中的人员性质");
    return [building, region, department, position, company, expectedArrival, quantity, reason];
  }
  async function saveDemand(id) {
    need(admin || leader, 403, "无权维护招聘需求");
    return db.transaction(async () => {
      const current = id ? await demand(id, true) : null;
      if (current) {
        need(admin || current.createdBy === actor.username, 403, "仅申请人或人事管理员可修改需求");
        need(current.actions.includes("edit"), 409, "当前需求不可修改");
      }
      const values = await demandInput({ ...current, ...body });
      const at = now();
      if (current) {
        await rows("UPDATE hr_recruitment_demands SET building = ?, region = ?, department = ?, position = ?, company = ?, expected_arrival = ?, quantity = ?, reason = ?, updated_at = ? WHERE id = ?", [...values, at, id]);
        await audit("demand", id, "edit", current.status, current.status);
      } else {
        id = randomUUID();
        await rows("INSERT INTO hr_recruitment_demands (id, building, region, department, position, company, expected_arrival, quantity, reason, status, created_by, created_at, updated_at) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, 'draft', ?, ?, ?)", [id, ...values, actor.username, at, at]);
        await audit("demand", id, "create", null, "draft");
      }
      return record(await demand(id), current ? 200 : 201);
    });
  }
  async function demandAction(id) {
    need(admin || leader, 403, "无权处理招聘需求");
    const next = new Map([["submit", "submitted"], ["approve", "approved"], ["return", "returned"], ["close", "closed"]]);
    need(next.has(body.action), 400, "需求操作无效");
    if (["approve", "return"].includes(body.action)) requireAdmin();
    const reason = text(body.reason, "操作原因", 1500, body.action === "return");
    return db.transaction(async () => {
      const current = await demand(id, true);
      need(admin || current.createdBy === actor.username, 403, "仅申请人或人事管理员可处理需求");
      need(current.actions.includes(body.action), 409, "当前需求状态不允许此操作");
      if (body.action === "close" && current.status === "approved") {
        const [open] = await rows("SELECT id FROM hr_recruitment_applications WHERE demand_id = ? AND status IN (?, ?, ?, ?) LIMIT 1", [id, ...ACTIVE_STATES]);
        need(!open, 409, "请先处理该需求下进行中的应聘记录");
      }
      const status = next.get(body.action);
      await rows("UPDATE hr_recruitment_demands SET status = ?, updated_at = ? WHERE id = ?", [status, now(), id]);
      await audit("demand", id, body.action, current.status, status, reason);
      return record(await demand(id));
    });
  }
  async function saveCandidate(id) {
    need(!pilot || pilot.length, 403, "招聘试点暂无授权楼栋");
    return db.transaction(async () => {
      const current = id ? await candidate(id, true) : null;
      const input = { ...current, ...body };
      const name = text(input.name, "候选人姓名", 80, true);
      const phone = normalizedPhone(text(input.phone, "手机号", 30, true));
      need(phone, 400, "请输入有效的中国大陆手机号");
      const source = text(input.source, "候选人来源", 100);
      const notes = text(input.notes, "候选人备注", 1500);
      const at = now();
      if (current && (current.name !== name || current.phone !== phone)) {
        const [hired] = await rows("SELECT id FROM hr_recruitment_applications WHERE candidate_id = ? AND status = 'hired' LIMIT 1", [id]);
        need(!hired, 409, "已关联入职档案的候选人不可修改姓名或手机号");
      }
      try {
        if (current) {
          await rows("UPDATE hr_recruitment_candidates SET name = ?, phone = ?, source = ?, notes = ?, updated_at = ? WHERE id = ?", [name, phone, source, notes, at, id]);
        } else {
          id = randomUUID();
          await rows("INSERT INTO hr_recruitment_candidates (id, name, phone, source, notes, created_at, updated_at) VALUES (?, ?, ?, ?, ?, ?, ?)", [id, name, phone, source, notes, at, at]);
        }
      } catch (error) {
        if (error.code === "ER_DUP_ENTRY") fail(409, "该手机号已存在候选人，请使用原候选人记录");
        throw error;
      }
      await audit("candidate", id, current ? "edit" : "create", null, null);
      return record(await candidate(id), current ? 200 : 201);
    });
  }
  async function addApplication() {
    return db.transaction(async () => {
      const demandRow = await demand(body.demandId, true);
      need(demandRow.status === "approved", 409, "招聘需求须审批通过后才能登记应聘");
      need(demandRow.hiredCount < Number(demandRow.quantity), 409, "招聘需求名额已满");
      const candidateRow = await candidate(body.candidateId, true);
      const id = randomUUID(), at = now();
      try {
        await rows("INSERT INTO hr_recruitment_applications (id, demand_id, candidate_id, status, created_at, updated_at) VALUES (?, ?, ?, 'screening', ?, ?)", [id, demandRow.id, candidateRow.id, at, at]);
      } catch (error) {
        if (error.code === "ER_DUP_ENTRY") fail(409, "该候选人已有此需求的应聘记录");
        throw error;
      }
      await audit("application", id, "create", null, "screening");
      return record(await application(id), 201);
    });
  }
  async function hire(current) {
    const target = await demand(current.demandId, true);
    need(target.status === "approved", 409, "需求当前不可办理入职");
    need(target.hiredCount < Number(target.quantity), 409, "招聘需求名额已满");
    const phone = current.candidatePhone;
    const employees = await readEmployees();
    const matches = rosterCandidates(phone, employees);
    need(matches.length <= 1, 409, "人员档案存在重复手机号，请核对后办理入职");
    const explicit = body.linkEmployeeId == null || body.linkEmployeeId === "" ? null : number(body.linkEmployeeId, "关联员工编号");
    let employee = matches[0];
    if (employee) {
      need(explicit === Number(employee.id), 409, "手机号已有人员档案，请核对并明确选择该员工后重试");
      need(employees.filter(row => Number(row.id) === explicit).length === 1, 409, "人员档案存在重复编号，请核对后办理入职");
      need(employee.name === current.candidateName && employee.building === target.building && employee.department === target.department
        && employee.position === target.position && (!target.region || employee.region === target.region)
        && (!target.company || employee.company === target.company) && employee.status === "在职", 409,
      "现有人员档案身份、岗位或在职状态与招聘需求不一致，请核对档案");
      const [linked] = await rows("SELECT id FROM hr_recruitment_applications WHERE employee_id = ? LIMIT 1", [explicit]);
      need(!linked, 409, "该员工已关联其他应聘入职记录");
    } else {
      need(!explicit, 409, "所选员工与候选人手机号不匹配");
      employee = await createEmployee({ name: current.candidateName, phone, building: target.building,
        region: target.region, department: target.department, position: target.position, company: target.company, status: "在职", joinDate: localDate() });
    }
    const employeeId = number(employee?.id, "入职员工编号");
    const assigned = Number(await assignOnboarding(employee));
    need(Number.isSafeInteger(assigned) && assigned >= 0, 500, "入职培训任务生成结果无效");
    return { employee_id: employeeId, hired_at: now(), onboarding_assigned: assigned };
  }
  async function changeApplication(current, action) {
    switch (action) {
    case "screen_pass": return { status: "interview" };
    case "schedule_interview": {
      const interviewerId = number(body.interviewerId, "面试人");
      need((await interviewers(current.building)).some(person => person.id === interviewerId), 400, "请选择本楼栋有招聘权限的在职面试人");
      return { interviewer_id: interviewerId, interview_at: interviewTime(body.interviewAt), feedback: null };
    }
    case "interview_feedback": return { feedback: text(body.feedback, "面试反馈", 3000, true) };
    case "interview_pass": return { status: "offer" };
    case "send_offer": return { offer_sent_at: now() };
    case "accept_offer": return { status: "awaiting_arrival", expected_arrival_date: optionalDate(body.expectedArrivalDate, "预计到岗日期") };
    case "hire": return { status: "hired", ...await hire(current) };
    case "reject": return { status: "rejected" };
    case "withdraw": return { status: "withdrawn" };
    case "no_show": return { status: "no_show" };
    default: fail(400, "应聘操作无效");
    }
  }
  async function applicationAction(id) {
    const action = text(body.action, "应聘操作", 32, true);
    if (action !== "interview_feedback") requireAdmin();
    const reason = text(body.reason, "操作原因", 1500, ["reject", "withdraw", "no_show"].includes(action));
    return db.transaction(async () => {
      const current = await application(id, true);
      if (action === "hire" && current.status === "hired") return record(current);
      need(current.actions.includes(action), 409, "当前应聘状态不允许此操作");
      const changes = { ...await changeApplication(current, action), updated_at: now() };
      await rows(`UPDATE hr_recruitment_applications SET ${Object.keys(changes).map(field => `${field} = ?`).join(", ")} WHERE id = ?`, [...Object.values(changes), id]);
      await audit("application", id, action, current.status, changes.status || current.status, reason);
      return record(await application(id));
    });
  }
  async function attachments(id, fileId) {
    if (method === "POST" && !fileId) {
      const file = attachment(body);
      return db.transaction(async () => {
        await candidate(id, true);
        const [count] = await rows("SELECT COUNT(*) AS total FROM hr_recruitment_attachments WHERE candidate_id = ?", [id]);
        need(Number(count.total) < 5, 409, "每位候选人最多保留 5 个附件");
        const createdAt = now(), key = randomUUID();
        await rows("INSERT INTO hr_recruitment_attachments (id, candidate_id, name, mime, size, contents, created_at) VALUES (?, ?, ?, ?, ?, ?, ?)",
          [key, id, file.name, file.mime, file.size, file.contents, createdAt]);
        await audit("candidate", id, "upload_attachment", null, null);
        return record({ id: key, name: file.name, mime: file.mime, size: file.size, createdAt }, 201);
      });
    }
    if (method !== "GET") return null;
    await candidate(id);
    if (!fileId) return record({ items: await rows(`SELECT ${ATTACHMENT_FIELDS} FROM hr_recruitment_attachments WHERE candidate_id = ? ORDER BY created_at DESC, id DESC`, [id]) });
    const [file] = await rows(`SELECT ${ATTACHMENT_FIELDS}, contents FROM hr_recruitment_attachments WHERE candidate_id = ? AND id = ?`, [id, identifier(fileId, "附件")]);
    need(file, 404, "找不到附件");
    const { contents, ...metadata } = file;
    return record({ ...metadata, data: contents.toString("base64") });
  }
  async function reports() {
    const where = [], values = [];
    demandScope(where, values);
    const demandRows = await rows(`SELECT d.status, COUNT(*) AS total FROM ${DEMANDS}${predicate(where)} GROUP BY d.status`, values);
    const appWhere = [...where];
    const applicationRows = await rows(`SELECT a.status, COUNT(*) AS total FROM ${APPLICATIONS}${predicate(appWhere)} GROUP BY a.status`, values);
    appWhere.push("a.status = 'hired'");
    const [average] = await rows(`SELECT ROUND(AVG(TIMESTAMPDIFF(SECOND, STR_TO_DATE(LEFT(a.created_at, 19), '%Y-%m-%dT%H:%i:%s'),
      STR_TO_DATE(LEFT(a.hired_at, 19), '%Y-%m-%dT%H:%i:%s')) / 86400), 2) AS average FROM ${APPLICATIONS}${predicate(appWhere)}`, values);
    const groupRows = await rows(`SELECT d.region, d.building, d.position,
      SUM(CASE WHEN ${APPROVED_DEMAND} THEN d.quantity ELSE 0 END) AS approvedHeadcount,
      SUM(CASE WHEN d.status = 'approved' THEN GREATEST(CAST(d.quantity AS SIGNED) - COALESCE(h.hired, 0), 0) ELSE 0 END) AS openVacancies,
      SUM(COALESCE(h.hired, 0)) AS hired
      FROM ${DEMANDS} LEFT JOIN (
        SELECT demand_id, COUNT(*) AS hired FROM hr_recruitment_applications WHERE status = 'hired' GROUP BY demand_id
      ) h ON h.demand_id = d.id${predicate(where)} GROUP BY d.region, d.building, d.position ORDER BY d.region, d.building, d.position`, values);
    const groups = groupRows.map(row => ({ ...row, approvedHeadcount: Number(row.approvedHeadcount), openVacancies: Number(row.openVacancies), hired: Number(row.hired) }));
    const counts = (statuses, results) => Object.fromEntries(statuses.map(status => [status, Number(results.find(row => row.status === status)?.total || 0)]));
    return record({ demandCounts: counts(DEMAND_STATES, demandRows), applicationCounts: counts(APPLICATION_STATES, applicationRows),
      averageDaysToHire: average.average === null ? null : Number(average.average), groups });
  }

  if (method !== "GET") need(body && typeof body === "object" && !Array.isArray(body), 400, "请求内容无效");
  if (resource === "metadata" && path.length === 1 && method === "GET") return metadata();
  if (resource === "reports" && path.length === 1 && method === "GET") { requireAdmin(); return reports(); }
  if (resource === "demands") {
    if (path.length === 1 && method === "GET") {
      const where = [], values = [];
      demandScope(where, values);
      filterStatus(where, values, "d.status", DEMAND_STATES);
      filterKeyword(where, values, ["d.building", "d.region", "d.department", "d.position", "d.company"]);
      return page(DEMAND_FIELDS, DEMANDS, "d", where, values, row => ({ ...row, hiredCount: Number(row.hiredCount), actions: demandActions(row, actor) }));
    }
    if (path.length === 1 && method === "POST") return saveDemand();
    if (path.length === 2 && method === "GET") return record(await demand(reference));
    if (path.length === 2 && method === "PATCH") return saveDemand(reference);
    if (path.length === 3 && subresource === "action" && method === "POST") return demandAction(reference);
    if (path.length === 3 && subresource === "audit" && method === "GET") return auditTrail("demand", reference);
  }
  if (resource === "candidates") {
    requireAdmin();
    if (path.length === 1 && method === "GET") {
      const where = [], values = [];
      candidateScope(where, values);
      filterKeyword(where, values, ["c.name", "c.phone", "c.source"]);
      return page(CANDIDATE_FIELDS, CANDIDATES, "c", where, values);
    }
    if (path.length === 1 && method === "POST") return saveCandidate();
    if (path.length === 2 && method === "GET") return record(await candidate(reference));
    if (path.length === 2 && method === "PATCH") return saveCandidate(reference);
    if (path.length === 3 && subresource === "audit" && method === "GET") return auditTrail("candidate", reference);
    if (path.length >= 3 && path.length <= 4 && subresource === "attachments") return attachments(reference, child);
  }
  if (resource === "applications") {
    need(admin || leader, 403, "无权查看应聘记录");
    if (path.length === 1 && method === "GET") {
      const where = [], values = [];
      applicationScope(where, values);
      filterStatus(where, values, "a.status", APPLICATION_STATES);
      filterKeyword(where, values, admin ? ["c.name", "c.phone", "d.position", "d.building"] : ["c.name", "d.position", "d.building"]);
      const demandId = query.get("demandId");
      if (demandId) condition(where, values, "a.demand_id = ?", identifier(demandId, "招聘需求"));
      return page(applicationFields(), APPLICATIONS, "a", where, values, applicationDTO);
    }
    if (path.length === 1 && method === "POST") { requireAdmin(); return addApplication(); }
    if (path.length === 2 && method === "GET") return applicationDetail(reference);
    if (path.length === 3 && subresource === "action" && method === "POST") return applicationAction(reference);
    if (path.length === 3 && subresource === "audit" && method === "GET") return auditTrail("application", reference);
  }
  return null;
}

module.exports = { recruitment, RECRUITMENT_DDL, RECRUITMENT_TABLES };
