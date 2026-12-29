/** 管理员为账号绑定人员档案，分配角色和楼栋范围。 */
const Permission = {
  _normalize(value) {
    return String(value ?? '').normalize('NFKC').trim().toLowerCase();
  },

  _employeeKey(employee) {
    return this._normalize([employee.name, employee.employeeNo, employee.phone, employee.building, employee.region].join(' '));
  },

  _searchBar(id, label, placeholder) {
    return '<div style="display:flex;align-items:center;flex-wrap:wrap;gap:8px;margin-bottom:10px;">' +
      '<input class="form-control" style="flex:1 1 210px;min-width:0;max-width:430px;" type="search" id="' + id +
      '" maxlength="100" autocomplete="off" aria-label="' + label + '" placeholder="' + placeholder + '">' +
      '<button type="button" class="btn btn-outline btn-sm" id="' + id + 'Clear">清空</button>' +
      '<span style="font-size:13px;color:var(--text-secondary);" role="status" id="' + id + 'Count"></span></div>';
  },

  _bindSearch(id, filter, initial = '') {
    const input = document.getElementById(id);
    const clear = document.getElementById(id + 'Clear');
    const count = document.getElementById(id + 'Count');
    const update = () => {
      if (!Auth.isAdmin()) return;
      const words = this._normalize(input.value).split(/\s+/).filter(Boolean);
      count.textContent = filter(key => words.every(word => key.includes(word)));
      clear.disabled = !input.value;
    };
    input.value = initial;
    input.oninput = update;
    clear.onclick = () => { input.value = ''; update(); input.focus(); };
    update();
  },

  async render(container) {
    if (!Auth.isAdmin()) { App.toast('仅管理员可管理权限', 'error'); return; }
    const previous = container.querySelector('#permSearch')?.value || '';
    const session = Auth._sessionSequence;
    App.currentPage = 'admin';
    document.getElementById('pageTitle').textContent = '🔐 账号与人员权限';
    container.textContent = '正在读取账号…';
    try {
      const users = await Auth.loadUsers();
      if (!Auth.isAdmin() || session !== Auth._sessionSequence || App.currentPage !== 'admin') return;
      const employees = new Map(Store.getEmployees().map(emp => [String(emp.id), emp]));
      const keys = [];
      const e = Auth.escape;
      container.innerHTML =
        '<div style="display:flex;gap:12px;flex-wrap:wrap;margin-bottom:18px;"><button class="btn btn-primary" id="permAdd">添加账号</button><button class="btn btn-outline" onclick="App.navigate(\'admin\')">返回设置</button></div>' +
        '<div class="card"><div class="card-header"><h3>账号与人员权限</h3></div><div class="card-body">' +
        this._searchBar('permSearch', '搜索账号与关联人员', '姓名、工号、手机号、账号、楼栋或角色') +
        '<div class="table-responsive"><table style="min-width:760px;"><thead><tr><th>姓名</th><th>登录账号</th><th>角色</th><th>关联人员</th><th>负责楼栋 / 区域</th><th>操作</th></tr></thead><tbody>' +
        Object.keys(users).map(username => {
          const user = users[username];
          const employee = employees.get(String(user.employeeId));
          const scope = (user.role === 'region_manager' ? user.regions || [] : user.buildings || []).join('、');
          const role = Auth.roleLabel(user.role);
          const linked = employee ? [employee.name, employee.employeeNo, employee.phone].filter(Boolean).join(' · ') : '未绑定';
          keys.push(this._normalize([username, user.name, user.phone, role, scope, employee ? this._employeeKey(employee) : linked].join(' ')));
          return '<tr><td>' + e(user.name) + '</td><td>' + e(username) + '</td><td>' + e(role) + '</td><td>' + e(linked) + '</td><td>' + e(scope || '—') + '</td><td><button class="btn btn-outline btn-sm" data-edit="' + e(username) + '">编辑权限</button> ' + (username !== 'admin' && username !== Auth.currentUser().username ? '<button class="btn btn-danger btn-sm" data-delete="' + e(username) + '">删除账号</button>' : '') + '</td></tr>';
        }).join('') +
        '</tbody></table></div><p id="permEmpty" style="text-align:center;padding:24px 0;" hidden>未找到匹配的账号，请更换关键词或清空搜索。</p></div></div>' +
        '<p style="margin-top:16px;color:var(--text-light);line-height:1.9;">管理员可查看全部信息。楼长只可查看和维护指定楼栋的信息。综合岗由管理员明确分配有效楼栋，可维护本楼栋人员资料和待楼长审批的请休假；不能新增、删除、导出人员、迁移楼栋或审批申请。区域经理按人员档案中的区域接收审批和短信通知，无人员管理或删除权限；请分配区域并填写通知手机号。普通人员只可维护自己绑定的档案、提交自己的加班和请假申请、查看自己的小时数。手机号注册的账号自动绑定个人档案；管理角色只由管理员分配。设为楼长并分配楼栋后，看板自动同步姓名；更换人员时调整账号权限即可。</p>';
      const rows = container.querySelectorAll('tbody tr');
      const empty = container.querySelector('#permEmpty');
      this._bindSearch('permSearch', matches => {
        let found = 0;
        rows.forEach((row, i) => {
          const hidden = !matches(keys[i]);
          if (row.hidden !== hidden) row.hidden = hidden;
          if (!hidden) found++;
        });
        empty.hidden = found !== 0;
        return '显示 ' + found + ' / ' + rows.length + ' 个账号';
      }, previous);
      container.querySelector('#permAdd').onclick = () => this.showEditModal();
      container.querySelectorAll('[data-edit]').forEach(button => { button.onclick = () => this.showEditModal(button.dataset.edit); });
      container.querySelectorAll('[data-delete]').forEach(button => { button.onclick = () => this.deleteAccount(button.dataset.delete); });
    } catch (error) { container.textContent = '读取失败：' + error.message; }
  },

  showEditModal(username) {
    if (!Auth.isAdmin()) return;
    const user = (username && Auth._getUsers()[username]) || { role: 'user', buildings: [] };
    const e = Auth.escape;
    const employees = Store.getEmployees();
    const buildings = [...new Set((typeof Store.getPersonnelOptions === 'function' ? Store.getPersonnelOptions('buildings') : employees.map(emp => emp.building).filter(Boolean)).concat(user.buildings || []))];
    const regions = [...new Set((typeof Store.getPersonnelOptions === 'function' ? Store.getPersonnelOptions('regions') : employees.map(emp => emp.region).filter(Boolean)).concat(user.regions || []))];
    App.openModal(username ? '编辑账号权限' : '添加账号',
      '<div class="form-group"><label>手机号 / 管理账号 *</label><input class="form-control" id="permUsername" value="' + e(username || '') + '"' + (username ? ' readonly' : '') + ' autocomplete="off"></div>' +
      '<div class="form-group"><label>姓名 *</label><input class="form-control" id="permName" value="' + e(user.name || '') + '"></div>' +
      '<div class="form-group"><label>通知手机号（区域经理必填）</label><input type="tel" class="form-control" id="permPhone" maxlength="11" value="' + e(user.phone || (/^1[3-9]\d{9}$/.test(username || '') ? username : '')) + '"' + (user.phone ? ' readonly' : '') + '><p style="font-size:12px;color:var(--text-light);margin-top:6px;">用于审批短信通知，已有登录手机号保持原绑定。</p></div>' +
      '<div class="form-group"><label>密码' + (username ? '（留空保留）' : ' *') + '</label><input type="password" class="form-control" id="permPassword" autocomplete="new-password" placeholder="普通人员/楼长/综合岗/区域经理至少8位，管理员至少12位"' + (username === Auth.currentUser().username ? ' disabled' : '') + '>' + (username === Auth.currentUser().username ? '<p>修改本人密码请使用右上角“账号 → 修改密码”。</p>' : '') + '</div>' +
      '<div class="form-group"><label for="permEmployee">关联人员档案</label>' +
      this._searchBar('permEmployeeSearch', '搜索关联人员档案', '搜索姓名、工号、手机号或楼栋') +
      '<select class="form-control" id="permEmployee"></select></div>' +
      '<div class="form-group"><label>角色</label><select class="form-control" id="permRole">' +
      ['user', 'leader', 'building_support', 'region_manager', 'admin'].map(role => '<option value="' + role + '"' + (role === user.role ? ' selected' : '') + '>' + Auth.roleLabel(role) + '</option>').join('') + '</select></div>' +
      '<div class="form-group" id="permBuildingsGroup"><label>负责楼栋（楼长、综合岗必填，多个用逗号分隔）</label><input class="form-control" id="permBuildings" list="permBuildingOptions" value="' + e((user.buildings || []).join('，')) + '"><datalist id="permBuildingOptions">' + buildings.map(building => '<option value="' + e(building) + '"></option>').join('') + '</datalist><p style="font-size:12px;color:var(--text-light);margin-top:6px;">按此处明确分配的有效楼栋授权，人员表单中的岗位名称不会授予楼长或综合岗权限。</p></div>' +
      '<div class="form-group" id="permRegionsGroup"><label>负责区域（区域经理必填，多个用逗号分隔）</label><input class="form-control" id="permRegions" list="permRegionOptions" value="' + e((user.regions || []).join('，')) + '"><datalist id="permRegionOptions">' + regions.map(region => '<option value="' + e(region) + '"></option>').join('') + '</datalist><p style="font-size:12px;color:var(--text-light);margin-top:6px;">须与人员档案的“区域”一致；未填区域的申请请先由管理员补齐人员区域。</p></div>',
      '<button class="btn btn-primary" id="permSave">保存</button><button class="btn btn-outline" onclick="App.closeModal()">取消</button>');
    this._bindEmployeeSearch(employees, user.employeeId);
    const roleSelect = document.getElementById('permRole');
    const toggle = () => {
      document.getElementById('permBuildingsGroup').hidden = !['leader', 'building_support'].includes(roleSelect.value);
      document.getElementById('permRegionsGroup').hidden = roleSelect.value !== 'region_manager';
    };
    roleSelect.onchange = toggle; toggle();
    document.getElementById('permSave').onclick = () => this.saveAccount(!!username);
  },

  _bindEmployeeSearch(employees, employeeId) {
    const select = document.getElementById('permEmployee');
    const options = employees.map(emp => {
      const label = [emp.name, emp.employeeNo, emp.phone, emp.building || '楼栋未填写'].filter(Boolean).join(' · ');
      return { id: String(emp.id), key: this._employeeKey(emp),
        html: '<option value="' + Auth.escape(emp.id) + '">' + Auth.escape(label) + '</option>' };
    });
    let chosen = String(employeeId ?? '');
    select.onchange = () => { chosen = select.value; };
    this._bindSearch('permEmployeeSearch', matches => {
      const results = options.filter(option => matches(option.key));
      // 筛选只缩小候选范围，不自动改绑，也不让无匹配的搜索清除当前关联。
      const pinned = chosen && options.find(option => option.id === chosen && !matches(option.key));
      select.innerHTML = '<option value="">未绑定</option>' + (pinned ? pinned.html : '') +
        results.map(option => option.html).join('');
      select.value = chosen;
      return (results.length ? '匹配 ' + results.length + ' 人' : '未找到匹配人员') + (pinned ? '，保留当前选择' : '');
    });
  },

  async saveAccount(isEdit) {
    if (!Auth.isAdmin()) return;
    const username = document.getElementById('permUsername').value.trim();
    const name = document.getElementById('permName').value.trim();
    const password = document.getElementById('permPassword').value;
    const role = document.getElementById('permRole').value;
    const employeeId = Number(document.getElementById('permEmployee').value) || null;
    const buildings = ['leader', 'building_support'].includes(role) ? [...new Set(document.getElementById('permBuildings').value.split(/[,，、;\n]/).map(item => item.trim()).filter(Boolean))] : [];
    const regions = role === 'region_manager' ? [...new Set(document.getElementById('permRegions').value.split(/[,，、;\n]/).map(item => item.trim()).filter(Boolean))] : [];
    const phoneInput = document.getElementById('permPhone');
    const phone = phoneInput && phoneInput.value.trim() || (/^1[3-9]\d{9}$/.test(username) ? username : '');
    if (!username || !name) return App.toast('请填写账号和姓名', 'error');
    const minimum = role === 'admin' ? 12 : 8;
    if ((!isEdit || password) && password.length < minimum) return App.toast('密码至少' + minimum + '位', 'error');
    if (role === 'leader' && !buildings.length) return App.toast('请填写楼长负责的楼栋', 'error');
    if (role === 'building_support') {
      const valid = new Set(typeof Store.getPersonnelOptions === 'function' ? Store.getPersonnelOptions('buildings') : Store.getEmployees().map(employee => employee.building).filter(Boolean));
      if (!buildings.length || buildings.some(building => !valid.has(building))) return App.toast('请为综合岗分配已配置的有效楼栋', 'error');
    }
    if (role === 'region_manager' && !regions.length) return App.toast('请填写区域经理负责的区域', 'error');
    if (phone && !/^1[3-9]\d{9}$/.test(phone) || role === 'region_manager' && !phone) return App.toast('请填写有效的通知手机号', 'error');
    if (/^1[3-9]\d{9}$/.test(username) && phone !== username) return App.toast('手机号登录账号须与通知手机号一致', 'error');
    const body = { username, name, role, employeeId, buildings, regions };
    if (password) body.password = password;
    if (phone) body.phone = phone;
    const button = document.getElementById('permSave'); button.disabled = true;
    try {
      await Store.flushServerSync();
      await Auth.saveUser(body);
      await this._refreshBuildingLeaders();
      App.closeModal();
      App.toast('账号权限已保存', 'success');
      this.render(document.getElementById('pageContent'));
    } catch (error) { App.toast(error.message, 'error'); }
    finally { button.disabled = false; }
  },

  async deleteAccount(username) {
    if (!Auth.isAdmin() || !App.confirm('确定删除账号“' + username + '”？人员档案会保留。')) return;
    try {
      await Auth.deleteUser(username);
      await this._refreshBuildingLeaders();
      App.toast('账号已删除', 'success');
      this.render(document.getElementById('pageContent'));
    } catch (error) { App.toast(error.message, 'error'); }
  },

  async _refreshBuildingLeaders() {
    try { await Store.loadOrganizationSettings(); }
    catch (_) { App.toast('账号已更新，楼长名单同步失败，请重新打开数据看板', 'warning'); }
  }
};
