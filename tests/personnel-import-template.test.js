'use strict';
const test=require('node:test');
const assert=require('node:assert/strict');
const fs=require('node:fs');
const path=require('node:path');
const vm=require('node:vm');
const XLSX=require('../js/xlsx.full.min.js');
const source=fs.readFileSync(path.join(__dirname,'../js/employees.js'),'utf8');
const labels=['姓名','性别','工作岗位','人员性质','人员属性','工作属性','部门','状态','区域','机房','楼栋','手机号','工号','邮箱','入职日期','离职日期','人员简介'];
function fixture(role='admin') {
  const user={username:'synthetic',role,buildings:['A']}, employees=[{id:1,name:'已有合成人员',building:'A'}];
  const state={added:[],flushes:0,toasts:[],closed:0,navigation:[],downloads:[],readers:[],show:true,flush:async()=>true};
  const elements={importFileInput:{disabled:false,files:[]}};
  const context=vm.createContext({XLSX,Blob,Date,Uint8Array,Set,console,setTimeout:callback=>callback(),
    URL:{createObjectURL:blob=>{state.downloads.push(blob);return 'blob:synthetic';},revokeObjectURL:()=>{}},
    FileReader:class {constructor(){state.readers.push(this);}readAsText(file){this.file=file;}readAsArrayBuffer(file){this.file=file;}},
    Auth:{_sessionSequence:1,currentUser:()=>user,isAdmin:()=>user.role==='admin',isLeader:()=>user.role==='leader',leaderBuildings:()=>user.buildings},
    Store:{_sessionEpoch:1,getEmployees:()=>employees,getPersonnelOptions:()=>[],
      addEmployee:data=>state.added.push(JSON.parse(JSON.stringify(data))),flushServerSync:()=>{state.flushes++;return state.flush();}},
    App:{currentPage:'employees',today:()=> '2026-12-15',toast:(...args)=>state.toasts.push(args),closeModal:()=>{state.closed++;state.show=false;},navigate:page=>state.navigation.push(page),openModal:()=>{state.show=true;}},
    document:{getElementById:id=>id==='modalOverlay'?{classList:{contains:()=>state.show}}:elements[id]||null,
      createElement:()=>({href:'',download:'',click(){},remove(){}}),body:{appendChild(){}},querySelector:()=>null}
  });
  vm.runInContext(source+'\nthis.api=Employees;',context);
  return {api:context.api,context,user,employees,elements,state};
}

test('one empty BOM CSV template shares all 17 textual fields with the personnel form',async()=>{
  const f=fixture(), csv=f.api._templateCsv();
  assert.equal(csv,'\uFEFF'+labels.join(',')+'\r\n');assert.doesNotMatch(csv,/月薪|示例员工|13800000000|example@example/);
  const fields=JSON.parse(JSON.stringify(f.api._personnelImportFields));
  const form=f.api.readFormData();
  assert.deepEqual(fields.map(field=>field.key).sort(),Object.keys(form).filter(key=>!['resumeData','resumeName','credentialData','credentialName'].includes(key)).sort());
  const html=f.api._formHtml(null);
  for(const label of labels)assert.ok(html.includes(label),label);
  f.api.downloadTemplate();assert.equal(f.state.downloads.length,1);
  const bytes=Buffer.from(await f.state.downloads[0].arrayBuffer());assert.deepEqual([...bytes.subarray(0,3)],[239,187,191]);assert.equal(bytes.toString('utf8'),csv);
});

test('new template maps reordered headers, department, employee number and multiline personnel profile',async()=>{
  const f=fixture();
  const rows=f.api._csvRows('\uFEFF人员简介,工号,姓名,部门,手机号码,入职日期,离职日期\r\n"会值班,会维修\n擅长""排障""",000007,合成新人员,原有部门,13800000000,2026-12-01,\r\n');
  await f.api._parseImportRows(rows);
  assert.equal(f.state.added.length,1);const person=f.state.added[0];
  assert.equal(person.employeeNo,'000007');assert.equal(person.department,'原有部门');assert.equal(person.phone,'13800000000');
  assert.equal(person.aiProfile,'会值班,会维修\n擅长"排障"');assert.equal(person.joinDate,'2026-12-01');
  assert.equal(person.gender,'');assert.equal(person.status,'');assert.equal(person.company,'');assert.equal(person.leaveDate,'');
  assert.deepEqual(Object.keys(person).sort(),JSON.parse(JSON.stringify(f.api._personnelImportFields.map(field=>field.key))).sort());
  assert.equal(f.state.toasts.at(-1)[1],'success');assert.equal(f.state.closed,1);
});

test('original 15-column template remains compatible and monthly salary never enters personnel data',async()=>{
  const f=fixture();
  await f.api._parseImportRows([
    ['姓名','性别','工作岗位','人员性质','人员属性','工作属性','月薪','手机','邮箱','区域','机房','楼栋','状态','入职日期','离职日期'],
    ['旧模板合成人员','女','旧岗位','旧性质','旧属性','旧工作属性','99999','13900000000','old@example.com','旧区域','旧机房','A','旧状态','2026-11-01','']
  ]);
  assert.equal(f.state.added.length,1);const person=f.state.added[0];
  assert.equal(person.phone,'13900000000');assert.equal(person.email,'old@example.com');assert.equal(person.region,'旧区域');
  assert.equal(person.company,'旧性质');assert.equal(person.position,'旧岗位');assert.equal(person.status,'旧状态');
  assert.equal(person.employeeNo,'');assert.equal(person.department,'');assert.equal(person.aiProfile,'');
  assert.equal(person.salary,undefined);assert.equal(Object.values(person).includes('99999'),false);
});

test('only name is required and optional blank fields remain blank without gender or date defaults',async()=>{
  const f=fixture();await f.api._parseImportRows([['姓名'],['只填姓名的合成人员']]);
  assert.equal(f.state.added.length,1);
  for(const [key,value] of Object.entries(f.state.added[0]))assert.equal(value,key==='name'?'只填姓名的合成人员':'');
});

test('complete validation precedes all mutations and attachments stay in the upload form',async()=>{
  for(const rows of [
    [['姓名','手机号'],['合法合成甲','13800000000'],['非法合成乙','123']],
    [['姓名','工号'],['合成', 'x'.repeat(81)]],
    [['姓名','入职日期'],['合成','2026-02-30']],
    [['姓名','入职日期','离职日期'],['合成','2026-12-03','2026-12-01']],
    [['姓名','邮箱'],['合成','not-an-email']],
    [['姓名','手机号','手机'],['合成','13800000000','13800000000']],
    [['姓名','简历附件'],['合成','https://example.com/private.pdf']],
    [['姓名','credentialData'],['合成','data:application/pdf;base64,FAKE']],
    [['工作岗位'],['岗位']], [['姓名'],['']]
  ]){
    const f=fixture();await f.api._parseImportRows(rows);assert.equal(f.state.added.length,0);assert.equal(f.state.closed,0);assert.equal(f.state.toasts.at(-1)[1],'error');
  }
  const f=fixture();assert.throws(()=>f.api._csvRows('姓名,人员简介\n合成,"未闭合'),/未闭合/);
});

test('existing and same-batch names keep the old skip rule while leaders cannot add other buildings',async()=>{
  const f=fixture('leader');await f.api._parseImportRows([
    ['姓名','楼栋','部门'],['已有合成人员','A','不会覆盖'],['新增合成','A','甲'],['新增合成','A','乙'],['外栋合成','B','丙'],['无楼栋合成','','丁']
  ]);
  assert.equal(f.state.added.length,1);assert.equal(f.state.added[0].name,'新增合成');assert.equal(f.state.added[0].department,'甲');
  assert.equal(f.employees[0].department,undefined);assert.match(f.state.toasts.at(-1)[0],/跳过 4 人/);
});

test('CSV and actual Excel file readers preserve text numbers and numeric date cells',async()=>{
  const f=fixture();const input=f.elements.importFileInput;input.files=[{name:'合成.xlsx'}];
  const sheet=XLSX.utils.aoa_to_sheet([['姓名','工号','手机号','入职日期','部门','人员简介'],['数字合成',7,13800000000,46000,'部门甲','合成简介']]);sheet.B2.z='000000';sheet.B2.w='000007';
  const book=XLSX.utils.book_new();XLSX.utils.book_append_sheet(book,sheet,'表1');const bytes=XLSX.write(book,{bookType:'xlsx',type:'array'});
  f.api.importFile({target:input});await f.state.readers[0].onload({target:{result:bytes}});
  assert.equal(f.state.added[0].employeeNo,'000007');assert.equal(f.state.added[0].phone,'13800000000');assert.equal(f.state.added[0].joinDate,'2025-12-09');
  const g=fixture();g.elements.importFileInput.files=[{name:'合成.csv'}];g.api.importFile({target:g.elements.importFileInput});
  await g.state.readers[0].onload({target:{result:'姓名,工号,人员简介\r\n合成CSV,000009,"第一行\n第二行"\r\n'}});
  assert.equal(g.state.added[0].employeeNo,'000009');assert.equal(g.state.added[0].aiProfile,'第一行\n第二行');
});

test('non-managers including building support cannot download, open or invoke import directly',async()=>{
  for(const role of ['user','region_manager','building_support']){
    const f=fixture(role);f.api.downloadTemplate();f.api.showImportModal();f.api.importFile({});await f.api._parseImportRows([['姓名'],['合成']]);
    assert.equal(f.state.downloads.length,0);assert.equal(f.state.added.length,0);assert.equal(f.state.flushes,0);assert.equal(f.state.readers.length,0);
  }
});

test('imports preserve pending edits, report persistence failure and prevent repeated submissions',async()=>{
  const f=fixture();f.state.flush=async()=>{throw new Error('旧资料未保存');};await f.api._parseImportRows([['姓名'],['合成']]);
  assert.equal(f.state.added.length,0);assert.equal(f.state.closed,0);assert.equal(f.state.toasts.at(-1)[1],'error');
  const g=fixture();let acknowledge;g.state.flush=()=>g.state.flushes===1?Promise.resolve(true):new Promise(resolve=>{acknowledge=resolve;});
  const pending=g.api._parseImportRows([['姓名'],['合成']]);await new Promise(setImmediate);await g.api._parseImportRows([['姓名'],['重复点击']]);
  assert.equal(g.state.added.length,1);assert.equal(g.state.closed,0);assert.equal(g.state.toasts.length,0);acknowledge(true);await pending;
  assert.equal(g.state.closed,1);assert.equal(g.state.toasts.at(-1)[1],'success');
  const h=fixture();h.state.flush=async()=>{if(h.state.flushes===2)throw new Error('服务器拒绝');};await h.api._parseImportRows([['姓名'],['合成']]);
  assert.equal(h.state.closed,0);assert.equal(h.state.navigation.length,0);assert.equal(h.state.toasts.at(-1)[1],'error');
});

test('closed readers, newer selections and changed sessions cannot create or report stale imports',async()=>{
  for(const action of ['close','newfile','session','scope']){
    const f=fixture('leader');const input=f.elements.importFileInput;input.files=[{name:'合成.csv'}];f.api.importFile({target:input});
    if(action==='close')f.state.show=false;else if(action==='newfile')f.api.importFile({target:input});else if(action==='session')f.context.Auth._sessionSequence++;else f.user.buildings=['B'];
    await f.state.readers[0].onload({target:{result:'姓名,楼栋\n合成,A'}});assert.equal(f.state.added.length,0);assert.equal(f.state.toasts.length,0);
  }
});
