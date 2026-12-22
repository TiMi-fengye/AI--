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

  // Keep the illustration self-contained. Only fixed drawing commands go into the SVG.
  function campus() {
    const art = decorative('', 'workbench-campus');
    art.innerHTML = `<svg viewBox="0 0 640 180" fill="none" xmlns="http://www.w3.org/2000/svg" focusable="false">
      <defs>
        <linearGradient id="wbSky" x2="0" y2="1"><stop stop-color="#58d4ff" stop-opacity=".5"/><stop offset="1" stop-color="#245ab9" stop-opacity="0"/></linearGradient>
        <linearGradient id="wbFront" x2=".3" y2="1"><stop stop-color="#3778d4"/><stop offset="1" stop-color="#132f72"/></linearGradient>
        <linearGradient id="wbSide" x2=".8" y2=".6"><stop stop-color="#2965c1"/><stop offset="1" stop-color="#12316b"/></linearGradient>
        <linearGradient id="wbRoof" x1="0" y1="0" x2="1" y2=".5"><stop stop-color="#78e1ff"/><stop offset="1" stop-color="#478dee"/></linearGradient>
        <linearGradient id="wbWire"><stop stop-color="#3da1ff" stop-opacity="0"/><stop offset=".5" stop-color="#57d7fe"/><stop offset="1" stop-color="#86f7ff"/></linearGradient>
        <pattern id="wbStreet" width="68" height="26" patternUnits="userSpaceOnUse"><path d="M0 0 68 26M68 0 0 26" stroke="#70c7ff" stroke-width=".6"/></pattern>
        <pattern id="wbWindows" width="16" height="12" patternUnits="userSpaceOnUse">
          <rect width="13" height="8" fill="#113576"/><path d="M1 2h10" stroke="#50c4ff" stroke-width="1.4"/>
          <path d="M2 6h6" stroke="#206ec4" stroke-width="2"/>
        </pattern>
        <g id="wbBlock" stroke-linejoin="round">
          <path d="M0 0 82 31 144 7V80L82 105 0 73Z" fill="url(#wbFront)" stroke="#397fe3"/>
          <path d="M82 31 144 7V80L82 105Z" fill="url(#wbSide)" stroke="#56a6ed"/>
          <g transform="matrix(1 .38 0 1 0 0)">
            <rect x="4" y="12" width="74" height="56" fill="url(#wbWindows)"/>
            <path d="M0 5H82M0 70H82" stroke="#64ddff" stroke-width="2"/>
            <path d="M30 11v57m18-57v57" stroke="#429bf3" stroke-width="3"/>
          </g>
          <g transform="matrix(1 -.39 0 1 82 31)">
            <rect x="4" y="12" width="54" height="56" fill="url(#wbWindows)"/>
            <path d="M0 5H62M0 70H62" stroke="#88edff" stroke-width="2"/>
          </g>
          <path d="M0 0 62-24 144 7 82 31Z" fill="url(#wbRoof)" stroke="#90ecff" stroke-width="2"/>
          <path d="M10 0 62-20 134 7 82 27Z" fill="#356ec7" stroke="#adcfff"/>
          <path d="M24-1 60-15 118 7 82 21Z" fill="#2258a4"/>
          <path d="M24-5 60-19 118 3 82 17Z" fill="url(#wbRoof)" stroke="#8fddff"/>
          <path d="M39-5 60-13 103 3 82 11Z" fill="#367fce" stroke="#468de0"/>
          <path d="M50-1 71-9M61 3 82-5M72 7 93-1" stroke="#6ac6f7" stroke-width="2"/>
        </g>
      </defs>
      <path d="M35 132V99H80V78H95V95H137V68H151V55H161V68H177V94H196V78H214V37H240V73H277V48H306V69H368V38H390V95H499V54H547V72H572V31H594V51H615V86H640V149Z" fill="url(#wbSky)" opacity=".46"/>
      <path d="M0 90H640V180H0Z" fill="url(#wbStreet)" opacity=".27"/>
      <path d="M0 158H126L245 113H351M132 180 300 116M6 86H95L191 122H310M70 66H165L266 104H370M180 180 314 129 450 180M354 118 492 170 640 114M434 114 610 180M501 89 640 36" stroke="url(#wbWire)" opacity=".82"/>
      <path d="M156 113 371 31 586 113 371 196Z" fill="#174192" stroke="#438eee" stroke-width="2"/>
      <path d="M156 107 371 25 586 107 371 190Z" fill="#194fa4" stroke="#87e2ff" stroke-width="1.5"/>
      <path d="M173 107 371 32 569 107 371 182Z" fill="url(#wbStreet)" stroke="#569ffd"/>
      <use href="#wbBlock" transform="translate(354 47) scale(1 .82)"/>
      <use href="#wbBlock" transform="translate(224 83) scale(.83 .65)"/>
      <use href="#wbBlock" transform="translate(423 92) scale(.78 .49)"/>
      <use href="#wbBlock" transform="translate(301 56) scale(1.04 1.12)"/>
      <path d="M144 119V62M532 99V44M273 59V25M594 144V92M389 18V3" stroke="#6ac2ff" stroke-dasharray="3 4"/>
      <g fill="#b0f6ff" stroke="#51dfff" stroke-opacity=".32" stroke-width="6">
        <circle cx="144" cy="62" r="2.5"/><circle cx="532" cy="44" r="3"/><circle cx="273" cy="25" r="2.5"/>
        <circle cx="594" cy="92" r="2"/><circle cx="126" cy="158" r="2"/><circle cx="492" cy="170" r="2"/>
      </g>
    </svg>`;
    return art;
  }

  function overview(account, roleLabel, shortcuts) {
    const identity = element('p', 'workbench-identity');
    const hour = new Date().getHours();
    const greeting = hour < 6 || hour >= 18 ? '晚上好' : hour < 12 ? '早上好' : hour < 14 ? '中午好' : '下午好';
    const name = account.name || roleLabel;
    identity.append(element('span', 'workbench-name', name ? greeting + '，' + name : greeting));
    if (account.name && roleLabel && account.name !== roleLabel) identity.append(element('span', 'workbench-role', roleLabel));
    const requests = shortcuts.filter(item => item.page !== 'hours');
    if (requests.length && requests.every(item => item.metric)) {
      const count = requests.reduce((sum, item) => sum + item.metric.count, 0);
      const manager = requests[0].metric.manager;
      const summary = element('span', 'workbench-summary');
      if (count) {
        summary.append(element('span', '', '你有 '), element('strong', '', count),
          element('span', '', manager ? ' 条申请需要审批' : ' 条申请正在等待审批'));
      } else {
        summary.append(element('span', '', manager ? '目前没有需要你审批的申请' : '目前没有待审申请'));
      }
      identity.append(summary);
    }
    identity.append(campus());
    return identity;
  }

  function linkRow(item, navigate) {
    const node = navigationButton(item, navigate, 'workbench-link');
    node.append(decorative('', 'workbench-link-icon'), element('span', 'workbench-link-label', item.label), decorative('›', 'workbench-arrow'));
    return node;
  }

  function taskPanel(item, navigate) {
    const node = navigationButton(item, navigate, 'workbench-task');
    node.append(decorative('', 'workbench-task-icon'), element('span', 'workbench-task-label', item.label));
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
    return count === null ? null : { manager, label: manager ? '待我审批' : '我的待审', count };
  }

  function personalActions(account, canAccess) {
    const manager = ['admin', 'leader', 'region_manager'].includes(account.role);
    const regional = account.role === 'region_manager';
    const id = Number(account.employeeId);
    const employeeId = Number.isSafeInteger(id) && id > 0 ? id : null;
    const items = [];
    if (canAccess('leave')) items.push({
      page: 'leave', label: regional ? '请假审批' : '请假申请',
      metric: pendingMetric(Store.getLeaveRequests(), typeof Leave === 'undefined' ? null : Leave, manager, employeeId)
    });
    if (canAccess('overtime')) items.push({
      page: 'overtime', label: regional ? '加班审批' : '加班申请',
      metric: pendingMetric(Store.getOvertime(), typeof Overtime === 'undefined' ? null : Overtime, manager, employeeId)
    });
    if (employeeId && canAccess('hours')) items.push({ page: 'hours', label: '我的小时数' });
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
      section.dataset.group = group.id;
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
    groups.dataset.layout = modules.length <= 5 ? 'short' : sections.length === 3 ? 'split' : 'compact';
    nav.hidden = sections.length === 0;
    if (focusedPage) links.get(focusedPage)?.focus({ preventScroll: true });
    return true;
  }

  function render(container, { account, roleLabel, modules, canAccess, navigate }) {
    const root = element('div', 'workbench');
    root.id = 'hrWorkbench';
    const shortcuts = personalActions(account, canAccess);
    root.append(overview(account, roleLabel, shortcuts));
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
