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

  function linkRow(item, navigate) {
    const node = element('button', 'workbench-link');
    node.type = 'button';
    node.dataset.page = item.page;
    const icon = element('span', 'workbench-link-icon', item.icon);
    const detail = element('span', 'workbench-link-detail');
    const arrow = element('span', 'workbench-link-arrow', '›');
    icon.setAttribute('aria-hidden', 'true');
    arrow.setAttribute('aria-hidden', 'true');
    detail.append(element('span', 'workbench-link-label', item.label));
    if (item.hint) {
      const className = item.attention ? 'workbench-link-hint workbench-link-attention' : 'workbench-link-hint';
      detail.append(element('span', className, item.hint));
    }
    node.append(icon, detail, arrow);
    node.addEventListener('click', () => navigate(item.page));
    return node;
  }

  function linkSection(title, headingId, className) {
    const node = element('section', className);
    const heading = element('h3', 'workbench-section-title', title);
    heading.id = headingId;
    node.setAttribute('aria-labelledby', headingId);
    const list = element('div', 'workbench-links');
    node.append(heading, list);
    return { node, list };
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

  function pendingHint(records, service, manager, employeeId) {
    if (!manager && !employeeId) return {};
    const pending = records.filter(record => record?.status === 'pending');
    const count = manager ? approvalCount(pending, service) : pending.filter(record => Number(record.employeeId) === employeeId).length;
    if (count === null) return {};
    return { hint: (manager ? '待我审批 ' : '我的待审 ') + count + ' 条', attention: count > 0 };
  }

  function personalActions(account, canAccess) {
    const manager = ['admin', 'leader', 'region_manager'].includes(account.role);
    const regional = account.role === 'region_manager';
    const id = Number(account.employeeId);
    const employeeId = Number.isSafeInteger(id) && id > 0 ? id : null;
    const items = [];
    if (canAccess('leave')) items.push({
      page: 'leave', icon: '📋', label: regional ? '请假审批' : '请假申请',
      ...pendingHint(Store.getLeaveRequests(), typeof Leave === 'undefined' ? null : Leave, manager, employeeId)
    });
    if (canAccess('overtime')) items.push({
      page: 'overtime', icon: '⏰', label: regional ? '加班审批' : '加班申请',
      ...pendingHint(Store.getOvertime(), typeof Overtime === 'undefined' ? null : Overtime, manager, employeeId)
    });
    if (employeeId && canAccess('hours')) items.push({ page: 'hours', icon: '⏱️', label: '我的小时数', hint: '查看已批准时长和调休余额' });
    return items;
  }

  function refreshModules(container, modules) {
    const root = container.firstElementChild;
    const view = root && views.get(root);
    if (!view) return false;
    const { nav, navigate } = view;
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
      const section = linkSection(group.title, 'workbenchGroup-' + group.id, 'workbench-group');
      for (const item of grouped[index]) {
        const row = linkRow(item, navigate);
        links.set(item.page, row);
        section.list.append(row);
      }
      sections.push(section.node);
    }
    nav.replaceChildren(...sections);
    nav.hidden = sections.length === 0;
    if (focusedPage) links.get(focusedPage)?.focus({ preventScroll: true });
    return true;
  }

  function render(container, { account, roleLabel, modules, canAccess, navigate }) {
    const root = element('div', 'workbench');
    root.id = 'hrWorkbench';
    const welcome = element('header', 'workbench-welcome');
    const greeting = element('h2', 'workbench-greeting', account.name ? '你好，' + account.name : '你好');
    welcome.append(greeting, element('p', 'workbench-role', roleLabel));

    const shortcuts = personalActions(account, canAccess);
    const body = element('div', shortcuts.length ? 'workbench-body workbench-with-shortcuts' : 'workbench-body');
    if (shortcuts.length) {
      const section = linkSection('快捷办理', 'workbenchShortcutsHeading', 'workbench-shortcuts');
      section.list.append(...shortcuts.map(item => linkRow(item, navigate)));
      body.append(section.node);
    }
    const nav = element('nav', 'workbench-modules');
    nav.setAttribute('aria-label', '功能入口');
    body.append(nav);
    root.append(welcome, body);
    views.set(root, { nav, navigate });
    container.replaceChildren(root);
    refreshModules(container, modules);
  }

  return { render, refreshModules };
})();
