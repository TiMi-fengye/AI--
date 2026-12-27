"use strict";

const { test } = require("node:test");
const assert = require("node:assert/strict");
const http = require("node:http"), crypto = require("node:crypto");
const path = require("node:path"), fs = require("node:fs"), os = require("node:os");
const { once } = require("node:events");
const { createAuthService, emptySnapshot } = require(process.env.HR_SPEED_AUTH_MODULE || "../server/auth-service");

async function fixture(t) {
  const dataDir = fs.mkdtempSync(path.join(os.tmpdir(), "hr-personnel-speed-"));
  const password = "synthetic-test-password", passwordSalt = "local-only";
  const passwordHash = crypto.scryptSync(password, passwordSalt, 64).toString("hex");
  const users = {};
  for (const role of ["admin","leader","region_manager","building_support","user"]) {
    users[role] = { role, passwordSalt, passwordHash, employeeId: 1, buildings: ["A"], regions: ["north"] };
  }
  fs.writeFileSync(path.join(dataDir, "auth-users.json"), JSON.stringify(users));
  const options = Object.fromEntries("companies personAttributes workAttributes positions departments statuses buildings regions rooms".split(" ").map(k => [k, ["A"]]));
  fs.writeFileSync(path.join(dataDir, "organization-settings.json"), JSON.stringify({ options }));
  let current = { ...emptySnapshot(), revision: 19, employees: [1,2,3].map(id => ({
    id, name: "模拟" + id, region: "north", building: id === 3 ? "B" : "A",
    resumeName: "example.txt", resumeData: "data:text/plain;base64," + String(id).repeat(65536),
    credentialData: "data:image/png;base64,AAAA", _resumeText: "synthetic-only-" + id
  })) };
  let reads = 0;
  const service = createAuthService({ dataDir, readSnapshot: async () => { reads++; return structuredClone(current); },
    writeSnapshot: async next => { current = structuredClone(next); } });
  // Separate the initial notification scan from reads caused by registration.
  await new Promise(resolve => setImmediate(resolve));
  await service.serialized(async () => {});
  reads = 0;
  const server = http.createServer((req, res) => service.handle(req, res, new URL(req.url, "http://localhost").pathname));
  server.listen(0, "127.0.0.1"); await once(server, "listening");
  t.after(async () => {
    server.closeAllConnections(); await new Promise(resolve => server.close(resolve));
    fs.rmSync(dataDir, { recursive: true, force: true });
  });
  async function request(route, cookie, body, compact = true) {
    const response = await fetch("http://127.0.0.1:" + server.address().port + "/api/" + route, {
      method: body ? "POST" : "GET",
      headers: { "Content-Type": "application/json", ...(cookie ? {Cookie:cookie} : {}), ...(compact ? {"X-HR-Files":"deferred-v1"} : {}) },
      body: body ? JSON.stringify(body) : undefined
    });
    assert.match(response.headers.get("cache-control"), /no-store/);
    return { code: response.status, value: await response.json(), cookie: response.headers.get("set-cookie")?.split(";")[0] };
  }
  const login = async username => {
    const result = await request("auth/login", null, { username, password });
    assert.equal(result.code, 200);
    return result.cookie;
  };
  return { request, login, get current() { return current; }, get reads() { return reads; } };
}

const snapshot = "data/snapshot.json", save = "auth/profile-sync";
const file = (id, key = "resumeData", revision = 19) => "auth/profile-file?id=" + id + "&field=" + key + "&revision=" + revision;

test("configured public registration reads no business bundle; compatibility export keeps complete files", async t => {
  const f = await fixture(t);
  const result = await f.request("organization/options");
  assert.equal(Object.keys(result.value.options).length, 9);
  assert.equal(f.reads, 0);
  const cookie = await f.login("admin");
  const slim = (await f.request(snapshot, cookie)).value;
  const full = (await f.request(snapshot, cookie, null, false)).value;
  assert.deepEqual(full.employees, f.current.employees);
  assert.ok(JSON.stringify(slim).length < JSON.stringify(full).length / 50);
  assert.doesNotMatch(JSON.stringify(slim), /data:|synthetic-only/);
  assert.deepEqual(slim.employees[0]._deferredFiles, ["resumeData","credentialData","_resumeText"]);
  slim.employees[0].name = "已更名";
  slim.employees[1].resumeData = "data:text/plain;base64,QUJD";
  slim.employees[2].credentialData = "";
  slim.employees.push({ id:4, name:"测试新增" });
  assert.equal((await f.request(save, cookie, slim)).code, 200);
  assert.equal(f.current.employees[0].resumeData, full.employees[0].resumeData);
  assert.equal(f.current.employees[1].resumeData, slim.employees[1].resumeData);
  assert.equal(f.current.employees[2].credentialData, "");
  assert.equal(f.current.employees.length, 4);
  assert.doesNotMatch(JSON.stringify(f.current), /_deferredFiles/);
  assert.equal((await f.request(save, cookie, slim)).code, 409);
  assert.equal((await f.request(file(1), cookie)).code, 409);
});

test("deferred file access is bound to account, building, field and revision", async t => {
  const f = await fixture(t);
  assert.equal((await f.request(file(1))).code, 401);
  assert.equal((await f.request(save, null, {})).code, 401);
  for (const role of ["leader","building_support","region_manager","user"]) {
    const cookie = await f.login(role);
    const own = await f.request(file(1, "_resumeText"), cookie);
    assert.equal(own.value.value, f.current.employees[0]._resumeText);
    assert.equal((await f.request(file(2), cookie)).code, ["leader","building_support"].includes(role) ? 200 : 404);
    assert.equal((await f.request(file(3), cookie)).code, 404);
    assert.equal((await f.request(file(1, "phone"), cookie)).code, 400);
    const view = (await f.request(snapshot, cookie)).value;
    if (role === "region_manager") assert.equal(view.employees[1]._deferredFiles, undefined);
    const forged = structuredClone(view);
    forged.employees[0].id = 3;
    assert.equal((await f.request(save, cookie, forged)).code, 403);
    view.employees[0]._deferredFiles = ["__proto__"];
    assert.equal((await f.request(save, cookie, view)).code, 400);
  }
  assert.equal(f.current.revision, 19);
});

test("employee, leader, regional and building support edits retain exact file contents", async t => {
  const f = await fixture(t);
  for (const role of ["user","leader","region_manager","building_support"]) {
    const cookie = await f.login(role);
    const view = (await f.request(snapshot, cookie)).value;
    const person = view.employees.find(e => e.id === 1);
    person.position = "岗位" + role;
    const before = f.current.employees.find(e => e.id === 1);
    const response = await f.request(save, cookie, view);
    assert.equal(response.code, 200, response.value.message);
    const after = f.current.employees.find(e => e.id === 1);
    assert.equal(after.position, person.position);
    for (const key of ["resumeData","credentialData","_resumeText"]) assert.equal(after[key], before[key]);
    assert.ok(!("_deferredFiles" in after));
  }
});

