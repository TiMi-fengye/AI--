/** 工作台复用原有模块导航和审批权限。 */
const Workbench = (() => {
  const moduleHints = {
    profile: '查看和维护本人档案',
    dashboard: '查看人员、考勤与费用概览',
    employees: '查找和维护人员档案',
    recruitment: '查看招聘需求和进度',
    training: '查看培训与完成情况',
    attendance: '查看考勤相关事务',
    performance: '查看绩效记录',
    cost: '查看费用结算',
    org: '查看和维护组织结构',
    ai: '查询授权数据，生成周期报表',
    admin: '管理账号、权限与系统配置'
  };
  const views = new WeakMap();

  function element(tag, className, text) {
    const node = document.createElement(tag);
    if (className) node.className = className;
    if (text != null) node.textContent = text;
    return node;
  }

  function linkCard(item, navigate) {
    const node = element('button', 'workbench-link');
    node.type = 'button';
    node.dataset.page = item.page;
    const icon = element('span', 'workbench-link-icon', item.icon);
    const detail = element('span', 'workbench-link-detail');
    const arrow = element('span', 'workbench-link-arrow', '→');
    icon.setAttribute('aria-hidden', 'true');
    arrow.setAttribute('aria-hidden', 'true');
    detail.append(element('span', 'workbench-link-label', item.label));
    if (item.hint) detail.append(element('span', 'workbench-link-hint', item.hint));
    node.append(icon, detail, arrow);
    node.addEventListener('click', () => navigate(item.page));
    return node;
  }

  function cardSection(title, headingId) {
    const node = element('section', 'workbench-section');
    const heading = element('h3', 'workbench-section-title', title);
    heading.id = headingId;
    node.setAttribute('aria-labelledby', headingId);
    const grid = element('div', 'workbench-grid');
    node.append(heading, grid);
    return { node, grid };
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
    if (!manager && !employeeId) return '';
    const pending = records.filter(record => record?.status === 'pending');
    if (!manager) {
      const own = pending.filter(record => Number(record.employeeId) === employeeId).length;
      return '我的待审 ' + own + ' 条';
    }
    const count = approvalCount(pending, service);
    return count === null ? '' : '待我审批 ' + count + ' 条';
  }

  function personalActions(account, canAccess) {
    const manager = ['admin', 'leader', 'region_manager'].includes(account.role);
    const regional = account.role === 'region_manager';
    const id = Number(account.employeeId);
    const employeeId = Number.isSafeInteger(id) && id > 0 ? id : null;
    const items = [];
    if (canAccess('leave')) items.push({
      page: 'leave', icon: '📋', label: regional ? '请假审批' : '请假申请',
      hint: pendingHint(Store.getLeaveRequests(), typeof Leave === 'undefined' ? null : Leave, manager, employeeId)
    });
    if (canAccess('overtime')) items.push({
      page: 'overtime', icon: '⏰', label: regional ? '加班审批' : '加班申请',
      hint: pendingHint(Store.getOvertime(), typeof Overtime === 'undefined' ? null : Overtime, manager, employeeId)
    });
    if (employeeId && canAccess('hours')) items.push({ page: 'hours', icon: '⏱️', label: '我的小时数', hint: '查看已批准时长和调休余额' });
    return items;
  }

  function refreshModules(container, modules) {
    const root = container.firstElementChild;
    const view = root && views.get(root);
    if (!view) return false;
    const { grid, navigate } = view;
    const focusedPage = grid.contains(document.activeElement) ? document.activeElement.dataset.page : null;
    const cards = modules.map(item => linkCard({ ...item, hint: moduleHints[item.page] }, navigate));
    grid.replaceChildren(...cards);
    if (focusedPage) cards.find(card => card.dataset.page === focusedPage)?.focus({ preventScroll: true });
    return true;
  }

  function render(container, { account, roleLabel, modules, canAccess, navigate }) {
    const root = element('div', 'workbench');
    root.id = 'hrWorkbench';
    const welcome = element('header', 'workbench-welcome');
    const greeting = element('h2', 'workbench-greeting', account.name ? '你好，' + account.name : '你好');
    welcome.append(greeting, element('span', 'workbench-role', roleLabel));
    root.append(welcome);

    const shortcuts = personalActions(account, canAccess);
    if (shortcuts.length) {
      const section = cardSection('快捷办理', 'workbenchShortcutsHeading');
      section.grid.append(...shortcuts.map(item => linkCard(item, navigate)));
      root.append(section.node);
    }

    const section = cardSection('功能入口', 'workbenchModulesHeading');
    root.append(section.node);
    views.set(root, { grid: section.grid, navigate });
    container.replaceChildren(root);
    refreshModules(container, modules);
  }

  return { render, refreshModules };
})();
