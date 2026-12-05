'use strict';
const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const path = require('node:path');
const vm = require('node:vm');

function fixture(role = 'building_support', employeeId = 3) {
  const people = [
    { id: 1, name: '本栋员工', building: 'A', region: '东区', company: '420', phone: '', department: '甲部' },
    { id: 2, name: '外栋员工', building: 'B', region: '东区', company: '420', department: '乙部' },
    { id: 3, name: '本人', building: 'B', region: '西区', company: '420', phone: '13800000003', registrationSource: 'phone' }
  ];
  const leaves = [
    { id: 101, employeeId: 1, type: 'leave', startDate: '2026-12-04T09:00', endDate: '2026-12-04T17:00', days: 1, hours: 0, reason: '本栋待初审', status: 'pending', approvalStage: 'leader', approvalHistory: [] },
    { id: 102, employeeId: 1, type: 'statutoryAnnual', startDate: '2026-12-04T09:00', endDate: '2026-12-04T17:00', days: 1, reason: '本栋待终审', status: 'pending', approvalStage: 'regional', approvalHistory: [{ stage: 'leader' }] },
    { id: 103, employeeId: 1, type: 'compensatory', startDate: '2026-12-04T09:00', endDate: '2026-12-04T17:00', days: 1, hours: 2, reason: '本栋已批准', status: 'approved', approvalStage: 'complete', approvalHistory: [{ stage: 'leader' }] },
    { id: 104, employeeId: 2, type: 'leave', startDate: '2026-12-04T09:00', endDate: '2026-12-04T17:00', days: 1, reason: '外栋请假', status: 'pending' },
    { id: 105, employeeId: 3, type: 'leave', startDate: '2026-12-04T09:00', endDate: '2026-12-04T17:00', days: 1, reason: '本人外栋申请', status: 'pending' },
    { id: 106, employeeId: 1, type: 'leave', startDate: '2026-12-04T09:00', endDate: '2026-12-04T17:00', days: 1, reason: '已有审批历史', status: 'pending', approvalStage: 'leader', approvalHistory: [{ stage: 'leader' }] },
    { id: 107, employeeId: 1, type: 'leave', startDate: '2026-11-01', endDate: '2026-11-01', days: 1, reason: '历史整日申请', status: 'pending' }
  ];
  const overtime = [{ id: 201, employeeId: 1, status: 'pending', date: '2026-12-04', hours: 2, reason: '本栋他人加班' }, { id: 203, employeeId: 3, status: 'pending', date: '2026-12-04', hours: 3, reason: '本人加班' }];
  const calls = { mutations: [], toasts: [], modals: [], navigation: [], requests: [], flushes: 0, approvals: 0, balances: [], closed: 0 };
  const elements = { pageContent: { innerHTML: '', classList: { add() {} } }, attSubContent: { innerHTML: '' } };
  const context = vm.createContext({
    Store: {
      _sessionEpoch: 1,
      getEmployees: () => JSON.parse(JSON.stringify(people)),
      getEmployeeBuilding: id => people.find(person => String(person.id) === String(id))?.building,
      getEmployeeRegion: id => people.find(person => String(person.id) === String(id))?.region,
      getLeaveRequests: () => JSON.parse(JSON.stringify(leaves)), getOvertime: () => JSON.parse(JSON.stringify(overtime)), getAttendance: () => [],
      getPersonnelOptions: key => ({ buildings: ['A', 'B'], regions: ['东区', '西区'], rooms: [], departments: ['甲部', '乙部'], positions: [], companies: ['420'], statuses: ['在职'], personAttributes: [], workAttributes: [] })[key] || [],
      getDepartments: () => ['甲部', '乙部'], getMonthUpdateLogs: () => [], getLateUpdateCount: () => 0,
      getTimeBalance: id => { calls.balances.push(id); return { overtimeHours: 8, compensatoryHours: 2, remainingHours: 6 }; },
      isCompensatoryLeave: record => record.type === 'compensatory', _isOutsourced: person => person.company === '外包单位',
      updateEmployee: (id, data) => calls.mutations.push(['employee', id, data]), addEmployee: data => calls.mutations.push(['addEmployee', data]),
      updateLeaveRequest: (id, data) => calls.mutations.push(['leave', id, data]), addLeaveRequest: data => calls.mutations.push(['newLeave', data]),
      addOvertime: data => calls.mutations.push(['newOvertime', data]),
      flushServerSync: async () => { calls.flushes++; }, submitApproval: async () => { calls.approvals++; }, loadOrganizationSettings: async () => true
    },
    document: { getElementById: id => elements[id] || null, querySelector: () => null },
    setTimeout() {},
    window: { alert() {} },
    localStorage: { getItem: () => null },
    sessionStorage: { removeItem() {} },
    Workbench: {}, MyHours: { render: container => { container.innerHTML = '我的小时数'; } },
    fetch: async (...args) => { calls.requests.push(args); return { ok: true, json: async () => ({ ok: true }) }; }
  });
  for (const file of ['auth', 'app', 'employees', 'employee-profile', 'attendance', 'leave', 'overtime', 'permission']) vm.runInContext(fs.readFileSync(path.join(__dirname, '..', 'js', file + '.js'), 'utf8'), context);
  const modules = vm.runInContext('({ Auth, App, Employees, EmpProfile, Attendance, Leave, Overtime, Permission })', context);
  const { Auth, App } = modules;
  Auth._user = { username: 'support', name: '综合岗测试', role, employeeId, buildings: ['A'], regions: [] };
  Auth.hrFeatures = { recruitment: true, training: true };
  Object.assign(App, {
    currentPage: 'attendance', today: () => '2026-12-04', toast: (...args) => calls.toasts.push(args),
    openModal: (...args) => calls.modals.push(args), closeModal: () => { calls.closed++; },
    navigate: page => calls.navigation.push(page), confirm: () => true
  });
  return { ...modules, context, people, leaves, overtime, calls, elements };
}

function fields(f, values) {
  for (const [key, value] of Object.entries(values)) f.elements[key] = { value, checkValidity: () => true };
}

test('support profile rights are distinct from personnel management and approval rights', () => {
  const { Auth } = fixture();
  assert.equal(Auth.roleLabel('building_support'), '综合岗');
  assert.deepEqual(Array.from(Auth.supportBuildings()), ['A']);
  assert.deepEqual(Array.from(Auth.leaderBuildings()), []);
  assert.equal(Auth.canAccessEmployee(1), true);
  assert.equal(Auth.canAccessEmployee(2), false);
  assert.equal(Auth.canAccessEmployee(3), true);
  assert.equal(Auth.canManageEmployee(1), false);
  assert.equal(Auth.canEditEmployeeProfile(1), true);
  assert.equal(Auth.canEditEmployeeProfile(2), false);
  assert.equal(Auth.canEditEmployeeProfile(3), true);
  for (const id of [1, 2, 3]) assert.equal(Auth.canApproveEmployee(id), false);
});

test('navigation and workbench module list do not inherit leader capabilities; personal training stays available', () => {
  const f = fixture();
  const pages = Array.from(f.App._workbenchModules(), item => item.page);
  for (const page of ['employees', 'attendance', 'profile', 'training']) assert.ok(pages.includes(page));
  for (const page of ['dashboard', 'ai', 'cost', 'performance', 'admin', 'org', 'recruitment']) assert.equal(f.Auth.canAccessPage(page), false);
  assert.equal(f.Auth.canAccessPage('training'), true);
  f.Auth._user.employeeId = null;
  assert.equal(f.Auth.canAccessPage('training'), false);
});

test('support personnel table is scoped and exposes editing without creation, deletion or export', () => {
  const f = fixture();
  f.Employees.render(f.elements.pageContent);
  const html = f.elements.pageContent.innerHTML;
  assert.match(html, /本栋员工/);
  assert.match(html, /本人/);
  assert.doesNotMatch(html, /外栋员工|添加人员<\/button>|批量导入<\/button>|生成模板<\/button>|导出人员|清空人员|>删除<\/a>/);
  f.Employees.showAddModal();
  f.Employees.delete(1);
  f.Employees.clearAll();
  f.Employees.showEditModal(2);
  assert.equal(f.calls.modals.length, 0);
  assert.equal(f.calls.mutations.length, 0);
  f.Employees.showEditModal(1);
  assert.match(f.calls.modals[0][1], /id="empBuilding" disabled aria-disabled="true"/);
  assert.equal(f.EmpProfile._employee(1, true).id, 1);
  assert.equal(f.EmpProfile._canAnalyze(1), false);
});

test('support save refuses a building move and permits a profile edit without widening management helpers', async () => {
  const f = fixture();
  fields(f, { empId: '1', empName: '维护后的姓名', empEmployeeNo: '001', empBuilding: 'B', empPhone: '', empEmail: '' });
  await f.Employees.save();
  assert.equal(f.calls.mutations.length, 0);
  assert.match(f.calls.toasts.at(-1)[0], /不能变更人员楼栋/);
  f.elements.empBuilding.value = 'A';
  await f.Employees.save();
  assert.equal(f.calls.mutations.length, 1);
  assert.equal(f.calls.mutations[0][0], 'employee');
  assert.equal(f.calls.mutations[0][2].building, 'A');
  assert.equal(f.Auth.canManageEmployee(1), false);
});

test('support sees scoped leave records and may edit only untouched leader-stage pending requests', async () => {
  const f = fixture();
  const html = f.Leave._renderTable(f.leaves, f.people);
  assert.match(html, /本栋待初审/);
  assert.match(html, /本人外栋申请/);
  assert.doesNotMatch(html, /外栋请假|>批准|>拒绝|>删除|>短信通知/);
  assert.match(html, /Leave\.showEditModal\(101\)/);
  assert.match(html, /Leave\.showEditModal\(107\)/);
  for (const id of [102, 103, 104, 105, 106]) {
    assert.doesNotMatch(html, new RegExp('Leave\\.showEditModal\\(' + id + '\\)'));
    f.Leave.showEditModal(id);
  }
  await f.Leave.approve(101);
  await f.Leave.reject(101);
  await f.Leave.delete(101);
  await f.Leave.showNotifications(103);
  assert.equal(f.calls.modals.length, 0);
  assert.equal(f.calls.approvals, 0);
  assert.equal(f.calls.requests.length, 0);
});

test('editing a pending leave sends only business fields and preserves applicant, approval state and history', async () => {
  const f = fixture();
  fields(f, { leaveEditId: '101', leaveEditType: 'personal', leaveEditStart: '2026-12-05T09:15', leaveEditEnd: '2026-12-05T17:00', leaveEditHours: '0', leaveEditReason: '更新原因', leaveEmployee: '2' });
  await f.Leave.saveEdit();
  assert.equal(f.calls.mutations.length, 1);
  const [kind, id, data] = f.calls.mutations[0];
  assert.equal(kind, 'leave'); assert.equal(id, 101);
  assert.deepEqual(Object.keys(data).sort(), ['days', 'endDate', 'hours', 'reason', 'startDate', 'type']);
  assert.equal(data.type, 'personal'); assert.equal(data.days, 1);
  assert.equal(f.leaves[0].employeeId, 1);
  assert.equal(f.leaves[0].status, 'pending');
  assert.equal(f.calls.approvals, 0);
  assert.equal(f.calls.requests.length, 0);
  assert.equal(f.calls.balances.length, 0);
  assert.equal(f.calls.flushes, 1);
});

test('legacy leave edits preserve whole-date precision and stale approval transitions block saving', async () => {
  const f = fixture();
  f.Leave.showEditModal(107);
  assert.match(f.calls.modals[0][1], /type="date" step="1"/);
  fields(f, { leaveEditId: '107', leaveEditType: 'leave', leaveEditStart: '2026-11-02', leaveEditEnd: '2026-11-02', leaveEditHours: '0', leaveEditReason: '历史修正' });
  await f.Leave.saveEdit();
  assert.equal(f.calls.mutations[0][2].startDate, '2026-11-02');
  assert.equal(f.calls.mutations[0][2].days, 1);
  fields(f, { leaveEditId: '101', leaveEditType: 'leave', leaveEditStart: '2026-12-04T09:00', leaveEditEnd: '2026-12-04T17:00', leaveEditHours: '0', leaveEditReason: '不应再编辑' });
  f.leaves[0].approvalStage = 'regional';
  await f.Leave.saveEdit();
  assert.equal(f.calls.mutations.length, 1);
});

test('support application selectors permit only the linked person and overtime visibility stays personal', async () => {
  const f = fixture();
  assert.equal(f.Leave._canApply(1), false);
  assert.equal(f.Leave._canApply(3), true);
  f.Leave.showApplyModal();
  const select = f.calls.modals[0][1].match(/id="leaveEmployee"[^>]*>([\s\S]*?)<\/select>/)[1];
  assert.match(select, /value="3"/);
  assert.doesNotMatch(select, /value="1"|value="2"/);
  assert.deepEqual(Array.from(f.Overtime._records(), row => row.id), [203]);
  assert.equal(f.Overtime._canView(1), false);
  assert.equal(f.Overtime._canApply(1), false);
  assert.equal(f.Overtime._canApply(3), true);
  assert.equal(f.Overtime._canEdit(f.overtime[1]), false);
  f.Overtime.showEditModal(201);
  assert.equal(f.calls.modals.length, 1);
});

test('unbound support has building leave maintenance without personal overtime or attendance actions', async () => {
  const f = fixture('building_support', null);
  assert.deepEqual(Array.from(f.Attendance._tabs(), item => item[0]), ['leave']);
  f.Attendance.render(f.elements.pageContent);
  assert.doesNotMatch(f.elements.pageContent.innerHTML + f.elements.attSubContent.innerHTML, /签到|签退|历史调休数据导入|>\+ 加班申请|>\+ 申请请假/);
  f.Attendance.showCheckinModal();
  await f.Attendance.allPresent();
  assert.equal(f.calls.mutations.length, 0);
  assert.equal(f.Overtime._records().length, 0);
});

test('administrator can grant only valid configured building support scopes', async () => {
  const f = fixture('admin', null);
  fields(f, { permUsername: 'support-new', permName: '综合岗', permPassword: 'test-password', permRole: 'building_support', permEmployee: '', permBuildings: '未配置楼栋', permRegions: '', permPhone: '' });
  f.elements.permSave = { disabled: false };
  const saves = [];
  f.Auth.saveUser = async body => saves.push(body);
  f.Permission.render = () => {};
  await f.Permission.saveAccount(false);
  assert.equal(saves.length, 0);
  f.elements.permBuildings.value = 'A，A';
  await f.Permission.saveAccount(false);
  assert.equal(saves.length, 1);
  assert.equal(saves[0].role, 'building_support');
  assert.deepEqual(Array.from(saves[0].buildings), ['A']);
  assert.deepEqual(Array.from(saves[0].regions), []);
});
