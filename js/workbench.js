/** 工作台复用原有模块导航和审批权限。 */
const Workbench = (() => {
  const moduleGroups = [
    { id: 'people', title: '人员与组织', pages: ['profile', 'employees', 'recruitment', 'training', 'org'] },
    { id: 'operations', title: '考勤、绩效与费用', pages: ['attendance', 'performance', 'cost'] },
    { id: 'management', title: '报表与系统', pages: ['dashboard', 'ai', 'admin'] }
  ];
  const views = new WeakMap();

  function element(tag, className, text) {
    const node = document.createElement(tag);
    if (className) node.className = className;
    if (text != null) node.textContent = text;
    return node;
  }

  function navigationButton(item, navigate, className) {
    const node = element('button', className);
    node.type = 'button';
    node.dataset.page = item.page;
    node.addEventListener('click', () => navigate(item.page));
    return node;
  }

  function decorative(text, className) {
    const node = element('span', className, text);
    node.setAttribute('aria-hidden', 'true');
    return node;
  }

  function linkRow(item, navigate) {
    const node = navigationButton(item, navigate, 'workbench-link');
    node.append(decorative(item.icon, 'workbench-link-icon'), element('span', 'workbench-link-label', item.label), decorative('›', 'workbench-arrow'));
    return node;
  }

  function taskPanel(item, navigate) {
    const node = navigationButton(item, navigate, 'workbench-task');
    const name = element('span', 'workbench-task-name');
    name.append(decorative(item.icon, 'workbench-task-icon'), element('span', 'workbench-task-label', item.label));
    node.append(name);
    if (item.metric) {
      const { label, count } = item.metric;
      const status = element('span', 'workbench-task-status');
      const countClass = count > 0 ? 'workbench-task-count workbench-task-count-open' : 'workbench-task-count';
      status.append(element('span', '', label + ' '), element('strong', countClass, count), element('span', '', ' 条'));
      node.append(status);
    } else if (item.page === 'hours') {
      node.append(element('span', 'workbench-task-status workbench-task-query', '查询时长与调休余额'));
    }
    node.append(decorative('›', 'workbench-arrow'));
    return node;
  }

  function approvalCount(pending, service) {
    if (typeof service?._canApprove !== 'function') return null;
    if (!pending.length) return 0;

    // 当前模块每次 _canView 都会复制员工档案。仅在本次统计中复用同一份可见编号。
    const scoped = Object.create(service);
    if (typeof service._employees === 'function' && typeof service._canView === 'function') {
      const visibleIds = new Set(service._employees().map(employee => Number(employee.id)));
      scoped._canView = id => visibleIds.has(Number(id));
    }
    return pending.filter(record => scoped._canApprove(record)).length;
  }

  function pendingMetric(records, service, manager, employeeId) {
    if (!manager && !employeeId) return null;
    const pending = records.filter(record => record?.status === 'pending');
    const count = manager ? approvalCount(pending, service) : pending.filter(record => Number(record.employeeId) === employeeId).length;
    return count === null ? null : { label: manager ? '待我审批' : '我的待审', count };
  }

  function personalActions(account, canAccess) {
    const manager = ['admin', 'leader', 'region_manager'].includes(account.role);
    const regional = account.role === 'region_manager';
    const id = Number(account.employeeId);
    const employeeId = Number.isSafeInteger(id) && id > 0 ? id : null;
    const items = [];
    if (canAccess('leave')) items.push({
      page: 'leave', icon: '📋', label: regional ? '请假审批' : '请假申请',
      metric: pendingMetric(Store.getLeaveRequests(), typeof Leave === 'undefined' ? null : Leave, manager, employeeId)
    });
    if (canAccess('overtime')) items.push({
      page: 'overtime', icon: '⏰', label: regional ? '加班审批' : '加班申请',
      metric: pendingMetric(Store.getOvertime(), typeof Overtime === 'undefined' ? null : Overtime, manager, employeeId)
    });
    if (employeeId && canAccess('hours')) items.push({ page: 'hours', icon: '⏱️', label: '我的小时数' });
    return items;
  }

  function refreshModules(container, modules) {
    const root = container.firstElementChild;
    const view = root && views.get(root);
    if (!view) return false;
    const { nav, groups, navigate } = view;
    const focusedPage = nav.contains(document.activeElement) ? document.activeElement.dataset.page : null;
    const links = new Map();
    const grouped = moduleGroups.map(() => []);
    for (const item of modules) {
      const index = moduleGroups.findIndex(group => group.pages.includes(item.page));
      grouped[index === -1 ? moduleGroups.length - 1 : index].push(item);
    }
    const sections = [];
    for (const [index, group] of moduleGroups.entries()) {
      if (!grouped[index].length) continue;
      const section = element('section', 'workbench-group');
      const heading = element('h4', 'workbench-group-title', group.title);
      heading.id = 'workbenchGroup-' + group.id;
      section.setAttribute('aria-labelledby', heading.id);
      const rows = element('div', 'workbench-links');
      for (const item of grouped[index]) {
        const row = linkRow(item, navigate);
        links.set(item.page, row);
        rows.append(row);
      }
      section.append(heading, rows);
      sections.push(section);
    }
    groups.replaceChildren(...sections);
    nav.hidden = sections.length === 0;
    if (focusedPage) links.get(focusedPage)?.focus({ preventScroll: true });
    return true;
  }

  function render(container, { account, roleLabel, modules, canAccess, navigate }) {
    const root = element('div', 'workbench');
    root.id = 'hrWorkbench';
    if (account.name || roleLabel) {
      const identity = element('p', 'workbench-identity');
      if (account.name) identity.append(element('span', 'workbench-name', account.name));
      if (roleLabel) identity.append(element('span', 'workbench-role', roleLabel));
      root.append(identity);
    }

    const shortcuts = personalActions(account, canAccess);
    if (shortcuts.length) {
      const tasks = element('section', 'workbench-tasks');
      const heading = element('h3', 'workbench-heading', '待办与常用操作');
      heading.id = 'workbenchTasksHeading';
      tasks.setAttribute('aria-labelledby', heading.id);
      const panels = element('div', 'workbench-task-panels');
      panels.append(...shortcuts.map(item => taskPanel(item, navigate)));
      tasks.append(heading, panels);
      root.append(tasks);
    }
    const nav = element('nav', 'workbench-modules');
    const navHeading = element('h3', 'workbench-heading', '功能导航');
    navHeading.id = 'workbenchNavHeading';
    nav.setAttribute('aria-labelledby', navHeading.id);
    const groups = element('div', 'workbench-module-groups');
    nav.append(navHeading, groups);
    root.append(nav);
    views.set(root, { nav, groups, navigate });
    container.replaceChildren(root);
    refreshModules(container, modules);
  }

  return { render, refreshModules };
})();
