"use strict";
const { test } = require("node:test");
const assert = require("node:assert/strict");
const http = require("node:http"), fs = require("node:fs"), crypto = require("node:crypto");
const os = require("node:os"), path = require("node:path"), { once } = require("node:events");
const { createAuthService, emptySnapshot, scopedSnapshot, mergeSnapshot } = require(process.env.HR_REQUEST_IMPORT_AUTH_MODULE || "../server/auth-service");
const route = "/api/auth/request-import/";
const ot = { employeeNo: "0001", overtimeType: "调休加班", date: "2026-09-12", hours: "4.25", status: "已批准", sourceId: "OT-1" };
const lv = { phone: "13800000001", type: "调休请假", startDate: "2026-09-14 08:25", endDate: "2026-09-14 10:55", hours: 2.5, status: "已批准", sourceId: "LV-1" };
async function fixture(t, extra = {}) {
  let state = { ...emptySnapshot(), revision: 16, employees: [
    {id:1,name:"测试甲",employeeNo:"0001",phone:"13800000001",building:"A",region:"北区",company:"外包单位"},
    {id:2,name:"测试乙",employeeNo:"0002",phone:"13800000002",building:"B",region:"南区"}
  ], ...extra }, writes = 0;
  const dir = fs.mkdtempSync(path.join(os.tmpdir(),"hr-request-import-")), password = "synthetic-requests-123", passwordSalt = "fixture";
  const passwordHash = crypto.scryptSync(password,passwordSalt,64).toString("hex");
  const users = {};
  for (const role of ["admin","leader","building_support","region_manager","user"])
    users[role] = {role,passwordHash,passwordSalt,buildings:["A"],regions:["北区"],employeeId:1};
  fs.writeFileSync(path.join(dir,"auth-users.json"),JSON.stringify(users));
  const service = createAuthService({dataDir:dir,readSnapshot:async()=>structuredClone(state),
    writeSnapshot:async next=>{ state=structuredClone(next); writes++; }});
  const server = http.createServer((req,res)=>service.handle(req,res,req.url));
  server.listen(0,"127.0.0.1"); await once(server,"listening");
  t.after(async()=>{ server.closeAllConnections(); await new Promise(resolve=>server.close(resolve));fs.rmSync(dir,{recursive:true,force:true}); });
  async function post(url,body,cookie) {
    const res = await fetch("http://127.0.0.1:"+server.address().port+url,{method:"POST",
      headers:{"Content-Type":"application/json",...(cookie?{Cookie:cookie}:{})},body:JSON.stringify(body)});
    return {code:res.status,body:await res.json(),cookie:res.headers.get("set-cookie")?.split(";")[0]};
  }
  async function login(username) { const r=await post("/api/auth/login",{username,password});assert.equal(r.code,200);return r.cookie; }
  const admin = await login("admin");
  async function preview(kind,rows) {
    const r=await post(route+kind+"/preview",{rows},admin);
    assert.equal(r.code,200,JSON.stringify(r.body));
    return r.body;
  }
  const commit=(kind,rows,{token,revision})=>post(route+kind,{rows,token,revision},admin);
  return {admin,login,post,preview,commit,get data(){return state;},get writes(){return writes;}};
}

test("both previews and commits require an administrator, even when a leader owns the building", async t=>{
  const f=await fixture(t);
  for(const role of [null,"leader","user","building_support","region_manager"]) {
    const cookie=role && await f.login(role);
    for(const kind of ["overtime","leaveRequests"]) for(const suffix of ["","/preview"])
      assert.equal((await f.post(route+kind+suffix,{rows:[ot]},cookie)).code,role?403:401);
  }
  assert.equal(f.writes,0);
});
test("both application lists retain mixed states, timestamps, approval chain, deduplication, and private provenance",async t=>{
  const f=await fixture(t,{settlements:[{settlementType:"overtime_leave",yearMonth:"2026-09"},{settlementType:"overtime_leave",yearMonth:"2026-08"}]});
  const ots=[ot,ot,{...ot,date:"2026-09-13",overtimeType:"费用加班",sourceId:"F",status:"通过"},
    {...ot,date:"2026-09-14",sourceId:"R",status:"已拒绝"},{...ot,date:"2026-09-15",sourceId:"P",status:"待审批",approvalStage:"regional",approvalHistory:[{}]}];
  const pre=await f.preview("overtime",ots);
  assert.deepEqual(pre.rows.map(r=>r.status),["new","duplicate","new","new","new"]);
  assert.equal(pre.people[0].after,4.25);assert.equal(f.writes,0);
  assert.equal((await f.commit("overtime",ots.slice(1),pre)).code,400);
  assert.equal((await f.commit("overtime",ots,{revision:16})).code,400);
  assert.deepEqual((await f.commit("overtime",ots,pre)).body,{ok:true,revision:17,imported:4,duplicates:1});
  assert.equal((await f.commit("overtime",ots,pre)).code,409);
  assert.equal(f.data.settlements.length,1);assert.equal(f.data.settlements[0].yearMonth,"2026-08");
  assert.deepEqual(f.data.overtime.map(r=>r.status),["approved","approved","rejected","pending"]);
  const pending=f.data.overtime.at(-1);
  assert.equal(pending.approvalStage,"leader");assert.deepEqual(pending.approvalHistory,[]);
  const leaves=[lv,{...lv,sourceId:"X",type:"法定年假",status:"待审批",hours:"",startDate:"2026-10-01",endDate:"2026-10-03"},
    {...lv,sourceId:"Y",type:"替班请假",status:"已拒绝",hours:""}];
  const view=await f.preview("leaveRequests",leaves);
  assert.equal(view.people[0].after,1.75);
  assert.equal((await f.commit("leaveRequests",leaves,view)).body.imported,3);
  assert.equal(f.data.leaveRequests[0].startDate,"2026-09-14T08:25");
  assert.equal(f.data.leaveRequests[1].days,3);
  assert.equal(f.data.approvalOutbox,undefined);
  const me=scopedSnapshot(f.data,{role:"user",employeeId:1});
  assert.equal(me.overtime[0].requestImport,true);
  assert.equal(scopedSnapshot(f.data,{role:"user",employeeId:2}).leaveRequests.length,0);
  const full=scopedSnapshot(f.data,{role:"admin"});
  full.overtime[0].requestImport={sourceId:"forged"};
  assert.equal(mergeSnapshot(f.data,full,{role:"admin"}).overtime[0].requestImport.sourceId,"OT-1");
  const path="/api/approvals/overtime/"+pending.id;
  for(const stage of ["regional","complete"]) {
    const r=await f.post(path,{expectedRevision:f.data.revision,decision:"approved"},f.admin);
    assert.equal(r.code,200);assert.equal(r.body.record.approvalStage,stage);
  }
  const retry=await f.preview("overtime",ots);
  assert.ok(retry.rows.every(r=>r.status==="duplicate"));
  assert.equal((await f.commit("overtime",ots,retry)).body.imported,0);
  assert.equal(f.writes,4);
});
test("an error blocks the entire batch, including conflicting identifiers, invalid dates, overlaps and overdrafts",async t=>{
  const f=await fixture(t,{compTimeHistory:[
    {employeeId:1,type:"opening",date:"2026-09-01",hours:3},
    {employeeId:1,type:"earned",date:"2026-09-05",hours:2},
    {employeeId:1,type:"used",date:"2026-09-06",hours:1}
  ]});
  const bad=[ot,{...ot,hours:7},{...ot,employeeNo:"",name:"测试甲"},{...ot,name:"测试乙"},{...ot,phone:"13800000002"},
    {...ot,date:"2026-02-30"},{...ot,status:""},{...ot,status:"已撤回"},{...ot,hours:25},
    {...ot,date:"2026-09-01",sourceId:""},{...ot,hours:2,date:"2026-09-05",sourceId:""}];
  const p=await f.preview("overtime",bad);
  assert.equal(p.rows[0].status,"new");assert.ok(p.rows.slice(1).every(r=>r.status==="error"));
  assert.equal((await f.commit("overtime",bad,p)).code,400);
  const l=await f.preview("leaveRequests",[lv,{...lv,sourceId:"2",startDate:"2026-09-19",endDate:"2026-09-19"},
    {...lv,sourceId:"3",startDate:lv.endDate},{...lv,sourceId:"4",type:"事假",hours:1},
    {...lv,sourceId:"5",days:7},{...lv,sourceId:"6",phone:"13800000002",type:"替班请假",hours:""},
    {...lv,sourceId:"7",startDate:"2026-09-06",endDate:"2026-09-06",hours:1}]);
  assert.ok(l.rows.every(r=>r.status==="error"));assert.match(l.rows[0].message,/不足/);assert.match(l.rows.at(-1).message,/重叠/);
  assert.equal(f.writes,0);
});
test("concurrent confirmations commit once and pre-existing manual records are recognized",async t=>{
  const f=await fixture(t);
  const p=await f.preview("overtime",[ot]);
  const both=await Promise.all([1,2].map(()=>f.commit("overtime",[ot],p)));
  assert.deepEqual(both.map(r=>r.code).sort(),[200,409]);assert.equal(f.writes,1);
  delete f.data.overtime[0].requestImport;
  assert.equal((await f.preview("overtime",[ot])).rows[0].status,"duplicate");
  assert.equal((await f.preview("overtime",[{...ot,status:"待审批"}])).rows[0].status,"error");
});

