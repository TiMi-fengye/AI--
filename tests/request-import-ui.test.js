"use strict";
const test = require("node:test"), assert = require("node:assert/strict");
const fs = require("node:fs"), vm = require("node:vm"), path = require("node:path");
const XLSX = require("../js/xlsx.full.min.js");
function setup(role="admin") {
  const events=[], downloads=[], elements={}, messages=[];
  const el=id=>elements[id] ||= {innerHTML:"",style:{},classList:{contains:()=>true}};
  const user={role,username:"sample",employeeId:1};
  const context=vm.createContext({
    XLSX,Blob,TextDecoder,Date,setTimeout:fn=>fn(),
    document:{getElementById:el,createElement:()=>({click(){},remove(){}}),body:{appendChild(){}}},
    URL:{createObjectURL:b=>{downloads.push(b);return "blob:dummy";},revokeObjectURL(){}},
    Auth:{currentUser:()=>user,isAdmin:()=>role==="admin",isLeader:()=>role==="leader",canAccessEmployee:()=>true,
      request:async (url,opts)=>{events.push(url);const body=JSON.parse(opts.body);
        if(url.endsWith("/preview")) return {revision:2,token:"reviewed",rows:body.rows.map((row,i)=>({row:i+1,status:"new",employeeName:"<tag>"}))};
        assert.equal(body.revision,2);assert.equal(body.token,"reviewed");return {imported:1,duplicates:0};
      }},
    App:{openModal(){},currentPage:"attendance",toast:v=>messages.push(v),closeModal(){},confirm:()=>true,navigate:p=>events.push(p),today:()=>"2026-08-15"},
    Attendance:{_activeTab:"overtime"},Store:{getEmployees:()=>[],getLeaveRequests:()=>[],getOvertime:()=>[],
      flushServerSync:async()=>{events.push("flush");},restoreFromServer:async()=>{events.push("reload");return true;}}
  });
  for(const f of ["comp-time-import","request-import","overtime","leave"])vm.runInContext(fs.readFileSync(path.resolve(__dirname,"../js/"+f+".js"),"utf8"),context);
  return {context,events,downloads,el,user,messages,...vm.runInContext("({api:RequestImport,ot:Overtime,lv:Leave})",context)};
}
const csvFile=text=>({name:"test.csv",arrayBuffer:async()=>new TextEncoder().encode(text).buffer});
test("only admins see and can open application import on the two application pages",async()=>{
  for(const role of ["user","admin","leader","region_manager","building_support"]) {
    const {api,context,ot,lv,downloads}=setup(role);
    for(const [page,kind,tab] of [[ot,"overtime","overtime"],[lv,"leaveRequests","leave"]]){
      context.Attendance._activeTab=tab;
      const node={};page.render(node);assert.equal(node.innerHTML.includes("批量导入"),role==="admin");
      api.show(kind);api.download();
      if(role==="admin") {
        const blob=downloads.at(-1);
        assert.equal(Buffer.from(await blob.arrayBuffer()).toString("utf8"),"\uFEFF"+api._headers(kind).join(",")+"\r\n");
        assert.ok(api._headers(kind).includes("工号"));
      } else assert.equal(downloads.length,0);
    }
  }
});
test("Excel and CSV support reordered aliases, employee number formatting, date-only and minute precision",async()=>{
  const {api}=setup();
  const sheet=XLSX.utils.aoa_to_sheet([[],["审批状态","员工工号","请假类型","结束日期","开始日期","调休小时数"],["已批准",7,"调休请假",46000+11/24,46000+(9*60+15)/1440,1.75]]);
  sheet.B3.w="000007";
  const parsed=api.parseSheet("leaveRequests",sheet);
  assert.equal(parsed.rows[0].startDate,"2025-12-09T09:15");assert.equal(parsed.rows[0].endDate,"2025-12-09T11:00");
  assert.equal(parsed.rows[0].employeeNo,"000007");assert.equal(parsed.numbers[0],3);
  assert.equal(api._date("2026/3/5 9:10:00",null,false,false),"2026-03-05T09:10");
  assert.equal(api._date(1,null,true,false),"1904-01-02");
  assert.equal(api._date(46000,{z:"yyyy-mm-dd hh:mm"},false,false),"2025-12-09T00:00");
  sheet.D3.z=sheet.E3.z="yyyy-mm-dd hh:mm";
  assert.equal(api.parseSheet("leaveRequests",sheet).rows[0].startDate,"2025-12-09T09:15");
  assert.equal(api._date(new Date(),{t:"n",v:46000,z:"yyyy-mm-dd"},false,true),"2025-12-09");
  assert.throws(()=>api._date("2026-02-29",null,false,true),/日期/);
  sheet.B3.f="1+6";assert.throws(()=>api.parseSheet("leaveRequests",sheet),/公式/);
  assert.throws(()=>api.parseSheet("overtime",sheet),/表头/);
  const bad=XLSX.utils.aoa_to_sheet([["工号","手机","手机号"],["1","",""]]);assert.throws(()=>api.parseSheet("overtime",bad),/重复/);
});
test("file change clears confirmation, escaped preview commits only once and refreshes the active tab",async()=>{
  const {api,el,events}=setup();
  const file=csvFile('工号,状态,加班日期,类型,小时数,原因\r\n000007,已批准,2026-08-12,调休加班,2.25,"<svg>,值班"');
  api.show("overtime");await api.select(file);await api.preview();
  assert.equal(api._dialog.rows[0].employeeNo,"000007");
  assert.match(el("requestImportResult").innerHTML,/&lt;svg&gt;/);assert.doesNotMatch(el("requestImportResult").innerHTML,/<tag>/);
  api.changed();await api.commit();assert.equal(events.length,2);
  await api.preview();await Promise.all([api.commit(),api.commit()]);
  assert.deepEqual(events.slice(-4),["flush","request-import/overtime","reload","attendance"]);
});
test("late file or preview callbacks cannot submit after a role or dialog change",async()=>{
  const {api,context,events}=setup();
  context.Attendance._activeTab="leave";api.show("leaveRequests");
  const file=csvFile("手机号,请假类型,开始时间,结束时间,审批状态\n13800000001,事假,2026-08-01,2026-08-01,待审批");
  await api.select(file);await api.preview();context.Auth._sessionSequence=2;await api.commit();
  assert.equal(events.length,2);api.reset();
  api.show("leaveRequests");const call=api.select(file);api.reset();await call;assert.equal(api._dialog,null);
});
test("imported quarter hours retain their precision in employee self service",()=>{
  const context=vm.createContext({Auth:{currentUser:()=>({employeeId:1}),canAccessEmployee:()=>true},localStorage:{getItem:()=>null},sessionStorage:{removeItem(){}}});
  for(const f of ["store","my-hours"])vm.runInContext(fs.readFileSync(path.resolve(__dirname,"../js/"+f+".js"),"utf8"),context);
  const result=vm.runInContext('Store._memoryOnly=true;Store._hydrate({employees:[{id:1}],overtime:[{employeeId:1,overtimeType:"compensatory",hours:4.25,status:"approved",requestImport:true}],leaveRequests:[{employeeId:1,type:"compensatory",hours:1,status:"approved",requestImport:true}]});const out={};MyHours.render(out);out.innerHTML',context);
  assert.match(result,/3\.25h/);
});

