/** 本人的小时数；仅按服务端绑定的 employeeId 汇总已批准记录。 */
const MyHours = {
  summary() {
    var user = Auth.currentUser();
    var id = user && Number(user.employeeId);
    var employee = id && Store.getEmployees().find(function (emp) { return Number(emp.id) === id && Auth.canAccessEmployee(emp.id); });
    if (!employee) return null;
    var overtime = Store.getOvertime().filter(function (record) { return Number(record.employeeId) === id && record.status === 'approved'; });
    var feeHours = overtime.filter(function (record) { return !Store.isCompensatoryOvertime(record); }).reduce(function (sum, record) { return sum + (Number(record.hours) || 0); }, 0);
    var balance = Store.getTimeBalance(employee.id);
    var history = Store.getCompTimeHistory(employee.id);
    return {
      totalHours: feeHours + (Number(balance.overtimeHours) || 0),
      feeHours: feeHours,
      overtimeHours: Number(balance.overtimeHours) || 0,
      usedHours: Number(balance.compensatoryHours) || 0,
      remainingHours: Number(balance.remainingHours) || 0,
      ...(balance.openingHours === undefined ? {} : { openingHours: balance.openingHours }),
      ...(history.length ? { history } : {})
    };
  },

  render(container) {
    var summary = this.summary();
    if (!summary) {
      container.innerHTML = '<div class="card"><div class="card-header"><h3>我的小时数</h3></div><div class="card-body"><p>当前账号尚未关联人员信息，请联系管理员核对。</p></div></div>';
      return;
    }
    var cards = [
      ['总加班时长', summary.totalHours, 'primary'],
      ['费用加班时长', summary.feeHours, 'info'],
      ['调休加班时长', summary.overtimeHours, 'primary'],
      ['已使用调休时长', summary.usedHours, 'warning'],
      ['剩余调休时长', summary.remainingHours, 'success']
    ];
    if (summary.openingHours !== undefined) cards.splice(3, 0, ['期初调休余额', summary.openingHours, 'info']);
    var history = summary.history || [];
    var precision = history.length || cards.some(card => Math.abs(card[1] * 10 - Math.round(card[1] * 10)) > 0.00001) ? 2 : 1;
    container.innerHTML = '<div class="card"><div class="card-header"><h3>我的小时数</h3><span style="font-size:12px;color:var(--text-light);">' +
      (history.length ? '统计已批准记录和已入账历史小时数' : '仅统计已批准记录') + '</span></div><div class="card-body">' +
      '<div class="stats-grid" style="grid-template-columns:repeat(auto-fit,minmax(140px,1fr));margin-bottom:0;">' +
      cards.map(function (card) { return '<div class="stat-card ' + card[2] + '"><div class="stat-label">' + card[0] + '</div><div class="stat-value">' + card[1].toFixed(precision) + 'h</div></div>'; }).join('') + '</div></div></div>' +
      this.renderHistory(history);
  },

  renderHistory(history) {
    if (!history.length) return '';
    const labels = { opening: '期初余额', earned: '获得调休', used: '使用调休' };
    const escape = value => String(value ?? '').replace(/[&<>"']/g, char => ({ '&': '&amp;', '<': '&lt;', '>': '&gt;', '"': '&quot;', "'": '&#39;' }[char]));
    const rows = history.slice().sort((a, b) => b.date.localeCompare(a.date)).map(row => {
      const treatment = row.type === 'opening' ? '余额截止日' : row.counted ? '计入当前余额' : '已含在期初余额';
      return '<tr><td>' + escape(row.date) + '</td><td>' + labels[row.type] + '</td><td>' + Number(row.hours).toFixed(2) + '</td><td>' + treatment + '</td><td>' + escape(row.note) + '</td></tr>';
    });
    return '<div class="card"><div class="card-header"><h3>历史调休记录</h3></div><div class="card-body">' +
      '<div class="table-responsive"><table><thead><tr><th scope="col">日期</th><th scope="col">类型</th><th scope="col">小时数</th><th scope="col">余额处理</th><th scope="col">备注</th></tr></thead><tbody>' +
      rows.join('') + '</tbody></table></div></div></div>';
  }
};
