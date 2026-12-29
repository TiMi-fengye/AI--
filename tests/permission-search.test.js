'use strict';
const assert = require('node:assert/strict');
const test = require('node:test');
const fs = require('node:fs');
const path = require('node:path');
const vm = require('node:vm');

function fixture() {
  const employees = [
    {id: 7, name: '同名甲', employeeNo: '0007-A', phone: '13800000007', building: 'A栋', region: '北区'},
    {id: 8, name: '同名甲', employeeNo: '0008-B', phone: '13800000008', building: 'B栋', region: '南区'},
    {id: 9, name: '<img onerror="alert(1)">', employeeNo: 'X<9>', phone: '', building: 'D栋'}
  ];
  const users = {
    admin: {name:'管理者', role:'admin'},
    'leader-A': {name:'合成楼长', role:'leader', employeeId:'7', buildings:['A栋','C栋']},
    'user-b': {name:'合成账号', role:'user', employeeId:8},
    manager: {name:'区域<测试>', phone:'13900000123', role:'region_manager', regions:['东区']}
  };
  const ids = ['pageTitle','permSearch','permSearchClear','permSearchCount','permEmpty','permAdd',
    'permEmployee','permEmployeeSearch','permEmployeeSearchClear','permEmployeeSearchCount',
    'permRole','permBuildingsGroup','permRegionsGroup','permSave'];
  const elements = Object.fromEntries(ids.map(id=>[id,{value:'',focus(){this.focused=true;}}]));
  const rows = Object.keys(users).map(username=>({username,hidden:false}));
  const edit = rows.map(row=>({dataset:{edit:row.username}}));
  const container = {querySelector: selector=>elements[selector.slice(1)],
    querySelectorAll: selector=>selector==='tbody tr' ? rows : selector==='[data-edit]' ? edit : []};
  const calls = {reads:0,loads:0,modals:0};
  const context = vm.createContext({
    document:{getElementById: id=>elements[id]},
    App:{toast(){}, openModal(){calls.modals++;}},
    Store:{getEmployees(){calls.reads++;return employees;}}
  });
  for (const file of ['auth','permission']) vm.runInContext(fs.readFileSync(path.join(__dirname,'../js/'+file+'.js'),'utf8'),context);
  const {Auth,Permission}=vm.runInContext('({Auth,Permission})',context);
  Auth._user = {username:'admin',role:'admin'};
  Auth._users = users;
  Auth.loadUsers = async()=>{ calls.loads++;return users; };
  function search(query, id='permSearch') {
    elements[id].value=query;
    elements[id].oninput();
    return rows.filter(r=>!r.hidden).map(row=>row.username);
  }
  return {Auth,Permission,users,employees,container,elements,calls,edit,search};
}

test('权限列表按人员和账号多字段组合查找，支持同名、前导零、未绑定、空状态和清空', async () => {
  const f=fixture(), e=f.elements;
  await f.Permission.render(f.container);
  assert.match(f.container.innerHTML,/0007-A/);
  assert.match(f.container.innerHTML,/区域&lt;测试&gt;/);
  assert.doesNotMatch(f.container.innerHTML,/data-delete="admin"/);
  assert.deepEqual(f.search(' 同名甲 '),['leader-A','user-b']);
  for (const q of ['同名甲 B栋','0008-b','０００８－Ｂ','00000008','合成账号','南区','USER-B']) assert.deepEqual(f.search(q),['user-b']);
  assert.deepEqual(f.search('未绑定'),['admin','manager']);
  assert.deepEqual(f.search('楼长 c栋'),['leader-A']);
  assert.deepEqual(f.search('东区 0123'),['manager']);
  assert.deepEqual(f.search('<script>'),[]);
  assert.equal(e.permEmpty.hidden,false);
  assert.equal(e.permSearchCount.textContent,'显示 0 / 4 个账号');
  assert.equal(f.calls.loads,1);
  assert.equal(f.calls.reads,1);
  e.permSearchClear.onclick();
  assert.equal(e.permSearch.value,'');
  assert.ok(e.permEmpty.hidden && e.permSearch.focused);
  assert.equal(e.permSearchCount.textContent,'显示 4 / 4 个账号');
  f.search('0008');
  await f.Permission.render(f.container);
  assert.equal(e.permSearch.value,'0008');
  assert.equal(e.permSearchCount.textContent,'显示 1 / 4 个账号');
  f.edit[2].onclick();
  assert.equal(e.permEmployee.value,'8');
});

test('档案搜索仅缩小候选范围，保留原绑定、手动重选和未绑定状态，避免同名误选', () => {
  for (const existing of [true,false]) {
    const f=fixture(), e=f.elements, select=e.permEmployee;
    f.Permission.showEditModal(existing?'leader-A':undefined);
    assert.equal(select.value,existing?'7':'');
    assert.doesNotMatch(select.innerHTML,/<img\b/);
    assert.match(select.innerHTML,/X&lt;9&gt;/);
    f.search('同名甲 0008','permEmployeeSearch');
    assert.match(select.innerHTML,/0008-B/);
    assert.doesNotMatch(select.innerHTML,/X&lt;9/);
    assert.equal(select.value,existing?'7':'');
    assert.match(e.permEmployeeSearchCount.textContent,/匹配 1 人/);
    select.value='8';select.onchange();
    f.search('不存在','permEmployeeSearch');
    assert.match(e.permEmployeeSearchCount.textContent,/未找到匹配人员.*保留当前选择/);
    assert.equal(select.value,'8');
    assert.match(select.innerHTML,/value="8"/);
    e.permEmployeeSearchClear.onclick();
    assert.equal(select.value,'8');
    assert.equal((select.innerHTML.match(/value="8"/g)||[]).length,1);
    select.value='';select.onchange();
    f.search('13800000007','permEmployeeSearch');
    assert.equal(select.value,'');
    assert.equal(f.calls.reads,1);
  }
});

test('非管理员和读取时身份变化均不会渲染账号数据',async()=>{
  const f=fixture();
  f.Auth._user.role='leader';
  await f.Permission.render(f.container);
  f.Permission.showEditModal('leader-A');
  assert.equal(f.calls.loads+f.calls.reads+f.calls.modals,0);
  f.Auth._user.role='admin';
  const pending=f.Permission.render(f.container);
  f.Auth._sessionSequence++;
  await pending;
  assert.equal(f.calls.reads,0);
  assert.equal(f.container.innerHTML,undefined);
});
