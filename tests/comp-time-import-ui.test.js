'use strict';
const test=require('node:test');
const assert=require('node:assert/strict');
const fs=require('node:fs');
const path=require('node:path');
const vm=require('node:vm');
const XLSX=require('../js/xlsx.full.min.js');
const source=fs.readFileSync(path.join(__dirname,'../js/comp-time-import.js'),'utf8');
const headers=['工号','手机号','姓名','记录类型','日期','小时数','原记录编号','备注'];
const detail=(code='0001',type='获得',date='2026-12-01',hours=4)=>[code,'','合成测试人员',type,date,hours,'test-01','仅测试'];
function sheet(rows){return XLSX.utils.aoa_to_sheet(rows);}
function item(rows){return {fileName:'合成文件.xlsx',sheetName:'明细',worksheet:sheet(rows),date1904:false};}
function file(name,sheets,kind='xlsx'){
  const workbook=XLSX.utils.book_new();
  for(const [name,worksheet] of Object.entries(sheets)) XLSX.utils.book_append_sheet(workbook,worksheet,name);
  const data=XLSX.write(workbook,{bookType:kind,type:'buffer'});
  return {name,size:data.length,arrayBuffer:async()=>data.buffer.slice(data.byteOffset,data.byteOffset+data.byteLength)};
}
function fixture(role='admin'){
  const user={username:'synthetic',role}, state={show:false,requests:[],events:[],toasts:[],modals:[],downloads:[],observers:[],confirm:true,flush:async()=>true,restore:async()=>true};
  const elements={};
  const element=()=>({innerHTML:'',textContent:'',style:{},disabled:false,checked:true});
  function makeElements(){
    for(const id of ['compTimeImportRoot','compTimeImportFiles','compTimeImportPreview','compTimeImportCommit','compTimeImportSheets','compTimeImportStatus','compTimeImportResult']) elements[id]=element();
  }
  state.request=async(name,options)=>{
    const payload=JSON.parse(options.body);
    if(name.endsWith('/preview'))return {revision:7,rows:payload.rows.map((row,index)=>({row:index+1,status:'new',employeeId:1,employeeName:'合成测试人员',employeeNo:row.employeeNo,type:row.type,date:row.date,hours:row.hours,counted:true})),people:[{employeeId:1,employeeName:'合成测试人员',beforeHours:0,afterHours:4}]};
    return {imported:payload.rows.length,duplicates:0,revision:8};
  };
  const context=vm.createContext({XLSX,Date,Blob,setTimeout:callback=>callback(),
    MutationObserver:class {constructor(callback){this.callback=callback;this.disconnected=false;state.observers.push(this);}observe(){}disconnect(){this.disconnected=true;}},
    URL:{createObjectURL:blob=>{state.downloads.push(blob);return 'blob:synthetic';},revokeObjectURL:()=>{}},
    Auth:{_sessionSequence:1,currentUser:()=>user,isAdmin:()=>user.role==='admin',request:(name,options)=>{state.requests.push({name,payload:JSON.parse(options.body)});state.events.push(name);return state.request(name,options);}},
    Store:{_sessionEpoch:1,flushServerSync:()=>{state.events.push('flush');return state.flush();},restoreFromServer:()=>{state.events.push('restore');return state.restore();}},
    App:{currentPage:'attendance',toast:(...args)=>state.toasts.push(args),confirm:()=>state.confirm,
      openModal:(...args)=>{state.modals.push(args);state.show=true;makeElements();},closeModal:()=>{state.show=false;},navigate:page=>state.events.push('navigate:'+page)},
    document:{getElementById:id=>{
      if(id==='modalOverlay')return {classList:{contains:()=>state.show}};
      if(/^compTimeImportSheet\d+$/.test(id)&&!elements[id])elements[id]=element();return elements[id]||null;
    },body:{appendChild:()=>{}},createElement:()=>({click(){},remove(){}})}
  });
  vm.runInContext(source+'\nthis.api=CompTimeImport;',context);
  const api=context.api;
  return {api,context,state,user,elements};
}
async function ready(f,rows=[detail()]){
  f.api.show();await f.api.selectFiles([file('合成.xlsx',{'明细':sheet([headers,...rows])})]);
}

test('actual CSV XLSX and XLS files parse selected sheets, dates, text and formatted leading zero identifiers',async()=>{
  const f=fixture();f.api.show();
  const numeric=sheet([headers,[12,13800000000,'合成甲','获得',46000,2.25,7,'']]);numeric.A2.z='000000';numeric.A2.w='000012';numeric.G2.z='0000';numeric.G2.w='0007';
  const csv='\uFEFF'+headers.join(',')+'\r\n000001,,合成CSV,使用,2026-12-01,1.25,csv-1,\r\n';const bytes=Buffer.from(csv);
  await f.api.selectFiles([
    file('合成多表.xlsx',{'数字明细':numeric,'期初余额':sheet([['工号','余额截止日','剩余小时数'],['000009','2026-11-30',0]])}),
    file('合成旧版.xls',{'明细':sheet([headers,detail('000010')])},'xls'),
    {name:'合成.csv',size:bytes.length,arrayBuffer:async()=>bytes.buffer.slice(bytes.byteOffset,bytes.byteOffset+bytes.byteLength)}
  ]);
  assert.equal(f.api._sheets.length,4);assert.equal(f.state.requests.length,0);
  const result=f.api._parseSelection();assert.equal(result.rows.length,4);
  assert.equal(result.rows[0].employeeNo,'000012');assert.equal(result.rows[0].phone,'13800000000');assert.equal(result.rows[0].sourceId,'0007');
  assert.equal(result.rows[0].date,'2025-12-09');
  assert.equal(result.rows[1].type,'opening');assert.equal(result.rows[1].hours,0);assert.equal(result.rows[1].phone,'');
  assert.equal(result.rows[2].employeeNo,'000010');assert.equal(result.rows[3].employeeNo,'000001');assert.equal(result.rows[3].type,'used');
  f.elements.compTimeImportSheet1.checked=false;assert.equal(f.api._parseSelection().rows.length,3);
});

test('parser preserves original Excel row numbers, skips blank rows and handles 1904 dates',()=>{
  const f=fixture(), input=item([[],headers,[],detail('0004'),[]]);
  const parsed=f.api.parseSheet(input);assert.equal(parsed.rows.length,1);assert.equal(parsed.sources[0].row,4);
  const date1904=item([headers,detail('0004','获得',0)]);date1904.date1904=true;
  assert.equal(f.api.parseSheet(date1904).rows[0].date,'1904-01-01');
  assert.equal(f.api.parseSheet(item([['手机号','记录类型','日期','小时数'],['13800000000','使用','2026/12/4',1]])).rows[0].date,'2026-12-04');
});

test('invalid headers, identity, type, calendar, decimal precision and large row counts fail locally',()=>{
  const f=fixture();
  for(const [rows,pattern] of [
    [[['姓名','记录类型','日期','小时数'],['合成','获得','2026-12-01',1]],/工号.*手机号/],
    [[[...headers,'工号'],detail()],/表头重复/],
    [[headers,detail('')],/不能同时为空/],
    [[headers,detail('0001','未知')],/记录类型/],
    [[headers,detail('0001','获得','2026-02-30')],/有效日期/],
    [[headers,detail('0001','获得','2026-12-01',0)],/必须大于0/],
    [[headers,detail('0001','使用','2026-12-01',1.234)],/两位小数/],
    [[headers,detail(9007199254740992)],/数字精度/],
    [[headers,...Array.from({length:1001},()=>detail())],/1000行/]
  ])assert.throws(()=>f.api.parseSheet(item(rows)),pattern);
  assert.equal(f.state.requests.length,0);
});

test('preview flushes existing edits, submits only normalized rows, and renders errors and excluded historical details safely',async()=>{
  const f=fixture();await ready(f,[detail(),detail('0002','使用')]);
  f.state.request=async()=>({revision:9,rows:[{row:1,status:'new',employeeName:'<img onerror=bad()>',counted:false,message:'<=截止，保留旧明细'},
    {row:2,status:'error',employeeName:'合成',counted:false,message:'工号冲突<script>bad()</script>'}],people:[{employeeName:'<script>x</script>',beforeHours:2,afterHours:4}]});
  await f.api.preview();
  assert.deepEqual(f.state.events,['flush','comp-time-import/preview']);assert.equal(f.state.requests[0].payload.rows.length,2);
  assert.equal(f.state.requests[0].payload.rows[0].employeeNo,'0001');assert.equal(f.state.requests[0].payload.rows[0].sourceFile,undefined);
  const html=f.elements.compTimeImportResult.innerHTML;
  assert.match(html,/第2行/);assert.match(html,/未计入余额/);assert.match(html,/导入前剩余小时/);assert.match(html,/&lt;script&gt;/);assert.doesNotMatch(html,/<script>|<img/);
  assert.equal(f.elements.compTimeImportCommit.disabled,true);await f.api.commit();assert.equal(f.state.requests.length,1);
});

test('successful import requires preview and confirmation, waits for save and reload, then redraws attendance',async()=>{
  const f=fixture();await ready(f);await f.api.commit();assert.equal(f.state.requests.length,0);
  await f.api.preview();assert.equal(f.elements.compTimeImportCommit.disabled,false);
  f.state.confirm=false;await f.api.commit();assert.equal(f.state.requests.length,1);
  f.state.confirm=true;let acknowledge;f.state.restore=()=>new Promise(resolve=>{acknowledge=resolve;});
  const waiting=f.api.commit();await new Promise(setImmediate);
  assert.equal(f.state.toasts.length,0);assert.equal(f.api._busy,true);
  await f.api.commit();assert.equal(f.state.requests.filter(r=>r.name==='comp-time-import').length,1);
  acknowledge(true);await waiting;
  assert.deepEqual(f.state.events,['flush','comp-time-import/preview','flush','comp-time-import','restore','navigate:attendance']);
  assert.equal(f.state.requests[1].payload.revision,7);assert.equal(f.state.toasts[0][1],'success');assert.equal(f.elements.compTimeImportCommit.disabled,true);
  assert.match(f.elements.compTimeImportStatus.textContent,/新增 1 行/);
});

test('all duplicate previews and changed worksheet selection cannot be committed',async()=>{
  const f=fixture();await ready(f);
  f.state.request=async()=>({revision:7,rows:[{row:1,status:'duplicate',counted:false}],people:[]});
  await f.api.preview();assert.match(f.elements.compTimeImportStatus.textContent,/全部为已导入/);await f.api.commit();assert.equal(f.state.requests.length,1);
  f.api.selectionChanged();assert.equal(f.api._preview,null);assert.equal(f.elements.compTimeImportResult.innerHTML,'');
});

test('failed pending saves never preview or commit; uncertain import and failed refresh never show success',async()=>{
  const f=fixture();await ready(f);f.state.flush=async()=>{throw new Error('待保存资料保存失败');};
  await f.api.preview();assert.equal(f.state.requests.length,0);assert.match(f.elements.compTimeImportStatus.textContent,/保存失败/);
  f.state.flush=async()=>true;await f.api.preview();f.state.flush=async()=>{throw new Error('原数据未保存');};await f.api.commit();
  assert.equal(f.state.requests.length,1);assert.equal(f.state.toasts.length,0);
  for(const failedReload of [false,true]){
    const g=fixture();await ready(g);await g.api.preview();
    if(failedReload)g.state.restore=async()=>{throw new Error('暂不可读');};
    else g.state.request=async()=>{throw new Error('网络连接中断');};
    await g.api.commit();assert.equal(g.state.toasts.length,0);assert.equal(g.elements.compTimeImportCommit.disabled,true);
    assert.match(g.elements.compTimeImportStatus.textContent,failedReload?/已确认导入.*刷新失败/:/结果需核对/);
  }
});

test('closing, navigation or session changes discard late previews and cannot post an import',async()=>{
  for(const action of ['close','navigate','session','role','reopen']){
    const f=fixture();await ready(f);let resolve;
    f.state.request=()=>new Promise(done=>{resolve=done;});
    const pending=f.api.preview();await new Promise(setImmediate);
    if(action==='close')f.api.close();else if(action==='navigate')f.context.App.currentPage='profile';
    else if(action==='session')f.context.Auth._sessionSequence++;else if(action==='role')f.user.role='leader';else f.api.show();
    resolve({revision:8,rows:[{row:1,status:'new',counted:true}],people:[]});await pending;
    assert.equal(f.api._preview,null);await f.api.commit();assert.equal(f.state.requests.length,1);assert.equal(f.state.toasts.length,0);
  }
});

test('reset releases workbook and personnel references without closing another dialog',async()=>{
  const f=fixture();await ready(f);await f.api.preview();
  f.elements.compTimeImportRoot.innerHTML='含源表资料的预览';
  assert.equal(f.api._sheets.length,1);assert.equal(f.api._rows.length,1);
  f.api.reset();
  assert.equal(f.api._sheets.length,0);assert.equal(f.api._rows.length,0);assert.equal(f.api._sources.length,0);assert.equal(f.api._preview,null);assert.equal(f.api._dialog,null);
  assert.equal(f.elements.compTimeImportRoot.innerHTML,'');assert.equal(f.state.show,true);
});

test('generic close, Escape-equivalent hide and modal replacement release data through a disconnected observer',async()=>{
  for(const action of ['close','replace']){
    const f=fixture();await ready(f);await f.api.preview();const observer=f.state.observers.at(-1);
    if(action==='close')f.context.App.closeModal();else delete f.elements.compTimeImportRoot;
    observer.callback();
    assert.equal(observer.disconnected,true);assert.equal(f.api._observer,null);assert.equal(f.api._sheets.length,0);assert.equal(f.api._rows.length,0);assert.equal(f.api._preview,null);
  }
  const f=fixture();f.api.show();const old=f.state.observers[0];f.api.show();old.callback();
  assert.equal(old.disconnected,true);assert.notEqual(f.api._dialog,null);assert.equal(f.state.observers[1].disconnected,false);
});

test('closing an in-flight committed request never hydrates data or shows a success in a later context',async()=>{
  const f=fixture();await ready(f);await f.api.preview();let release;
  f.state.request=()=>new Promise(resolve=>{release=resolve;});
  const waiting=f.api.commit();await new Promise(setImmediate);assert.equal(f.state.requests.length,2);
  f.api.close();release({imported:1,duplicates:0,revision:8});await waiting;
  assert.equal(f.state.events.includes('restore'),false);assert.equal(f.state.toasts.length,0);assert.equal(f.api._rows.length,0);
});

test('aggregate sheet row limits and an identity change during pending-save flush stop all network requests',async()=>{
  const f=fixture();f.api.show();
  await f.api.selectFiles([file('合成多表.xlsx',{'甲':sheet([headers,...Array.from({length:600},()=>detail())]),'乙':sheet([headers,...Array.from({length:401},()=>detail())])})]);
  await f.api.preview();assert.equal(f.state.requests.length,0);assert.match(f.elements.compTimeImportStatus.textContent,/合计超过1000行/);
  const g=fixture();await ready(g);let release;
  g.state.flush=()=>new Promise(resolve=>{release=resolve;});const pending=g.api.preview();
  g.context.Auth._sessionSequence++;release();await pending;assert.equal(g.state.requests.length,0);assert.equal(g.api._preview,null);
});

test('administrator-only attendance entry requires a loaded module; direct non-admin access is denied',()=>{
  const code=fs.readFileSync(path.join(__dirname,'../js/attendance.js'),'utf8');
  for(const role of ['admin','leader','region_manager','user']){
    const f=fixture(role);let shows=0;f.api.show=()=>{shows++;};
    Object.assign(f.context.Auth,{isLeader:()=>role==='leader',isRegionalManager:()=>role==='region_manager'});
    vm.runInContext(code+'\nthis.att=Attendance; Attendance._renderActiveTab=function(){};',f.context);
    const container={innerHTML:''};f.context.att.render(container);f.context.att.showCompTimeImport();
    assert.equal(container.innerHTML.includes('历史调休数据导入'),role==='admin');assert.equal(shows,role==='admin'?1:0);
  }
  const f=fixture('leader');f.api.show();assert.equal(f.state.modals.length,0);
});

test('empty templates use UTF-8 BOM and contain headers only, without real personnel',async()=>{
  const f=fixture();f.api.show();f.api.downloadTemplate('details');f.api.downloadTemplate('balance');
  assert.equal(f.state.downloads.length,2);
  const a=Buffer.from(await f.state.downloads[0].arrayBuffer()),b=Buffer.from(await f.state.downloads[1].arrayBuffer());
  assert.deepEqual([...a.subarray(0,3)],[239,187,191]);assert.deepEqual([...b.subarray(0,3)],[239,187,191]);
  assert.equal(a.toString('utf8'),'\uFEFF'+headers.join(',')+'\r\n');assert.match(b.toString('utf8'),/余额截止日,剩余小时数/);
});
