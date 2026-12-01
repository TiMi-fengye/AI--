"use strict";

const { recruitment } = require("./hr-recruitment");
const { training, assignOnboarding } = require("./hr-training");

const LIMIT = 3 * 1024 * 1024;
const LOCAL = new Set(["127.0.0.1", "::1", "::ffff:127.0.0.1"]);
const PEOPLE_FIELDS = ["id", "name", "building", "region", "department", "position", "status", "phone", "email",
  "company", "employeeNo", "joinDate", "leaveDate", "createdAt"];

function fail(status, message) { throw Object.assign(new Error(message), { status }); }

function settings(config = {}, env = process.env) {
  if (!config || typeof config !== "object" || Array.isArray(config)) fail(500, "招聘培训设置无效");
  function flag(name, override) {
    const value = env[override] ?? config[name] ?? false;
    if (![true, false, "true", "false"].includes(value)) fail(500, "招聘培训开关无效");
    return value === true || value === "true";
  }
  let buildings = config.pilotBuildings;
  if (env.HR_DEVELOPMENT_PILOT_BUILDINGS !== undefined) {
    try { buildings = JSON.parse(env.HR_DEVELOPMENT_PILOT_BUILDINGS); }
    catch { fail(500, "试点楼栋配置无效"); }
  }
  if (buildings !== undefined && (!Array.isArray(buildings) || buildings.length === 0 || buildings.length > 50 ||
      buildings.some(value => typeof value !== "string" || !value.trim() || value.length > 100))) fail(500, "试点楼栋配置无效");
  return { recruitment: flag("recruitment", "HR_RECRUITMENT_ENABLED"), training: flag("training", "HR_TRAINING_ENABLED"),
    allowedBuildings: buildings && [...new Set(buildings.map(value => value.trim()))] };
}

function secureRecruitment(req) {
  if (req.socket.encrypted) return true;
  if (!LOCAL.has(req.socket.remoteAddress)) return false;
  if (req.headers["x-forwarded-proto"] === "https") return true;
  if (req.headers["x-forwarded-for"] || req.headers["x-forwarded-proto"]) return false;
  return /^(?:localhost|127\.0\.0\.1|\[::1\])(?::\d+)?$/i.test(req.headers.host || "");
}

async function readPeople(db) {
  const fields = PEOPLE_FIELDS.map(key => {
    const column = "v_" + key.replace(/[A-Z]/g, letter => "_" + letter.toLowerCase());
    return `\`${column}\` AS \`${key}\``;
  });
  const [rows] = await db.query(`SELECT ${fields.join(", ")} FROM hr_employees WHERE row_kind = 'object' ORDER BY ordinal`);
  return rows.map(row => ({ ...row, id: /^\d+$/.test(row.id || "") && Number.isSafeInteger(Number(row.id)) ? Number(row.id) : row.id }));
}

async function createEmployee(db, draft) {
  const bundle = await db.read();
  const employees = bundle.employees || [];
  if (draft.phone && employees.some(row => row.phone === draft.phone)) fail(409, "手机号已有人员档案，请核对并关联既有档案");
  let id = Date.now();
  for (const row of employees) if (Number.isSafeInteger(Number(row.id)) && Number(row.id) >= id) id = Number(row.id) + 1;
  if (!Number.isSafeInteger(id)) fail(409, "人员编号超出可用范围，请联系管理员");
  const employee = { id, createdAt: new Date().toISOString(), status: "在职" };
  for (const field of ["name", "phone", "email", "building", "region", "department", "position", "company", "joinDate", "employeeNo"]) {
    if (typeof draft[field] === "string") employee[field] = draft[field];
  }
  if (!employee.name || !employee.building || !employee.joinDate) fail(400, "入职资料缺少姓名、楼栋或入职日期");
  await db.write({ ...bundle, employees: [...employees, employee], revision: bundle.revision + 1 }, { expectedRevision: bundle.revision });
  return employee;
}

function createHRDevelopment({ auth, enabled, getStore, getIdentityStore, readJson, sendJson }) {
  async function handle(req, res, url, query) {
    if (url !== "/api/hr" && !url.startsWith("/api/hr/")) return false;
    try {
      const actor = auth.requireUser(req);
      const features = {
        recruitment: enabled.recruitment && secureRecruitment(req) && ["admin", "leader", "region_manager"].includes(actor.role),
        training: enabled.training && (actor.role === "admin" || actor.role === "leader" || actor.employeeId != null)
      };
      if (url === "/api/hr/features" && req.method === "GET") {
        sendJson(res, 200, { ok: true, features });
        return true;
      }
      const [, , , feature, ...path] = url.split("/");
      const service = feature === "recruitment" ? recruitment : feature === "training" ? training : null;
      if (!service || !enabled[feature]) fail(404, "未启用此功能");
      if (feature === "recruitment" && !secureRecruitment(req)) fail(403, "请通过 HTTPS 登录后使用招聘管理");
      if (!features[feature]) fail(403, "无权访问此功能");
      const write = req.method !== "GET";
      if (write && !["POST", "PATCH", "PUT", "DELETE"].includes(req.method)) fail(405, "不支持此请求方式");
      auth.checkOrigin(req);
      const body = write ? await readJson(req, LIMIT) : {};
      const db = await getStore();
      const identity = await getIdentityStore();
      const run = async () => {
        const current = auth.requireUser(req);
        const result = await service({ method: req.method, path, query, body, actor: current, db,
          allowedBuildings: enabled.allowedBuildings,
          readEmployees: () => readPeople(db),
          readOrganization: async () => (await identity.readOrganization()).options || {},
          readInterviewers: async () => Object.entries(await identity.readUsers())
            .filter(([, value]) => ["admin", "leader"].includes(value.role) && value.employeeId != null)
            .map(([username, value]) => ({ username, role: value.role, employeeId: value.employeeId, buildings: value.buildings || [] })),
          createEmployee: draft => createEmployee(db, draft),
          assignOnboarding: employee => enabled.training ? assignOnboarding({ db, employee, actor: current, allowedBuildings: enabled.allowedBuildings }) : 0
        });
        if (!result) fail(404, "接口不存在");
        return result;
      };
      const result = write ? await auth.serialized(run) : await run();
      sendJson(res, result.status || 200, { ok: true, ...result.body });
    } catch (error) {
      const status = [400, 401, 403, 404, 405, 409, 413, 415, 422, 429, 503].includes(error.status) ? error.status : 500;
      sendJson(res, status, { ok: false, message: status === 500 ? "招聘培训服务暂不可用，请联系管理员" : error.message });
    }
    return true;
  }
  return { handle };
}

module.exports = { createHRDevelopment, settings, secureRecruitment, readPeople, createEmployee };
