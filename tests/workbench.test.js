'use strict';

const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const path = require('node:path');
const vm = require('node:vm');

const sources = ['auth', 'leave', 'overtime', 'workbench'].map(name => fs.readFileSync(path.join(__dirname, '../js', name + '.js'), 'utf8'));

class Element {
  constructor(tag, document) {
    this.tag = tag;
    this.document = document;
    this.children = [];
    this.dataset = {};
  }
  get firstElementChild() { return this.children[0]; }
  get textContent() { return (this.text || '') + this.children.map(node => node.textContent).join(''); }
  set textContent(text) { this.text = String(text); this.children = []; }
  setAttribute() {}
  append(...items) { this.children.push(...items); }
  replaceChildren(...items) { this.children = items; }
  contains(target) { return this === target || this.children.some(node => node.contains(target)); }
  focus() { this.document.activeElement = this; }
  addEventListener(event, listener) { if (event === 'click') this.click = listener; }
}

function find(node, predicate) {
  if (predicate(node)) return node;
  for (const child of node.children) {
    const match = find(child, predicate);
    if (match) return match;
  }
}

const people = [
  { id: 1, building: '甲楼', region: '东部' },
  { id: 2, building: '乙楼', region: '西部' },
  { id: 3, building: '丙楼', region: '东部' }
];
const rows = [
  { employeeId: 1, status: 'pending' },
  { employeeId: 1, status: 'pending', approvalStage: 'regional' },
  { employeeId: 2, status: 'pending', approvalStage: 'regional' },
  { employeeId: 2, status: 'approved' },
  { employeeId: 3, status: 'pending', approvalStage: 'leader' },
  { employeeId: 3, status: 'pending', approvalStage: 'unknown' },
  { employeeId: 4, status: 'pending' }
];

function fixture(role, employeeId) {
  const document = { createElement: tag => new Element(tag, document), activeElement: null };
  const container = document.createElement('main');
  const navigation = [];
  const account = { name: '<img src=x onerror=alert(1)>', role, employeeId, buildings: ['甲楼'], regions: ['东部'] };
  let employeeReads = 0;
  const context = vm.createContext({ document, account, Store: {
    getEmployees() { employeeReads++; return people; },
    getEmployeeBuilding: id => people.find(employee => employee.id === id)?.building,
    getEmployeeRegion: id => people.find(employee => employee.id === id)?.region,
    getLeaveRequests: () => rows,
    getOvertime: () => rows
  } });
  for (const source of sources) vm.runInContext(source, context);
  const { Auth, Workbench } = vm.runInContext('Auth._user = account; ({Auth, Workbench});', context);
  return { document, container, navigation, readCount: () => employeeReads,
    render: (modules, canAccess = page => Auth.canAccessPage(page)) => Workbench.render(container, {
      account, roleLabel: Auth.roleLabel(role), modules, canAccess, navigate: page => navigation.push(page)
    }),
    refreshModules: modules => Workbench.refreshModules(container, modules),
    card: page => find(container, node => node.tag === 'button' && node.dataset.page === page)
  };
}

test('workbench opens the supplied modules and scoped shortcuts without interpreting account text as markup', () => {
  const f = fixture('admin', 1);
  const modules = [
    { page: 'profile', label: '我的资料', icon: '👤' },
    { page: 'dashboard', label: '数据看板', icon: '📊' },
    { page: 'employees', label: '人力资源', icon: '👤' },
    { page: 'recruitment', label: '招聘管理', icon: '📋' },
    { page: 'training', label: '培训管理', icon: '📚' },
    { page: 'attendance', label: '考勤管理', icon: '⏰' },
    { page: 'performance', label: '绩效管理', icon: '📈' },
    { page: 'cost', label: '费用结算', icon: '💰' },
    { page: 'org', label: '组织架构', icon: '🏢' },
    { page: 'ai', label: 'AI 查询与报表', icon: '🤖' },
    { page: 'admin', label: '系统设置', icon: '⚙️' }
  ];
  f.render(modules);
  assert.equal(f.container.firstElementChild.id, 'hrWorkbench');
  assert.match(f.container.textContent, /<img src=x onerror=alert\(1\)>管理员/);
  assert.equal(find(f.container, node => node.tag === 'img'), undefined);
  const pages = [...modules.map(item => item.page), 'leave', 'overtime', 'hours'];
  for (const page of pages) f.card(page).click();
  assert.deepEqual(f.navigation, pages);
});

test('manager counts match existing approvals for each stage and authorized employee', () => {
  const cases = [['admin', 4], ['leader', 1], ['region_manager', 1]];
  for (const [role, count] of cases) {
    const f = fixture(role, 1);
    f.render([]);
    const hint = new RegExp('待我审批 ' + count + ' 条');
    assert.match(f.card('leave').textContent, hint);
    assert.match(f.card('overtime').textContent, hint);
    const number = find(f.card('leave'), node => node.tag === 'strong');
    assert.equal(number.textContent, String(count));
    assert.match(number.className, /workbench-task-count-open/);
    assert.equal(f.readCount(), 2, 'clones the scoped staff list once per approval module');
    assert.equal(f.card('leave').textContent.includes('请假审批'), role === 'region_manager');
  }
});

test('ordinary staff only see their own pending counts and linked personal shortcuts', () => {
  const f = fixture('user', 2);
  f.render([]);
  assert.match(f.card('leave').textContent, /我的待审 1 条/);
  assert.match(f.card('overtime').textContent, /我的待审 1 条/);
  assert.equal(f.readCount(), 0);
  assert.match(f.card('hours').textContent, /查询时长与调休余额/);
  assert.equal(find(f.card('hours'), node => node.tag === 'strong'), undefined);
  const unlinked = fixture('user', null);
  unlinked.render([], page => page === 'leave');
  assert.doesNotMatch(unlinked.container.textContent, /我的待审/);
  assert.equal(unlinked.card('hours'), undefined);
  assert.equal(unlinked.card('overtime'), undefined);
});

test('late feature availability refreshes only the mounted module cards and preserves their focus', () => {
  const f = fixture('leader', 1);
  const dashboard = { page: 'dashboard', label: '数据看板', icon: '📊' };
  const recruitment = { page: 'recruitment', label: '招聘管理', icon: '📋' };
  f.render([dashboard]);
  const originalShortcut = f.card('leave');
  f.card('dashboard').focus();
  assert.equal(f.refreshModules([dashboard, recruitment]), true);
  assert.equal(f.card('leave'), originalShortcut);
  assert.equal(f.document.activeElement, f.card('dashboard'));
  f.card('recruitment').click();
  assert.deepEqual(f.navigation, ['recruitment']);
  const accountView = f.document.createElement('div');
  f.container.replaceChildren(accountView);
  assert.equal(f.refreshModules([recruitment]), false);
  assert.equal(f.container.firstElementChild, accountView);
});

test('the task area precedes grouped navigation and only includes authorized tasks and modules', () => {
  const f = fixture('user', 2);
  const profile = { page: 'profile', label: '我的资料', icon: '👤' };
  const attendance = { page: 'attendance', label: '考勤管理', icon: '⏰' };
  const report = { page: 'dashboard', label: '数据看板', icon: '📊' };
  f.render([attendance, profile]);
  const [identity, tasks, nav] = f.container.firstElementChild.children;
  assert.equal(identity.tag, 'p');
  assert.equal(tasks.firstElementChild.textContent, '待办与常用操作');
  assert.deepEqual(tasks.children[1].children.map(task => task.dataset.page), ['leave', 'overtime', 'hours']);
  assert.equal(nav.firstElementChild.textContent, '功能导航');
  const groups = nav.children[1];
  assert.deepEqual(groups.children.map(group => group.firstElementChild.textContent), ['人员与组织', '考勤、绩效与费用']);
  assert.deepEqual(groups.children.map(group => group.children[1].children.map(row => row.dataset.page)), [['profile'], ['attendance']]);
  assert.equal(f.card('dashboard'), undefined);

  f.refreshModules([profile, report, attendance]);
  assert.deepEqual(groups.children.map(group => group.firstElementChild.textContent), ['人员与组织', '考勤、绩效与费用', '报表与系统']);
  assert.deepEqual(groups.children.map(group => group.children[1].children.map(row => row.dataset.page)), [['profile'], ['attendance'], ['dashboard']]);
});

test('workbench summary adds only authorized tasks, without looking up extra employee data', () => {
  for (const [role, count] of [['admin', 8], ['leader', 2], ['region_manager', 2], ['user', 4], ['building_support', 4]]) {
    const f = fixture(role, 1);
    f.render([]);
    const summary = find(f.container, node => node.className === 'workbench-summary');
    const manager = ['admin', 'leader', 'region_manager'].includes(role);
    assert.equal(summary.textContent, manager ? '你有 ' + count + ' 条申请需要审批' : '你有 ' + count + ' 条申请正在等待审批');
    assert.equal(f.readCount(), manager ? 2 : 0);
  }
  const personal = fixture('user', 2);
  personal.render([], page => page === 'leave');
  assert.equal(find(personal.container, node => node.className === 'workbench-summary').textContent, '你有 1 条申请正在等待审批');
  const empty = fixture('user', 9);
  empty.render([]);
  assert.equal(find(empty.container, node => node.className === 'workbench-summary').textContent, '目前没有待审申请');
  const unlinked = fixture('user', null);
  unlinked.render([]);
  assert.equal(find(unlinked.container, node => node.className === 'workbench-summary'), undefined);
});

test('workbench adapts to changing module availability without remounting tasks or keeping empty groups', () => {
  const f = fixture('admin', 1);
  const modules = ['profile','employees','training','attendance','cost','ai','dashboard'].map(page => ({ page, label: page }));
  f.render(modules);
  const [identity, tasks, nav] = f.container.firstElementChild.children;
  const groups = nav.children[1];
  assert.equal(groups.dataset.layout, 'split');
  assert.deepEqual(groups.children.map(g => g.dataset.group), ['people','operations','management']);
  f.refreshModules(modules.slice(0, 4));
  assert.equal(groups.dataset.layout, 'short');
  assert.equal(f.container.firstElementChild.children[0], identity);
  assert.equal(f.container.firstElementChild.children[1], tasks);
  assert.equal(f.card('dashboard'), undefined);
  f.refreshModules([]);
  assert.equal(nav.hidden, true);
  assert.equal(groups.children.length, 0);
  f.refreshModules(modules);
  assert.equal(nav.hidden, false);
  assert.equal(groups.dataset.layout, 'split');
});
