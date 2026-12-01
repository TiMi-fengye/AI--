/** 招聘与培训页面通过独立的同源接口读取和更新数据。 */
const HRDevelopment = (() => {
  const demandStatuses = { draft: '草稿', submitted: '待审批', approved: '已批准', returned: '已退回', closed: '已关闭' };
  const applicationStatuses = { screening: '筛选', interview: '面试', offer: '录用通知', awaiting_arrival: '待到岗', hired: '已入职', rejected: '已淘汰', withdrawn: '已退出', no_show: '未到岗' };
  const sessionStatuses = { draft: '草稿', published: '已发布', closed: '已结班' };
  const recordStatuses = { pending: '待登记', completed: '已完成', absent: '缺席', cancelled: '已取消', exempt: '已免修' };
  const actionLabels = {
    edit: '编辑', submit: '提交审批', approve: '批准', return: '退回', close: '关闭',
    screen_pass: '通过筛选', schedule_interview: '安排面试', interview_feedback: '登记面试反馈',
    interview_pass: '通过面试', send_offer: '登记发出录用通知', accept_offer: '登记接受录用',
    hire: '确认入职', reject: '淘汰', withdraw: '登记退出', no_show: '登记未到岗', create: '创建'
  };
  const reportColumns = {
    participants: '参训人数', completedParticipants: '完成人数', assigned: '分配人次', completed: '完成人次', absent: '缺席人次', pending: '待登记', exempt: '免修人次',
    cancelled: '取消人次', overdue: '逾期未登记', required: '必修人次', requiredCompleted: '必修完成人次',
    completionRate: '完成率', requiredCompletionRate: '必修达成率', confirmedHours: '已确认学时'
  };
  const pendingWrites = new Set();

  function element(tag, className, value) {
    const node = document.createElement(tag);
    if (className) node.className = className;
    if (value !== undefined && value !== null) node.textContent = String(value);
    return node;
  }

  function button(label, onClick, kind = 'outline') {
    const node = element('button', 'btn btn-' + kind + ' btn-sm', label);
    node.type = 'button';
    if (onClick) node.addEventListener('click', onClick);
    return node;
  }

  function message(role, value) {
    const node = element('p', '', value);
    node.setAttribute('role', role);
    return node;
  }

  function card(title) {
    const node = element('section', 'card');
    const header = element('div', 'card-header');
    const heading = element('h3', '', title);
    const body = element('div', 'card-body');
    header.append(heading);
    node.append(header, body);
    return { node, header, heading, body };
  }

  function table(columns, rows, empty = '暂无记录') {
    if (!rows.length) return element('p', '', empty);
    const wrapper = element('div', 'table-responsive');
    const node = element('table');
    const header = element('tr');
    for (const name of columns) {
      const cell = element('th', '', name);
      cell.scope = 'col';
      header.append(cell);
    }
    const head = element('thead');
    head.append(header);
    const body = element('tbody');
    for (const values of rows) {
      const row = element('tr');
      for (const value of values) {
        const cell = element('td');
        if (value instanceof Node) cell.append(value);
        else {
          cell.textContent = value === undefined || value === null || value === '' ? '—' : String(value);
          if (typeof value === 'string' && value.length > 80) cell.style.overflowWrap = 'anywhere';
        }
        row.append(cell);
      }
      body.append(row);
    }
    node.append(head, body);
    wrapper.append(node);
    return wrapper;
  }

  function field(label, type, initial = '', config = {}) {
    const node = element('label', 'form-group');
    node.style.display = 'block';
    const caption = element('span', '', label);
    caption.style.cssText = 'display:block;font-size:13px;font-weight:600;margin-bottom:6px';
    const input = element(type === 'textarea' || type === 'select' ? type : 'input', 'form-control');
    if (input.tagName === 'INPUT') input.type = type;
    if (config.required) input.required = true;
    if (config.min !== undefined) input.min = config.min;
    if (config.max !== undefined) input.max = config.max;
    if (config.maxLength) input.maxLength = config.maxLength;
    if (config.accept) input.accept = config.accept;
    if (config.multiple) input.multiple = true;
    if (type === 'select') {
      const selected = new Set((Array.isArray(initial) ? initial : [initial]).map(String));
      if (!config.multiple) input.append(element('option', '', config.placeholder || '请选择'));
      if (input.options.length) input.options[0].value = '';
      for (const [value, text] of config.options) {
        const option = element('option', '', text);
        option.value = value;
        option.selected = selected.has(String(value));
        input.append(option);
      }
    } else if (type === 'checkbox') {
      input.className = '';
      input.checked = !!initial;
      caption.style.cssText = 'margin-left:8px';
    } else if (type !== 'file') input.value = initial ?? '';
    node.append(...(type === 'checkbox' ? [input, caption] : [caption, input]));
    return { node, input };
  }

  function select(label, options, initial, config = {}) {
    return field(label, 'select', initial, { ...config, options });
  }

  function options(values, extra = []) {
    return [...new Set([...(values || []), ...extra].filter(Boolean))].map(value => [value, value]);
  }

  function selected(field) { return Array.from(field.input.selectedOptions, option => option.value); }

  function actions(...items) {
    const bar = element('div');
    bar.style.cssText = 'display:flex;gap:8px;align-items:center;flex-wrap:wrap';
    bar.append(...items.filter(Boolean));
    return bar;
  }

  function endpoint(...parts) { return parts.map(part => encodeURIComponent(part)).join('/'); }

  function query(path, params) {
    const pairs = Object.entries(params).filter(([, value]) => value !== undefined && value !== '');
    return pairs.length ? path + '?' + new URLSearchParams(pairs) : path;
  }

  async function request(page, path, method = 'GET', body) {
    let response;
    try {
      response = await fetch('/api/hr/' + page + (path.startsWith('?') || !path ? '' : '/') + path, {
        method, credentials: 'same-origin', cache: 'no-store',
        ...(body === undefined ? {} : { headers: { 'Content-Type': 'application/json' }, body: JSON.stringify(body) })
      });
    } catch (_) {
      throw new Error(method === 'GET' ? '网络连接失败，请重试' : '操作结果尚未确认，请刷新核对后再试');
    }
    const data = await response.json().catch(() => null);
    if (!response.ok || !data || data.ok === false) throw new Error(data?.message || '请求失败，请刷新后重试');
    return data;
  }

  function sessionIdentity(user) {
    return user ? JSON.stringify([user.username, user.role, user.employeeId, user.buildings || [], user.regions || []]) : '';
  }

  function mount(container, page, user, tabs) {
    const root = element('div');
    const nav = element('nav');
    nav.setAttribute('aria-label', page === 'training' ? '培训管理视图' : '招聘管理视图');
    nav.style.marginBottom = '16px';
    const status = message('status', '');
    const content = element('div');
    root.append(nav, status, content);
    container.replaceChildren(root);
    const userSequence = Auth._sessionSequence;
    const identity = sessionIdentity(user);
    const writeKey = JSON.stringify([page, userSequence, identity]);
    const currentSession = () => userSequence === Auth._sessionSequence && sessionIdentity(Auth.currentUser()) === identity;
    const mounted = () => root.isConnected && (typeof App === 'undefined' || !App.currentPage || App.currentPage === page);
    let revision = 0;
    const states = new Map();
    const controls = tabs.map(([key, title]) => [key, button(title, () => show(key))]);
    nav.append(actions(...controls.map(([, control]) => control)));

    async function show(key, notice = '') {
      if (!mounted() || !currentSession()) return;
      const current = ++revision;
      const [, , draw] = tabs.find(([id]) => id === key);
      if (!states.has(key)) states.set(key, {});
      for (const [id, control] of controls) {
        control.className = 'btn btn-sm btn-' + (id === key ? 'primary' : 'outline');
        if (id === key) control.setAttribute('aria-current', 'true');
        else control.removeAttribute('aria-current');
      }
      status.textContent = notice;
      const loading = card('正在加载');
      loading.body.append(message('status', '请稍候…'));
      content.replaceChildren(loading.node);
      const active = () => current === revision && mounted() && currentSession();
      const editor = element('div');
      const context = {
        user, state: states.get(key), active, currentSession, editor,
        load: (path = '') => request(page, path),
        refresh: () => show(key),
        async save(task) {
          if (!active()) return;
          if (pendingWrites.has(writeKey)) throw new Error('正在保存，请稍候');
          pendingWrites.add(writeKey);
          try {
            const result = await task((path, method, payload) => request(page, path, method, payload));
            if (active()) show(key, result?.notice || '已保存');
          } finally {
            pendingWrites.delete(writeKey);
          }
        }
      };
      try {
        const view = await draw(context);
        if (active()) content.replaceChildren(editor, view);
      } catch (error) {
        if (active()) {
          const view = card('读取失败');
          view.body.append(message('alert', error.message), button('重试', () => show(key)));
          content.replaceChildren(view.node);
        }
      }
    }

    return show(tabs[0][0]);
  }

  function editor(view, title) {
    const panel = card(title);
    panel.heading.tabIndex = -1;
    panel.header.append(button('关闭', () => view.editor.replaceChildren()));
    view.editor.replaceChildren(panel.node);
    panel.heading.focus();
    return panel;
  }

  function form(view, title, fields, submit, task, note) {
    const panel = editor(view, title);
    appendForm(view, panel.body, fields, submit, task, note);
  }

  function appendForm(view, parent, fields, label, task, note) {
    const node = element('form');
    const result = message('alert', '');
    const submit = button(label, null, 'primary');
    submit.type = 'submit';
    if (note) node.append(element('p', '', note));
    node.append(...fields.map(control => control.node), result, submit);
    node.addEventListener('submit', async event => {
      event.preventDefault();
      if (!view.active() || !node.isConnected || submit.disabled) return;
      submit.disabled = true;
      result.textContent = '';
      try { await view.save(task); }
      catch (error) { if (view.active() && node.isConnected) result.textContent = error.message; }
      finally { submit.disabled = false; }
    });
    parent.append(node);
  }

  async function showDetail(view, title, getContent) {
    if (!view.active()) return;
    const panel = editor(view, title);
    panel.body.append(message('status', '正在加载…'));
    try {
      const content = await getContent(panel);
      if (view.active() && panel.node.isConnected) panel.body.replaceChildren(content);
    } catch (error) {
      if (view.active() && panel.node.isConnected) panel.body.replaceChildren(message('alert', error.message));
    }
  }

  const shanghaiTime = new Intl.DateTimeFormat('zh-CN', {
    timeZone: 'Asia/Shanghai', year: 'numeric', month: '2-digit', day: '2-digit', hour: '2-digit', minute: '2-digit', hourCycle: 'h23'
  });

  function dateTime(value) {
    const time = new Date(value);
    return value && Number.isFinite(time.getTime()) ? shanghaiTime.format(time) : '';
  }

  function chinaDateTimeInput(value) {
    if (!value || !Number.isFinite(Date.parse(value))) return '';
    const parts = Object.fromEntries(shanghaiTime.formatToParts(new Date(value)).map(part => [part.type, part.value]));
    return parts.year + '-' + parts.month + '-' + parts.day + 'T' + parts.hour + ':' + parts.minute;
  }

  function pageControls(view, page, hasMore, total) {
    const change = amount => { view.state.page = page + amount; view.refresh(); };
    const back = button('上一页', () => change(-1));
    const next = button('下一页', () => change(1));
    back.disabled = page <= 1;
    next.disabled = !hasMore;
    const label = '第 ' + page + ' 页' + (total === undefined ? '' : '，共 ' + total + ' 条');
    return actions(back, element('span', '', label), next);
  }

  function recruitmentFilters(view, statuses) {
    const filters = element('form', 'filter-row');
    const keyword = field('搜索', 'search', view.state.q, { maxLength: 80 });
    const status = statuses && select('状态', Object.entries(statuses), view.state.status, { placeholder: '全部状态' });
    const submit = button('查询', null, 'primary');
    submit.type = 'submit';
    filters.append(keyword.node, ...(status ? [status.node] : []), submit);
    filters.addEventListener('submit', event => {
      event.preventDefault();
      view.state.q = keyword.input.value.trim();
      view.state.status = status?.input.value || '';
      view.state.page = 1;
      view.refresh();
    });
    return filters;
  }

  function listPath(view, key) {
    return query(key, { q: view.state.q, status: view.state.status, page: view.state.page || 1, limit: 20 });
  }

  function pager(view, payload) {
    return pageControls(view, payload.page, payload.page * payload.limit < payload.total, payload.total);
  }

  function demandForm(view, metadata, row = {}) {
    const company = select('人员性质', options(metadata.companies, [row.company]), row.company, { placeholder: '未指定' });
    const building = select('楼栋', options(metadata.buildings, [row.building]), row.building, { required: true });
    const region = select('区域', options(metadata.regions, [row.region]), row.region, { placeholder: '未指定' });
    const department = select('部门', options(metadata.departments, [row.department]), row.department, { required: true });
    const position = select('岗位', options(metadata.positions, [row.position]), row.position, { required: true });
    const quantity = field('招聘人数', 'number', row.quantity ?? 1, { required: true, min: 1, max: 500 });
    const arrival = field('预计到岗日期', 'date', row.expectedArrival);
    const reason = field('需求说明', 'textarea', row.reason, { required: true, maxLength: 1500 });
    form(view, row.id ? '编辑招聘需求' : '新建招聘需求', [company, building, region, department, position, quantity, arrival, reason], '保存', send => send(
      row.id ? endpoint('demands', row.id) : 'demands', row.id ? 'PATCH' : 'POST', {
        company: company.input.value, building: building.input.value, region: region.input.value, department: department.input.value,
        position: position.input.value, quantity: Number(quantity.input.value), expectedArrival: arrival.input.value, reason: reason.input.value.trim()
      }
    ));
  }

  function recruitmentAudit(view, key, row, statuses) {
    showDetail(view, '操作记录', async () => {
      const { items } = await view.load(endpoint(key, row.id, 'audit'));
      return table(['时间', '操作', '原状态', '新状态', '操作账号', '说明'], items.map(item => [
        dateTime(item.createdAt), actionLabels[item.action] || item.action, statuses[item.fromStatus],
        statuses[item.toStatus], item.actor, item.reason
      ]));
    });
  }

  async function demands(view) {
    const canCreate = ['admin', 'leader'].includes(view.user.role);
    const [data, metadata] = await Promise.all([view.load(listPath(view, 'demands')), canCreate ? view.load('metadata') : null]);
    const panel = card('招聘需求');
    if (canCreate) panel.header.append(button('新建需求', () => demandForm(view, metadata), 'primary'));
    panel.body.append(recruitmentFilters(view, demandStatuses), table(
      ['岗位', '部门', '楼栋', '区域', '人员性质', '人数', '已入职', '预计到岗', '需求说明', '状态', '操作'],
      data.items.map(row => [row.position, row.department, row.building, row.region, row.company, row.quantity, row.hiredCount, row.expectedArrival, row.reason, demandStatuses[row.status], actions(
        ...row.actions.map(action => button(actionLabels[action], () => {
          if (action === 'edit') return demandForm(view, metadata, row);
          const reason = field(action === 'return' ? '退回原因' : '说明', 'textarea', '', { required: action === 'return', maxLength: 1500 });
          form(view, actionLabels[action] + ' · ' + row.position, [reason], '确认', send => send(endpoint('demands', row.id, 'action'), 'POST', { action, reason: reason.input.value.trim() }));
        })),
        canCreate && button('操作记录', () => recruitmentAudit(view, 'demands', row, demandStatuses))
      )]), '暂无招聘需求'
    ), pager(view, data));
    return panel.node;
  }

  function candidateForm(view, row = {}) {
    const name = field('姓名', 'text', row.name, { required: true, maxLength: 80 });
    const phone = field('手机号码', 'tel', row.phone, { required: true, maxLength: 30 });
    const source = field('来源', 'text', row.source, { maxLength: 100 });
    const notes = field('备注', 'textarea', row.notes, { maxLength: 1500 });
    form(view, row.id ? '编辑候选人' : '新增候选人', [name, phone, source, notes], '保存', send => send(
      row.id ? endpoint('candidates', row.id) : 'candidates', row.id ? 'PATCH' : 'POST',
      { name: name.input.value.trim(), phone: phone.input.value.trim(), source: source.input.value.trim(), notes: notes.input.value.trim() }
    ));
  }

  const attachmentTypes = ['application/pdf', 'application/vnd.openxmlformats-officedocument.wordprocessingml.document', 'text/plain'];
  const attachmentLimit = 2 * 1024 * 1024;

  function fileData(file) {
    return new Promise((resolve, reject) => {
      const reader = new FileReader();
      reader.addEventListener('load', () => resolve(reader.result.split(',')[1]));
      reader.addEventListener('error', () => reject(new Error('读取附件失败')));
      reader.readAsDataURL(file);
    });
  }

  function downloadFile(file) {
    if (!attachmentTypes.includes(file.mime) || typeof file.data !== 'string' || file.data.length > Math.ceil(attachmentLimit / 3) * 4) {
      throw new Error('附件格式无效');
    }
    const bytes = Uint8Array.from(atob(file.data), char => char.charCodeAt(0));
    if (!bytes.length || bytes.length > attachmentLimit) throw new Error('附件大小无效');
    const url = URL.createObjectURL(new Blob([bytes], { type: 'application/octet-stream' }));
    const link = element('a');
    link.href = url;
    link.download = String(file.name || '招聘附件').replace(/[\\/\u0000-\u001f\u007f]/g, '_');
    document.body.append(link);
    link.click();
    link.remove();
    setTimeout(() => URL.revokeObjectURL(url), 1000);
  }

  function attachments(view, row) {
    const path = endpoint('candidates', row.id, 'attachments');
    showDetail(view, '招聘附件 · ' + row.name, async () => {
      const { items } = await view.load(path);
      const content = element('div');
      const error = message('alert', '');
      content.append(error, table(['文件名', '大小', '上传时间', '操作'], items.map(item => {
        const get = button('下载', async () => {
          if (!view.active() || get.disabled) return;
          get.disabled = true;
          error.textContent = '';
          try {
            const file = await view.load(path + '/' + encodeURIComponent(item.id));
            if (view.active() && get.isConnected) downloadFile(file);
          } catch (err) {
            if (view.active() && get.isConnected) error.textContent = err.message;
          } finally { get.disabled = false; }
        });
        return [item.name, Math.ceil(item.size / 1024) + ' KB', dateTime(item.createdAt), get];
      }), '暂无附件'));
      if (items.length < 5) {
        const file = field('选择附件', 'file', '', { required: true, accept: '.pdf,.docx,.txt' });
        appendForm(view, content, [file], '上传', async send => {
          const selectedFile = file.input.files[0];
          if (!selectedFile || !/\.(?:pdf|docx|txt)$/i.test(selectedFile.name) || !selectedFile.size || selectedFile.size > attachmentLimit) {
            throw new Error('请选择 2 MiB 以内的 PDF、DOCX 或 TXT 文件');
          }
          const data = await fileData(selectedFile);
          if (!view.active() || !file.node.isConnected) return;
          await send(path, 'POST', { name: selectedFile.name, data });
          return { notice: '附件已上传' };
        }, '每位候选人最多 5 个附件，单个文件不超过 2 MiB。');
      }
      return content;
    });
  }

  async function candidates(view) {
    const data = await view.load(listPath(view, 'candidates'));
    const panel = card('候选人');
    panel.header.append(button('新增候选人', () => candidateForm(view), 'primary'));
    panel.body.append(recruitmentFilters(view), table(['姓名', '联系电话', '来源', '备注', '操作'], data.items.map(row => [
      row.name, row.phone, row.source, row.notes,
      actions(button('编辑', () => candidateForm(view, row)), button('附件', () => attachments(view, row)),
        button('新增应聘', () => applicationForm(view, row)), button('操作记录', () => recruitmentAudit(view, 'candidates', row, {})))
    ]), '暂无候选人'), pager(view, data));
    return panel.node;
  }

  function applicationForm(view, candidate) {
    const picker = { ...view, state: {}, refresh: show };
    function show() {
      return showDetail(view, '为 ' + candidate.name + ' 选择招聘需求', async () => {
        const data = await view.load(query('demands', { status: 'approved', q: picker.state.q, page: picker.state.page || 1, limit: 20 }));
        const content = element('div');
        content.append(recruitmentFilters(picker), table(['岗位', '部门', '楼栋', '剩余名额', '操作'], data.items.map(row => {
          const remaining = Math.max(0, row.quantity - row.hiredCount);
          const choose = button('选择', () => form(view, '登记 ' + candidate.name + ' 的应聘', [], '确认登记', send => send(
            'applications', 'POST', { candidateId: candidate.id, demandId: row.id }
          ), [row.position, row.department, row.building].join(' · ')));
          choose.disabled = remaining === 0;
          return [row.position, row.department, row.building, remaining, choose];
        }), '暂无符合条件的已批准需求'), pager(picker, data));
        return content;
      });
    }
    return show();
  }

  function employeeOptions(employees) {
    return employees.map(item => [item.id, [item.name, item.employeeNo, item.building, item.department].filter(Boolean).join(' · ')]);
  }

  function hireApplicant(view, row) {
    const path = endpoint('applications', row.id);
    showDetail(view, '确认入职 · ' + row.candidateName, async panel => {
      const data = await view.load(path);
      if (data.status !== 'awaiting_arrival') return element('p', '', '应聘状态已变化，请刷新列表核对。');
      const matches = data.matchingEmployees;
      if (data.matchingEmployeeCount > 1 || data.matchingEmployeeCount !== matches.length) {
        return element('p', '', '有手机号相同的人员档案，请核对后再办理入职。');
      }
      const content = element('div');
      const employee = matches.length && select('关联现有人员', matches.map(item => [item.id, [
        item.name, item.employeeNo, item.building, item.region, item.department, item.position, item.company, item.status
      ].filter(Boolean).join(' · ')]), '', { required: true, placeholder: '请选择已核对的人员' });
      appendForm(view, content, employee ? [employee] : [], '确认入职', async send => {
        if (Store._serverSyncReady) await Store.flushServerSync();
        if (!view.active() || !panel.node.isConnected) return;
        const response = await send(path + '/action', 'POST', {
          action: 'hire', ...(employee ? { linkEmployeeId: Number(employee.input.value) } : {})
        });
        const notice = '已确认入职，分配 ' + (response.onboardingAssigned || 0) + ' 项入职培训';
        if (view.currentSession() && Store._writeVersion === Store._syncedVersion) {
          try {
            if (await Store.restoreFromServer(Store._writeVersion)) return { notice };
          } catch (_) { /* 招聘结果以服务端已确认的响应为准。 */ }
        }
        return { notice: notice + '。请刷新人员档案核对。' };
      }, employee ? '请核对姓名、在职状态和岗位信息后选择现有档案。' : '确认后将建立人员档案，并分配符合条件的入职培训。');
      return content;
    });
  }

  function applicationAction(view, metadata, row, action) {
    if (action === 'hire') return hireApplicant(view, row);
    const knownInterviewers = (metadata?.interviewers || []).filter(item => item.building === row.building);
    const interviewer = select('面试负责人', employeeOptions(knownInterviewers), row.interviewerId, { required: true });
    const interviewAt = field('面试时间（北京时间）', 'datetime-local', chinaDateTimeInput(row.interviewAt), { required: true });
    const feedback = field('面试反馈', 'textarea', row.feedback, { required: true, maxLength: 3000 });
    const arrival = field('预计到岗日期', 'date', row.expectedArrivalDate);
    const reason = field('原因', 'textarea', '', { required: true, maxLength: 1500 });
    const fields = {
      schedule_interview: [interviewer, interviewAt], interview_feedback: [feedback],
      accept_offer: [arrival], reject: [reason], withdraw: [reason], no_show: [reason]
    };
    const payload = {
      schedule_interview: () => ({ interviewerId: Number(interviewer.input.value), interviewAt: new Date(interviewAt.input.value + ':00+08:00').toISOString() }),
      interview_feedback: () => ({ feedback: feedback.input.value.trim() }), accept_offer: () => ({ expectedArrivalDate: arrival.input.value }),
      reject: () => ({ reason: reason.input.value.trim() }), withdraw: () => ({ reason: reason.input.value.trim() }), no_show: () => ({ reason: reason.input.value.trim() })
    };
    form(view, actionLabels[action] + ' · ' + row.candidateName, fields[action] || [], '确认', send => send(
      endpoint('applications', row.id, 'action'), 'POST', { action, ...payload[action]?.() }
    ));
  }

  async function applications(view) {
    const admin = view.user.role === 'admin';
    const [data, metadata] = await Promise.all([view.load(listPath(view, 'applications')), admin ? view.load('metadata') : null]);
    const panel = card(admin ? '应聘进度' : '我的面试');
    const people = new Map((metadata?.interviewers || []).map(item => [item.id, item.name]));
    panel.body.append(recruitmentFilters(view, applicationStatuses), table([
      '姓名', ...(admin ? ['联系电话'] : []), '岗位', '楼栋', '状态', ...(admin ? ['面试负责人'] : []), '面试时间（北京时间）', '面试反馈', '预计到岗', '操作'
    ], data.items.map(row => [
      row.candidateName, ...(admin ? [row.candidatePhone] : []), row.position, row.building,
      row.status === 'offer' ? (row.offerSentAt ? '已发出录用通知' : '待发出录用通知') : applicationStatuses[row.status],
      ...(admin ? [people.get(row.interviewerId) || row.interviewerId] : []),
      dateTime(row.interviewAt), row.feedback, row.expectedArrivalDate,
      actions(...row.actions.map(action => button(actionLabels[action], () => applicationAction(view, metadata, row, action))),
        button('操作记录', () => recruitmentAudit(view, 'applications', row, applicationStatuses)))
    ]), '暂无应聘记录'), pager(view, data));
    return panel.node;
  }

  async function recruitmentReport(view) {
    const report = await view.load('reports');
    const panel = card('招聘汇总');
    panel.body.append(table(['招聘需求状态', '数量'], Object.entries(demandStatuses).map(([key, label]) => [label, report.demandCounts[key] || 0])),
      table(['应聘状态', '数量'], Object.entries(applicationStatuses).map(([key, label]) => [label, report.applicationCounts[key] || 0])),
      table(['区域', '楼栋', '岗位', '批准人数', '在招缺口', '实际到岗'], (report.groups || []).map(group => [
        group.region, group.building, group.position, group.approvedHeadcount, group.openVacancies, group.hired
      ])),
      element('p', '', report.averageDaysToHire == null ? '暂无可计算的入职周期' : '平均入职周期 ' + report.averageDaysToHire + ' 天'));
    return panel.node;
  }

  function recruitmentTabs(user) {
    const tabs = [['demands', '招聘需求', demands]];
    if (user.role === 'admin') tabs.push(['candidates', '候选人', candidates]);
    if (['admin', 'leader'].includes(user.role)) tabs.push(['applications', user.role === 'admin' ? '应聘进度' : '我的面试', applications]);
    if (user.role === 'admin') tabs.push(['reports', '招聘汇总', recruitmentReport]);
    return tabs;
  }

  function courseForm(view, row = {}) {
    const name = field('课程名称', 'text', row.name, { required: true, maxLength: 200 });
    const description = field('课程说明', 'textarea', row.description, { maxLength: 2000 });
    const minutes = field('培训时长（分钟）', 'number', row.minutes, { required: true, min: 1, max: 1440 });
    const required = field('必修课程', 'checkbox', row.required);
    form(view, row.id ? '编辑课程' : '新建课程', [name, description, minutes, required], '保存', send => send(
      row.id ? endpoint('courses', row.id) : 'courses', row.id ? 'PATCH' : 'POST', {
        name: name.input.value.trim(), description: description.input.value.trim(),
        minutes: Number(minutes.input.value), required: required.input.checked
      }
    ));
  }

  async function courses(view) {
    const data = await view.load();
    const panel = card('培训课程');
    if (data.capabilities.manage) panel.header.append(button('新建课程', () => courseForm(view), 'primary'));
    panel.body.append(table(['课程', '说明', '分钟', '必修', ...(data.capabilities.manage ? ['操作'] : [])], data.courses.map(row => [
      row.name, row.description, row.minutes, row.required ? '是' : '否',
      ...(data.capabilities.manage ? [button('编辑', () => courseForm(view, row))] : [])
    ]), '暂无课程'));
    return panel.node;
  }

  function organizationOptions(key, extra) { return options(Store.getPersonnelOptions(key), extra); }

  function sessionForm(view, courses, row = {}) {
    const course = select('课程', courses.map(item => [item.id, item.name]), row.courseId, { required: true });
    const name = field('班次名称', 'text', row.name, { required: true, maxLength: 200 });
    const start = field('开始日期', 'date', row.startDate, { required: true });
    const due = field('截止日期', 'date', row.dueDate, { required: true });
    const location = field('培训地点', 'text', row.location, { maxLength: 255 });
    const instructor = field('讲师', 'text', row.instructor, { maxLength: 255 });
    const onboarding = field('允许自动分配给新入职人员', 'checkbox', row.onboarding);
    const buildings = select('自动分配楼栋', organizationOptions('buildings', row.buildings), row.buildings, { multiple: true });
    const positions = select('自动分配岗位', organizationOptions('positions', row.positions), row.positions, { multiple: true });
    const toggleFilters = () => { buildings.input.disabled = positions.input.disabled = !onboarding.input.checked; };
    toggleFilters();
    onboarding.input.addEventListener('change', toggleFilters);
    form(view, row.id ? '编辑班次' : '新建班次', [course, name, start, due, location, instructor, onboarding, buildings, positions], '保存', send => send(
      row.id ? endpoint('sessions', row.id) : 'sessions', row.id ? 'PATCH' : 'POST', {
        courseId: course.input.value, name: name.input.value.trim(), startDate: start.input.value, dueDate: due.input.value,
        location: location.input.value.trim(), instructor: instructor.input.value.trim(),
        onboarding: onboarding.input.checked, buildings: buildings.input.disabled ? [] : selected(buildings), positions: positions.input.disabled ? [] : selected(positions)
      }
    ), '自动分配的楼栋和岗位可多选。两类条件均设置时，新入职人员须同时符合两类条件。');
  }

  function assignForm(view, row, action) {
    const title = action === 'publish' ? '发布班次' : '补充分配';
    showDetail(view, title + ' · ' + row.name, async () => {
      const eligible = await view.load('assignment-options');
      const employees = select('指定培训人员', employeeOptions(eligible.employees), [], { multiple: true });
      const buildings = select('按楼栋分配', options(eligible.buildings), [], { multiple: true });
      const departments = select('按部门分配', options(eligible.departments), [], { multiple: true });
      const allowEmpty = action === 'publish' && row.onboarding;
      const content = element('div');
      appendForm(view, content, [employees, buildings, departments], title, async send => {
        const payload = { employeeIds: selected(employees).map(Number), buildings: selected(buildings), departments: selected(departments) };
        if (!allowEmpty && !payload.employeeIds.length && !payload.buildings.length && !payload.departments.length) throw new Error('请选择培训人员或组织范围');
        const response = await send(endpoint('sessions', row.id, action), 'POST', payload);
        return { notice: (action === 'publish' ? '班次已发布' : '补充分配已保存') + '，新增 ' + response.assigned + ' 人' };
      }, '可多选人员、楼栋和部门，系统会去重。' + (allowEmpty ? '入职培训班次可以先发布，等待自动分配。' : ''));
      return content;
    });
  }

  async function sessions(view) {
    const data = await view.load();
    const panel = card('培训班次');
    if (data.capabilities.manage && data.courses.length) panel.header.append(button('新建班次', () => sessionForm(view, data.courses), 'primary'));
    if (!data.courses.length) panel.body.append(element('p', '', '请先在培训课程中添加课程。'));
    panel.body.append(table(['班次', '课程', '开始日期', '截止日期', '地点', '讲师', '状态', '入职培训', '待登记人数', '操作'], data.sessions.map(row => {
      const close = button('结班', () => form(view, '结班 · ' + row.name, [], '确认结班', send => send(endpoint('sessions', row.id, 'close'), 'POST', {})));
      close.disabled = row.pendingCount > 0;
      return [
        row.name, row.courseName, row.startDate, row.dueDate, row.location, row.instructor, sessionStatuses[row.status], row.onboarding ? '是' : '否', row.pendingCount,
        actions(data.capabilities.manage && row.status === 'draft' && button('编辑', () => sessionForm(view, data.courses, row)),
          data.capabilities.manage && row.status === 'draft' && button('发布', () => assignForm(view, row, 'publish')),
          row.canAssign && button('补充分配', () => assignForm(view, row, 'assign')),
          data.capabilities.manage && row.status === 'published' && close)
      ];
    }), '暂无班次'));
    return panel.node;
  }

  function resultForm(view, session, row, manage) {
    const closed = session.status === 'closed';
    let allowed = manage ? Object.entries(recordStatuses) : Object.entries(recordStatuses).filter(([value]) => ['pending', 'completed', 'absent'].includes(value));
    if (closed) allowed = allowed.filter(([value]) => value !== 'pending');
    const status = select('结果', allowed, row.status, { required: true });
    const minutes = field('确认时长（分钟）', 'number', row.status === 'completed' ? row.minutes : session.minutes, { min: 1, max: 1440 });
    const reason = field(closed ? '纠正原因' : '说明', 'textarea', closed ? '' : row.reason, { maxLength: 1000 });
    const setRequired = () => {
      reason.input.required = closed || ['cancelled', 'exempt'].includes(status.input.value);
      minutes.input.required = status.input.value === 'completed';
      minutes.input.disabled = !minutes.input.required;
    };
    status.input.addEventListener('change', setRequired);
    setRequired();
    form(view, (closed ? '纠正结果' : '登记结果') + ' · ' + row.employeeName, [status, minutes, reason], '保存', send => send(
      endpoint('records', row.id), 'PATCH', { status: status.input.value, minutes: minutes.input.disabled ? 0 : Number(minutes.input.value), reason: reason.input.value.trim() }
    ));
  }

  function resultAudit(view, row) {
    showDetail(view, '培训结果操作记录 · ' + row.employeeName, async () => {
      const { audit } = await view.load(endpoint('records', row.id, 'audit'));
      return table(['时间', '操作账号', '原状态', '新状态', '原分钟', '确认分钟', '原因'], audit.map(entry => [
        dateTime(entry.changedAt), entry.actor, recordStatuses[entry.previousStatus], recordStatuses[entry.status], entry.previousMinutes, entry.minutes, entry.reason
      ]));
    });
  }

  function sessionFilter(view, sessions, keyName) {
    const node = element('div', 'filter-row');
    const session = select('按班次查看', sessions.map(item => [item.id, item.name]), view.state[keyName], { placeholder: '全部班次' });
    session.input.addEventListener('change', () => {
      view.state[keyName] = session.input.value;
      view.state.page = 1;
      view.refresh();
    });
    node.append(session.node);
    return node;
  }

  async function trainingRecords(view, personal) {
    const data = await view.load(query('', { sessionId: view.state.sessionId, page: view.state.page || 1, personal: personal ? '1' : undefined }));
    const panel = card(personal ? '我的培训' : '培训结果');
    const byId = new Map(data.sessions.map(item => [String(item.id), item]));
    const records = personal ? data.records.filter(item => String(item.employeeId) === String(view.user.employeeId)) : data.records;
    panel.body.append(sessionFilter(view, data.sessions.filter(item => item.status !== 'draft'), 'sessionId'), table([
      ...(personal ? [] : ['人员', '楼栋', '部门']), '班次', '课程', '开始日期', '截止日期', ...(personal ? ['地点', '讲师'] : []), '必修', '结果', '已确认分钟', '说明', ...(personal ? [] : ['操作'])
    ], records.map(row => {
      const session = byId.get(String(row.sessionId)) || {};
      const course = session.courseDescription ? element('details') : session.courseName;
      if (session.courseDescription) course.append(element('summary', '', session.courseName), element('p', '', session.courseDescription));
      return [
        ...(personal ? [] : [row.employeeName, row.building, row.department]), session.name, course, session.startDate, session.dueDate,
        ...(personal ? [session.location, session.instructor] : []), session.required ? '是' : '否',
        recordStatuses[row.status], row.minutes, row.reason, ...(personal ? [] : [actions(
          row.canRecord && button(session.status === 'closed' ? '纠正' : '登记', () => resultForm(view, session, row, data.capabilities.manage)),
          data.capabilities.manage && button('操作记录', () => resultAudit(view, row))
        )])
      ];
    }), personal ? '暂无分配给您的培训' : '暂无培训结果'), pageControls(view, data.recordPage.page, data.recordPage.hasMore));
    return panel.node;
  }

  function reportRow(row) {
    return Object.keys(reportColumns).map(key => {
      const value = row[key];
      return value == null ? '' : key.endsWith('Rate') ? (value * 100).toFixed(1) + '%' : value;
    });
  }

  async function trainingReport(view) {
    const data = await view.load(query('reports', { from: view.state.from, to: view.state.to, building: view.state.building, department: view.state.department }));
    const panel = card('培训汇总');
    const filters = element('form', 'filter-row');
    const error = message('alert', '');
    const from = field('班次开始日期从', 'date', view.state.from);
    const to = field('班次开始日期至', 'date', view.state.to);
    const building = select('楼栋', organizationOptions('buildings', [view.state.building, ...data.groups.map(row => row.building)]), view.state.building, { placeholder: '全部楼栋' });
    const department = select('部门', organizationOptions('departments', [view.state.department, ...data.groups.map(row => row.department)]), view.state.department, { placeholder: '全部部门' });
    const submit = button('查询', null, 'primary');
    submit.type = 'submit';
    filters.append(from.node, to.node, building.node, department.node, submit, error);
    filters.addEventListener('submit', event => {
      event.preventDefault();
      if (from.input.value && to.input.value && from.input.value > to.input.value) {
        error.textContent = '结束日期不可早于开始日期';
        return;
      }
      Object.assign(view.state, { from: from.input.value, to: to.input.value, building: building.input.value, department: department.input.value });
      view.refresh();
    });
    panel.body.append(filters, table(['楼栋', '部门', ...Object.values(reportColumns)], [
      ['合计', '', ...reportRow(data.summary)], ...data.groups.map(row => [row.building, row.department, ...reportRow(row)])
    ]));
    return panel.node;
  }

  function trainingTabs(user) {
    const tabs = [['personal', '我的培训', view => trainingRecords(view, true)]];
    if (['admin', 'leader'].includes(user.role)) {
      tabs.unshift(['records', '培训结果', view => trainingRecords(view, false)]);
      tabs.push(['reports', '培训汇总', trainingReport]);
    }
    if (user.role === 'admin') tabs.unshift(['sessions', '培训班次', sessions], ['courses', '培训课程', courses]);
    return tabs;
  }

  return {
    render(container, page) {
      const user = Auth.currentUser();
      if (!user || !['recruitment', 'training'].includes(page)) return;
      return mount(container, page, user, page === 'recruitment' ? recruitmentTabs(user) : trainingTabs(user));
    }
  };
})();
