/** 人员简历与 AI 简介。所有资料按文本显示，并校验当前账号的数据范围。 */
const EmpProfile = {
  _initDone: false,
  _employee(id, edit) {
    var allowed=edit ? (typeof Auth.canEditEmployeeProfile==='function' ? Auth.canEditEmployeeProfile(id) : Auth.canManageEmployee(id)) : Auth.canAccessEmployee(id);
    if (!allowed) { App.toast('无权访问该人员资料','error'); return null; }
    return Store.getEmployees().find(function(emp) { return Number(emp.id)===Number(id); }) || null;
  },
  _safeResumeData(value) {
    return typeof value==='string' && /^data:(?:application\/(?:pdf|msword|vnd\.openxmlformats-officedocument\.wordprocessingml\.document|vnd\.ms-excel|vnd\.openxmlformats-officedocument\.spreadsheetml\.sheet|octet-stream)|text\/(?:plain|csv)|image\/(?:png|jpeg|webp));base64,[A-Za-z0-9+/]+={0,2}$/i.test(value);
  },
  // 保存成功会刷新用户对象，按会话和身份判断是否仍是同一次操作。
  _sessionGuard() {
    const actor = Auth.currentUser(), epoch = Store._sessionEpoch, session = Auth._sessionSequence;
    return () => {
      const user = Auth.currentUser();
      return !!actor && !!user && session === Auth._sessionSequence && Store._sessionEpoch === epoch && (actor === user ||
        (epoch != null && !!actor.username && actor.username === user.username &&
          actor.role === user.role && actor.employeeId === user.employeeId));
    };
  },
  _canAnalyze(id) {
    if (!Auth.isAdmin() || !Auth.canManageEmployee(id)) { App.toast('仅管理员可使用 AI 分析简历','error'); return false; }
    return !!this._employee(id,true);
  },
  init() {
    if (this._initDone) return;
    this._initDone=true;
    var self=this;
    var observer=new MutationObserver(function(changes) {
      if (changes.some(change => Array.from(change.addedNodes).some(node =>
        node.nodeType===1 && (node.matches('.emp-row') || node.querySelector('.emp-row'))))) self._addButtons();
    });
    observer.observe(document.body,{childList:true,subtree:true});
    setTimeout(function() { self._addButtons(); },500);
  },
  _addButtons() {
    var self=this;
    document.querySelectorAll('.emp-row').forEach(function(row) {
      var id=Number(row.dataset.id);
      if (!Number.isSafeInteger(id)||id<=0||!Auth.canAccessEmployee(id)||row.querySelector('.btn-resume')||!row.lastElementChild) return;
      var button=document.createElement('button');
      button.className='btn btn-info btn-sm btn-resume';
      button.style.cssText='padding:3px 8px;font-size:11px;margin-left:4px;';
      button.textContent='简历'; button.onclick=function() { self.showModal(id); };
      row.lastElementChild.appendChild(button);
    });
  },
  showModal(id) {
    var emp=this._employee(id,false);
    if (!emp) return;
    id=Number(emp.id);
    var hasResume=this._safeResumeData(emp.resumeData)||Store.hasDeferredFile?.(emp,'resumeData'), hasProfile=!!emp.aiProfile, canEdit=typeof Auth.canEditEmployeeProfile==='function' ? Auth.canEditEmployeeProfile(id) : Auth.canManageEmployee(id), canAnalyze=Auth.isAdmin()&&canEdit;
    var fields={姓名:emp.name,工号:emp.employeeNo,性别:emp.gender,部门:emp.department,职位:emp.position,手机:emp.phone,区域:emp.region,机房:emp.room,楼栋:emp.building,邮箱:emp.email,入职日期:emp.joinDate};
    var html='<div style="display:grid;grid-template-columns:repeat(auto-fit,minmax(180px,1fr));gap:10px;">'+Object.keys(fields).map(function(label) {
      return '<div class="form-group"><label>'+Auth.escape(label)+'</label><div style="padding:8px 12px;border:1px solid var(--border);border-radius:8px;">'+Auth.escape(fields[label]||'-')+'</div></div>';
    }).join('')+'</div><hr><h4 style="margin:12px 0 8px;">简历附件</h4><div style="border:2px dashed var(--border);border-radius:12px;padding:16px;text-align:center;">'+
      (hasResume?'<p>已上传：'+Auth.escape(emp.resumeName||'简历附件')+'</p>':'<p>未上传可下载的简历附件</p>')+
      (canEdit?'<input type="file" id="resumeFileInput" style="display:none;" accept=".pdf,.doc,.docx,.txt,.csv,.xls,.xlsx,.png,.jpg,.jpeg,.webp" onchange="EmpProfile.uploadResume('+id+')"><button class="btn btn-primary btn-sm" onclick="document.getElementById(\'resumeFileInput\').click()">选择文件</button> ':'')+
      (hasResume?'<button class="btn btn-outline btn-sm" onclick="EmpProfile.downloadResume('+id+')">下载</button> ':'')+
      (canEdit&&hasResume?'<button class="btn btn-danger btn-sm" onclick="EmpProfile.deleteResume('+id+')">删除</button>':'')+'</div><hr><h4 style="margin:12px 0 8px;">AI 人员简介</h4>'+
      (hasProfile?'<div style="padding:12px 16px;border:1px solid var(--border);border-radius:10px;font-size:13px;line-height:1.8;white-space:pre-wrap;overflow-wrap:anywhere;">'+Auth.escape(emp.aiProfile)+'</div>':'<p>暂无简介</p>')+
      (canAnalyze&&hasResume?'<div style="margin-top:8px;"><button class="btn btn-info btn-sm" onclick="EmpProfile.analyzeResume('+id+')">AI 提取技能与能力</button></div>':'');
    App.openModal((emp.name||'人员')+' - 详细资料',html,(canEdit?'<button class="btn btn-primary" onclick="Employees.showEditModal('+id+')">编辑</button>':'')+'<button class="btn btn-outline" onclick="App.closeModal()">关闭</button>');
  },
  uploadResume(id) {
    if (!this._employee(id,true)) return;
    var input=document.getElementById('resumeFileInput');
    if (!input||!input.files||!input.files[0]) return;
    var file=input.files[0], self=this, sameSession=this._sessionGuard(), upload=(this._uploadEpoch||0)+1;
    this._uploadEpoch=upload;
    var currentUpload=function() { var overlay=document.getElementById('modalOverlay'); return self._uploadEpoch===upload && sameSession() && document.getElementById('resumeFileInput')===input && input.isConnected!==false && (!overlay||overlay.classList.contains('show')) && !!self._employee(id,true); };
    if (file.size>10*1024*1024) { App.toast('简历附件不得超过10MB','error'); return; }
    var reader=new FileReader();
    reader.onload=async function(event) {
      if (!currentUpload()) return;
      if (!self._safeResumeData(event.target.result)) { App.toast('请上传 PDF、Word、表格、纯文本或常见图片文件','error'); return; }
      var emp=self._employee(id,true);
      if (!emp) return;
      try {
        var text='', extractionError=null;
        if (Auth.isAdmin()) {
          try { text=await Employees._readResumeText(file); }
          catch(error) { extractionError=error; }
        }
        if (!currentUpload()) return;
        var employees=Store.getEmployees();
        var current=employees.find(function(employee) { return Number(employee.id)===Number(id); });
        if (!current) return;
        current.resumeData=event.target.result; current.resumeName=file.name; current._resumeText=text.length<=50000?text:'';
        Store.set('employees',employees);
          await Store.flushServerSync();
          if (!currentUpload()) return;
          var ai=typeof AI!=='undefined'?AI:null, cfg=ai?ai.getConfig():null;
          if (Auth.isAdmin()&&cfg&&cfg.endpoint&&text.length>=10) { App.toast('简历已上传，AI正在分析…','info'); await self._doAutoAnalyze(id,text); }
          else if (extractionError) App.toast('附件已保存；'+(extractionError.message||'请手动粘贴简历正文再分析'),'warning');
          else { App.toast('简历已上传','success'); App.closeModal(); }
      } catch(error) { if (currentUpload()) App.toast(error.message||'简历保存失败','error'); }
    };
    reader.onerror=function() { App.toast('附件读取失败，请重试','error'); };
    reader.readAsDataURL(file);
  },
  async _doAutoAnalyze(id,text) {
    if (!this._canAnalyze(id)) return;
    const sameSession = this._sessionGuard(), original = this._employee(id,true);
    const input = document.getElementById('resumeText') || document.getElementById('resumeFileInput');
    const upload = this._uploadEpoch, initialText = input?.value;
    if (this._analysis && this._analysis.input === input && this._analysis.upload === upload && this._analysis.id === id) return;
    const task = this._analysis = { input, upload, id };
    const valid = () => {
      const overlay = document.getElementById('modalOverlay');
      if (task !== this._analysis || upload !== this._uploadEpoch || !sameSession() || !Auth.isAdmin() ||
          (overlay && !overlay.classList.contains('show')) ||
          (input && (input.isConnected === false || document.getElementById(input.id || 'resumeFileInput') !== input || input.value !== initialText))) return false;
      const employee = this._employee(id,true);
      return !!employee && employee.resumeName === original.resumeName && employee.resumeData === original.resumeData &&
        employee._resumeText === original._resumeText && employee.aiProfile === original.aiProfile;
    };
    try {
      const reply = await ResumeSkills.analyze(text,original.name);
      if (!valid() || !this._canAnalyze(id)) return;
      if (original.aiProfile?.trim() && !App.confirm('用以下分析结果替换已保存的简介？取消可保留原文。\n\n'+reply)) return;
      const employees=Store.getEmployees(), employee=employees.find(row => Number(row.id)===Number(id));
      if (!employee) return;
      employee.aiProfile=reply;
      Store.set('employees',employees);
      original.aiProfile=reply;
      await Store.flushServerSync();
      if (!valid()) return;
      App.toast('AI简介已生成，请核对简历要点','success');
      this.showModal(id);
    } catch(error) { if (valid()) App.toast(error.message || 'AI请求失败','error'); }
    finally { if (this._analysis === task) this._analysis = null; }
  },
  async downloadResume(id) {
    var emp=this._employee(id,false);
    if (!emp) return;
    if (Store.hasDeferredFile?.(emp,'resumeData')) {
      try { emp.resumeData=await Store.readProfileFile(id,'resumeData'); }
      catch(error) { App.toast(error.message,'error'); return; }
      if (!this._employee(id,false)) return;
    }
    if (!this._safeResumeData(emp.resumeData)) { App.toast('附件格式无效，无法下载','error'); return; }
    var link=document.createElement('a');
    link.href=emp.resumeData; link.download=String(emp.resumeName||'resume').replace(/[\\/:*?"<>|\x00-\x1f]/g,'_');
    link.click();
  },
  async deleteResume(id) {
    if (!this._employee(id,true)||!App.confirm('确定删除简历？')) return;
    this._uploadEpoch=(this._uploadEpoch||0)+1;
    var employees=Store.getEmployees(), emp=employees.find(function(employee) { return Number(employee.id)===Number(id); });
    if (!emp) return;
    emp.resumeData=null; emp.resumeName=null; emp._resumeText='';
    Store.set('employees',employees);
    try { await Store.flushServerSync(); App.toast('已删除','info'); App.closeModal(); }
    catch(error) { App.toast(error.message||'保存失败','error'); }
  },
  async analyzeResume(id) {
    if (!this._canAnalyze(id)) return;
    const emp = this._employee(id,false), actor = Auth.currentUser();
    const input = document.getElementById('resumeFileInput'), upload = this._uploadEpoch;
    const current = () => {
      const overlay = document.getElementById('modalOverlay');
      return Auth.currentUser() === actor && Auth.isAdmin() && upload === this._uploadEpoch &&
        (!overlay || overlay.classList.contains('show')) && input === document.getElementById('resumeFileInput') && this._canAnalyze(id);
    };
    let text;
    try { text = await ResumeSkills.savedText(emp,current); }
    catch(error) { if (current()) App.toast(error.message || '简历读取失败，请稍后重试','error'); return; }
    if (!current()) return;
    if (text && text.trim().length >= 10) {
      App.toast('AI 正在核对技能与工作经历…','info');
      return this._doAutoAnalyze(id,text);
    }
    App.openModal('AI 分析简历','<p>未能直接读取正文。请粘贴工作经历、技能、项目成果和证书，省略联系方式等个人信息。</p><textarea class="form-control" id="resumeText" maxlength="60000" rows="10" placeholder="请粘贴简历正文"></textarea>',
      '<button class="btn btn-primary" onclick="EmpProfile._doAnalyze('+Number(id)+')">开始分析</button><button class="btn btn-outline" onclick="App.closeModal()">取消</button>');
  },
  _doAnalyze(id) {
    if (!this._canAnalyze(id)) return;
    var text=document.getElementById('resumeText').value.trim();
    if (!text) { App.toast('请粘贴简历内容','error'); return; }
    App.toast('AI正在分析简历，请稍候…','info');
    return this._doAutoAnalyze(id,text);
  }
};
