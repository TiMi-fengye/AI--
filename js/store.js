const Store = {
  _namespace: "personnel_management_",
  _performanceKey: "personnel_performance",
  _defaultOperator: "",
  _serverSyncTimer: null,
  _serverSyncReady: false,
  _serverHydrating: false,
  _syncPromise: null,
  _approvalPromise: null,
  _writeVersion: 0,
  _syncedVersion: 0,
  _sessionEpoch: 0,
  _snapshotLoadSequence: 0,
  _lastServerSnapshot: null,
  _compTimeHistory: [],
  _data: Object.create(null),
  _memoryOnly: false,
  _organizationSettings: null,
  _organizationPublicOnly: false,
  _organizationLoadSequence: 0,
  _buildingLeadersStatus: 'idle',

  // 组织配置独立于业务快照，仅保留当前身份可见的内存副本。
  async loadOrganizationSettings(publicOnly) {
    const sequence = ++this._organizationLoadSequence;
    const identity = this._organizationIdentity();
    this._buildingLeadersStatus = publicOnly ? 'idle' : 'loading';
    try {
      const response = await fetch(publicOnly ? '/api/organization/options' : '/api/organization/settings', { cache: 'no-store', credentials: 'same-origin' });
      const payload = await response.json();
      if (sequence !== this._organizationLoadSequence || identity !== this._organizationIdentity()) return null;
      if (!response.ok || payload.ok === false || !payload.options || typeof payload.options !== 'object' || Array.isArray(payload.options)) throw new Error(payload.message || '组织配置读取失败');
      const options = {};
      ['companies', 'personAttributes', 'workAttributes', 'positions', 'departments', 'statuses', 'buildings', 'regions', 'rooms'].forEach(key => {
        if (Object.prototype.hasOwnProperty.call(payload.options, key)) {
          if (!Array.isArray(payload.options[key])) throw new Error('组织配置格式无效');
          options[key] = this._uniqueOptionValues(payload.options[key]);
        }
      });
      const leaders = !publicOnly && Array.isArray(payload.buildingLeaders) ? payload.buildingLeaders.filter(item => item && typeof item === 'object').map(item => ({
        building: typeof item.building === 'string' ? item.building.trim() : '',
        leaders: Array.isArray(item.leaders) ? this._uniqueOptionValues(item.leaders).join('、') : typeof item.leaders === 'string' ? item.leaders.trim() : ''
      })).filter(item => item.building && item.leaders) : [];
      this._organizationSettings = { schemaVersion: 1, revision: payload.revision, options, buildingLeaders: leaders };
      this._organizationPublicOnly = !!publicOnly;
      this._buildingLeadersStatus = publicOnly ? 'idle' : 'ready';
      return this.getOrganizationSettings();
    } catch (error) {
      if (sequence !== this._organizationLoadSequence || identity !== this._organizationIdentity()) return null;
      this._buildingLeadersStatus = 'error';
      throw error;
    }
  },
  _uniqueOptionValues(values) {
    return [...new Set((Array.isArray(values) ? values : []).filter(value => typeof value === 'string').map(value => value.trim()).filter(Boolean))];
  },
  _organizationIdentity() {
    const user = typeof Auth !== 'undefined' && Auth.currentUser ? Auth.currentUser() : null;
    return user ? JSON.stringify([user.username, user.role, user.employeeId, user.buildings || [], user.regions || []]) : '';
  },
  getOrganizationSettings() {
    const result = this._organizationSettings ? this._cloneJsonValue(this._organizationSettings) : { schemaVersion: 1, options: {}, buildingLeaders: [] };
    result.buildingLeaders = this.getBuildingLeaders();
    if (typeof Auth !== 'undefined' && Auth.isLeader()) result.options.buildings = this.getPersonnelOptions('buildings');
    return result;
  },
  getPersonnelOptions(key) {
    const settings = this._organizationSettings;
    const configured = settings && settings.options[key] || [];
    const user = typeof Auth !== 'undefined' && Auth.currentUser ? Auth.currentUser() : null;
    if (key === 'buildings' && user && Auth.isLeader()) return this._uniqueOptionValues(Auth.leaderBuildings());
    const fields = { companies: 'company', personAttributes: 'personAttribute', workAttributes: 'workAttribute', positions: 'position', departments: 'department', statuses: 'status', buildings: 'building', regions: 'region', rooms: 'room' };
    if (settings && Object.prototype.hasOwnProperty.call(settings.options, key)) return this._uniqueOptionValues(configured);
    // 公开注册不能从同一浏览器遗留业务缓存推导选项。
    const records = user && !this._organizationPublicOnly ? this.getEmployees() : [];
    let values = configured.concat(fields[key] ? records.map(employee => employee[fields[key]]) : []);
    if (key === 'departments' && user && !this._organizationPublicOnly) values = values.concat(this.getDepartments());
    return this._uniqueOptionValues(values);
  },
  getBuildingLeaders() {
    if (this.getBuildingLeadersStatus() !== 'ready') return [];
    const leaders = this._organizationSettings && this._organizationSettings.buildingLeaders || [];
    const allowed = Auth.isLeader() ? Auth.leaderBuildings() : null;
    return leaders.filter(item => !allowed || allowed.includes(item.building)).map(item => ({ building: item.building, leaders: item.leaders }));
  },
  getBuildingLeadersStatus() {
    if (this._organizationPublicOnly || typeof Auth === 'undefined' || (!Auth.isAdmin() && !Auth.isLeader())) return 'idle';
    return this._buildingLeadersStatus;
  },

  init() {
    const list = this.getEmployees();
    if (!this.get("initialized")) this.set("initialized", true);
    if (list.length === 0) {
      const now = new Date().toISOString();
      this.set("employees", []);
    }
    if (!this.get("attendance")) this.set("attendance", []);
    if (!this.get("leave_requests")) this.set("leave_requests", []);
    if (!this.get("overtime")) this.set("overtime", []);
    if (!this.get("settlements")) this.set("settlements", []);
    if (!this.get("update_logs")) this.set("update_logs", []);
    if (!this.get("departments")) this.set("departments", []);
    // 迁移旧员工字段
    var _emps = this.getEmployees();
    var _changed = false;
    for (var _i = 0; _i < _emps.length; _i++) {
      var _e = _emps[_i];
      // 飞书绑定已停用，删除遗留身份字段，保留人员业务资料。
      ["feishuOpenId", "feishuUserId", "feishuUnionId"].forEach(function (field) {
        if (Object.prototype.hasOwnProperty.call(_e, field)) { delete _e[field]; _changed = true; }
      });
    }
    if (_changed) this.set("employees", _emps);
    this.refreshRates();
    this._updateStats();
  },

  // Copy JSON containers, not the bytes of immutable strings such as attachments.
  // Callers still receive detached arrays/objects and must explicitly set updates.
  _cloneJsonValue(value, ancestors) {
    if (value === null || typeof value === 'string' || typeof value === 'boolean') return value;
    if (typeof value === 'number') return Number.isFinite(value) ? value : null;
    if (typeof value === 'undefined' || typeof value === 'function' || typeof value === 'symbol') return undefined;
    if (typeof value === 'bigint') throw new TypeError('业务数据不能包含 BigInt');
    if (typeof value.toJSON === 'function') value = value.toJSON();
    if (value === null || typeof value !== 'object') return this._cloneJsonValue(value, ancestors);
    const parents = ancestors || new Set();
    if (parents.has(value)) throw new TypeError('业务数据不能包含循环引用');
    parents.add(value);
    try {
      if (Array.isArray(value)) return Array.from(value, item => { const result = this._cloneJsonValue(item, parents); return result === undefined ? null : result; });
      const result = {};
      for (const key of Object.keys(value)) {
        const item = this._cloneJsonValue(value[key], parents);
        if (item !== undefined) Object.defineProperty(result, key, { value: item, enumerable: true, writable: true, configurable: true });
      }
      return result;
    } finally { parents.delete(value); }
  },
  get(key) {
    if (this._memoryOnly && this._isServerDataKey(key)) return this._data[key] == null ? null : this._cloneJsonValue(this._data[key]);
    try { const raw = localStorage.getItem(this._namespace + key); return raw ? JSON.parse(raw) : null; } catch(e) { return null; }
  },
  set(key, value) {
    if (this._memoryOnly && this._isServerDataKey(key)) {
      const copy = this._cloneJsonValue(value);
      if (copy === undefined) throw new TypeError('业务数据格式无效');
      this._data[key] = copy;
    }
    else localStorage.setItem(this._namespace + key, JSON.stringify(value));
    if (this._serverSyncReady && !this._serverHydrating && this._isServerDataKey(key)) { this._writeVersion++; this._queueServerSync(); }
  },
  remove(key) {
    if (this._memoryOnly && this._isServerDataKey(key)) delete this._data[key];
    else localStorage.removeItem(this._namespace + key);
    if (this._serverSyncReady && !this._serverHydrating && this._isServerDataKey(key)) { this._writeVersion++; this._queueServerSync(); }
  },

  _isServerDataKey(key) {
    return ["initialized", "employees", "attendance", "leave_requests", "overtime", "settlements", "departments", "org_structure", "update_logs", "stats", "personnel_performance"].indexOf(key) >= 0;
  },

  _queueServerSync() {
    var self = this;
    if (typeof fetch !== "function") return;
    if (this._serverSyncTimer) clearTimeout(this._serverSyncTimer);
    this._serverSyncTimer = setTimeout(function() {
      self._serverSyncTimer = null;
      self.flushServerSync().catch(function(error) { if (typeof App !== 'undefined') App.toast(error.message, 'error'); });
    }, 700);
  },

  syncSnapshotToServer() { this._writeVersion++; return this.flushServerSync(); },

  async submitApproval(kind, id, decision) {
    if (!['overtime', 'leaveRequests'].includes(kind) || !Number.isSafeInteger(Number(id)) || Number(id) <= 0 || !['approved', 'rejected'].includes(decision)) throw new Error('审批参数无效');
    if (this._approvalPromise) throw new Error('另一项审批正在处理，请稍后');
    const epoch = this._sessionEpoch, identity = this._organizationIdentity();
    const current = () => epoch === this._sessionEpoch && identity === this._organizationIdentity();
    const sessionError = () => Object.assign(new Error('登录状态已变化，请重新登录后重试'), {sessionChanged: true});
    const pending = (async () => {
      await this.flushServerSync();
      if (!current()) throw sessionError();
      let response, payload;
      try {
        response = await fetch('/api/approvals/' + kind + '/' + Number(id), {
          method: 'POST', credentials: 'same-origin', cache: 'no-store',
          headers: {'Content-Type': 'application/json'}, body: JSON.stringify({decision, expectedRevision: this._revision})
        });
        payload = await response.json();
      } catch (error) {
        if (!current()) throw sessionError();
        try { await this.restoreFromServer(); } catch (_) {}
        if (!current()) throw sessionError();
        throw Object.assign(new Error('审批结果尚未确认，请刷新核对后再操作'), {approvalMayBeCommitted: true});
      }
      if (!current()) throw sessionError();
      if (!response.ok || payload.ok === false) {
        try { await this.restoreFromServer(); } catch (_) {}
        if (!current()) throw sessionError();
        throw Object.assign(new Error(payload.message || '审批失败，请刷新后重试'), {status: response.status});
      }
      try {
        if (await this.restoreFromServer() !== true) throw new Error('数据刷新未完成');
      } catch (error) {
        if (!current()) throw sessionError();
        throw Object.assign(new Error('审批已提交，最新数据加载失败，请刷新核对，不要重复提交'), {approvalMayBeCommitted: true});
      }
      if (!current()) throw sessionError();
      return payload;
    })();
    this._approvalPromise = pending;
    try { return await pending; }
    finally { if (this._approvalPromise === pending) this._approvalPromise = null; }
  },

  hasDeferredFile(employee, key) {
    return !Object.prototype.hasOwnProperty.call(employee, key) &&
      Array.isArray(employee._deferredFiles) && employee._deferredFiles.includes(key);
  },
  async readProfileFile(id, field) {
    const epoch = this._sessionEpoch, identity = this._organizationIdentity();
    const revision = this._revision, version = this._writeVersion, load = this._snapshotLoadSequence;
    const response = await fetch('/api/auth/profile-file?id=' + encodeURIComponent(id) +
      '&field=' + encodeURIComponent(field) + '&revision=' + encodeURIComponent(revision),
      { cache: 'no-store', credentials: 'same-origin' });
    const data = await response.json();
    if (epoch !== this._sessionEpoch || identity !== this._organizationIdentity() || version !== this._writeVersion ||
        load !== this._snapshotLoadSequence || revision !== this._revision) throw new Error('资料已变化，请重新操作');
    if (!response.ok || !data.ok || data.revision !== revision || typeof data.value !== 'string') throw new Error(data.message || '读取附件失败');
    return data.value;
  },
  _syncPayload(snapshot) {
    const saved = new Map((this._lastServerSnapshot?.employees || []).map(row => [row.id, row]));
    const employees = snapshot.employees.map(row => {
      const copy = { ...row }, old = saved.get(row.id);
      if (copy.resumeData === null && copy.resumeName === null) copy.resumeData = copy.resumeName = '';
      const keep = [];
      for (const key of ['resumeData', 'credentialData', '_resumeText']) {
        if (this.hasDeferredFile(row, key) || (old && row[key] && row[key] === old[key])) {
          keep.push(key);
          delete copy[key];
        }
      }
      if (keep.length) copy._deferredFiles = keep;
      else delete copy._deferredFiles;
      return copy;
    });
    return { ...snapshot, employees };
  },
  async flushServerSync() {
    if (!this._serverSyncReady) throw new Error('数据尚未加载完成，请稍后重试');
    if (this._serverSyncTimer) { clearTimeout(this._serverSyncTimer); this._serverSyncTimer = null; }
    if (this._syncPromise) return this._syncPromise;
    if (this._syncedVersion >= this._writeVersion) return true;
    const epoch = this._sessionEpoch;
    const identity = this._organizationIdentity();
    const current = () => epoch === this._sessionEpoch && identity === this._organizationIdentity();
    this._syncPromise = (async () => {
      try {
        while (this._syncedVersion < this._writeVersion) {
          if (!current()) throw new Error('登录状态已变化，请重新登录后重试');
          const version = this._writeVersion;
          const snapshot = this.exportSnapshot();
          const payload = this._syncPayload(snapshot);
          // Older backends must reject a partial form instead of treating it as a full replacement.
          const partial = payload.employees.some(row => row._deferredFiles);
          const response = await fetch(partial ? '/api/auth/profile-sync' : '/api/data/snapshot.json', {
            method: 'POST', credentials: 'same-origin',
            headers: { 'Content-Type': 'application/json', 'X-HR-Files': 'deferred-v1' }, body: JSON.stringify(payload)
          });
          const data = await response.json();
          if (!current()) throw new Error('登录状态已变化，请重新登录后重试');
          if (!response.ok || data.ok === false || data.status === 'error') throw new Error(data.message || '保存失败，请重试');
          if (data.user && typeof Auth !== 'undefined') { Auth._user = data.user; Auth._updateUI(); }
          this._lastServerSnapshot = { ...snapshot, revision: data.revision ?? snapshot.revision, compTimeHistory: this._compTimeHistory };
          if (data.revision != null) this._revision = data.revision;
          this._syncedVersion = version;
        }
        return true;
      } catch (error) {
        if (!current()) throw error;
        // 撤回被服务器拒绝的乐观更新，避免重试时重复提交申请。
        try { await this.restoreFromServer(); } catch (_) {
          if (this._lastServerSnapshot) this._hydrate(this._lastServerSnapshot);
        }
        this._syncedVersion = this._writeVersion;
        throw error;
      } finally { if (epoch === this._sessionEpoch) this._syncPromise = null; }
    })();
    return this._syncPromise;
  },

  _hydrate(snapshot) {
    this._serverHydrating = true;
    try {
      this.importSnapshot(snapshot);
      this._compTimeHistory = Array.isArray(snapshot.compTimeHistory) ? snapshot.compTimeHistory : [];
      this.set('initialized', true);
    }
    finally { this._serverHydrating = false; }
  },
  async restoreFromServer(expectedWriteVersion) {
    const sequence = ++this._snapshotLoadSequence;
    const epoch = this._sessionEpoch;
    const identity = this._organizationIdentity();
    const current = () => epoch === this._sessionEpoch && sequence === this._snapshotLoadSequence && identity === this._organizationIdentity() &&
      (expectedWriteVersion === undefined || this._writeVersion === expectedWriteVersion);
    const response = await fetch('/api/data/snapshot.json', { cache: 'no-store', credentials: 'same-origin', headers: { 'X-HR-Files': 'deferred-v1' } });
    if (!current()) return false;
    const payload = await response.json();
    if (!current()) return false;
    if (!response.ok || payload.ok === false) throw new Error(payload.message || '服务器数据读取失败');
    const snapshot = payload && Array.isArray(payload.employees) ? payload : { employees: [] };
    this._hydrate(snapshot);
    this._lastServerSnapshot = snapshot;
    this._revision = snapshot.revision;
    return true;
  },
  clearSessionData() {
    this._sessionEpoch++;
    this._snapshotLoadSequence++;
    this._serverSyncReady = false;
    this._syncPromise = null;
    this._approvalPromise = null;
    if (this._serverSyncTimer) clearTimeout(this._serverSyncTimer);
    this._serverSyncTimer = null;
    this._writeVersion = this._syncedVersion = 0;
    this._lastServerSnapshot = null;
    this._compTimeHistory = [];
    if (typeof CompTimeImport !== "undefined") CompTimeImport.reset();
    this._organizationSettings = null;
    this._organizationPublicOnly = false;
    this._organizationLoadSequence++;
    this._buildingLeadersStatus = 'idle';
    this._data = Object.create(null);
    this._employeeSource = this._employeeIndex = null;
    this._memoryOnly = true;
    if (typeof AI !== 'undefined') AI.messages = [];
    Object.keys(localStorage).filter(key => key.startsWith(this._namespace)).forEach(key => localStorage.removeItem(key));
    localStorage.removeItem(this._performanceKey);
    localStorage.removeItem('personnel_users');
    localStorage.removeItem('personnel_data_owner');
    sessionStorage.removeItem('personnel_auth_session');
  },

  /* ===== 员工数据 ===== */
  setOperator(name) { this._defaultOperator = name || ""; },
  getOperator() { return this._defaultOperator || ""; },

  /* ===== 操作人 ===== */
  getEmployees() { return this.get("employees") || []; },

  // Read only one immutable field for access checks; never clone all attachments.
  _lookupEmployee(id) {
    const employees = this._memoryOnly ? this._data.employees || [] : this.getEmployees();
    if (!this._memoryOnly) return employees.find(item => String(item.id) === String(id));
    if (this._employeeSource !== employees) {
      this._employeeSource = employees;
      this._employeeIndex = new Map();
      for (const employee of employees) {
        const key = String(employee.id);
        if (!this._employeeIndex.has(key)) this._employeeIndex.set(key, employee);
      }
    }
    return this._employeeIndex.get(String(id));
  },
  getEmployeeBuilding(id) {
    const employee = this._lookupEmployee(id);
    return employee && typeof employee.building === 'string' ? employee.building : null;
  },

  getEmployeeRegion(id) {
    const employee = this._lookupEmployee(id);
    return employee && typeof employee.region === 'string' ? employee.region : null;
  },

  _nextId(rows) { return rows.reduce(function(id, row) { return Math.max(id, Number(row.id || 0) + 1); }, Date.now()); },

  addEmployee(emp) {
    var es = this.getEmployees();
    emp.id = this._nextId(es);
    emp.createdAt = new Date().toISOString();
    if (!emp.joinDate) emp.joinDate = new Date().toISOString().split("T")[0];
    es.push(emp);
    this.set("employees", es);
    this.logPersonnelChange("add", emp);
    this.refreshRates();
    this._updateStats();
    return emp;
  },

  updateEmployee(id, data) {
    var es = this.getEmployees();
    for (var i = 0; i < es.length; i++) {
      if (es[i].id === id) {
        es[i] = Object.assign({}, es[i], data, {updatedAt: new Date().toISOString()});
        this.set("employees", es);
        this.logPersonnelChange("update", es[i]);
        this.refreshRates();
        this._updateStats();
        return es[i];
      }
    }
    return null;
  },

  deleteEmployee(id) {
    var removing = this.getEmployees().find(function(e){return e.id === id;});
    this.set("employees", this.getEmployees().filter(function(e){return e.id !== id;}));
    this.set("attendance", this.getAttendance().filter(function(r){return r.employeeId !== id;}));
    this.set("leave_requests", this.getLeaveRequests().filter(function(r){return r.employeeId !== id;}));
    this.set("overtime", this.getOvertime().filter(function(r){return r.employeeId !== id;}));
    if (removing) this.logPersonnelChange("remove", removing);
    this._clearSettlementCache();
    this._updateStats();
  },

  clearEmployees() {
    this.set("employees", []);
    this.set("attendance", []);
    this.set("leave_requests", []);
    this.set("overtime", []);
    this.set("settlements", []);
    this.set(this._performanceKey, []);
    this._updateStats();
  },

  clearEmployeesByRooms(rooms) {
    var self = this;
    var set = {};
    (rooms || []).forEach(function(r){ set[String(r).replace(/机房\s*$/, "").trim()] = true; });
    var kept = this.getEmployees().filter(function(emp){
      var room = String(emp.room || "").replace(/机房\s*$/, "").trim();
      return !set[room];
    });
    var removed = this.getEmployees().length - kept.length;
    if (removed > 0) {
      var ids = {};
      kept.forEach(function(emp){ ids[emp.id] = true; });
      this.set("employees", kept);
      this.set("attendance", this.getAttendance().filter(function(r){return ids[r.employeeId];}));
      this.set("leave_requests", this.getLeaveRequests().filter(function(r){return ids[r.employeeId];}));
      this.set("overtime", this.getOvertime().filter(function(r){return ids[r.employeeId];}));
      this._updateStats();
    }
    return removed;
  },

  /* 数据处理 */
  getUpdateLogs() { return this.get("update_logs") || []; },

  logPersonnelChange(action, employee) {
    var now = new Date();
    var date = now.toISOString().slice(0, 10);
    var logs = this.getUpdateLogs();
    logs.unshift({
      id: Date.now(),
      date: date,
      yearMonth: date.slice(0, 7),
      operator: this.getOperator(),
      action: action,
      employeeName: (employee && employee.name) || "",
      building: (employee && employee.building) || "",
      late: now.getDate() > 10,
      createdAt: now.toISOString()
    });
    this.set("update_logs", logs.slice(0, 500));
  },

  getMonthUpdateLogs() {
    var ym = new Date().toISOString().slice(0, 7);
    return this.getUpdateLogs().filter(function(item){ return item.yearMonth === ym; });
  },

  getLateUpdateCount() {
    var ym = new Date().toISOString().slice(0, 7);
    return this.getUpdateLogs().filter(function(item){ return item.yearMonth === ym && item.late; }).length;
  },

  /* 数据处理 */
  getAttendance() { return this.get("attendance") || []; },
  addAttendance(r) { var a = this.getAttendance(); r.id = this._nextId(a); a.push(r); this.set("attendance", a); this._updateStats(); return r; },
  updateAttendance(id, d) { var a = this.getAttendance(); for(var i=0;i<a.length;i++){if(a[i].id===id){a[i]=Object.assign({},a[i],d);this.set("attendance",a);return a[i];}} return null; },
  deleteAttendance(id) { this.set("attendance", this.getAttendance().filter(function(a){return a.id!==id;})); this._updateStats(); },

  /* ===== 鐠囧嘲浜?===== */
  getLeaveRequests() { return this.get("leave_requests") || []; },

  isCompensatoryLeave(record) {
    if (!record) return false;
    var type = String(record.type || "").toLowerCase();
    return type === "compensatory" || type === "timeoff" || type === "调休" || type.indexOf("调休") >= 0;
  },

  isCompensatoryOvertime(record) {
    return !!record && String(record.overtimeType || "fee") === "compensatory";
  },

  isShiftLeave(record) {
    if (!record) return false;
    var type = String(record.type || "").toLowerCase();
    return type === "shift" || type === "substitute" || type === "替班请假" || type.indexOf("替班") >= 0;
  },

  getCompTimeHistory(employeeId) {
    const rows = this._compTimeHistory.filter(row => employeeId == null || row.employeeId === employeeId);
    const cutoffs = new Map(rows.filter(row => row.type === "opening").map(row => [row.employeeId, row.date]));
    return rows.map(row => ({
      ...row,
      counted: row.type === "opening" || !cutoffs.has(row.employeeId) || row.date > cutoffs.get(row.employeeId)
    }));
  },

  getTimeBalance(employeeId) {
    var self = this;
    var ot = this.getOvertime().filter(function(o) {
      return o.status === "approved" && self.isCompensatoryOvertime(o) && (employeeId == null || o.employeeId === employeeId);
    });
    var leaves = this.getLeaveRequests().filter(function(l) {
      return l.status === "approved" && self.isCompensatoryLeave(l) && (employeeId == null || l.employeeId === employeeId);
    });
    var overtimeHours = ot.reduce(function(sum, o) { return sum + (parseFloat(o.hours) || 0); }, 0);
    var compensatoryHours = leaves.reduce(function(sum, l) { return sum + (parseFloat(l.hours) || 0); }, 0);
    const history = this.getCompTimeHistory(employeeId);
    let openingHours = 0;
    for (const row of history) {
      if (!row.counted) continue;
      if (row.type === "opening") openingHours += row.hours;
      if (row.type === "earned") overtimeHours += row.hours;
      if (row.type === "used") compensatoryHours += row.hours;
    }
    const precision = history.length || ot.some(r => r.requestImport) || leaves.some(r => r.requestImport) ? 2 : 1;
    return {
      overtimeHours: Number(overtimeHours.toFixed(precision)),
      compensatoryHours: Number(compensatoryHours.toFixed(precision)),
      remainingHours: Number(Math.max(0, openingHours + overtimeHours - compensatoryHours).toFixed(precision)),
      ...(history.some(row => row.type === "opening") ? { openingHours: Number(openingHours.toFixed(2)) } : {})
    };
  },

  addLeaveRequest(l) {
    var lv = this.getLeaveRequests();
    l.id = this._nextId(lv);
    l.createdAt = new Date().toISOString();
    l.status = l.status || "pending";
    if (this.isCompensatoryLeave(l)) l.hours = parseFloat(l.hours) || 0;
    var emp = this.getEmployees().find(function(e){return e.id===l.employeeId;});
    this._applyLeaveCost(l, emp);
    lv.push(l);
    this.set("leave_requests", lv);
    this._updateStats();
    this._clearSettlementCache();
    return l;
  },

  updateLeaveRequest(id, d) {
    var lv = this.getLeaveRequests();
    for(var i=0;i<lv.length;i++){
      if(lv[i].id===id){
        lv[i]=Object.assign({},lv[i],d);
        if (this.isCompensatoryLeave(lv[i])) lv[i].hours = parseFloat(lv[i].hours) || 0;
        var emp = this.getEmployees().find(function(e){return e.id===lv[i].employeeId;});
        this._applyLeaveCost(lv[i], emp);
        this.set("leave_requests",lv);
        this._clearSettlementCache();
        return lv[i];
      }
    }
    return null;
  },

  deleteLeaveRequest(id) { this.set("leave_requests", this.getLeaveRequests().filter(function(l){return l.id!==id;})); this._updateStats(); this._clearSettlementCache(); },

  _applyLeaveCost(record, emp) {
    if (this.isCompensatoryLeave(record) || this.isShiftLeave(record)) {
      record.lvDeduct = 0;
      record.lvRate = "";
      return;
    }
    var cfg = this._getLeaveDeductConfig(emp);
    var days = parseInt(record.days) || 0;
    if (cfg) {
      record.lvDeduct = parseFloat((days * cfg.hoursPerDay * cfg.rate).toFixed(2));
      record.lvRate = cfg.rate.toFixed(2) + "\u5143/h\u00d7" + cfg.hoursPerDay + "h/\u5929";
    } else {
      record.lvDeduct = 0;
      record.lvRate = "";
    }
  },

  /* 加班、请假费用结算 */
  getOvertime() { return this.get("overtime") || []; },

  addOvertime(r) {
    var ot = this.getOvertime();
    r.id = this._nextId(ot);
    r.createdAt = new Date().toISOString();
    r.status = r.status || "pending";
    r.overtimeType = r.overtimeType === "compensatory" ? "compensatory" : "fee";
    var emp = this.getEmployees().find(function(e){return e.id===r.employeeId;});
    this._applyOvertimeCost(r, emp);
    ot.push(r);
    this.set("overtime", ot);
    this._updateStats();
    this._clearSettlementCache();
    return r;
  },

  updateOvertime(id, d) {
    var ot = this.getOvertime();
    for(var i=0;i<ot.length;i++){
      if(ot[i].id===id){
        ot[i]=Object.assign({},ot[i],d);
        ot[i].overtimeType = ot[i].overtimeType === "compensatory" ? "compensatory" : "fee";
        var emp = this.getEmployees().find(function(e){return e.id===ot[i].employeeId;});
        this._applyOvertimeCost(ot[i], emp);
        this.set("overtime",ot);
        this._clearSettlementCache();
        return ot[i];
      }
    }
    return null;
  },

  deleteOvertime(id) { this.set("overtime", this.getOvertime().filter(function(o){return o.id!==id;})); this._updateStats(); this._clearSettlementCache(); },

  _applyOvertimeCost(record, emp) {
    if (this.isCompensatoryOvertime(record)) {
      record.otPay = 0;
      record.otRate = "调休加班";
      return;
    }
    var rate = this._getFixedOtRate(emp);
    var hours = parseFloat(record.hours) || 0;
    if (rate > 0) {
      record.otPay = parseFloat((hours * rate).toFixed(2));
      record.otRate = rate.toFixed(2) + "元/h";
    } else {
      record.otPay = 0;
      record.otRate = rate.toFixed(2) + "元/h";
    }
  },

  /* ===== 缂佹挾鐣?===== */
  getSettlements() { return this.get("settlements") || []; },
  addSettlement(s) { var st = this.getSettlements(); s.id = Date.now(); s.createdAt = new Date().toISOString(); st.push(s); this.set("settlements", st); return s; },
  deleteSettlement(id) { this.set("settlements", this.getSettlements().filter(function(s){return s.id!==id;})); },
  deleteSettlementByMonth(yearMonth) { this.set("settlements", this.getSettlements().filter(function(s){return s.yearMonth!==yearMonth;})); },

  getOrCalcSettlement(ym) {
    var s = this.getSettlements().find(function(sv){return sv.yearMonth===ym;});
    // 数据迁移与兼容处理
    if (s && s.settlementType === "overtime_leave" && s.settlementVersion === 2) return s;
    if (s) this.deleteSettlement(s.id);
    return this._calcSettlement(ym);
  },

  /* 数据处理 */
  getDepartments() { return this.get("departments") || []; },
  addDepartment(d) { var depts = this.getDepartments(); if(depts.indexOf(d)<0){depts.push(d);this.set("departments",depts);} },
  getOrgStructure() { return this.get("org_structure") || {id:1,name:"示例组织",type:"company",children:[]}; },
  saveOrgStructure(t) { this.set("org_structure", t); },
  getOrgEmployeeCounts() { var c=Object.create(null);this.getEmployees().forEach(function(e){if(e.department)c[e.department]=(c[e.department]||0)+1;});return c; },
  getEmployeesByDepartment(d){return this.getEmployees().filter(function(e){return e.department===d;});},
  _findNodeById(t,i){if(t.id===i)return t;if(t.children){for(var j=0;j<t.children.length;j++){var f=this._findNodeById(t.children[j],i);if(f)return f;}}return null;},
  _findParent(t,i){if(!t.children)return null;for(var j=0;j<t.children.length;j++){if(t.children[j].id===i)return t;var f=this._findParent(t.children[j],i);if(f)return f;}return null;},
  getOrgStructure() { return this.get("org_structure") || {id:1,name:"示例组织",type:"company",children:[]}; },
  getOrgStructure() { return this.get("org_structure") || {id:1,name:"示例组织",type:"company",children:[]}; },
  getOrgStructure() { return this.get("org_structure") || {id:1,name:"示例组织",type:"company",children:[]}; },

  getStats() { return this.get("stats") || {totalEmployees:0,todayPresent:0,todayAbsent:0,pendingLeave:0,todayOTHours:0,monthOTHours:0}; },


  // 数据迁移与兼容处理
  // Public package intentionally leaves compensation rates empty. Configure locally.
  _otFixedRates: [],
  _isOutsourced(e) {
    if (!e || !e.company) return false;
    var company = String(e.company).trim();
    return company === "外包单位";
  },
  _getFixedOtRate(e) {
    if (!e || !e.position || !this._isOutsourced(e)) return 0;
    for (var i = 0; i < this._otFixedRates.length; i++) {
      var r = this._otFixedRates[i];
      if (String(e.position).indexOf(r.position) >= 0) return r.rate;
    }
    return 0;
  },
  _leaveDeductRates: [],
  _getLeaveDeductConfig(e) {
    if (!e || !this._isOutsourced(e)) return null;
    for (var i = 0; i < this._leaveDeductRates.length; i++) {
      if (String(e.company).indexOf(this._leaveDeductRates[i].company) >= 0) return this._leaveDeductRates[i];
    }
    return null;
  },

  /** 费用和数据处理 */
  refreshRates() {
    var self = this;
    var emps = this.getEmployees();
    const employeesById = new Map();
    for (const emp of emps) if (!employeesById.has(emp.id)) employeesById.set(emp.id, emp);
    function empOf(id) { return employeesById.get(id); }
    var ot = this.getOvertime();
    var otChanged = false;
    for (var i = 0; i < ot.length; i++) {
      var before = ot[i].otPay + "|" + ot[i].otRate;
      this._applyOvertimeCost(ot[i], empOf(ot[i].employeeId));
      if (before !== ot[i].otPay + "|" + ot[i].otRate) otChanged = true;
    }
    if (otChanged) this.set("overtime", ot);
    var lv = this.getLeaveRequests();
    var lvChanged = false;
    for (var j = 0; j < lv.length; j++) {
      var b2 = lv[j].lvDeduct + "|" + lv[j].lvRate;
      this._applyLeaveCost(lv[j], empOf(lv[j].employeeId));
      if (b2 !== lv[j].lvDeduct + "|" + lv[j].lvRate) lvChanged = true;
    }
    if (lvChanged) this.set("leave_requests", lv);
    this._clearSettlementCache();
    return { overtime: otChanged, leave: lvChanged };
  },

  /* 加班、请假费用结算 */
  _calcSettlement(yearMonth) {
    var emps = this.getEmployees();
    var otList = this.getOvertime();
    var lvList = this.getLeaveRequests();
    var records = [];
    for (var i = 0; i < emps.length; i++) {
      var e = emps[i];
      var monthOT = otList.filter(function(o){return o.employeeId === e.id && o.date && o.date.indexOf(yearMonth) === 0 && o.status === "approved" && String(o.overtimeType || "fee") !== "compensatory";});
      var otHours = monthOT.reduce(function(sv,o){return sv + (parseFloat(o.hours)||0);}, 0);
      var fixedOtRate = this._getFixedOtRate(e);
      var otPay = 0;
      var otRateLabel = "";
      if (fixedOtRate > 0) {
        otPay = otHours * fixedOtRate;
        otRateLabel = fixedOtRate.toFixed(2) + "元/h";
      }
      var monthLV = lvList.filter(function(l){return l.employeeId === e.id && l.status === "approved" && l.startDate && l.startDate.indexOf(yearMonth) === 0 && !this.isCompensatoryLeave(l) && !this.isShiftLeave(l);}, this);
      var lvDays = monthLV.reduce(function(sv,l){return sv + (parseInt(l.days)||0);}, 0);
      var leaveCfg = this._getLeaveDeductConfig(e);
      var lvDeduct = 0, lvHours = 0, lvRateLabel = "";
      if (leaveCfg) {
        lvHours = lvDays * leaveCfg.hoursPerDay;
        lvDeduct = lvHours * leaveCfg.rate;
        lvRateLabel = leaveCfg.rate.toFixed(2) + "元/h×" + leaveCfg.hoursPerDay + "h/天";
      }
      var feeBalance = otPay - lvDeduct;
      records.push({
        employeeId: e.id, name: e.name, department: e.department, position: e.position,
        building: e.building || "", company: e.company || "",
        otHours: parseFloat(otHours.toFixed(monthOT.some(r => r.requestImport) ? 2 : 1)), otPay: parseFloat(otPay.toFixed(2)),
        lvDays: lvDays, lvHours: parseFloat(lvHours.toFixed(1)), lvDeduct: parseFloat(lvDeduct.toFixed(2)),
        otRate: otRateLabel, lvRate: lvRateLabel, feeBalance: parseFloat(feeBalance.toFixed(2))
      });
    }
    var totalOtPay = records.reduce(function(sv,r){return sv + r.otPay;}, 0);
    var totalLvDeduct = records.reduce(function(sv,r){return sv + r.lvDeduct;}, 0);
    var totalFee = totalOtPay - totalLvDeduct;
    var settlement = { settlementType: "overtime_leave", settlementVersion: 2, yearMonth: yearMonth, totalEmployees: emps.length,
      totalOtPay: parseFloat(totalOtPay.toFixed(2)), totalLvDeduct: parseFloat(totalLvDeduct.toFixed(2)),
      totalFee: parseFloat(totalFee.toFixed(2)), records: records, createdAt: new Date().toISOString() };
    this.addSettlement(settlement);
    return settlement;
  },

  _clearSettlementCache() { this.remove("settlements"); },

  /* ===== 婢跺洣鍞?/ 閺夆晜锚鐢?===== */
  exportSnapshot() {
    var performance = [];
    try { performance = this.get(this._performanceKey) || JSON.parse(localStorage.getItem(this._performanceKey)) || []; } catch(e) {}
    return {
      employees: this.getEmployees(),
      attendance: this.getAttendance(),
      leaveRequests: this.getLeaveRequests(),
      overtime: this.getOvertime(),
      settlements: this.getSettlements(),
      departments: this.getDepartments(),
      orgStructure: this.getOrgStructure(),
      updateLogs: this.getUpdateLogs(),
      performance: performance,
      exportedAt: new Date().toISOString(),
      revision: this._revision
    };
  },

  importSnapshot(d) {
    if (!d || !Array.isArray(d.employees)) return false;
    this.set("employees", d.employees);
    this.set("attendance", Array.isArray(d.attendance) ? d.attendance : []);
    this.set("leave_requests", Array.isArray(d.leaveRequests) ? d.leaveRequests : []);
    this.set("overtime", Array.isArray(d.overtime) ? d.overtime : []);
    this.set("settlements", Array.isArray(d.settlements) ? d.settlements : []);
    this.set("departments", Array.isArray(d.departments) ? d.departments : []);
    this.set("org_structure", d.orgStructure || { id: 1, name: '组织', type: 'company', children: [] });
    this.set("update_logs", Array.isArray(d.updateLogs) ? d.updateLogs : []);
    this.set(this._performanceKey, Array.isArray(d.performance) ? d.performance : []);
    this._updateStats();
    return true;
  },

  _updateStats() {
    var es = this.getEmployees();
    var at = this.getAttendance();
    var today = new Date().toISOString().split("T")[0];
    var ym = today.slice(0, 7);
    var td = at.filter(function(a){return a.date===today;});
    var monthOt = this.getOvertime().filter(function(o){ return o.date && o.date.indexOf(ym) === 0; });
    this.set("stats", {
      totalEmployees: es.length,
      todayPresent: td.filter(function(a){return a.status==="present"||a.status==="late";}).length,
      todayAbsent: td.filter(function(a){return a.status==="absent";}).length,
      pendingLeave: this.getLeaveRequests().filter(function(l){return l.status==="pending";}).length,
      todayOTHours: 0,
      monthOTHours: monthOt.reduce(function(sum,o){return sum + (parseFloat(o.hours)||0);}, 0)
    });
  }
};
