/** 服务端账号与会话；浏览器不保存新账号密码。 */
const Auth = {
  _user: null,
  _users: {},
  _sessionSequence: 0,
  hrFeatures: {},
  setupRequired: false,
  smsVerificationRequired: false,
  smsConfigured: false,

  async request(path, options = {}) {
    const response = await fetch('/api/auth/' + path, {
      credentials: 'same-origin', cache: 'no-store', ...options,
      headers: { 'Content-Type': 'application/json', ...(options.headers || {}) }
    });
    const data = await response.json();
    if (!response.ok || data.ok === false) {
      const error = new Error(data.message || '请求失败，请重试');
      error.status = response.status;
      const retryAfter = Number(data.retryAfter || (response.headers && response.headers.get('Retry-After')));
      if (Number.isFinite(retryAfter) && retryAfter > 0) error.retryAfter = retryAfter;
      throw error;
    }
    return data;
  },
  async init() {
    const sequence = ++this._sessionSequence;
    const [session, status] = await Promise.all([this.request('session'), this.request('status')]);
    if (sequence !== this._sessionSequence) return null;
    this._user = session.user || null;
    this.hrFeatures = {};
    this.setupRequired = status.setupRequired === true;
    this.smsVerificationRequired = status.smsVerificationRequired === true;
    this.smsConfigured = status.smsConfigured === true;
    sessionStorage.removeItem('personnel_auth_session');
    return { setupRequired: this.setupRequired, setupAllowed: status.setupAllowed === true, smsVerificationRequired: this.smsVerificationRequired, smsConfigured: this.smsConfigured, user: this._user };
  },
  async _authenticate(path, body) {
    const sequence = ++this._sessionSequence;
    try {
      const data = await this.request(path, { method: 'POST', body: JSON.stringify(body) });
      if (sequence !== this._sessionSequence) return { success: false, message: '登录状态已变化，请重试' };
      this._user = data.user;
      this.hrFeatures = {};
      this._users = {};
      return { success: true, user: data.user, message: '操作成功' };
    } catch (error) { return { success: false, message: error.message }; }
  },
  _smsPayload(verification) {
    if (!verification) return {};
    return { smsCode: verification.smsCode, smsChallengeId: verification.smsChallengeId };
  },
  sendSmsCode(phone, purpose) { return this.request('sms-code', { method: 'POST', body: JSON.stringify({ phone, purpose }) }); },
  login(username, password, verification) { return this._authenticate('login', { username, password, ...this._smsPayload(verification) }); },
  register(phone, password, employee, verification) { return this._authenticate('register', { phone, password, employee, ...this._smsPayload(verification) }); },
  setupAdmin(password) { return this._authenticate('setup', { password }); },
  isLoggedIn() { return !!this._user; },
  currentUser() { return this._user; },
  isAdmin() { return !!this._user && this._user.role === 'admin'; },
  isLeader() { return !!this._user && this._user.role === 'leader'; },
  isBuildingSupport() { return !!this._user && this._user.role === 'building_support'; },
  isRegionalManager() { return !!this._user && this._user.role === 'region_manager'; },
  leaderBuildings() { return this.isLeader() ? (this._user.buildings || []).slice() : []; },
  supportBuildings() { return this.isBuildingSupport() ? (this._user.buildings || []).slice() : []; },
  _supportEmployee(id) {
    if (!this.isBuildingSupport()) return false;
    const building = typeof Store.getEmployeeBuilding === 'function' ? Store.getEmployeeBuilding(id) : (Store.getEmployees().find(e => String(e.id) === String(id)) || {}).building;
    return !!building && this.supportBuildings().includes(building);
  },
  regionalRegions() { return this.isRegionalManager() ? (this._user.regions || []).slice() : []; },
  _regionalEmployee(id) {
    if (!this.isRegionalManager()) return false;
    const region = typeof Store.getEmployeeRegion === 'function' ? Store.getEmployeeRegion(id) : (Store.getEmployees().find(e => String(e.id) === String(id)) || {}).region;
    return !!region && this.regionalRegions().includes(region);
  },
  canAccessEmployee(id) {
    if (!this._user) return false;
    if (this.isAdmin()) return true;
    if (this.isBuildingSupport() && this._supportEmployee(id)) return true;
    if (this.isRegionalManager() && this._regionalEmployee(id)) return true;
    if (this.isLeader()) {
      if (typeof Store.getEmployeeBuilding === 'function') {
        const building = Store.getEmployeeBuilding(id);
        return !!building && this.leaderBuildings().includes(building);
      }
      const employee = Store.getEmployees().find(e => String(e.id) === String(id));
      return !!employee && this.leaderBuildings().includes(employee.building || '');
    }
    return this._user.employeeId != null && String(this._user.employeeId) === String(id);
  },
  canManageEmployee(id) {
    if (this.isRegionalManager() || this.isBuildingSupport()) return this._user.employeeId != null && String(this._user.employeeId) === String(id);
    return this.canAccessEmployee(id);
  },
  canEditEmployeeProfile(id) {
    return this.isBuildingSupport() ? this._supportEmployee(id) || this.canManageEmployee(id) : this.canManageEmployee(id);
  },
  canEditBuildingLeave(record) {
    return this.isBuildingSupport() && !!record && this._supportEmployee(record.employeeId) && record.status === 'pending' &&
      (!record.approvalStage || record.approvalStage === 'leader') && (record.approvalHistory === undefined || Array.isArray(record.approvalHistory) && record.approvalHistory.length === 0);
  },
  canApproveEmployee(id) {
    if (this.isAdmin()) return true;
    if (this.isLeader()) return this.canAccessEmployee(id);
    return this._regionalEmployee(id);
  },
  canAccessPage(page) {
    if (!this._user || page === 'org') return false;
    if (page === 'workbench') return true;
    if (this.isBuildingSupport()) return page === 'training' ? !!this._user.employeeId && this.hrFeatures.training === true : ['employees', 'profile', 'attendance', 'leave', 'overtime', 'hours'].includes(page);
    if (page === 'recruitment' || page === 'training') return this.hrFeatures[page] === true;
    if (this.isAdmin()) return true;
    if (this.isLeader()) return ['dashboard', 'employees', 'attendance', 'leave', 'overtime', 'profile', 'hours', 'cost', 'performance', 'ai'].includes(page);
    if (this.isRegionalManager()) return ['profile', 'attendance', 'leave', 'overtime', 'hours'].includes(page);
    return ['profile', 'attendance', 'leave', 'overtime', 'hours'].includes(page);
  },
  roleLabel(role) { return ({ admin: '管理员', leader: '楼长', building_support: '综合岗', region_manager: '区域经理', user: '普通人员' })[role] || '普通人员'; },
  escape(value) {
    return String(value == null ? '' : value).replace(/[&<>"']/g, ch => ({ '&': '&amp;', '<': '&lt;', '>': '&gt;', '"': '&quot;', "'": '&#39;' })[ch]);
  },
  async logout() {
    const sequence = ++this._sessionSequence;
    if (typeof Store !== 'undefined' && Store._serverSyncReady) {
      try { await Store.flushServerSync(); } catch (_) { /* 保存失败已撤回，退出仍需清除服务端会话。 */ }
    }
    if (sequence !== this._sessionSequence) return;
    try {
      await this.request('logout', { method: 'POST', body: '{}' });
      if (sequence !== this._sessionSequence) return;
      this._user = null;
      this._users = {};
      if (typeof Store !== 'undefined') Store.clearSessionData();
      window.location.href = 'login.html';
    } catch (error) { App.toast(error.message, 'error'); }
  },
  renderLoginModal() { window.location.href = 'login.html'; },
  checkOrShowLogin() { if (this.isLoggedIn()) return true; this.renderLoginModal(); return false; },
  _getUsers() { return this._users; },
  async loadUsers() {
    if (!this.isAdmin()) throw new Error('仅管理员可管理账号');
    const data = await this.request('users');
    this._users = data.users || {};
    return this._users;
  },
  async saveUser(user) {
    if (!this.isAdmin()) throw new Error('仅管理员可管理账号');
    await this.request('users', { method: 'POST', body: JSON.stringify(user) });
    await this.loadUsers();
  },
  async deleteUser(username) {
    if (!this.isAdmin()) throw new Error('仅管理员可管理账号');
    await this.request('users/' + encodeURIComponent(username), { method: 'DELETE' });
    await this.loadUsers();
  },
  _updateUI() {
    const right = document.querySelector('.header-right');
    const old = document.querySelector('.header-logout-btn');
    if (old) old.remove();
    if (!right || !this._user) return;
    const group = document.createElement('div');
    group.className = 'header-logout-btn';
    group.style.cssText = 'display:flex;align-items:center;gap:8px;';
    const name = document.createElement('span');
    name.textContent = this._user.name + ' · ' + this.roleLabel(this._user.role);
    name.style.fontSize = '13px';
    const button = document.createElement('button');
    button.className = 'btn btn-outline btn-sm';
    button.textContent = '退出';
    button.onclick = () => this.logout();
    group.append(name, button);
    right.appendChild(group);
    const footer = document.getElementById('onlineCount');
    if (footer) footer.textContent = this._user.name + ' 已登录';
  },
  showChangePasswordModal() {
    if (!this.isLoggedIn()) return;
    const minimum = this.isAdmin() ? 12 : 8;
    App.openModal('修改密码',
      '<div class="form-group"><label>原密码</label><input type="password" class="form-control" id="oldPwd" autocomplete="current-password"></div>' +
      '<div class="form-group"><label>新密码（至少' + minimum + '位）</label><input type="password" class="form-control" id="newPwd" autocomplete="new-password"></div>' +
      '<div class="form-group"><label>确认新密码</label><input type="password" class="form-control" id="confirmPwd" autocomplete="new-password"></div>',
      '<button class="btn btn-primary" onclick="Auth._doChangePwd()">保存</button><button class="btn btn-outline" onclick="App.closeModal()">取消</button>');
  },
  async _doChangePwd() {
    const oldPassword = document.getElementById('oldPwd').value;
    const newPassword = document.getElementById('newPwd').value;
    const minimum = this.isAdmin() ? 12 : 8;
    if (newPassword.length < minimum) return App.toast('新密码至少' + minimum + '位', 'error');
    if (newPassword !== document.getElementById('confirmPwd').value) return App.toast('两次密码不一致', 'error');
    try {
      await this.request('password', { method: 'POST', body: JSON.stringify({ oldPassword, newPassword }) });
      App.closeModal();
      App.toast('密码已修改', 'success');
    } catch (error) { App.toast(error.message, 'error'); }
  },
  showUserManageModal() { if (this.isAdmin()) Permission.render(document.getElementById('pageContent')); }
};
