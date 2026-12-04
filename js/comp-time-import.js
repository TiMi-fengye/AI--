/** 管理员历史调休导入：本地读表、服务端预览、显式确认，不创建人员或审批记录。 */
const CompTimeImport = {
  _sheets: [], _rows: [], _sources: [], _preview: null, _generation: 0, _busy: false, _dialog: null, _observer: null,
  _escape(value) { return String(value==null?'':value).replace(/[&<>"']/g,function(ch) { return {'&':'&amp;','<':'&lt;','>':'&gt;','"':'&quot;',"'":'&#39;'}[ch]; }); },
  _identity() {
    var user=Auth.currentUser();
    return JSON.stringify([Auth._sessionSequence,Store._sessionEpoch,user&&user.username,user&&user.id,user&&user.role]);
  },
  _capture() { return {generation:this._generation,identity:this._identity(),root:document.getElementById('compTimeImportRoot')}; },
  _current(token) {
    var overlay=document.getElementById('modalOverlay');
    return !!token && Auth.isAdmin() && App.currentPage==='attendance' && token.generation===this._generation && token.identity===this._identity() && !!token.root && document.getElementById('compTimeImportRoot')===token.root && !!overlay && overlay.classList.contains('show');
  },
  _message(message,error) {
    var status=document.getElementById('compTimeImportStatus');
    if (status) { status.textContent=message; status.style.color=error?'var(--danger)':'var(--text-light)'; }
  },
  _buttons() {
    if (!this._current(this._dialog)) return;
    var files=document.getElementById('compTimeImportFiles'), preview=document.getElementById('compTimeImportPreview'), commit=document.getElementById('compTimeImportCommit');
    if (files) files.disabled=this._busy;
    if (preview) preview.disabled=this._busy||!this._sheets.length;
    if (commit) commit.disabled=this._busy||!this._canCommit();
    this._sheets.forEach(function(sheet,index) { var input=document.getElementById('compTimeImportSheet'+index); if(input) input.disabled=CompTimeImport._busy; });
  },
  _canCommit() { return !!this._preview && this._preview.rows.length===this._rows.length && this._preview.rows.every(function(row) { return row.status==='new'||row.status==='duplicate'; }) && this._preview.rows.some(function(row) { return row.status==='new'; }); },
  show() {
    if (!Auth.isAdmin() || App.currentPage!=='attendance') { App.toast('仅管理员可导入历史调休数据','error'); return; }
    if(this._observer) { this._observer.disconnect(); this._observer=null; }
    this._generation++; this._sheets=[]; this._rows=[]; this._sources=[]; this._preview=null;
    App.openModal('历史调休数据导入',
      '<div id="compTimeImportRoot"><p>先读取文件并核对预览，再确认入账。按工号或手机号唯一匹配已有人员，不按姓名自动匹配、不新增人员、不发送审批通知。</p>'+
      '<p style="margin:12px 0;">支持 CSV、XLSX、XLS，可多选文件和工作表，每批最多1000行。工号和手机号建议在 Excel 中设为文本，保留前导零；已经丢失的数字无法恢复。</p>'+
      '<p>期初余额为截至该日（含当天）的剩余小时数；截止日及以前的获得/使用明细仅留存，不重复计入余额。请勿把不同日期余额相加。</p>'+
      '<div style="display:flex;gap:8px;flex-wrap:wrap;margin:12px 0;"><button class="btn btn-outline btn-sm" onclick="CompTimeImport.downloadTemplate(\'details\')">下载明细空模板</button><button class="btn btn-outline btn-sm" onclick="CompTimeImport.downloadTemplate(\'balance\')">下载余额空模板</button></div>'+
      '<label for="compTimeImportFiles">选择本地文件</label><input id="compTimeImportFiles" class="form-control" type="file" accept=".csv,.xlsx,.xls" multiple onchange="CompTimeImport.selectFiles(this.files)">'+
      '<div id="compTimeImportSheets" style="margin:12px 0;"></div><p id="compTimeImportStatus" role="status" aria-live="polite" style="margin:12px 0;">请选择文件。所有文件仅在本机解析，预览时提交所选标准行。</p><div id="compTimeImportResult"></div></div>',
      '<button id="compTimeImportPreview" class="btn btn-primary" onclick="CompTimeImport.preview()" disabled>预览与对账</button><button id="compTimeImportCommit" class="btn btn-success" onclick="CompTimeImport.commit()" disabled>确认导入</button><button class="btn btn-outline" onclick="CompTimeImport.close()">关闭</button>');
    this._dialog=this._capture(); this._watchDialog(); this._buttons();
  },
  _watchDialog() {
    if(typeof MutationObserver==='undefined') return;
    var self=this, token=this._dialog, overlay=document.getElementById('modalOverlay');
    var observer=new MutationObserver(function() {
      if(self._observer===observer && !self._current(token)) self.reset();
    });
    this._observer=observer;
    observer.observe(overlay,{attributes:true,attributeFilter:['class','style','hidden'],childList:true,subtree:true});
  },
  reset() {
    if(this._observer) { this._observer.disconnect(); this._observer=null; }
    this._generation++; this._preview=null; this._rows=[]; this._sources=[]; this._sheets=[]; this._dialog=null;
    var root=document.getElementById('compTimeImportRoot'); if(root) root.innerHTML='';
  },
  close() { this.reset(); App.closeModal(); },
  selectionChanged() {
    if (!this._current(this._dialog)||this._busy) return;
    this._preview=null; this._rows=[]; this._sources=[];
    var result=document.getElementById('compTimeImportResult'); if(result) result.innerHTML='';
    this._message('工作表选择已变化，请重新预览。'); this._buttons();
  },
  async selectFiles(fileList) {
    if (!this._current(this._dialog)||this._busy) return;
    this._preview=null; this._rows=[]; this._sources=[]; this._sheets=[];
    var token=this._capture(), files=Array.from(fileList||[]), result=document.getElementById('compTimeImportResult'), sheets=document.getElementById('compTimeImportSheets');
    if(result) result.innerHTML=''; if(sheets) sheets.innerHTML='';
    if (!files.length) { this._message('请选择文件。'); this._buttons(); return; }
    this._busy=true; this._buttons(); this._message('正在本地读取文件…');
    try {
      if (typeof XLSX==='undefined') throw new Error('表格解析组件未加载，请刷新后重试');
      if (files.length>20 || files.reduce(function(total,file) { return total+Number(file.size||0); },0)>32*1024*1024) throw new Error('每批最多20个文件且合计不超过32MB，请分批选择');
      var selected=[];
      for (var file of files) {
        if (!/\.(csv|xlsx|xls)$/i.test(file.name||'')) throw new Error('仅支持 CSV、XLSX、XLS 文件');
        var bytes=await file.arrayBuffer();
        if (!this._current(token)) return;
        var workbook=XLSX.read(bytes,{type:'array',raw:true,cellDates:false});
        for (var name of workbook.SheetNames) {
          var worksheet=workbook.Sheets[name];
          if (worksheet && worksheet['!ref']) selected.push({fileName:file.name,sheetName:name,worksheet:worksheet,date1904:!!(workbook.Workbook&&workbook.Workbook.WBProps&&workbook.Workbook.WBProps.date1904)});
        }
      }
      if (!this._current(token)) return;
      if (!selected.length) throw new Error('文件中没有可读取的工作表');
      if (selected.length>100) throw new Error('工作表过多，请分批选择（最多100张）');
      this._sheets=selected;
      sheets.innerHTML='<p>勾选本次导入的工作表：</p>'+selected.map(function(sheet,index) { return '<label style="display:block;margin:6px 0;"><input type="checkbox" id="compTimeImportSheet'+index+'" checked onchange="CompTimeImport.selectionChanged()"> '+CompTimeImport._escape(sheet.fileName+' / '+sheet.sheetName)+'</label>'; }).join('');
      this._message('已读取 '+files.length+' 个文件、'+selected.length+' 张工作表。选择工作表后点击“预览与对账”，此时尚未入账。');
    } catch(error) { if(this._current(token)) { this._sheets=[]; this._message(error.message||'文件读取失败',true); } }
    finally { this._busy=false; this._buttons(); }
  },
  _text(value) { return value==null?'':String(value).trim(); },
  _identityCell(sheet,row,column,value) {
    if (typeof value!=='number') return this._text(value);
    if (!Number.isSafeInteger(value)||value<0) throw new Error('工号/手机号数字精度无效，请在源表中使用文本');
    var cell=sheet[XLSX.utils.encode_cell({r:row,c:column})], formatted=cell&&this._text(cell.w);
    return formatted&&/^\d+$/.test(formatted)?formatted:String(value);
  },
  _date(value,date1904) {
    var text;
    if (typeof value==='number') {
      var parsed=XLSX.SSF.parse_date_code(value,{date1904:date1904});
      if (!parsed) return '';
      text=String(parsed.y).padStart(4,'0')+'-'+String(parsed.m).padStart(2,'0')+'-'+String(parsed.d).padStart(2,'0');
    } else {
      var match=/^(\d{4})[-/年](\d{1,2})[-/月](\d{1,2})日?$/.exec(this._text(value));
      if (!match) return '';
      text=match[1]+'-'+match[2].padStart(2,'0')+'-'+match[3].padStart(2,'0');
    }
    var parts=text.split('-').map(Number), date=new Date(0); date.setUTCFullYear(parts[0],parts[1]-1,parts[2]); date.setUTCHours(0,0,0,0);
    return parts[0]>0&&date.getUTCFullYear()===parts[0]&&date.getUTCMonth()+1===parts[1]&&date.getUTCDate()===parts[2]?text:'';
  },
  parseSheet(item) {
    var sheet=item.worksheet, range=XLSX.utils.decode_range(sheet['!ref']), self=this;
    if (range.e.r-range.s.r>10000||range.e.c-range.s.c>100) throw new Error('工作表范围过大，请清理无关行列后重试');
    var grid=XLSX.utils.sheet_to_json(sheet,{header:1,raw:true,defval:'',blankrows:true,range:range}), first=grid.findIndex(function(row) { return row.some(function(value) { return self._text(value)!==''; }); });
    if (first<0) return {rows:[],sources:[]};
    var headers=grid[first].map(function(value) { return self._text(value).replace(/^\uFEFF/,''); }), index={};
    headers.forEach(function(header,column) { if(header) { if(Object.prototype.hasOwnProperty.call(index,header)) throw new Error('表头重复：'+header); index[header]=column; } });
    var has=function(name) { return Object.prototype.hasOwnProperty.call(index,name); }, balance=has('余额截止日')&&has('剩余小时数')&&!has('记录类型');
    if (!has('工号')&&!has('手机号')) throw new Error('表头至少需要“工号”或“手机号”');
    var required=balance?['余额截止日','剩余小时数']:['记录类型','日期','小时数'];
    required.forEach(function(name) { if(!has(name)) throw new Error('缺少表头：'+name); });
    var rows=[],sources=[];
    for(var position=first+1;position<grid.length;position++) {
      var values=grid[position]; if(!values.some(function(value) { return self._text(value)!==''; })) continue;
      var read=function(name) { return has(name)?values[index[name]]:''; }, originalRow=range.s.r+position+1, prefix=item.fileName+' / '+item.sheetName+' 第'+originalRow+'行：';
      try {
        var employeeNo=has('工号')?this._identityCell(sheet,originalRow-1,range.s.c+index['工号'],read('工号')):'', phone=has('手机号')?this._identityCell(sheet,originalRow-1,range.s.c+index['手机号'],read('手机号')):'';
        if (!employeeNo&&!phone) throw new Error('工号和手机号不能同时为空');
        var type=balance?'opening':({'期初余额':'opening','获得':'earned','使用':'used'})[this._text(read('记录类型'))];
        if (!type) throw new Error('记录类型只能是期初余额、获得或使用');
        var date=this._date(read(balance?'余额截止日':'日期'),item.date1904);
        if (!date) throw new Error('请填写有效日期（YYYY-MM-DD）');
        var rawHours=this._text(read(balance?'剩余小时数':'小时数'));
        if (!/^\d+(?:\.\d{1,2})?$/.test(rawHours)) throw new Error('小时数须为最多两位小数的非负数，不含千分符');
        var hours=Number(rawHours); if(!Number.isFinite(hours)||(type!=='opening'&&hours<=0)) throw new Error('获得/使用小时数必须大于0');
        var sourceId=has('原记录编号')?this._identityCell(sheet,originalRow-1,range.s.c+index['原记录编号'],read('原记录编号')):'';
        rows.push({employeeNo:employeeNo,phone:phone,name:this._text(read('姓名')),type:type,date:date,hours:hours,sourceId:sourceId,note:this._text(read('备注'))});
        sources.push({fileName:item.fileName,sheetName:item.sheetName,row:originalRow});
        if(rows.length>1000) throw new Error('每批最多1000行，请分批导入');
      } catch(error) { throw new Error(prefix+error.message); }
    }
    return {rows:rows,sources:sources};
  },
  _parseSelection() {
    var rows=[],sources=[], selected=0;
    this._sheets.forEach(function(sheet,index) {
      var input=document.getElementById('compTimeImportSheet'+index); if(!input||!input.checked) return;
      selected++; var parsed=CompTimeImport.parseSheet(sheet); rows=rows.concat(parsed.rows); sources=sources.concat(parsed.sources);
      if(rows.length>1000) throw new Error('本批所选文件/工作表合计超过1000行，请分批导入');
    });
    if(!selected) throw new Error('请至少选择一张工作表');
    if(!rows.length) throw new Error('所选工作表只有表头或空行，没有可导入记录');
    return {rows:rows,sources:sources};
  },
  _renderPreview(preview) {
    var self=this, labels={opening:'期初余额',earned:'获得',used:'使用'}, statuses={new:'新增',duplicate:'已导入，跳过',error:'错误'};
    var people=Array.isArray(preview.people)?preview.people:[];
    return '<h4>余额对账（尚未入账）</h4><div class="table-responsive"><table><thead><tr><th>人员</th><th>导入前剩余小时</th><th>导入后剩余小时</th></tr></thead><tbody>'+people.map(function(person) { return '<tr><td>'+self._escape(person.employeeName)+'</td><td>'+self._escape(person.beforeHours)+'</td><td>'+self._escape(person.afterHours)+'</td></tr>'; }).join('')+'</tbody></table></div><h4 style="margin-top:16px;">逐行核对</h4><div class="table-responsive" style="max-height:360px;overflow:auto;"><table><thead><tr><th>源文件 / 工作表 / 原行</th><th>源工号 / 手机号 / 姓名</th><th>匹配人员</th><th>类型</th><th>日期</th><th>小时</th><th>入账</th><th>校验结果</th></tr></thead><tbody>'+preview.rows.map(function(result,index) {
      var row=self._rows[index], source=self._sources[index];
      return '<tr><td>'+self._escape(source.fileName+' / '+source.sheetName+' / 第'+source.row+'行')+'</td><td>'+self._escape([row.employeeNo,row.phone,row.name].filter(Boolean).join(' / '))+'</td><td>'+self._escape(result.employeeName||'-')+'</td><td>'+self._escape(labels[row.type])+'</td><td>'+self._escape(row.date)+'</td><td>'+self._escape(row.hours)+'</td><td>'+(result.counted===false?'未计入余额（保留明细）':result.counted===true?'计入余额':'-')+'</td><td>'+self._escape(statuses[result.status]||'校验结果异常')+' '+self._escape(result.message||'')+'</td></tr>';
    }).join('')+'</tbody></table></div>';
  },
  async preview() {
    if (!this._current(this._dialog)||this._busy) return;
    var token=this._capture(); this._preview=null; this._busy=true; this._buttons();
    document.getElementById('compTimeImportResult').innerHTML='';
    try {
      var parsed=this._parseSelection(); this._rows=parsed.rows; this._sources=parsed.sources;
      this._message('正在保存已有待保存数据并校验导入预览…');
      await Store.flushServerSync(); if(!this._current(token)) return;
      var result=await Auth.request('comp-time-import/preview',{method:'POST',body:JSON.stringify({rows:this._rows})});
      if(!this._current(token)) return;
      if(!result||result.revision==null||!Array.isArray(result.rows)||result.rows.length!==this._rows.length||result.rows.some(function(row,index) { return !row||row.row!==index+1||!['new','duplicate','error'].includes(row.status); })) throw new Error('服务器预览格式异常，请重新预览');
      this._preview=result;
      document.getElementById('compTimeImportResult').innerHTML=this._renderPreview(result);
      var errors=result.rows.filter(function(row) { return row.status==='error'; }).length, added=result.rows.filter(function(row) { return row.status==='new'; }).length;
      this._message(errors?'发现 '+errors+' 行错误，整批禁止导入；请修改源表后重新选择文件。':added?'预览通过：新增 '+added+' 行，重复 '+(result.rows.length-added)+' 行。请核对源行、未计入明细及余额前后，再确认导入。':'本批全部为已导入记录，无需重复提交。',!!errors);
    } catch(error) { if(this._current(token)) { this._preview=null; this._message(error.message||'预览失败，请修正后重试',true); } }
    finally { this._busy=false; this._buttons(); }
  },
  async commit() {
    if (!this._current(this._dialog)||this._busy||!this._canCommit()) return;
    var count=this._preview.rows.filter(function(row) { return row.status==='new'; }).length;
    if(!App.confirm('确认将预览中的 '+count+' 条新增历史调休记录入账？请先核对余额，重复记录将跳过。')) return;
    var token=this._capture(), rows=this._rows, revision=this._preview.revision, posted=false, committed=false;
    this._busy=true; this._preview=null; this._buttons();
    try {
      this._message('正在保存待保存数据并提交历史调休…');
      await Store.flushServerSync(); if(!this._current(token)) return;
      posted=true;
      var result=await Auth.request('comp-time-import',{method:'POST',body:JSON.stringify({rows:rows,revision:revision})});
      committed=true;
      if(!this._current(token)) return;
      if(!result||!Number.isInteger(result.imported)||!Number.isInteger(result.duplicates)) throw new Error('服务器导入结果异常');
      if(await Store.restoreFromServer()===false) throw new Error('登录状态已变化');
      if(!this._current(token)) return;
      App.navigate('attendance');
      document.getElementById('compTimeImportResult').innerHTML='<p>本次已完成入账。重新预览可核对重复记录，或重新选择下一批文件。</p>';
      this._message('导入完成：新增 '+result.imported+' 行，重复跳过 '+result.duplicates+' 行；余额已从服务器刷新。');
      App.toast('历史调休数据导入完成','success');
    } catch(error) {
      if(this._current(token)) this._message(committed?'服务器已确认导入，但余额刷新失败。请刷新核对，不要重复提交。':posted?'本次结果需核对：'+(error.message||'网络异常')+'。请重新预览以检查已入账记录，不要直接重复提交。':error.message||'已有待保存数据未能保存，未提交导入。',true);
    } finally { this._busy=false; this._buttons(); }
  },
  downloadTemplate(kind) {
    if(!this._current(this._dialog)||!['details','balance'].includes(kind)) return;
    var headers=kind==='balance'?'工号,手机号,姓名,余额截止日,剩余小时数,原记录编号,备注':'工号,手机号,姓名,记录类型,日期,小时数,原记录编号,备注';
    var url=URL.createObjectURL(new Blob(['\uFEFF'+headers+'\r\n'],{type:'text/csv;charset=utf-8;'})), link=document.createElement('a');
    link.href=url; link.download=kind==='balance'?'历史调休余额空模板.csv':'历史调休明细空模板.csv'; document.body.appendChild(link); link.click(); link.remove(); setTimeout(function() { URL.revokeObjectURL(url); },1000);
  }
};
