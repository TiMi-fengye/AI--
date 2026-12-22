/** 请假申请与审批，普通人员只查看和提交自己的申请。 */
const Leave = {
  _statusFilter: '',
  _saving: false,
  _guidanceKey: '',
  _notificationSequence: 0,
  _notificationEvents: [],
  _notificationRetrying: false,
  _types: {leave:'请假',compensatory:'调休请假',shift:'替班请假',statutoryAnnual:'法定年假',welfareAnnual:'福利年假',paidSick:'带薪病假',annual:'年假（外包人员）',sick:'病假（外包人员）',personal:'事假',marriage:'婚假',maternity:'产假',other:'其他'},
  _escape(v) { return String(v == null ? '' : v).replace(/&/g,'&amp;').replace(/</g,'&lt;').replace(/>/g,'&gt;').replace(/"/g,'&quot;').replace(/'/g,'&#39;'); },
  _minuteValue(value) {
    var match=/^(\d{4})-(\d{2})-(\d{2})T(\d{2}):(\d{2})$/.exec(value||'');
    if (!match || Number(match[1])<1) return NaN;
    var parts=match.slice(1).map(Number), date=new Date(0);
    // Compare wall-clock components without converting the selected time zone.
    date.setUTCFullYear(parts[0],parts[1]-1,parts[2]);
    date.setUTCHours(parts[3],parts[4],0,0);
    if (date.getUTCFullYear()!==parts[0] || date.getUTCMonth()+1!==parts[1] || date.getUTCDate()!==parts[2] || date.getUTCHours()!==parts[3] || date.getUTCMinutes()!==parts[4]) return NaN;
    return date.getTime();
  },
  _currentMinute() {
    var now=new Date(), pad=function(value) { return String(value).padStart(2,'0'); };
    return now.getFullYear()+'-'+pad(now.getMonth()+1)+'-'+pad(now.getDate())+'T'+pad(now.getHours())+':'+pad(now.getMinutes());
  },
  _formatDateTime(value) {
    // Historical date-only requests have no recorded time to reconstruct.
    return String(value||'-').replace(/^(\d{4}-\d{2}-\d{2})T(\d{2}:\d{2})$/,'$1 $2');
  },
  _isRegionalManager() { return typeof Auth.isRegionalManager==='function' && Auth.isRegionalManager(); },
  _isBuildingSupport() { return typeof Auth.isBuildingSupport==='function' && Auth.isBuildingSupport(); },
  _isManager() { return Auth.isAdmin() || Auth.isLeader() || this._isRegionalManager(); },
  _employees() { return Store.getEmployees().filter(function(e) { return Auth.canAccessEmployee(e.id); }); },
  _records() {
    var ids=new Set(this._employees().map(function(e) { return Number(e.id); }));
    return Store.getLeaveRequests().filter(function(r) { return ids.has(Number(r.employeeId)); });
  },
  _canApply(id) {
    var u=Auth.currentUser();
    return !!u && this._canView(id) && (Auth.isAdmin() || Auth.isLeader() || Number(u.employeeId)===Number(id));
  },
  _canView(id) { return this._employees().some(function(e) { return Number(e.id)===Number(id); }); },
  _canManage(r) { return !!r && (Auth.isAdmin() || Auth.isLeader()) && this._canApply(r.employeeId) && Auth.canManageEmployee(r.employeeId); },
  _canEdit(r) { return typeof Auth.canEditBuildingLeave==='function' && Auth.canEditBuildingLeave(r) && this._canView(r.employeeId); },
  _canDelete(r) { return !!r && Auth.isAdmin() && this._canManage(r); },
  _approvalStage(r) { return r.status==='pending' ? (r.approvalStage || 'leader') : 'complete'; },
  _canApprove(r) {
    if (!r || r.status!=='pending' || !this._canView(r.employeeId)) return false;
    var stage=this._approvalStage(r), inScope=typeof Auth.canApproveEmployee==='function' ? Auth.canApproveEmployee(r.employeeId) : this._canManage(r);
    return inScope && ((stage==='leader' && (Auth.isAdmin() || Auth.isLeader())) || (stage==='regional' && (Auth.isAdmin() || this._isRegionalManager())));
  },
  _statusLabel(r) {
    if (r.status==='pending') return ({leader:'待楼长审批',regional:'待区域经理终审'})[this._approvalStage(r)] || '审批阶段待核对';
    return r.status==='approved' ? (r.approvalStage==='complete'?'最终批准':'已批准') : r.status==='rejected'?'已拒绝':'-';
  },
  _canViewNotifications(r) {
    var inScope=!!r && (typeof Auth.canApproveEmployee==='function' ? Auth.canApproveEmployee(r.employeeId) : this._canManage(r));
    return inScope && this._isManager() && this._canView(r.employeeId) && r.status==='approved' && ['compensatory','shift'].includes(r.type);
  },
  _notificationLabel(notification) {
    if (!notification) return '暂无短信通知记录';
    if (notification.status==='sent') return '已提交短信平台，实际送达请核实';
    if (notification.status==='pending') return '短信通知待处理';
    if (notification.status==='uncertain') return '短信提交结果不确定，请管理员核实后处理，避免重复发送';
    if (notification.status==='blocked') return ({sms_not_configured:'短信服务待配置，通知尚未发送',no_region_manager:'未分配区域经理，通知尚未发送',manager_phone_missing:'区域经理未填写通知手机号，通知尚未发送',manager_scope_changed:'区域经理授权范围已变化，通知尚未发送'})[notification.reason] || '短信通知发送受阻，请管理员核查';
    return '短信通知状态待核对';
  },
  _notificationIdentity() {
    var user=Auth.currentUser();
    return JSON.stringify([Store._sessionEpoch,user&&user.username,user&&user.role,user&&user.employeeId,user&&user.buildings,user&&user.regions]);
  },
  async _notificationRequest(path,options) {
    var identity=this._notificationIdentity();
    var response=await fetch('/api/approvals/notifications'+path,Object.assign({credentials:'same-origin',cache:'no-store'},options||{}));
    var result=await response.json();
    if (identity!==this._notificationIdentity()) throw new Error('登录状态已变化，请重新登录后查看');
    if (!response.ok || result.ok===false) throw new Error(result.message||'短信通知状态读取失败');
    return result;
  },
  _renderNotifications(id,notifications) {
    var self=this;
    if (!notifications.length) return '<p>暂无短信通知记录；历史已批准申请不会自动补发短信。</p>';
    return notifications.map(function(event,index) {
      var retry=Auth.isAdmin() && event.status==='blocked' ? '<button class="btn btn-outline btn-sm" onclick="Leave.retryNotification('+Number(id)+','+index+')">重试通知</button>' : '';
      return '<div style="margin-bottom:12px;"><p>'+self._escape(self._notificationLabel(event))+'</p>'+retry+'</div>';
    }).join('');
  },
  async showNotifications(id) {
    var record=Store.getLeaveRequests().find(function(row) { return Number(row.id)===Number(id); });
    if (!this._canViewNotifications(record)) { this._deny(); return; }
    var sequence=++this._notificationSequence, identity=this._notificationIdentity();
    this._notificationEvents=[];
    App.openModal('区域经理短信通知','<div id="leaveNotificationContent" role="status">正在读取通知状态…</div>','<button class="btn btn-outline" onclick="App.closeModal()">关闭</button>');
    var content=document.getElementById('leaveNotificationContent');
    if (!content) return;
    try {
      var result=await this._notificationRequest('?kind=leaveRequests&id='+encodeURIComponent(record.id));
      if (sequence!==this._notificationSequence || identity!==this._notificationIdentity() || document.getElementById('leaveNotificationContent')!==content) return;
      this._notificationEvents=Array.isArray(result.notifications)?result.notifications.filter(function(event) { return event && event.kind==='leaveRequests' && Number(event.recordId)===Number(id); }):[];
      content.innerHTML=this._renderNotifications(id,this._notificationEvents);
    } catch (error) {
      if (sequence===this._notificationSequence && identity===this._notificationIdentity() && document.getElementById('leaveNotificationContent')===content) content.textContent=error.message||'短信通知状态读取失败';
    }
  },
  async retryNotification(id,index) {
    if (this._notificationRetrying) return;
    var record=Store.getLeaveRequests().find(function(row) { return Number(row.id)===Number(id); }), event=this._notificationEvents[index];
    if (!Auth.isAdmin() || !this._canViewNotifications(record) || !event || event.status!=='blocked' || Number(event.recordId)!==Number(id)) { this._deny(); return; }
    if (!App.confirm('确认在修正短信配置或区域经理资料后重试此通知？')) return;
    this._notificationRetrying=true;
    var identity=this._notificationIdentity(), sequence=this._notificationSequence, content=document.getElementById('leaveNotificationContent');
    try {
      await this._notificationRequest('/'+encodeURIComponent(event.id)+'/retry',{method:'POST',headers:{'Content-Type':'application/json'},body:'{}'});
      if (identity===this._notificationIdentity() && sequence===this._notificationSequence && content && document.getElementById('leaveNotificationContent')===content) await this.showNotifications(id);
    } catch (error) { if (identity===this._notificationIdentity()) App.toast(error.message||'通知重试失败，请核查状态','error'); }
    finally { this._notificationRetrying=false; }
  },
  _deny() { App.toast('无权操作该人员的请假记录','error'); },
  _refresh() {
    if (App.currentPage==='attendance') { Attendance._activeTab='leave'; App.navigate('attendance'); }
    else App.navigate('leave');
  },
  setStatusFilter(value) { this._statusFilter=value; this._refresh(); },
  render(container) {
    var records=this._records(), employees=this._employees();
    var canApply=employees.some(function(employee) { return Leave._canApply(employee.id); });
    container.innerHTML='<div style="display:flex;gap:12px;margin-bottom:16px;flex-wrap:wrap;align-items:center;"><h3>'+(this._isBuildingSupport()?'本楼栋请休假':this._isManager()?'请假申请':'我的请假申请')+'</h3>'+(canApply?'<button class="btn btn-primary" onclick="Leave.showApplyModal()">+ 申请请假</button>':'')+
      (Auth.isAdmin() && typeof RequestImport !== 'undefined' ? RequestImport.button('leaveRequests') : '')+'</div>'+
      (this._isBuildingSupport()?'<p style="margin-bottom:16px;color:var(--text-light);">可维护本楼栋待楼长审批的请休假内容；人员、审批状态和审批历史保持不变。已进入区域审批或已完成的申请不能编辑。</p>':'')+
      '<div class="stats-grid" style="grid-template-columns:repeat(auto-fit,minmax(130px,1fr));">'+
      '<div class="stat-card info"><div class="stat-label">申请数量</div><div class="stat-value">'+records.length+'</div></div>'+
      '<div class="stat-card warning"><div class="stat-label">待审批</div><div class="stat-value">'+records.filter(function(r) { return r.status==='pending'; }).length+'</div></div>'+
      '<div class="stat-card success"><div class="stat-label">已批准</div><div class="stat-value">'+records.filter(function(r) { return r.status==='approved'; }).length+'</div></div></div>'+
      '<div class="card"><div class="card-header"><h3>请假记录</h3><select aria-label="按请假状态筛选" class="form-control" style="max-width:150px;" onchange="Leave.setStatusFilter(this.value)">'+
      [['','全部状态'],['pending','待审批'],['approved','已批准'],['rejected','已拒绝']].map(function(pair) { return '<option value="'+pair[0]+'"'+(pair[0]===Leave._statusFilter?' selected':'')+'>'+pair[1]+'</option>'; }).join('')+'</select></div><div class="card-body">'+this._renderTable(records,employees)+'</div></div>';
  },
  _renderTable(records,employees) {
    var self=this, manager=this._isManager() || this._isBuildingSupport();
    var filtered=records.filter(function(r) { return self._canView(r.employeeId) && employees.some(function(e) { return Number(e.id)===Number(r.employeeId); }) && (!self._statusFilter||r.status===self._statusFilter); }).slice().sort(function(a,b) { return b.id-a.id; });
    if (!filtered.length) return '<div class="empty-state"><div class="empty-icon">📋</div><p>暂无请假记录</p></div>';
    var types=this._types;
    var rows=filtered.map(function(r) {
      var e=employees.find(function(e) { return Number(e.id)===Number(r.employeeId); }), controls='';
      if (self._canApprove(r)) controls='<button class="btn btn-success btn-sm" onclick="Leave.approve('+Number(r.id)+')">'+(self._approvalStage(r)==='regional'?'终审批准':['compensatory','shift'].includes(r.type)?'批准并通知':['statutoryAnnual','welfareAnnual','paidSick'].includes(r.type)?'初审通过':'批准')+'</button> <button class="btn btn-danger btn-sm" onclick="Leave.reject('+Number(r.id)+')">拒绝</button>';
      if (self._canEdit(r)) controls+=(controls?' ':'')+'<button class="btn btn-outline btn-sm" onclick="Leave.showEditModal('+Number(r.id)+')">编辑请休假</button>';
      if (self._canDelete(r)) controls+=(controls?' ':'')+'<button class="btn btn-danger btn-sm" onclick="Leave.delete('+Number(r.id)+')">删除</button>';
      if (self._canViewNotifications(r)) controls+=(controls?' ':'')+'<button class="btn btn-outline btn-sm" onclick="Leave.showNotifications('+Number(r.id)+')">短信通知</button>';
      var duration=Store.isCompensatoryLeave(r)?(Number(r.hours)||0).toFixed(r.requestImport ? 2 : 1)+'h':(Number(r.days)||0)+'天';
      return '<tr><td>#'+self._escape(r.id)+'</td><td>'+self._escape(e.name)+'</td>'+(manager?'<td>'+self._escape(e.department||'-')+'</td>':'')+'<td>'+self._escape(types[r.type]||r.type)+'</td><td>'+self._escape(self._formatDateTime(r.startDate))+' ~ '+self._escape(self._formatDateTime(r.endDate))+'</td><td>'+duration+'</td><td>'+self._escape(r.reason||'-')+'</td><td>'+self._escape(self._statusLabel(r))+(r.requestImport?'<small style="display:block;color:var(--text-light);">历史导入</small>':'')+'</td>'+(manager?'<td>'+(controls||'-')+'</td>':'')+'</tr>';
    }).join('');
    return '<div class="table-responsive"><table><thead><tr><th>编号</th><th>人员</th>'+(manager?'<th>部门</th>':'')+'<th>类型</th><th>起止时间</th><th>时长</th><th>原因</th><th>状态</th>'+(manager?'<th>操作</th>':'')+'</tr></thead><tbody>'+rows+'</tbody></table></div>';
  },
  showApplyModal() {
    var self=this, employees=this._employees().filter(function(e) { return self._canApply(e.id); });
    if (!employees.length) { App.toast('请先完善并关联自己的人员信息','warning'); return; }
    this._guidanceKey='';
    var options=employees.map(function(e) { return '<option value="'+Number(e.id)+'">'+self._escape(e.name+' ('+(e.department||'未分配')+')')+'</option>'; }).join('');
    var typeOptions=Object.keys(this._types).map(function(type) { return '<option value="'+type+'">'+self._escape(self._types[type])+'</option>'; }).join('');
    App.openModal('申请请假','<div class="form-group"><label for="leaveEmployee">人员 *</label><select class="form-control" id="leaveEmployee" onchange="Leave.updateHoursField()">'+options+'</select></div>'+
      '<div class="form-group"><label for="leaveType">请假类型 *</label><select class="form-control" id="leaveType" onchange="Leave.updateHoursField()">'+typeOptions+'</select></div>'+
      '<div class="form-row"><div class="form-group"><label for="leaveStart">开始时间 *</label><input type="datetime-local" step="60" class="form-control" id="leaveStart" value="'+this._currentMinute()+'" required></div><div class="form-group"><label for="leaveEnd">结束时间 *</label><input type="datetime-local" step="60" class="form-control" id="leaveEnd" required></div></div>'+
      '<p style="margin-bottom:16px;color:var(--text-light);">请假天数按起止日期（含首尾日）计算；调休按填写小时数计算。</p>'+
      '<div class="form-group" id="leaveHoursGroup" hidden><label for="leaveHours">调休时长（小时）*</label><input type="number" class="form-control" id="leaveHours" min="0.5" step="0.5" value="1"><p id="leaveGuidance" role="status" style="margin-top:8px;line-height:1.8;color:var(--text-light);"></p></div>'+
      '<div class="form-group"><label for="leaveReason">请假原因</label><textarea class="form-control" id="leaveReason" maxlength="2000"></textarea></div>',
      '<button class="btn btn-primary" onclick="Leave.saveApply()">提交申请</button><button class="btn btn-outline" onclick="App.closeModal()">取消</button>');
  },
  showEditModal(id) {
    var record=Store.getLeaveRequests().find(function(row) { return Number(row.id)===Number(id); });
    if (!this._canEdit(record)) { this._deny(); return; }
    var employee=this._employees().find(function(row) { return Number(row.id)===Number(record.employeeId); });
    var self=this, dateOnly=String(record.startDate||'').length===10 && String(record.endDate||'').length===10;
    var inputType=dateOnly?'date':'datetime-local';
    var types=Object.keys(this._types).map(function(type) { return '<option value="'+type+'"'+(type===record.type?' selected':'')+'>'+self._escape(self._types[type])+'</option>'; }).join('');
    App.openModal('维护本楼栋请休假',
      '<p style="margin-bottom:16px;">人员：'+this._escape(employee.name)+'。仅编辑申请内容，审批仍由原流程完成。</p>'+
      '<input type="hidden" id="leaveEditId" value="'+Number(record.id)+'">'+
      '<div class="form-group"><label for="leaveEditType">请假类型 *</label><select class="form-control" id="leaveEditType" onchange="Leave.updateEditHoursField()">'+types+'</select></div>'+
      '<div class="form-row"><div class="form-group"><label for="leaveEditStart">开始'+(dateOnly?'日期':'时间')+' *</label><input type="'+inputType+'" step="'+(dateOnly?'1':'60')+'" class="form-control" id="leaveEditStart" value="'+this._escape(record.startDate)+'" required></div><div class="form-group"><label for="leaveEditEnd">结束'+(dateOnly?'日期':'时间')+' *</label><input type="'+inputType+'" step="'+(dateOnly?'1':'60')+'" class="form-control" id="leaveEditEnd" value="'+this._escape(record.endDate)+'" required></div></div>'+
      '<div class="form-group" id="leaveEditHoursGroup"'+(record.type==='compensatory'?'':' hidden')+'><label for="leaveEditHours">调休时长（小时）*</label><input type="number" class="form-control" id="leaveEditHours" min="0.5" step="0.5" value="'+(Number(record.hours)||0)+'"></div>'+
      '<div class="form-group"><label for="leaveEditReason">请假原因</label><textarea class="form-control" id="leaveEditReason" maxlength="2000">'+this._escape(record.reason)+'</textarea></div>'+
      '<p style="color:var(--text-light);">天数按起止日期含首尾日计算；历史整日记录保留日期精度。保存不会批准申请或改变已批准调休余额。</p>',
      '<button class="btn btn-primary" onclick="Leave.saveEdit()">保存申请内容</button><button class="btn btn-outline" onclick="App.closeModal()">取消</button>');
  },
  updateEditHoursField() {
    var group=document.getElementById('leaveEditHoursGroup'), type=document.getElementById('leaveEditType');
    if (group && type) group.hidden=type.value!=='compensatory';
  },
  async saveEdit() {
    if (this._saving) return;
    var field=document.getElementById('leaveEditId'), id=field&&Number(field.value);
    var record=Store.getLeaveRequests().find(function(row) { return Number(row.id)===id; });
    if (!this._canEdit(record)) { this._deny(); return; }
    var type=document.getElementById('leaveEditType').value, start=document.getElementById('leaveEditStart').value, end=document.getElementById('leaveEditEnd').value;
    var hours=Number(document.getElementById('leaveEditHours').value), reason=document.getElementById('leaveEditReason').value.trim();
    var dateOnly=String(record.startDate||'').length===10 && String(record.endDate||'').length===10;
    var startValue=dateOnly && /^\d{4}-\d{2}-\d{2}$/.test(start)?this._minuteValue(start+'T00:00'):!dateOnly?this._minuteValue(start):NaN;
    var endValue=dateOnly && /^\d{4}-\d{2}-\d{2}$/.test(end)?this._minuteValue(end+'T00:00'):!dateOnly?this._minuteValue(end):NaN;
    if (!Number.isFinite(startValue) || !Number.isFinite(endValue) || (dateOnly?endValue<startValue:endValue<=startValue)) { App.toast('请填写有效的起止日期或时间，结束不能早于开始','error'); return; }
    if (!Object.prototype.hasOwnProperty.call(this._types,type)) { App.toast('请选择有效请假类型','error'); return; }
    var employee=this._employees().find(function(row) { return Number(row.id)===Number(record.employeeId); });
    if (type==='shift' && !Store._isOutsourced(employee)) { App.toast('替班请假仅限外包单位外派人员使用','error'); return; }
    if (type==='compensatory' && (!Number.isFinite(hours) || hours<=0)) { App.toast('请填写有效的调休小时数','error'); return; }
    var days=Math.floor((Date.parse(end.slice(0,10))-Date.parse(start.slice(0,10)))/86400000)+1;
    await this._mutate(function() { Store.updateLeaveRequest(record.id,{type:type,startDate:start,endDate:end,days:days,hours:type==='compensatory'?hours:0,reason:reason}); },'请休假内容已保存，仍待楼长审批');
  },
  _compensatoryGuidance(id) {
    if (!this._canApply(id)) return null;
    var employee=this._employees().find(function(e) { return Number(e.id)===Number(id); });
    if (!employee) return null;
    var balance=Store.getTimeBalance(id)||{}, value=Number(balance.remainingHours);
    if (!Number.isFinite(value)) return {remainingHours:0,message:'调休余额读取异常，请重新加载或联系楼长核对后再申请。',key:'invalid:'+Number(id)};
    var remaining=Number.isFinite(value)&&value>0?value:0;
    var is420=String(employee.company==null?'':employee.company).trim()==='420';
    var message=remaining>0
      ? '当前可用调休时长 '+remaining.toFixed(2).replace(/(\.\d)0$/, '$1')+' 小时。请发送调休申请邮件，走邮件审批流程；本系统申请仍需提交并等待审批。'
      : is420
        ? '当前无可用调休时长。420人员请前往 ERP 提交法定年假、福利年假或带薪病假申请。'
        : '当前无可用调休时长。请联系楼长，在自己所属平台提交请假申请。';
    return {remainingHours:remaining,message:message,key:JSON.stringify([Number(id),remaining,is420])};
  },
  _showCompensatoryGuidance(guidance, force) {
    if (!guidance || (!force && this._guidanceKey===guidance.key)) return;
    this._guidanceKey=guidance.key;
    // Native alerts preserve the open application form and all entered values.
    if (typeof window!=='undefined' && typeof window.alert==='function') window.alert(guidance.message);
    else App.toast(guidance.message,guidance.remainingHours>0?'info':'warning');
  },
  updateHoursField() {
    var type=document.getElementById('leaveType'), group=document.getElementById('leaveHoursGroup');
    if (!type || !group) return;
    group.hidden=type.value!=='compensatory';
    if (group.hidden) { this._guidanceKey=''; return; }
    var person=document.getElementById('leaveEmployee');
    var guidance=person&&this._compensatoryGuidance(Number(person.value));
    var hint=document.getElementById('leaveGuidance');
    if (hint) hint.textContent=guidance?guidance.message:'';
    this._showCompensatoryGuidance(guidance,false);
  },
  async saveApply() {
    if (this._saving) return;
    var id=Number(document.getElementById('leaveEmployee').value);
    if (!this._canApply(id)) { this._deny(); return; }
    var type=document.getElementById('leaveType').value, start=document.getElementById('leaveStart').value, end=document.getElementById('leaveEnd').value, hours=Number(document.getElementById('leaveHours').value), reason=document.getElementById('leaveReason').value.trim();
    var startTime=this._minuteValue(start), endTime=this._minuteValue(end);
    if (!Number.isFinite(startTime)||!Number.isFinite(endTime)||endTime<=startTime) { App.toast('请选择精确到分钟的有效起止时间，结束时间必须晚于开始时间','error'); return; }
    if (!Object.prototype.hasOwnProperty.call(this._types,type)) { App.toast('请选择有效请假类型','error'); return; }
    var emp=this._employees().find(function(e) { return Number(e.id)===id; });
    if (type==='shift' && !Store._isOutsourced(emp)) { App.toast('替班请假仅限外包单位外派人员使用','error'); return; }
    if (type==='compensatory') {
      var guidance=this._compensatoryGuidance(id);
      if (!guidance) { this._deny(); return; }
      if (guidance.remainingHours<=0) { this._showCompensatoryGuidance(guidance,true); return; }
      if (!Number.isFinite(hours)||hours<=0) { App.toast('请填写有效的调休小时数','error'); return; }
      if (hours>guidance.remainingHours) { App.toast('调休时长不足，当前剩余 '+guidance.remainingHours.toFixed(2).replace(/(\.\d)0$/, '$1')+' 小时','error'); return; }
      this._showCompensatoryGuidance(guidance,false);
    }
    var days=Math.floor((Date.parse(end.slice(0,10))-Date.parse(start.slice(0,10)))/86400000)+1;
    var saved=await this._mutate(function() { Store.addLeaveRequest({employeeId:id,type:type,startDate:start,endDate:end,days:days,hours:type==='compensatory'?hours:0,reason:reason,status:'pending'}); },'请假申请已提交，等待审批');
    if (saved && typeof Feishu!=='undefined') {
      // 通知沿用现有集成；服务端未允许通知时仍保留已提交的申请。
      try { Promise.resolve(Feishu.notifyLeave(emp,{type:this._types[type],days:days,startDate:start,endDate:end})).catch(function() {}); } catch (_) {}
    }
  },
  async _mutate(action,message) {
    if (this._saving) return;
    this._saving=true;
    try { action(); await Store.flushServerSync(); App.toast(message,'success'); App.closeModal(); this._refresh(); return true; }
    catch (error) { App.toast(error.message||'保存失败，请重试','error'); return false; }
    finally { this._saving=false; }
  },
  async _setStatus(id,status) {
    if (this._saving) return;
    var r=Store.getLeaveRequests().find(function(r) { return Number(r.id)===Number(id); });
    if (!this._canApprove(r)||!['approved','rejected'].includes(status)) { this._deny(); return; }
    if (status==='approved' && Store.isCompensatoryLeave(r) && Number(r.hours)>Store.getTimeBalance(r.employeeId).remainingHours) { App.toast('调休时长不足，无法批准该申请','error'); return; }
    this._saving=true;
    try {
      var result=await Store.submitApproval('leaveRequests',r.id,status);
      var current=Store.getLeaveRequests().find(function(row) { return Number(row.id)===Number(id); });
      if (!current) throw new Error('审批已提交，记录读取失败，请刷新核对');
      var message=current.status==='pending' && current.approvalStage==='regional' ? '楼长初审通过，等待区域经理终审' : current.status==='approved'?'请假申请已最终批准':current.status==='rejected'?'请假申请已拒绝':null;
      if (!message) throw new Error('审批结果待核对，请刷新后查看');
      App.toast(message,'success');
      if (result && result.notification) App.toast(this._notificationLabel(result.notification),result.notification.status==='sent'?'info':'warning');
      this._refresh(); return true;
    } catch (error) { if (!error.sessionChanged) App.toast(error.message||'审批失败，请刷新核对后重试','error'); return false; }
    finally { this._saving=false; }
  },
  approve(id) { return this._setStatus(id,'approved'); },
  reject(id) { return this._setStatus(id,'rejected'); },
  async delete(id) {
    if (this._saving) return;
    var r=Store.getLeaveRequests().find(function(r) { return Number(r.id)===Number(id); });
    if (!this._canDelete(r)) { this._deny(); return; }
    if (App.confirm('确定删除此请假记录？')) await this._mutate(function() { Store.deleteLeaveRequest(r.id); },'已删除');
  }
};
