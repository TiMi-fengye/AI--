/** 管理员批量导入历史申请。文件留在浏览器，只上传选择的工作表中的申请字段。 */
const RequestImport = {
  _dialog: null,
  _headers(kind) {
    const fields = kind === 'overtime'
      ? ['加班类型','加班日期','加班小时数','加班原因']
      : ['请假类型','开始时间','结束时间','请假天数','调休小时数','请假原因'];
    return ['工号','手机号','姓名',...fields,'审批状态','原记录编号'];
  },
  button(kind) {
    if (!Auth.isAdmin() || !['overtime','leaveRequests'].includes(kind)) return '';
    return '<button class="btn btn-outline" onclick="RequestImport.show(\'' + kind + '\')">批量导入</button>';
  },
  _active(d) {
    const overlay = document.getElementById('modalOverlay');
    return !!d && this._dialog === d && Auth.isAdmin() && d.identity === CompTimeImport._identity() &&
      d.root === document.getElementById('requestImportRoot') && !!d.root && overlay && overlay.classList.contains('show') &&
      App.currentPage === d.page && (d.page === d.tab || (d.page === 'attendance' && Attendance._activeTab === d.tab));
  },
  reset() {
    const d = this._dialog;
    if (!d) return;
    this._dialog = null;
    if (d.observer) d.observer.disconnect();
    if (d.panel) d.panel.style.maxWidth = d.width;
    d.workbook = d.preview = d.rows = null;
    if (d.root) d.root.innerHTML = '';
  },
  show(kind) {
    const ot = kind === 'overtime', tab = ot ? 'overtime' : 'leave';
    if (!Auth.isAdmin() || !['overtime','leaveRequests'].includes(kind) ||
        !(App.currentPage === tab || (App.currentPage === 'attendance' && Attendance._activeTab === tab))) {
      App.toast('仅管理员可在对应的申请页面批量导入','error'); return;
    }
    this.reset();
    const title = ot ? '加班申请' : '请假申请';
    const guidance = ot ? '加班类型填费用加班或调休加班，日期按 YYYY-MM-DD 填写，小时数须大于 0 且不超过 24。'
      : '请假类型与表单一致。起止均填 YYYY-MM-DD HH:mm，整日可均填 YYYY-MM-DD。天数留空时按首尾日期计算。调休请假需填调休小时数。';
    App.openModal('批量导入' + title,
      '<div id="requestImportRoot" style="display:grid;gap:12px;min-width:0;line-height:1.6;font-size:13px;">' +
      '<div><button class="btn btn-outline btn-sm" onclick="RequestImport.download()">下载' + title + '模板</button>　CSV / XLS / XLSX，每批最多 1000 条</div>' +
      '<div>工号和手机号至少填一项，建议设为文本。姓名用于核对。' + guidance + '</div>' +
      '<div><b>审批状态必填</b>。已批准计入统计，已拒绝仅留档，待审批从楼长初审开始。历史导入不补发通知，重复申请跳过。</div>' +
      '<label>选择文件<input id="requestImportFile" class="form-control" type="file" accept=".xlsx,.xls,.csv" onchange="RequestImport.select(this.files[0])"></label>' +
      '<label id="requestImportSheetLabel" hidden>选择工作表<select class="form-control" id="requestImportSheet" onchange="RequestImport.changed()"></select></label>' +
      '<div role="status" aria-live="polite" id="requestImportStatus">选择文件后先预览，确认前不会写入申请。</div>' +
      '<div id="requestImportResult" style="min-width:0;"></div></div>',
      '<button id="requestImportPreview" class="btn btn-primary" onclick="RequestImport.preview()" disabled>预览核对</button>' +
      '<button id="requestImportCommit" class="btn btn-success" onclick="RequestImport.commit()" disabled>确认导入</button>' +
      '<button class="btn btn-outline" onclick="RequestImport.reset();App.closeModal()">关闭</button>');
    const d = this._dialog = {kind, title, tab, page:App.currentPage, identity:CompTimeImport._identity(),
      root:document.getElementById('requestImportRoot'), busy:false};
    d.panel = d.root.closest?.('.modal');
    if (d.panel) { d.width = d.panel.style.maxWidth; d.panel.style.maxWidth = '1024px'; }
    if (typeof MutationObserver !== 'undefined') {
      d.observer = new MutationObserver(() => { if (this._dialog === d && !this._active(d)) this.reset(); });
      d.observer.observe(document.getElementById('modalOverlay'), {childList:true, subtree:true, attributes:true, attributeFilter:['class']});
    }
  },
  download() {
    const d = this._dialog;
    if (!this._active(d)) return;
    const csv = '\uFEFF' + this._headers(d.kind).join(',') + '\r\n';
    const url = URL.createObjectURL(new Blob([csv],{type:'text/csv;charset=utf-8'})), link = document.createElement('a');
    link.href = url; link.download = d.title + '批量导入模板.csv';
    document.body.appendChild(link); link.click(); link.remove(); setTimeout(() => URL.revokeObjectURL(url),1000);
  },
  _message(d, text, error = false) {
    if (!this._active(d)) return;
    const el = document.getElementById('requestImportStatus');
    el.textContent = text; el.style.color = error ? 'var(--danger)' : 'var(--text-light)';
  },
  _buttons(d) {
    if (!this._active(d)) return;
    for (const id of ['File','Sheet']) document.getElementById('requestImport' + id).disabled = d.busy;
    document.getElementById('requestImportPreview').disabled = d.busy || !d.workbook;
    document.getElementById('requestImportCommit').disabled = d.busy || !d.preview;
  },
  changed() {
    const d = this._dialog;
    if (!this._active(d) || d.busy) return;
    d.rows = d.preview = null;
    document.getElementById('requestImportResult').innerHTML = '';
    this._message(d,'请预览当前工作表并核对人员、时长和审批状态。');
    this._buttons(d);
  },
  async select(file) {
    const d = this._dialog;
    if (!this._active(d) || d.busy) return;
    d.workbook = null; this.changed();
    const select = document.getElementById('requestImportSheet'), label = document.getElementById('requestImportSheetLabel');
    select.innerHTML = ''; label.hidden = true;
    if (!file) { this._message(d,'请选择文件。'); return; }
    d.busy = true; this._buttons(d); this._message(d,'正在本地读取表格…');
    try {
      if (!/\.(csv|xlsx|xls)$/i.test(file.name) || file.size > 16*1024*1024) throw new Error('请选择不超过 16 MB 的 CSV、XLS 或 XLSX 文件');
      const bytes = await file.arrayBuffer();
      if (!this._active(d)) return;
      const csv = /\.csv$/i.test(file.name);
      let source = bytes;
      if (csv) {
        try { source = new TextDecoder('utf-8',{fatal:true}).decode(bytes); }
        catch (_) { source = new TextDecoder('gb18030',{fatal:true}).decode(bytes); }
      }
      const wb = XLSX.read(source,{type:csv?'string':'array',raw:true,cellDates:false,cellNF:true});
      const names = wb.SheetNames.filter(name => wb.Sheets[name]?.['!ref']);
      if (!names.length) throw new Error('没有可读取的工作表');
      select.innerHTML = names.map((name,i) => '<option value="'+i+'">'+CompTimeImport._escape(name)+'</option>').join('');
      label.hidden = names.length === 1; select.value = '0';
      d.workbook = wb; d.names = names;
      this._message(d,'已读取 '+names.length+' 张工作表。每次导入一张，请先预览。');
    } catch (error) { this._message(d,error.message || '表格读取失败',true); }
    finally { d.busy = false; this._buttons(d); }
  },
  _date(value, cell, date1904, ot) {
    const pad = n => String(n).padStart(2,'0');
    // SheetJS may convert formatted dates to local Date objects. Use Excel's
    // original serial so time zone offsets never change the calendar day.
    if (cell?.t === 'n') value = cell.v;
    if (typeof value === 'number') {
      const parsed = XLSX.SSF.parse_date_code(value,{date1904});
      if (!parsed || parsed.S || Math.abs(parsed.u || 0) > 0.0001) throw new Error('日期无效或包含秒数，请精确到分钟');
      const day = CompTimeImport._date(value,date1904);
      if (!day || (ot && (parsed.H || parsed.M))) throw new Error('请核对日期，加班日期不含时间');
      const timed = !ot && (parsed.H || parsed.M || /h/i.test(cell?.z || ''));
      return day + (timed ? 'T'+pad(parsed.H)+':'+pad(parsed.M) : '');
    }
    const match = /^(\d{4}[-/年]\d{1,2}[-/月]\d{1,2}日?)(?:[ T](\d{1,2}):(\d{2})(?::00)?)?$/.exec(String(value ?? '').trim());
    const day = match && CompTimeImport._date(match[1],false);
    if (!day || (ot && match[2]) || Number(match[2])>23 || Number(match[3])>59) throw new Error('请核对日期或时分格式');
    return day + (match[2] ? 'T'+pad(match[2])+':'+match[3] : '');
  },
  parseSheet(kind, sheet, date1904 = false) {
    const ot = kind === 'overtime', range = XLSX.utils.decode_range(sheet['!ref']);
    if (range.e.r-range.s.r > 10000 || range.e.c-range.s.c > 100) throw new Error('工作表范围过大，请清理空白区域或分批导入');
    const grid = XLSX.utils.sheet_to_json(sheet,{header:1,raw:true,defval:'',blankrows:true,range});
    const hasData = row => row.some(value => String(value ?? '').trim());
    const first = grid.findIndex(hasData);
    if (first < 0) throw new Error('所选工作表为空');
    const fields = {
      employeeNo:['工号','员工工号'], phone:['手机号','手机','手机号码','联系电话'], name:['姓名','人员','员工姓名','申请人'],
      status:['审批状态','状态','申请状态','审批结果'], sourceId:['原记录编号','原申请编号','申请编号','单据编号'],
      reason:ot ? ['加班原因','原因','加班事由','事由','备注'] : ['请假原因','原因','请假事由','事由','备注'],
      ...(ot ? {overtimeType:['加班类型','类型'],date:['加班日期','日期'],hours:['加班小时数','加班时长（小时）','加班时长','加班小时','小时数','时长']}
        : {type:['请假类型','假期类型','类型'],startDate:['开始时间','开始日期','请假开始日期','请假开始时间'],
          endDate:['结束时间','结束日期','请假结束日期','请假结束时间'],days:['请假天数','天数'],hours:['调休小时数','调休小时','调休时长','小时数']})
    };
    const columns = {};
    const clean = s => String(s).replace(/[\s\uFEFF*]/g,'').replace(/\(/g,'（').replace(/\)/g,'）').replace(/（(?:选填|必填)）$/,'');
    grid[first].forEach((title, i) => {
      const key = Object.keys(fields).find(k => fields[k].includes(clean(title)));
      if (!key) return;
      if (Object.hasOwn(columns,key)) throw new Error('重复表头，请只保留一列'+fields[key][0]);
      columns[key] = i;
    });
    if (columns.employeeNo == null && columns.phone == null) throw new Error('缺少工号或手机号列');
    for (const key of ot ? ['overtimeType','date','hours','status'] : ['type','startDate','endDate','status']) {
      if (columns[key] == null) throw new Error('缺少表头 “'+fields[key][0]+'”');
    }
    const rows = [], numbers = [];
    for (let i = first+1; i < grid.length; i++) {
      const r = range.s.r + i;
      const cell = col => sheet[XLSX.utils.encode_cell({r,c:range.s.c+col})];
      try {
        if (Object.values(columns).some(col => cell(col)?.f)) throw new Error('请将公式复制并粘贴为值后再导入');
        if (!hasData(grid[i])) continue;
        const item = {};
        for (const [key,col] of Object.entries(columns)) {
          const value = grid[i][col];
          if (cell(col)?.t === 'e') throw new Error('存在错误单元格');
          if (['phone','employeeNo','sourceId'].includes(key)) item[key] = CompTimeImport._identityCell(sheet,r,range.s.c+col,value);
          else if (['date','startDate','endDate'].includes(key)) item[key] = this._date(value,cell(col),date1904,ot);
          else item[key] = String(value ?? '').trim();
        }
        rows.push(item); numbers.push(r+1);
        if (rows.length > 1000) throw new Error('每批最多 1000 条，请分批导入');
      } catch (error) { throw new Error('第 '+(r+1)+' 行，'+error.message); }
    }
    if (!rows.length) throw new Error('没有申请记录，请从表头下方开始填写');
    return {rows,numbers};
  },
  _render(d, data, numbers) {
    const esc = value => CompTimeImport._escape(value), labels = {new:'新增',duplicate:'跳过',error:'错误'};
    const table = (columns,rows) => '<div class="table-responsive" style="max-height:310px;overflow:auto;margin-bottom:12px;"><table style="white-space:nowrap;"><thead><tr>'+
      columns.map(label=>'<th>'+label+'</th>').join('')+'</tr></thead><tbody>'+rows.map(row=>'<tr>'+row.map(value=>'<td>'+esc(value)+'</td>').join('')+'</tr>').join('')+'</tbody></table></div>';
    const details = data.rows.map((result, i) => {
      const row = d.rows[i];
      return [numbers[i], labels[result.status]+' · '+result.message, result.employeeName || row.name, result.building,
        row.employeeNo || row.phone, result.requestStatus || row.status, result.type || row.type || row.overtimeType,
        row.date || (row.startDate+' 至 '+row.endDate).replace(/T/g,' '),result.duration,row.reason,row.sourceId];
    });
    return table(['原行','处理结果','姓名','楼栋','工号 / 手机号','状态','类型','日期或起止时间','时长','原因','原记录编号'],details) +
      (data.people?.length ? table(['人员','导入前调休（小时）','预计剩余（小时）'],data.people.map(p=>[p.employeeName,p.before,p.after])) : '');
  },
  async preview() {
    const d = this._dialog;
    if (!this._active(d) || d.busy || !d.workbook) return;
    this.changed(); d.busy = true; this._buttons(d);
    try {
      const sheet = d.names[Number(document.getElementById('requestImportSheet').value)];
      const parsed = this.parseSheet(d.kind,d.workbook.Sheets[sheet],!!d.workbook.Workbook?.WBProps?.date1904);
      d.rows = parsed.rows;
      this._message(d,'正在核对人员和历史记录…');
      await Store.flushServerSync();
      if (!this._active(d)) return;
      const data = await Auth.request('request-import/'+d.kind+'/preview',{method:'POST',body:JSON.stringify({rows:d.rows})});
      if (!this._active(d)) return;
      if (!Array.isArray(data?.rows) || data.rows.length !== d.rows.length || !Number.isSafeInteger(data.revision) ||
          data.rows.some((row,i) => row?.row !== i+1 || !['new','error','duplicate'].includes(row.status))) throw new Error('预览结果异常，请重新预览');
      document.getElementById('requestImportResult').innerHTML = this._render(d,data,parsed.numbers);
      const errors = data.rows.filter(r=>r.status==='error').length, count = data.rows.filter(r=>r.status==='new').length;
      if (!errors && count && data.token) d.preview = {revision:data.revision,token:data.token,count,sheet};
      this._message(d,'共 '+data.rows.length+' 条，新增 '+count+' 条，重复 '+(data.rows.length-errors-count)+' 条。'+
        (errors ? errors+' 条错误，整批未导入。请修改后重新选择文件。' : count ? '请核对审批状态和时长，再确认导入。' : '没有需要新增的记录。'),!!errors);
    } catch (error) { this._message(d,error.message,true); }
    finally { d.busy = false; this._buttons(d); }
  },
  async commit() {
    const d = this._dialog;
    if (!this._active(d) || d.busy || !d.preview) return;
    if (d.preview.sheet !== d.names[Number(document.getElementById('requestImportSheet').value)]) { this.changed(); return; }
    if (!App.confirm('确认导入 '+d.preview.count+' 条'+d.title+'？已批准记录将直接计入统计，待审批记录将进入楼长初审。')) return;
    const {token,revision} = d.preview;
    d.preview = null; d.busy = true; this._buttons(d);
    let sent = false, saved = false;
    try {
      this._message(d,'正在导入…');
      await Store.flushServerSync();
      if (!this._active(d)) return;
      const version = Store._writeVersion;
      sent = true;
      const result = await Auth.request('request-import/'+d.kind,{method:'POST',body:JSON.stringify({token,revision,rows:d.rows})});
      saved = true;
      if (d.identity !== CompTimeImport._identity()) return;
      if (await Store.restoreFromServer(version) === false) throw new Error('数据已变化');
      if (!this._active(d)) return;
      this.reset(); App.closeModal();
      if (d.kind === 'overtime') { Overtime._dateFilter = ''; Overtime._refresh(); }
      else { Leave._statusFilter = ''; Leave._refresh(); }
      App.toast('导入完成，新增 '+result.imported+' 条，重复跳过 '+result.duplicates+' 条','success');
    } catch (error) {
      this._message(d,saved ? '已保存，页面刷新失败，请重新加载核对。' :
        error.message + (sent ? '。请重新预览核对后再操作。' : ''),true);
    } finally { d.busy = false; this._buttons(d); }
  }
};

