'use strict';
const { test } = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const path = require('node:path');
const vm = require('node:vm');

const read = file => fs.readFileSync(path.join(__dirname, '..', file), 'utf8');
const title = '华北一部酒仙桥人员管理平台';

test('系统名称在登录、桌面、状态和手机安装入口保持一致', () => {
  const index = read('index.html'), login = read('login.html'), status = read('status.html');
  const manifest = JSON.parse(read('manifest.json'));
  assert.equal(manifest.name, title);
  assert.equal(manifest.short_name, '人员信息');
  assert.equal(manifest.id, './');
  assert.equal(manifest.start_url, './login.html');
  assert.ok(manifest.description.includes(title));
  for (const page of [index, login, status]) {
    assert.ok(page.match(/<title>(.*?)<\/title>/)[1].includes(title));
    assert.ok(page.match(/<h1[^>]*>(.*?)<\/h1>/)[1].replace(/<br\s*\/?>/g, '').includes(title));
    assert.ok(!page.includes('人力资源'));
  }
  assert.ok(login.match(/<footer[^>]*>(.*?)<\/footer>/s)[1].includes(title));
  for (const page of [index, login]) assert.match(page, /apple-mobile-web-app-title" content="人员信息"/);
  for (const file of ['js/app.js','js/ai.js','js/admin.js','js/feishu.js']) {
    assert.ok(!read(file).includes('人力资源'));
    assert.ok(index.includes(file + (file === 'js/app.js' ? '?v=20261230-nav' : '?v=20261227-name')));
  }
});

test('人员信息沿用原有菜单、工作台入口、路由及权限过滤', () => {
  let allow = true, opened = 0;
  const pageTitle = {}, pageContent = { classList: { remove() {} } };
  const app = vm.runInNewContext(read('js/app.js') + '\nApp;', {
    Auth: { currentUser: () => ({role: 'admin'}), canAccessPage: key => key !== 'employees' || allow },
    Employees: { render(target) { assert.equal(target, pageContent); opened++; } },
    document: { getElementById: id => ({ pageTitle, pageContent })[id], querySelectorAll: () => [] }
  });
  assert.equal(app._visibleNavItems().find(item => item.page === 'employees').label, '人员信息');
  assert.equal(app._workbenchModules().find(item => item.page === 'employees').label, '人员信息');
  app.navigate('employees');
  assert.equal(pageTitle.textContent, '👤 人员信息');
  assert.equal(opened, 1);
  allow = false;
  assert.ok(!app._workbenchModules().some(item => item.page === 'employees'));
  assert.ok(!app._visibleNavItems().some(item => item.page === 'employees'));
});
