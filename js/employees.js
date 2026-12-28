/**
 * 人力资源管理模块
 * 楼栋楼长只可维护本人负责楼栋人员；管理人员用特殊颜色标识
 */
const Employees = {
  // 实际选项由服务端组织配置和当前可见人员档案提供，公开代码不携带生产名单。
  get _buildingLeaders() { return typeof Store.getBuildingLeaders === 'function' ? Store.getBuildingLeaders() : []; },
  get _regionOptions() { return this._organizationOptions('regions', 'region'); },
  get _roomOptions() { return this._organizationOptions('rooms', 'room'); },
  get _buildingOptions() { return this._organizationOptions('buildings', 'building'); },
  get _companyOptions() { return this._organizationOptions('companies', 'company'); },
  get _personAttributes() { return this._organizationOptions('personAttributes', 'personAttribute'); },
  get _workAttributes() { return this._organizationOptions('workAttributes', 'workAttribute'); },
  get _workPositions() { return this._organizationOptions('positions', 'position'); },
  get _departments() { return this._organizationOptions('departments', 'department'); },
  get _statusOptions() { return this._organizationOptions('statuses', 'status'); },

  _organizationOptions(key, field) {
    if (typeof Store.getPersonnelOptions === 'function') return Store.getPersonnelOptions(key);
    if (key === 'buildings' && Auth.isLeader()) return Auth.leaderBuildings();
    var user = Auth.currentUser ? Auth.currentUser() : null;
    var employees = user ? Store.getEmployees() : [];
    var values = employees.map(function(employee) { return employee[field]; });
    if (key === 'departments' && user && typeof Store.getDepartments === 'function') values = values.concat(Store.getDepartments());
    return Array.from(new Set(values.filter(function(value) { return typeof value === 'string' && value.trim(); }).map(function(value) { return value.trim(); })));
  },

  /** 判断是否为管理岗 */
  _isManager(position) {
    if (!position) return false;
    return position.includes('主管') || position.includes('值班长') || position.includes('经理') || position.includes('总监') || position.includes('区域经理');
  },

  /** 获取管理岗的职位标记 */
  _getManagerTag(position) {
    if (!position) return null;
    if (position.includes('主管')) return { label: '主管', color: '#8b5cf6' };
    if (position.includes('值班长')) return { label: '值班长', color: '#f59e0b' };
    if (position.includes('经理')) return { label: '经理', color: '#ec4899' };
    if (position.includes('总监')) return { label: '总监', color: '#ef4444' };
    return null;
  },

  /** 当前登录用户名（用于楼长识别） */
  _currentUserName() {
    var u = typeof Auth !== "undefined" && Auth.currentUser ? Auth.currentUser() : null;
    return u ? (u.name || "") : "";
  },

  /** 当前用户负责的楼栋 */
  _leaderBuildings() {
    return Auth.leaderBuildings();
  },

  _isFloorLeader() { return Auth.isLeader(); },
  _isBuildingSupport() { return typeof Auth.isBuildingSupport === 'function' && Auth.isBuildingSupport(); },
  _canEditProfile(id) { return typeof Auth.canEditEmployeeProfile === 'function' ? Auth.canEditEmployeeProfile(id) : Auth.canManageEmployee(id); },

  /** 当前用户可见的人员（楼长只看本楼栋） */
  _visibleEmployees() {
    var all = Store.getEmployees();
    return all.filter(function (e) { return Auth.canAccessEmployee(e.id); });
  },

  _escape(v) {
    return String(v === undefined || v === null ? "" : v)
      .replace(/&/g, "&amp;").replace(/</g, "&lt;").replace(/>/g, "&gt;")
      .replace(/"/g, "&quot;").replace(/'/g, "&#39;");
  },

  _options(list, selected) {
    var self = this;
    return list.map(function (item) {
      return '<option value="' + self._escape(item) + '"' + (item === selected ? ' selected' : '') + '>' + self._escape(item) + '</option>';
    }).join('');
  },

  /** 头像底色（按姓名散列，与新版一致） */
  _avatarColor(name) {
    var palette = ["#6366f1","#3b82f6","#10b981","#f59e0b","#ef4444","#14b8a6","#ec4899","#8b5cf6","#06b6d4","#d97706"];
    if (!name) return palette[0];
    var hash = 0;
    for (var i = 0; i < name.length; i++) { hash = ((hash << 5) - hash + name.charCodeAt(i)) | 0; }
    return palette[Math.abs(hash) % palette.length];
  },

  render(container) {
    if (!Auth.isAdmin() && !Auth.isLeader() && !this._isBuildingSupport()) { App.navigate('profile'); return; }
    container.classList.add('employees-page');
    var self = this;
    var employees = this._visibleEmployees();
    var isLeader = this._isFloorLeader();
    var leaderBuildings = this._isBuildingSupport() ? Auth.supportBuildings() : this._leaderBuildings();
    var canCreate = Auth.isAdmin() || Auth.isLeader();
    var showReminder = new Date().getDate() <= 10;
    var monthLogs = Store.getMonthUpdateLogs ? Store.getMonthUpdateLogs() : [];
    var lateCount = Store.getLateUpdateCount ? Store.getLateUpdateCount() : 0;

    var positions = this._workPositions;
    var buildings = this._buildingOptions;
    var companies = this._companyOptions;

    var rows = employees.slice().sort(function (a, b) {
      var aMgr = self._isManager(a.position) ? 0 : 1;
      var bMgr = self._isManager(b.position) ? 0 : 1;
      return aMgr - bMgr || a.id - b.id;
    }).map(function (e, idx) { return self._renderRow(e, idx); }).join('');

    container.innerHTML = [
      // 操作按钮
      '<div style="display:flex;gap:10px;flex-wrap:wrap;align-items:center;margin-bottom:14px;">',
        canCreate ? '<button class="btn btn-primary" onclick="Employees.showAddModal()">+ 添加人员</button>' : '',
        canCreate ? '<button class="btn btn-outline" onclick="Employees.showImportModal()">📥 批量导入</button>' : '',
        canCreate ? '<button class="btn btn-outline" onclick="Employees.downloadTemplate()">📄 生成模板</button>' : '',
        canCreate ? '<button class="btn btn-outline" onclick="PersonnelExport.showModal()">导出人员</button>' : '',
        Auth.isAdmin() ? '<button class="btn btn-outline" onclick="Employees.clearAll()" style="color:#ef4444;border-color:#fecaca;">🗑️ 清空人员</button>' : '',
        this._isBuildingSupport() ? '<span style="font-size:13px;color:var(--text-light);">综合岗可维护授权楼栋资料，人员楼栋由管理员或楼长处理。</span>' : '',
      '</div>',

      // 更新提醒
      showReminder ? '<div style="display:flex;gap:10px;align-items:flex-start;background:#fffbeb;border:1px solid #fde68a;border-radius:12px;padding:12px 16px;margin-bottom:12px;">' +
        '<span style="font-size:18px;">⚠️</span><div>' +
        '<div style="font-size:13px;font-weight:600;color:#92400e;">每栋楼长人员信息更新提醒</div>' +
        '<div style="font-size:12px;color:#b45309;margin-top:2px;">请各楼栋楼长在每月 10 日前完成本月入职、离职及人员信息更新。</div>' +
        '</div></div>' : '',
      monthLogs.length > 0 ? '<div style="display:flex;gap:10px;align-items:flex-start;background:' + (lateCount > 0 ? '#fffbeb' : '#ecfdf5') + ';border:1px solid ' + (lateCount > 0 ? '#fde68a' : '#a7f3d0') + ';border-radius:12px;padding:12px 16px;margin-bottom:12px;">' +
        '<span style="font-size:18px;">' + (lateCount > 0 ? '⚠️' : '✅') + '</span><div>' +
        '<div style="font-size:13px;font-weight:600;color:' + (lateCount > 0 ? '#92400e' : '#065f46') + ';">本月人员更新：' + monthLogs.length + ' 次</div>' +
        '<div style="font-size:12px;color:' + (lateCount > 0 ? '#b45309' : '#047857') + ';margin-top:2px;">其中逾期更新 ' + lateCount + ' 次（每月 10 号后更新计为逾期）</div>' +
        '</div></div>' : '',

      // 摘要
      '<div class="emp-stats" style="display:grid;grid-template-columns:repeat(4,minmax(0,1fr));gap:12px;margin-bottom:16px;">',
        '<div style="display:flex;flex-direction:column;gap:8px;padding:14px 16px;border:1px solid var(--border);border-radius:12px;background:#fff;box-shadow:0 1px 3px rgba(0,0,0,0.06);"><span style="color:#64748b;font-size:12px;">总人数</span><strong style="font-size:24px;line-height:1;">' + employees.length + '</strong></div>',
        '<div style="display:flex;flex-direction:column;gap:8px;padding:14px 16px;border:1px solid var(--border);border-radius:12px;background:#fff;box-shadow:0 1px 3px rgba(0,0,0,0.06);"><span style="color:#64748b;font-size:12px;">在职</span><strong style="font-size:24px;line-height:1;color:#059669;">' + employees.filter(function (e) { return e.status === '在职'; }).length + '</strong></div>',
        '<div style="display:flex;flex-direction:column;gap:8px;padding:14px 16px;border:1px solid var(--border);border-radius:12px;background:#fff;box-shadow:0 1px 3px rgba(0,0,0,0.06);"><span style="color:#64748b;font-size:12px;">管理岗</span><strong style="font-size:24px;line-height:1;color:#8b5cf6;">' + employees.filter(function (e) { return self._isManager(e.position); }).length + '</strong></div>',
        '<div style="display:flex;flex-direction:column;gap:8px;padding:14px 16px;border:1px solid var(--border);border-radius:12px;background:#fff;box-shadow:0 1px 3px rgba(0,0,0,0.06);"><span style="color:#64748b;font-size:12px;">离职</span><strong style="font-size:24px;line-height:1;color:#dc2626;">' + employees.filter(function (e) { return e.status === '离职'; }).length + '</strong></div>',
      '</div>',

      // 筛选工具条
      '<div class="emp-filters" style="display:flex;align-items:center;justify-content:space-between;gap:12px;flex-wrap:wrap;padding:12px 16px;border:1px solid #bfdbfe;border-radius:12px;background:#eff6ff;color:#1e3a8a;font-size:13px;font-weight:600;margin-bottom:16px;">',
        '<div style="display:flex;align-items:center;gap:8px;flex-wrap:wrap;">',
          '<input type="text" class="form-control" id="empSearch" placeholder="搜索姓名、工号或岗位" style="width:190px;" oninput="Employees.filter()">',
          '<select class="form-control" id="empFilterPosition" style="width:140px;" onchange="Employees.filter()"><option value="">全部职位</option>' + this._options(positions, '') + '</select>',
          '<select class="form-control" id="empFilterGender" style="width:110px;" onchange="Employees.filter()"><option value="">全部性别</option><option value="男">男</option><option value="女">女</option></select>',
          '<select class="form-control" id="empFilterStatus" style="width:120px;" onchange="Employees.filter()"><option value="">全部状态</option>' + this._options(this._statusOptions, '') + '</select>',
          '<select class="form-control" id="empFilterBuilding" style="width:120px;" onchange="Employees.filter()"><option value="">全部楼栋</option>' + this._options(buildings, '') + '</select>',
          '<select class="form-control" id="empFilterCompany" style="width:140px;" onchange="Employees.filter()"><option value="">全部人员性质</option>' + this._options(companies, '') + '</select>',
          '<label style="display:flex;align-items:center;gap:4px;white-space:nowrap;font-weight:600;"><input type="checkbox" id="empFilterManager" onchange="Employees.filter()"> 只看管理岗</label>',
        '</div>',
        '<span style="line-height:1.6;">大区：' + this._escape(this._regionOptions.join('、') || '未配置') + ' · 机房：' + this._escape(this._roomOptions.join('、') || '未配置') + (leaderBuildings.length ? ' · 负责楼栋：' + this._escape(leaderBuildings.join('、')) : '') + '</span>',
      '</div>',

      // 人员表
      '<div class="card emp-table-card" style="overflow:hidden;">',
        '<div class="card-body" style="padding:0;">',
          '<div class="table-responsive"><table>',
            '<thead><tr>',
              '<th style="min-width:100px;">工号</th>',
              '<th style="min-width:130px;">姓名</th>',
              '<th style="min-width:120px;">工作岗位</th>',
              '<th style="width:90px;">人员性质</th>',
              '<th style="width:56px;">性别</th>',
              '<th style="min-width:110px;">手机</th>',
              '<th style="min-width:120px;">部门</th>',
              '<th style="min-width:100px;">楼栋</th>',
              '<th style="min-width:180px;">邮箱</th>',
              '<th style="min-width:110px;">入职日期</th>',
              '<th style="width:80px;">状态</th>',
              '<th style="width:110px;">操作</th>',
            '</tr></thead>',
            '<tbody id="empTableBody">' + (rows || '<tr><td colspan="12"><div class="empty-state"><div class="empty-icon">👤</div><p>暂无人员</p></div></td></tr>') + '</tbody>',
          '</table></div>',
        '</div>',
      '</div>'
    ].join('');
  },

  /** 渲染单行 */
  _renderRow(e, index) {
    var self = this;
    var mgrTag = this._getManagerTag(e.position);
    var rowStyle = mgrTag ? ' style="background:' + mgrTag.color + '14;border-left:3px solid ' + mgrTag.color + ';"' : '';
    var nameColor = mgrTag ? ' style="color:' + mgrTag.color + ';font-weight:700;"' : '';
    var tagChip = mgrTag
      ? '<span style="font-size:10px;padding:1px 8px;border-radius:10px;background:' + mgrTag.color + '22;color:' + mgrTag.color + ';font-weight:600;">' + mgrTag.label + '</span>'
      : '';
    var statusCell = !e.status ? '<span style="font-size:12px;color:var(--text-light);">未填写</span>' : e.status === '离职'
      ? '<span class="tag tag-danger" style="font-size:11px;">离职</span>'
      : '<span class="tag' + (e.status === '在职' ? ' tag-success' : '') + '" style="font-size:11px;">' + self._escape(e.status) + '</span>';

    return '<tr class="emp-row"' + rowStyle +
      ' data-name="' + self._escape(e.name) + '" data-employee-no="' + self._escape(e.employeeNo) + '" data-pos="' + self._escape(e.position) +
      '" data-id="' + e.id + '" data-gender="' + self._escape(e.gender) + '" data-status="' + self._escape(e.status) +
      '" data-building="' + self._escape(e.building) + '" data-company="' + self._escape(e.company) + '">' +
      '<td style="font-size:12px;color:var(--text-light);overflow-wrap:anywhere;">' + (self._escape(e.employeeNo) || '未填写') + '</td>' +
      '<td>' +
        '<div style="display:flex;align-items:center;gap:10px;min-width:0;">' +
          '<span style="display:grid;flex:0 0 30px;width:30px;height:30px;place-items:center;border-radius:8px;color:#fff;font-size:13px;font-weight:700;background:' + self._avatarColor(e.name) + ';">' + self._escape((e.name || '?').charAt(0)) + '</span>' +
          '<div style="display:flex;align-items:center;gap:6px;min-width:0;">' +
            '<strong' + nameColor + ' style="overflow:hidden;max-width:90px;text-overflow:ellipsis;white-space:nowrap;">' + self._escape(e.name) + '</strong>' + tagChip +
          '</div>' +
        '</div>' +
      '</td>' +
      '<td style="font-size:13px;">' + (self._escape(e.position) || '-') + '</td>' +
      '<td style="font-size:12px;">' + (self._escape(e.company) || '-') + '</td>' +
      '<td>' + (self._escape(e.gender) || '-') + '</td>' +
      '<td style="font-size:13px;">' + (self._escape(e.phone) || '-') + '</td>' +
      '<td style="font-size:13px;">' + (self._escape(e.department) || '-') + '</td>' +
      '<td style="font-size:13px;">' + (self._escape(e.building) || '-') + '</td>' +
      '<td style="font-size:13px;overflow-wrap:anywhere;">' + (self._escape(e.email) || '-') + '</td>' +
      '<td style="font-size:13px;white-space:nowrap;">' + (self._escape(e.joinDate) || '-') + '</td>' +
      '<td>' + statusCell + '</td>' +
      '<td style="white-space:nowrap;">' +
        (self._canEditProfile(e.id) ? '<a href="javascript:;" style="color:#2563eb;font-size:13px;margin-right:10px;" onclick="Employees.showEditModal(' + Number(e.id) + ')">编辑</a>' : '') +
        ((Auth.isAdmin() || Auth.isLeader()) ? '<a href="javascript:;" style="color:#dc2626;font-size:13px;" onclick="Employees.delete(' + Number(e.id) + ')">删除</a>' : '') +
      '</td>' +
      '</tr>';
  },
  /** 搜索与筛选 */
  filter() {
    var el = function (id) { return document.getElementById(id); };
    var val = function (id) { return el(id) ? el(id).value : ''; };
    var keyword = (val('empSearch') || '').toLowerCase().trim();
    var position = val('empFilterPosition');
    var gender = val('empFilterGender');
    var status = val('empFilterStatus');
    var building = val('empFilterBuilding');
    var company = val('empFilterCompany');
    var managerOnly = !!(el('empFilterManager') && el('empFilterManager').checked);
    var self = this;

    document.querySelectorAll('.emp-row').forEach(function (row) {
      var name = (row.dataset.name || '').toLowerCase();
      var pos = (row.dataset.pos || '').toLowerCase();
      var employeeNo = (row.dataset.employeeNo || '').toLowerCase();
      var match = (!keyword || name.indexOf(keyword) >= 0 || employeeNo.indexOf(keyword) >= 0 || pos.indexOf(keyword) >= 0)
        && (!position || row.dataset.pos === position)
        && (!gender || row.dataset.gender === gender)
        && (!status || row.dataset.status === status)
        && (!building || row.dataset.building === building)
        && (!company || row.dataset.company === company)
        && (!managerOnly || self._isManager(row.dataset.pos));
      row.style.display = match ? '' : 'none';
    });

    // 单人表布局：无需再按部门卡片收敛显示
  },

  /** 表单 HTML（新增 / 编辑共用） */
  _formHtml(emp, options) {
    var s = this;
    var e = emp || {};
    var opts = options || {};
    var isEdit = !!emp;
    var support = !opts.registration && this._isBuildingSupport();
    var personal = opts.registration || (!Auth.isAdmin() && !Auth.isLeader() && !support) || (support && Auth.currentUser().employeeId != null && String(Auth.currentUser().employeeId) === String(e.id));
    var registeredPhone = !opts.registration && e.registrationSource === 'phone';
    var buildingOptions = Auth.isLeader() ? Auth.leaderBuildings() : s._buildingOptions;
    var positions = s._workPositions;
    // 添加人员和手机号注册共用新档案的岗位选项，编辑时保留历史岗位。
    if (!isEdit) {
      const excluded = new Set(['值班长', '值班员', '交付工程师', '交付主管', '运维主管', '交付值班员']);
      positions = positions.filter(position => !excluded.has(position.trim()));
    }
    var optional = function (list, selected) {
      var values = list.slice();
      if (selected && values.indexOf(selected) < 0) values.push(selected);
      return '<option value=""' + (!selected ? ' selected' : '') + '>暂不填写</option>' + s._options(values, selected);
    };
    return `
      <div class="form-row">
        <div class="form-group"><label for="empName">姓名 *</label>
          <input type="text" class="form-control" id="empName" value="${s._escape(e.name)}" placeholder="请输入姓名" required maxlength="80" autocomplete="name"></div>
        <div class="form-group"><label for="empGender">性别</label>
          <select class="form-control" id="empGender">${optional(['男', '女'], e.gender)}</select></div>
      </div>
      <div class="form-row">
        <div class="form-group"><label for="empPosition">工作岗位</label>
          <select class="form-control" id="empPosition">${optional(positions, e.position)}</select></div>
        <div class="form-group"><label for="empCompany">人员性质（选填）</label>
          <select class="form-control" id="empCompany">${optional(s._companyOptions, e.company)}</select></div>
      </div>
      <div class="form-row">
        <div class="form-group"><label for="empPersonAttribute">人员属性（选填）</label>
          <select class="form-control" id="empPersonAttribute">${optional(s._personAttributes, e.personAttribute)}</select></div>
        <div class="form-group"><label for="empWorkAttribute">工作属性（选填）</label>
          <select class="form-control" id="empWorkAttribute">${optional(s._workAttributes, e.workAttribute)}</select></div>
      </div>
      <div class="form-row">
        <div class="form-group"><label for="empDepartment">部门（选填）</label>
          <select class="form-control" id="empDepartment">${optional(s._departments, e.department)}</select></div>
        <div class="form-group"><label for="empStatus">状态（选填）</label>
          <select class="form-control" id="empStatus">${optional(s._statusOptions, e.status)}</select></div>
      </div>
      <div class="form-row">
        <div class="form-group"><label for="empRegion">区域</label>
          <select class="form-control" id="empRegion">${optional(s._regionOptions, e.region)}</select></div>
        <div class="form-group"><label for="empRoom">机房</label>
          <select class="form-control" id="empRoom">${optional(s._roomOptions, e.room)}</select></div>
      </div>
      <div class="form-row">
        <div class="form-group"><label for="empBuilding">楼栋（选填）</label>
          <select class="form-control" id="empBuilding"${support ? ' disabled aria-disabled="true"' : ''}>${optional(buildingOptions, e.building)}</select>${support ? '<small style="display:block;margin-top:6px;color:var(--text-light);">综合岗不能变更人员楼栋。</small>' : ''}</div>
        <div class="form-group"><label for="empPhone">手机号${opts.registration ? ' *（登录账号）' : ''}</label>
          <input type="tel" class="form-control" id="empPhone" value="${s._escape(e.phone)}" placeholder="请输入11位手机号" inputmode="tel" maxlength="11" autocomplete="tel" ${opts.registration ? 'required pattern="1[3-9][0-9]{9}"' : ''} ${!opts.registration && (personal || registeredPhone) ? 'readonly aria-readonly="true"' : ''}>
          ${registeredPhone ? '<small style="display:block;margin-top:6px;color:var(--text-light);font-size:12px;">登录号码请联系管理员在账号维护中处理。</small>' : ''}</div>
      </div>
      <div class="form-row">
        <div class="form-group"><label for="empEmployeeNo">工号（选填）</label>
          <input type="text" class="form-control" id="empEmployeeNo" value="${s._escape(e.employeeNo)}" placeholder="请输入工号" maxlength="80"></div>
        <div class="form-group"><label for="empEmail">邮箱</label>
          <input type="email" class="form-control" id="empEmail" value="${s._escape(e.email)}" placeholder="请输入邮箱"></div>
      </div>
      <div class="form-row">
        <div class="form-group"><label for="empJoinDate">入职日期</label>
          <input type="date" class="form-control" id="empJoinDate" value="${s._escape(e.joinDate || new Date().toISOString().slice(0, 10))}"></div>
        <div class="form-group"><label for="empLeaveDate">离职日期</label>
          <input type="date" class="form-control" id="empLeaveDate" value="${s._escape(e.leaveDate)}"></div>
      </div>

      <hr style="margin:14px 0;">
      <div class="form-group"><label for="empResume">简历附件</label>
        <div style="display:flex;gap:8px;align-items:center;flex-wrap:wrap;">
          <input type="file" id="empResume" style="display:none;" accept=".pdf,.doc,.docx,.txt" onchange="Employees.pickResume(event)">
          <button type="button" class="btn btn-outline btn-sm" onclick="document.getElementById('empResume').click()">选择文件</button>
          <button type="button" class="btn btn-outline btn-sm" id="empResumeDownload" style="display:none;" onclick="Employees.downloadPendingResume()">下载</button>
          <button type="button" class="btn btn-danger btn-sm" id="empResumeClear" style="display:none;" onclick="Employees.clearPendingResume()">删除</button>
          <span style="font-size:12px;color:#64748b;" id="empResumeName">${e.resumeName ? '已上传: ' + s._escape(e.resumeName) : '未上传简历'}</span>
        </div></div>
      <div class="form-group"><label for="empCredential">证件上传</label>
        <div style="display:flex;gap:8px;align-items:center;flex-wrap:wrap;">
          <input type="file" id="empCredential" style="display:none;" accept=".pdf,.doc,.docx,.txt,.jpg,.jpeg,.png" onchange="Employees.pickCredential(event)">
          <button type="button" class="btn btn-outline btn-sm" onclick="document.getElementById('empCredential').click()">选择文件</button>
          <button type="button" class="btn btn-outline btn-sm" id="empCredentialDownload" style="display:none;" onclick="Employees.downloadPendingCredential()">下载</button>
          <button type="button" class="btn btn-danger btn-sm" id="empCredentialClear" style="display:none;" onclick="Employees.clearPendingCredential()">删除</button>
          <span style="font-size:12px;color:#64748b;" id="empCredentialName">${e.credentialName ? '已上传: ' + s._escape(e.credentialName) : '未上传证件'}</span>
        </div></div>
      <div class="form-group"><label for="empAiProfile">人员简介</label>
        ${Auth.isAdmin() && !opts.registration ? '<div style="display:flex;align-items:center;gap:8px;flex-wrap:wrap;margin-bottom:8px;">' +
          '<button type="button" id="empAnalyzeResume" class="btn btn-info btn-sm" onclick="Employees.autoGenerateProfile()">AI 提取技能与能力</button>' +
          '<span style="font-size:12px;color:var(--text-light);">自动读取 DOCX、TXT，可核对后再保存</span></div>' +
          '<details style="margin-bottom:8px;"><summary style="cursor:pointer;">粘贴简历正文</summary>' +
          '<textarea class="form-control" id="empResumePaste" rows="5" maxlength="60000" aria-label="粘贴简历正文" placeholder="有粘贴内容时优先分析这段文字。请省略姓名和联系方式，此处内容不会写入简介。"></textarea></details>' : ''}
        <textarea class="form-control" id="empAiProfile" rows="${e.aiProfile?.includes('【核心技能】') ? 10 : 4}" placeholder="填写工作经历、技能或其他个人信息">${s._escape(e.aiProfile)}</textarea>
      </div>
      ${isEdit ? '<input type="hidden" id="empId" value="' + e.id + '">' : ''}
    `;
  },

  /* ===== 待上传附件缓存 ===== */
  _pendingResume: null,
  _pendingCredential: null,
  _resumeText: '',
  _resumeEpoch: 0,
  _resumeContext() {
    return { epoch: ++this._resumeEpoch, area: document.getElementById('empAiProfile'), actor: Auth.currentUser() };
  },
  _resumeCurrent(request) {
    var overlay = document.getElementById('modalOverlay');
    return !!request.area && document.getElementById('empAiProfile') === request.area && request.area.isConnected !== false &&
      (!overlay || overlay.classList.contains('show')) && request.epoch === this._resumeEpoch && request.actor === Auth.currentUser();
  },

  showAddModal() {
    if (!Auth.isAdmin() && !Auth.isLeader()) { App.toast('仅管理员或楼长可添加人员', 'warning'); return; }
    var self = this;
    this._editReturnPage = 'employees';
    this._pendingResume = { data: '', name: '' };
    this._pendingCredential = { data: '', name: '' };
    this._resumeText = '';
    this._resumeEpoch++;
    App.openModal('添加人员', this._formHtml(null),
      '<button class="btn btn-primary" onclick="Employees.save()">保存</button><button class="btn btn-outline" onclick="App.closeModal()">取消</button>');
    setTimeout(function () { self._syncAttachmentButtons(); }, 50);
  },

  showEditModal(id, returnPage) {
    var self = this;
    var emp = Store.getEmployees().find(function (e) { return e.id === id; });
    if (!emp) return;
    if (!this._canEditProfile(id)) { App.toast('无权维护此人员', 'warning'); return; }
    this._editReturnPage = returnPage || (App.currentPage === 'profile' ? 'profile' : 'employees');
    this._pendingResume = { existing: emp.id, data: emp.resumeData || '', name: emp.resumeName || '', deferred: Store.hasDeferredFile?.(emp, 'resumeData') && id };
    this._pendingCredential = { data: emp.credentialData || '', name: emp.credentialName || '', deferred: Store.hasDeferredFile?.(emp, 'credentialData') && id };
    this._resumeText = '';
    this._resumeEpoch++;
    App.openModal(this._editReturnPage === 'profile' ? '维护我的资料' : '编辑人员', this._formHtml(emp),
      '<button class="btn btn-primary" onclick="Employees.save()">保存</button><button class="btn btn-outline" onclick="App.closeModal()">取消</button>');
    setTimeout(function () { self._syncAttachmentButtons(); }, 50);
  },

  _syncAttachmentButtons() {
    var r = this._pendingResume || { data: '', name: '' };
    var c = this._pendingCredential || { data: '', name: '' };
    var rd = document.getElementById('empResumeDownload');
    var rc = document.getElementById('empResumeClear');
    if (rd) rd.style.display = r.data || r.deferred ? '' : 'none';
    if (rc) rc.style.display = r.data || r.deferred ? '' : 'none';
    var cd = document.getElementById('empCredentialDownload');
    var cc = document.getElementById('empCredentialClear');
    if (cd) cd.style.display = c.data || c.deferred ? '' : 'none';
    if (cc) cc.style.display = c.data || c.deferred ? '' : 'none';
  },

  pickResume(ev) {
    var file = ev.target.files && ev.target.files[0];
    if (!file) return;
    if (file.size > 3 * 1024 * 1024) { App.toast('附件请控制在3MB以内', 'warning'); ev.target.value = ''; return; }
    var self = this, request = this._resumeContext();
    this._resumeText = '';
    var reader = new FileReader();
    reader.onload = function (e2) {
      if (!self._resumeCurrent(request)) return;
      self._pendingResume = { data: String(e2.target.result || ''), name: file.name };
      var label = document.getElementById('empResumeName');
      if (label) label.textContent = '已上传: ' + file.name;
      self._syncAttachmentButtons();
      if (Auth.isAdmin()) {
        const paste = document.getElementById('empResumePaste');
        if (paste && paste.value.trim()) { App.toast('附件已选择。清空粘贴内容后可分析附件', 'info'); return; }
        self._extractResumeText(file);
      }
    };
    reader.onerror = function () { if (self._resumeCurrent(request)) App.toast('附件读取失败，请重新选择文件', 'warning'); };
    reader.readAsDataURL(file);
    ev.target.value = '';
  },

  pickCredential(ev) {
    var file = ev.target.files && ev.target.files[0];
    if (!file) return;
    if (file.size > 3 * 1024 * 1024) { App.toast('附件请控制在3MB以内', 'warning'); ev.target.value = ''; return; }
    var self = this;
    var reader = new FileReader();
    reader.onload = function (e2) {
      self._pendingCredential = { data: String(e2.target.result || ''), name: file.name };
      var label = document.getElementById('empCredentialName');
      if (label) label.textContent = '已上传: ' + file.name;
      self._syncAttachmentButtons();
    };
    reader.readAsDataURL(file);
    ev.target.value = '';
  },

  /** 只解析文本及标准DOCX，不把PDF/旧Word/图片二进制当作简历。 */
  async _readResumeText(file) {
    if (!file || !/\.(?:txt|docx)$/i.test(file.name || '')) throw new Error('此格式暂不支持自动读取，请将简历另存为 DOCX/TXT，或手动粘贴正文');
    if (file.size > 10 * 1024 * 1024) throw new Error('附件过大，请使用10MB以内的简历');
    var buf = await new Promise(function (resolve, reject) {
      var reader = new FileReader();
      reader.onload = function (e) { resolve(e.target.result); };
      reader.onerror = reader.onabort = function () { reject(new Error('附件读取失败，请重新选择文件')); };
      reader.readAsArrayBuffer(file);
    });
    if (/\.docx$/i.test(file.name)) {
      var failure;
      var text = await this._extractDocx(buf, function (_, error) { failure = error; });
      if (failure) throw failure;
      return text;
    }
    return new TextDecoder('utf-8', { fatal: true }).decode(new Uint8Array(buf)).replace(/^\uFEFF/, '').trim().slice(0, 60000);
  },
  async _extractResumeText(file) {
    var request = this._resumeContext(), original = request.area?.value;
    this._resumeText = '';
    try {
      var text = await this._readResumeText(file);
      if (!this._resumeCurrent(request) || !Auth.isAdmin()) return;
      if (text.length < 10) throw new Error('附件中未识别到足够文字，请手动粘贴简历正文');
      this._resumeText = text;
      if (request.area.value !== original || document.getElementById('empResumePaste')?.value.trim()) return;
      return this.autoGenerateProfile();
    } catch (error) {
      if (this._resumeCurrent(request)) App.toast(error.message || '无法读取简历，请手动粘贴正文', 'warning');
    }
  },

  _cleanText(t) {
    if (!t) return '';
    t = String(t).replace(/[^\x20-\x7E\u4e00-\u9FFF\u3000-\u303F\uFF00-\uFFEF\r\n\t]/g, ' ');
    return t.replace(/\s+/g, ' ').trim();
  },

  _docxXmlText(xml) {
    if (/<!DOCTYPE|<!ENTITY/i.test(xml) || typeof DOMParser === 'undefined') throw new Error('Word正文格式不支持，请另存为标准DOCX或手动粘贴正文');
    var doc = new DOMParser().parseFromString(xml, 'application/xml'), root = doc.documentElement;
    var namespaces = ['http://schemas.openxmlformats.org/wordprocessingml/2006/main', 'http://purl.oclc.org/ooxml/wordprocessingml/main'];
    if (!root || root.localName !== 'document' || namespaces.indexOf(root.namespaceURI) < 0 || doc.getElementsByTagName('parsererror').length) throw new Error('Word正文损坏，请另存为DOCX后重试');
    var parts = [], length = 0;
    function add(value) { if (length < 60000) { var part = String(value).slice(0, 60000 - length); parts.push(part); length += part.length; } }
    function walk(node) {
      if (!node || length >= 60000) return;
      var word = namespaces.indexOf(node.namespaceURI) >= 0, name = node.localName;
      if (word && ['del', 'moveFrom', 'instrText'].indexOf(name) >= 0) return;
      if (word && name === 't') { add(node.textContent || ''); return; }
      if (word && name === 'tab') { add('\t'); return; }
      if (word && (name === 'br' || name === 'cr')) { add('\n'); return; }
      Array.prototype.forEach.call(node.childNodes || [], walk);
      if (word && name === 'p') add('\n');
    }
    walk(root);
    return parts.join('').trim();
  },
  /** 由中央目录确定正文边界，支持Word写入的数据描述符。 */
  async _extractDocx(buf, cb) {
    var text = '', failure = null;
    try {
      var bytes = new Uint8Array(buf), view = new DataView(bytes.buffer, bytes.byteOffset, bytes.byteLength), max = 4 * 1024 * 1024;
      var invalid = function () { throw new Error('无法读取此Word文件，请另存为未加密的标准DOCX，或手动粘贴正文'); };
      if (bytes.length < 22 || bytes.length > 10 * 1024 * 1024) invalid();
      var end = -1;
      for (var i = bytes.length - 22; i >= Math.max(0, bytes.length - 65557); i--) {
        if (view.getUint32(i, true) === 0x06054b50 && i + 22 + view.getUint16(i + 20, true) === bytes.length) { end = i; break; }
      }
      if (end < 0) invalid();
      var count = view.getUint16(end + 10, true), size = view.getUint32(end + 12, true), offset = view.getUint32(end + 16, true);
      if (view.getUint16(end + 4, true) || view.getUint16(end + 6, true) || view.getUint16(end + 8, true) !== count || !count || count > 4096 || offset + size > end) invalid();
      var doc = null, cursor = offset, directoryEnd = offset + size, decoder = new TextDecoder('utf-8', { fatal: true });
      for (var n = 0; n < count; n++) {
        if (cursor + 46 > directoryEnd || view.getUint32(cursor, true) !== 0x02014b50) invalid();
        var nameLength = view.getUint16(cursor + 28, true), extra = view.getUint16(cursor + 30, true), comment = view.getUint16(cursor + 32, true);
        var next = cursor + 46 + nameLength + extra + comment;
        if (next > directoryEnd) invalid();
        if (nameLength === 17 && decoder.decode(bytes.subarray(cursor + 46, cursor + 46 + nameLength)) === 'word/document.xml') {
          if (doc) invalid();
          doc = { flags: view.getUint16(cursor + 8, true), method: view.getUint16(cursor + 10, true), crc: view.getUint32(cursor + 16, true), compressed: view.getUint32(cursor + 20, true), size: view.getUint32(cursor + 24, true), local: view.getUint32(cursor + 42, true) };
        }
        cursor = next;
      }
      if (cursor !== directoryEnd || !doc || doc.flags & 0x2041 || !doc.size || doc.size > max || doc.compressed > bytes.length || doc.local + 30 > offset) invalid();
      var at = doc.local;
      if (view.getUint32(at, true) !== 0x04034b50 || view.getUint16(at + 6, true) !== doc.flags || view.getUint16(at + 8, true) !== doc.method) invalid();
      var localName = view.getUint16(at + 26, true), start = at + 30 + localName + view.getUint16(at + 28, true);
      if (start > offset || start + doc.compressed > offset || decoder.decode(bytes.subarray(at + 30, at + 30 + localName)) !== 'word/document.xml') invalid();
      if (!(doc.flags & 8) && (view.getUint32(at + 18, true) !== doc.compressed || view.getUint32(at + 22, true) !== doc.size)) invalid();
      var data = bytes.subarray(start, start + doc.compressed), output;
      if (doc.method === 0) { if (doc.compressed !== doc.size) invalid(); output = data; }
      else if (doc.method === 8) {
        if (typeof DecompressionStream === 'undefined') throw new Error('当前浏览器不支持Word自动读取，请升级浏览器或手动粘贴正文');
        var reader = new Blob([data]).stream().pipeThrough(new DecompressionStream('deflate-raw')).getReader(), chunks = [], total = 0;
        try {
          while (true) { var item = await reader.read(); if (item.done) break; total += item.value.length; if (total > doc.size || total > max) invalid(); chunks.push(item.value); }
          if (total !== doc.size) invalid();
        } catch (error) { await reader.cancel().catch(function () {}); throw error; }
        finally { reader.releaseLock(); }
        output = new Uint8Array(total); var used = 0;
        chunks.forEach(function (chunk) { output.set(chunk, used); used += chunk.length; });
      } else invalid();
      var crc = 0xffffffff;
      output.forEach(function (byte) { crc ^= byte; for (var b = 0; b < 8; b++) crc = (crc >>> 1) ^ ((crc & 1) ? 0xedb88320 : 0); });
      if (((crc ^ 0xffffffff) >>> 0) !== doc.crc) invalid();
      text = this._docxXmlText(decoder.decode(output));
    } catch (error) { failure = new Error(error.message || '无法读取Word正文，请手动粘贴正文'); }
    if (cb) cb(text, failure);
    return text;
  },

  downloadPendingResume() { return this._downloadPending('_pendingResume', 'resumeData', 'resume'); },
  async _downloadPending(slot, field, fallback) {
    const pending = this[slot], form = document.getElementById('empId');
    if (!pending || pending.loading) return;
    pending.loading = true;
    try {
      const data = pending.deferred ? await Store.readProfileFile(pending.deferred, field) : pending.data;
      if (pending !== this[slot] || form !== document.getElementById('empId')) return;
      if (!/^data:[^,]*;base64,/i.test(data)) throw new Error('附件格式无效');
      const link = document.createElement('a');
      link.href = data; link.download = pending.name || fallback; link.click();
    } catch (error) { App.toast(error.message || '附件下载失败', 'error'); }
    finally { pending.loading = false; }
  },

  clearPendingResume() {
    this._resumeEpoch++;
    this._resumeText = '';
    this._pendingResume = { data: '', name: '' };
    var label = document.getElementById('empResumeName');
    if (label) label.textContent = '未上传简历';
    this._syncAttachmentButtons();
  },

  downloadPendingCredential() { return this._downloadPending('_pendingCredential', 'credentialData', 'credential'); },

  clearPendingCredential() {
    this._pendingCredential = { data: '', name: '' };
    var label = document.getElementById('empCredentialName');
    if (label) label.textContent = '未上传证件';
    this._syncAttachmentButtons();
  },

  /** 新建、编辑与详情使用相同的证据提取规则。 */
  async autoGenerateProfile() {
    if (!Auth.isAdmin()) { App.toast('仅管理员可使用 AI 分析', 'warning'); return; }
    if (this._analysisRequest && this._resumeCurrent(this._analysisRequest)) return;
    const request = this._resumeContext(), area = request.area;
    if (!area) return;
    const original = area.value, pasted = document.getElementById('empResumePaste');
    const manual = pasted?.value.trim() || '';
    const valid = () => this._resumeCurrent(request) && Auth.isAdmin() && area.value === original &&
      (!pasted || (pasted === document.getElementById('empResumePaste') && pasted.value.trim() === manual));
    const button = document.getElementById('empAnalyzeResume');
    this._analysisRequest = request;
    if (button) { button.disabled = true; button.textContent = '正在提取…'; }
    try {
      let text = manual || this._resumeText;
      const pending = this._pendingResume;
      if (!text && pending?.existing) {
        const emp = Store.getEmployees().find(e => e.id === pending.existing);
        text = await ResumeSkills.savedText(emp, valid);
        if (!valid()) return;
      }
      // 保留从空白新表单的简介栏手动粘贴正文的用法，不把已保存的简介当成原简历。
      if (!text && !pending?.existing && !pending?.data && !area.defaultValue) text = original;
      if (!text || text.trim().length < 10) {
        App.toast('请上传 DOCX/TXT，或展开“粘贴简历正文”补充内容', 'warning');
        return;
      }
      App.toast('AI 正在核对技能与工作经历…', 'info');
      const reply = await ResumeSkills.analyze(text, document.getElementById('empName')?.value);
      if (!valid()) return;
      if (original.trim() && text !== original && !App.confirm('用以下分析结果替换当前简介？取消可保留原文。\n\n' + reply)) return;
      area.value = reply;
      area.rows = 10;
      App.toast('已提取简历要点，请核对后保存', 'success');
    } catch (error) {
      if (valid()) App.toast(error.message || '分析失败，请稍后重试', 'error');
    } finally {
      if (this._analysisRequest === request) this._analysisRequest = null;
      if (button && button === document.getElementById('empAnalyzeResume') && !this._analysisRequest) {
        button.disabled = false; button.textContent = 'AI 提取技能与能力';
      }
    }
  },

  readFormData() {
    var g = function (id) { var el = document.getElementById(id); return el ? el.value : ''; };
    var name = g('empName').trim();
    var building = g('empBuilding');
    var position = g('empPosition');
    var data = {
      name: name,
      employeeNo: g('empEmployeeNo').trim(),
      gender: g('empGender'),
      position: position,
      company: g('empCompany'),
      personAttribute: g('empPersonAttribute'),
      workAttribute: g('empWorkAttribute'),
      department: g('empDepartment'),
      status: g('empStatus'),
      region: g('empRegion'),
      room: g('empRoom'),
      building: building,
      phone: g('empPhone').trim(),
      email: g('empEmail').trim(),
      joinDate: g('empJoinDate'),
      leaveDate: g('empLeaveDate'),
      aiProfile: g('empAiProfile').trim()
    };
    if (this._pendingResume?.deferred) {
      data.resumeName = this._pendingResume.name;
    } else if (this._pendingResume && this._pendingResume.data) {
      data.resumeData = this._pendingResume.data;
      data.resumeName = this._pendingResume.name;
    } else {
      data.resumeData = '';
      data.resumeName = '';
    }
    if (this._pendingCredential?.deferred) {
      data.credentialName = this._pendingCredential.name;
    } else if (this._pendingCredential && this._pendingCredential.data) {
      data.credentialData = this._pendingCredential.data;
      data.credentialName = this._pendingCredential.name;
    } else {
      data.credentialData = '';
      data.credentialName = '';
    }

    return data;
  },

  async save() {
    if (this._saving) return;
    var idEl = document.getElementById('empId');
    var id = idEl ? Number(idEl.value) : null;
    if (id ? !this._canEditProfile(id) : (!Auth.isAdmin() && !Auth.isLeader())) {
      App.toast('无权维护此人员', 'error'); return;
    }
    var data = this.readFormData();
    if (!data.name) { App.toast('请输入姓名', 'error'); return; }
    if (data.employeeNo.length > 80) { App.toast('工号不能超过80个字符', 'error'); return; }
    if (data.phone && !/^1[3-9]\d{9}$/.test(data.phone)) { App.toast('请输入有效的11位手机号', 'error'); return; }
    var emailInput = document.getElementById('empEmail');
    if (emailInput && !emailInput.checkValidity()) { emailInput.reportValidity(); return; }
    if (data.joinDate && data.leaveDate && data.leaveDate < data.joinDate) { App.toast('离职日期不能早于入职日期', 'error'); return; }
    if (Auth.isLeader() && this._leaderBuildings().indexOf(data.building) < 0) {
      App.toast('请选择本人负责的楼栋', 'warning'); return;
    }
    var original = id && Store.getEmployees().find(function(e) { return e.id === id; });
    if (original && 'resumeData' in data && data.resumeData !== original.resumeData &&
        (original._resumeText || Store.hasDeferredFile?.(original, '_resumeText'))) data._resumeText = this._resumeText.length <= 50000 ? this._resumeText : '';
    if (this._isBuildingSupport() && (!original || data.building !== (original.building || ''))) {
      App.toast('综合岗不能变更人员楼栋', 'error'); return;
    }
    if (!Auth.isAdmin() && !Auth.isLeader() && (!this._isBuildingSupport() || String(Auth.currentUser().employeeId) === String(id))) {
      var original = Store.getEmployees().find(function(e) { return e.id === id; });
      data.phone = original ? original.phone : Auth.currentUser().phone;
    }
    this._saving = true;
    var saveButton = document.querySelector('#modalFooter .btn-primary');
    if (saveButton) { saveButton.disabled = true; saveButton.textContent = '保存中…'; }
    try {
      if (id) Store.updateEmployee(id, data);
      else Store.addEmployee(data);
      await Store.flushServerSync();
      App.toast(id ? '人员信息已更新' : '人员添加成功', 'success');
      App.closeModal();
      App.navigate(this._editReturnPage || 'employees');
    } catch (error) {
      App.toast(error.message || '保存失败，请重试', 'error');
    } finally {
      this._saving = false;
      if (saveButton) { saveButton.disabled = false; saveButton.textContent = '保存'; }
    }
  },

  async delete(id) {
    if (!Auth.isAdmin() && !Auth.isLeader()) { App.toast('无权删除人员', 'warning'); return; }
    var emp = Store.getEmployees().find(function (e) { return e.id === id; });
    if (!emp) return;
    if (this._isFloorLeader() && this._leaderBuildings().indexOf(emp.building || '') < 0) {
      App.toast('只能维护本楼栋人员', 'warning');
      return;
    }
    if (App.confirm('确定要删除「' + emp.name + '」吗？\n相关考勤、请假和加班记录也会同步删除。')) {
      try {
        Store.deleteEmployee(id);
        await Store.flushServerSync();
        App.toast('已删除', 'info');
        App.navigate('employees');
      } catch (error) { App.toast(error.message || '删除失败，请重试', 'error'); }
    }
  },

  async clearAll() {
    if (!Auth.isAdmin()) { App.toast('仅管理员可清空全部人员', 'warning'); return; }
    if (!App.confirm('确定清空全部人员信息？关联的考勤、请假、加班和绩效记录也会一并清空。')) return;
    try {
      Store.clearEmployees();
      await Store.flushServerSync();
      App.toast('人员信息已清空', 'info');
      App.navigate('employees');
    } catch (error) { App.toast(error.message || '清空失败，请重试', 'error'); }
  },

  /** 生成批量导入模板 */
  _personnelImportFields: [
    {key:'name',label:'姓名',aliases:['员工姓名','人员姓名']},
    {key:'gender',label:'性别'},
    {key:'position',label:'工作岗位',aliases:['岗位','职位']},
    {key:'company',label:'人员性质',aliases:['公司']},
    {key:'personAttribute',label:'人员属性'},
    {key:'workAttribute',label:'工作属性'},
    {key:'department',label:'部门'},
    {key:'status',label:'状态'},
    {key:'region',label:'区域',aliases:['地区']},
    {key:'room',label:'机房'},
    {key:'building',label:'楼栋'},
    {key:'phone',label:'手机号',aliases:['手机','手机号码','联系电话']},
    {key:'employeeNo',label:'工号',aliases:['员工工号']},
    {key:'email',label:'邮箱',aliases:['电子邮箱']},
    {key:'joinDate',label:'入职日期'},
    {key:'leaveDate',label:'离职日期'},
    {key:'aiProfile',label:'人员简介',aliases:['个人简介']}
  ],
  _personnelImportEpoch: 0,
  _importing: false,
  _templateCsv() {
    return '\uFEFF'+this._personnelImportFields.map(function(field) { return field.label; }).join(',')+'\r\n';
  },
  downloadTemplate() {
    if (!Auth.isAdmin() && !Auth.isLeader()) { App.toast('无权生成导入模板', 'warning'); return; }
    var blob = new Blob([this._templateCsv()], { type: 'text/csv;charset=utf-8' });
    var a = document.createElement('a');
    a.href = URL.createObjectURL(blob);
    a.download = '人员批量导入模板.csv';
    document.body.appendChild(a);
    a.click();
    a.remove();
    setTimeout(function() { URL.revokeObjectURL(a.href); },1000);
  },

  /** 批量导入弹窗 */
  showImportModal() {
    if (!Auth.isAdmin() && !Auth.isLeader()) { App.toast('无权导入人员', 'warning'); return; }
    App.openModal('批量导入人员',
      '<div class="form-group"><label>选择文件（CSV / Excel）</label>' +
      '<input type="file" id="importFileInput" accept=".csv,.xlsx,.xls" onchange="Employees.importFile(event)" style="display:block;margin-bottom:12px;">' +
      '<p style="font-size:12px;color:var(--text-light);">模板字段与添加人员一致：'+this._personnelImportFields.map(function(field) { return field.label; }).join('、')+'。按表头识别，可调整列顺序；姓名必填，其余选填。工号/手机号在Excel中设为文本，日期使用YYYY-MM-DD；组织资料按当前表单下拉项填写，旧模板原有取值保持。旧“手机”列仍可读取，旧“月薪”列忽略。</p>'+
      '<p style="font-size:12px;color:var(--text-light);">简历附件和证件文件请导入后在人员表单中上传，表格不支持附件文件、下载地址或附件权限。与已有人员同姓名的记录跳过，不覆盖现有档案。Excel读取第一张工作表。</p></div>',
      '<button class="btn btn-outline" onclick="Employees.downloadTemplate()">下载模板</button>' +
      '<button class="btn btn-outline" onclick="App.closeModal()">取消</button>'
    );
  },

  /** 导入文件（CSV / Excel） */
  importFile(ev) {
    if (!Auth.isAdmin() && !Auth.isLeader()) { App.toast('无权导入人员', 'warning'); return; }
    if (this._importing) return;
    var input=ev&&ev.target, file=input&&input.files&&input.files[0];
    if (!file) return;
    var name = file.name.toLowerCase();
    var self = this;
    var request={epoch:++this._personnelImportEpoch,identity:this._personnelImportIdentity(),input:input};
    var current=function() { return self._personnelImportCurrent(request); };
    if (!/\.(csv|xlsx|xls)$/.test(name)) { App.toast('请选择CSV、XLSX或XLS文件','error'); return; }
    if (/\.xlsx?$/.test(name)) {
      var r = new FileReader();
      r.onload = async function (e) {
        if(!current()) return;
        try {
          var d = new Uint8Array(e.target.result);
          var wb = XLSX.read(d, { type: 'array', raw:true, cellDates:false });
          var s = wb.Sheets[wb.SheetNames[0]];
          if(!s||!s['!ref']) throw new Error('第一张工作表没有数据');
          var range=XLSX.utils.decode_range(s['!ref']);
          await self._parseImportRows(XLSX.utils.sheet_to_json(s, { header:1,raw:true,defval:'',blankrows:true,range:range }),{sheet:s,range:range,date1904:!!(wb.Workbook&&wb.Workbook.WBProps&&wb.Workbook.WBProps.date1904),request:request});
        } catch (ex) { if(current()) App.toast(ex.message||'文件解析失败', 'error'); }
      };
      r.onerror=function() { if(current()) App.toast('文件读取失败','error'); };
      r.readAsArrayBuffer(file);
    } else {
      var r2 = new FileReader();
      r2.onload = async function (e) {
        if(!current()) return;
        try { await self._parseImportRows(self._csvRows(String(e.target.result||'')),{request:request}); }
        catch(error) { if(current()) App.toast(error.message||'CSV文件解析失败','error'); }
      };
      r2.onerror=function() { if(current()) App.toast('文件读取失败','error'); };
      r2.readAsText(file);
    }
  },

  _personnelImportIdentity() {
    var user=Auth.currentUser();
    return JSON.stringify([Auth._sessionSequence,Store._sessionEpoch,user&&user.username,user&&user.role,user&&user.buildings]);
  },
  _personnelImportCurrent(request) {
    var overlay=request.input&&document.getElementById('modalOverlay');
    return (Auth.isAdmin()||Auth.isLeader()) && request.identity===this._personnelImportIdentity() && request.epoch===this._personnelImportEpoch && (!request.input||(document.getElementById('importFileInput')===request.input&&App.currentPage==='employees'&&overlay&&overlay.classList.contains('show')));
  },
  _importDate(value,date1904) {
    if(value==null||String(value).trim()==='') return '';
    var parts;
    if(typeof value==='number') {
      var parsed=XLSX.SSF.parse_date_code(value,{date1904:!!date1904});
      if(!parsed) throw new Error('日期无效');
      parts=[parsed.y,parsed.m,parsed.d];
    } else {
      var match=/^(\d{4})[-/年](\d{1,2})[-/月](\d{1,2})日?$/.exec(String(value).trim());
      if(!match) throw new Error('日期须为YYYY-MM-DD');
      parts=match.slice(1).map(Number);
    }
    var date=new Date(0); date.setUTCFullYear(parts[0],parts[1]-1,parts[2]); date.setUTCHours(0,0,0,0);
    if(parts[0]<1||date.getUTCFullYear()!==parts[0]||date.getUTCMonth()+1!==parts[1]||date.getUTCDate()!==parts[2]) throw new Error('日期无效');
    return String(parts[0]).padStart(4,'0')+'-'+String(parts[1]).padStart(2,'0')+'-'+String(parts[2]).padStart(2,'0');
  },
  _mapImportRows(rows,options) {
    options=options||{};
    var self=this, text=function(value) { return String(value==null?'':value).trim(); };
    if(!Array.isArray(rows)) throw new Error('数据不足，第一行为表头');
    var first=rows.findIndex(function(row) { return Array.isArray(row)&&row.some(function(value) { return text(value)!==''; }); });
    if(first<0) throw new Error('数据不足，第一行为表头');
    var aliases=Object.create(null), columns=Object.create(null), attachments=[];
    this._personnelImportFields.forEach(function(field) { [field.label,field.key].concat(field.aliases||[]).forEach(function(label) { aliases[label]=field.key; }); });
    rows[first].forEach(function(label,index) {
      var header=text(label).replace(/^\uFEFF/,'').replace(/\s*\*\s*$/,'').replace(/（(?:选填|必填)）$/,'');
      var key=aliases[header];
      if(key) { if(Object.prototype.hasOwnProperty.call(columns,key)) throw new Error('重复表头：'+header); columns[key]=index; }
      if(['简历附件','证件上传','证件附件','resumeData','credentialData','resumeName','credentialName'].includes(header)) attachments.push(index);
    });
    if(!Object.prototype.hasOwnProperty.call(columns,'name')) throw new Error('缺少“姓名”表头，请使用人员导入模板');
    var output=[];
    for(var rowIndex=first+1;rowIndex<rows.length;rowIndex++) {
      var row=rows[rowIndex]||[]; if(!row.some(function(value) { return text(value)!==''; })) continue;
      try {
        var data={};
        this._personnelImportFields.forEach(function(field) {
          var column=columns[field.key], value=column===undefined?'':row[column];
          if((field.key==='employeeNo'||field.key==='phone')&&typeof value==='number') {
            if(!Number.isSafeInteger(value)||value<0) throw new Error(field.label+'数字精度无效，请将源单元格设为文本');
            var cell=options.sheet&&options.sheet[XLSX.utils.encode_cell({r:(options.range?options.range.s.r:0)+rowIndex,c:(options.range?options.range.s.c:0)+column})];
            value=cell&&/^\d+$/.test(text(cell.w))?cell.w:String(value);
          }
          data[field.key]=field.key==='joinDate'||field.key==='leaveDate'?self._importDate(value,options.date1904):text(value);
        });
        if(!data.name) throw new Error('姓名不能为空');
        if(data.name.length>80) throw new Error('姓名不能超过80个字符');
        if(data.employeeNo.length>80) throw new Error('工号不能超过80个字符');
        if(data.phone&&!/^1[3-9]\d{9}$/.test(data.phone)) throw new Error('手机号须为有效的11位手机号');
        if(data.email&&!/^[^\s@]+@[^\s@]+$/.test(data.email)) throw new Error('邮箱格式无效');
        if(data.joinDate&&data.leaveDate&&data.leaveDate<data.joinDate) throw new Error('离职日期不能早于入职日期');
        if(attachments.some(function(column) { return text(row[column])!==''; })) throw new Error('附件请在人员表单上传，不支持表格中的附件或地址');
        output.push(data);
      } catch(error) { throw new Error('第'+((options.range?options.range.s.r:0)+rowIndex+1)+'行：'+error.message); }
    }
    if(!output.length) throw new Error('模板尚未填写人员数据');
    return output;
  },

  /** 解析导入数据 */
  async _parseImportRows(rows,options) {
    if (!Auth.isAdmin() && !Auth.isLeader()) { App.toast('无权导入人员', 'warning'); return; }
    if(this._importing) return;
    var request=options&&options.request||{identity:this._personnelImportIdentity(),epoch:this._personnelImportEpoch}, input=document.getElementById('importFileInput');
    if(!this._personnelImportCurrent(request)) return;
    var added=0, skipped=0; this._importing=true; if(input) input.disabled=true;
    try {
      var candidates=this._mapImportRows(rows,options);
      await Store.flushServerSync(); if(!this._personnelImportCurrent(request)) return;
      var leaders=this._leaderBuildings(), names=new Set(Store.getEmployees().map(function(employee) { return employee.name; }));
      candidates.forEach(function(data) {
        if((Auth.isLeader()&&leaders.indexOf(data.building)<0)||names.has(data.name)) { skipped++; return; }
        Store.addEmployee(data); names.add(data.name); added++;
      });
      await Store.flushServerSync();
      if(!this._personnelImportCurrent(request)) return;
      App.closeModal();
      App.toast('导入完成：新增 ' + added + ' 人' + (skipped > 0 ? '，跳过 ' + skipped + ' 人' : ''), 'success');
      App.navigate('employees');
      return true;
    } catch (error) { if(this._personnelImportCurrent(request)) App.toast(error.message || '导入失败，请重试', 'error'); return false; }
    finally { this._importing=false; if(input&&document.getElementById('importFileInput')===input) input.disabled=false; }
  },

  _csvRows(value) {
    var text=String(value||'').replace(/^\uFEFF/,''), rows=[], row=[], cell='', quoted=false;
    for(var i=0;i<text.length;i++) {
      var ch=text[i];
      if(ch==='"') {
        if(quoted&&text[i+1]==='"') { cell+='"'; i++; }
        else if(quoted||cell==='') quoted=!quoted;
        else cell+='"';
      } else if(ch===','&&!quoted) { row.push(cell); cell=''; }
      else if((ch==='\r'||ch==='\n')&&!quoted) { row.push(cell); rows.push(row); row=[]; cell=''; if(ch==='\r'&&text[i+1]==='\n') i++; }
      else cell+=ch;
    }
    if(quoted) throw new Error('CSV引号未闭合，请检查源文件');
    if(cell!==''||row.length) { row.push(cell); rows.push(row); }
    return rows;
  },
  _csvLine(value) { return this._csvRows(value)[0]||[]; }
};
