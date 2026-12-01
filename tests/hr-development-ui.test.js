'use strict';

const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const path = require('node:path');
const vm = require('node:vm');

const source = fs.readFileSync(path.join(__dirname, '../js/hr-development.js'), 'utf8');

class Node {
  constructor(tag) {
    this.tagName = tag.toUpperCase();
    this.children = [];
    this.attributes = {};
    this.events = {};
    this.style = {};
  }
  get isConnected() { return this.tagName === 'BODY' || this.parent?.isConnected === true; }
  get options() { return this.children; }
  get textContent() { return (this.text || '') + this.children.map(child => child.textContent).join(''); }
  set textContent(value) { this.text = value; this.replaceChildren(); }
  setAttribute(name, value) { this.attributes[name] = value; }
  removeAttribute(name) { delete this.attributes[name]; }
  append(...children) { for (const child of children) { this.children.push(child); child.parent = this; } }
  replaceChildren(...children) { for (const child of this.children) child.parent = null; this.children = []; this.append(...children); }
  remove() { this.parent.children = this.parent.children.filter(child => child !== this); this.parent = null; }
  focus() {}
  addEventListener(name, listener) { this.events[name] = listener; }
  trigger(name) { return this.events[name]?.({ preventDefault() {} }); }
  click() { if (!this.disabled) return this.trigger('click'); }
}

function readNodes(root, predicate) {
  return [...(predicate(root) ? [root] : []), ...root.children.flatMap(node => readNodes(node, predicate))];
}

function harness(role, respond) {
  const requests = [];
  const objectUrls = [];
  const revokedUrls = [];
  const body = new Node('body');
  const container = new Node('main');
  const user = { username: 'test', role, employeeId: 3, buildings: ['演示楼栋'] };
  const auth = { _sessionSequence: 1, currentUser: () => user };
  body.append(container);
  const context = vm.createContext({ Node, Auth: auth, Uint8Array, Blob, atob, URLSearchParams,
    document: { createElement: tag => new Node(tag), body },
    Store: { getPersonnelOptions: () => [] },
    URL: {
      createObjectURL(blob) { objectUrls.push(blob); return 'blob:test'; },
      revokeObjectURL(url) { revokedUrls.push(url); }
    },
    setTimeout(callback) { callback(); },
    async fetch(url, options) {
      requests.push({ url, options });
      const data = await respond(url, options);
      return { ok: true, json: async () => ({ ok: true, ...data }) };
    }
  });
  const module = vm.runInContext(source + '\nHRDevelopment;', context);
  return { auth, body, container, requests, objectUrls, revokedUrls,
    render: page => module.render(container, page),
    button(name) { return readNodes(container, node => node.tagName === 'BUTTON' && node.textContent === name)[0]; }
  };
}

const nextTick = () => new Promise(resolve => setImmediate(resolve));
const paged = items => ({ items, total: items.length, page: 1, limit: 20 });

test('candidate attachments request and download private bytes only on explicit action', async () => {
  const name = '<img src=x onerror="fail()">';
  const f = harness('admin', url => {
    if (url.includes('/candidates?')) return paged([{ id: 'candidate', name }]);
    if (url.endsWith('/attachments')) return { items: [{ id: 'file', name: 'resume.pdf', size: 6 }] };
    if (url.endsWith('/attachments/file')) return { name: 'resume.pdf', mime: 'application/pdf', data: 'JVBERi0x' };
    return url.includes('/demands?') ? paged([]) : {};
  });
  await f.render('recruitment');
  await f.button('候选人').click();
  assert.ok(f.container.textContent.includes(name));
  assert.equal(readNodes(f.container, node => node.tagName === 'IMG').length, 0);
  assert.equal(f.requests.some(({ url }) => url.includes('/attachments')), false);
  f.button('附件').click();
  await nextTick();
  assert.equal(f.requests.some(({ url }) => url.endsWith('/attachments/file')), false);
  await f.button('下载').click();
  assert.equal(f.requests.at(-1).options.cache, 'no-store');
  assert.equal(f.objectUrls[0].type, 'application/octet-stream');
  assert.equal(await f.objectUrls[0].text(), '%PDF-1');
  assert.deepEqual(f.revokedUrls, ['blob:test']);
  assert.equal(f.container.textContent.includes('JVBERi0x'), false);
});

test('regional recruitment loads only demands and an ordinary employee only loads personal training', async () => {
  const regional = harness('region_manager', () => paged([]));
  await regional.render('recruitment');
  assert.equal(regional.requests.length, 1);
  assert.match(regional.requests[0].url, /^\/api\/hr\/recruitment\/demands\?/);
  assert.equal(regional.button('新建需求'), undefined);
  assert.equal(regional.button('候选人'), undefined);

  const learner = harness('user', () => ({
    sessions: [{ id: 'session', name: '入职培训', required: true, location: '会议室' }],
    records: [{ id: 'record', employeeId: 3, sessionId: 'session', status: 'pending', canRecord: true }],
    recordPage: { page: 1, hasMore: false }, capabilities: { manage: true }
  }));
  await learner.render('training');
  assert.match(learner.requests[0].url, /training\?page=1&personal=1$/);
  assert.ok(learner.container.textContent.includes('会议室'));
  assert.equal(learner.button('登记'), undefined);
  assert.equal(learner.button('培训课程'), undefined);
});

test('stale tab or session responses cannot display old scoped data', async () => {
  let resolveDemand;
  const pendingDemand = new Promise(resolve => { resolveDemand = resolve; });
  const f = harness('leader', url => url.includes('/demands?') ? pendingDemand : url.includes('/applications?') ? paged([]) : {});
  const pending = f.render('recruitment');
  await f.button('我的面试').click();
  resolveDemand(paged([{ position: '陈旧需求', actions: [] }]));
  await pending;
  assert.equal(f.container.textContent.includes('陈旧需求'), false);
  const reload = f.button('招聘需求').click();
  f.auth._sessionSequence++;
  await reload;
  assert.equal(f.container.textContent.includes('陈旧需求'), false);
});

test('a pending form submission disables repeat submissions until it settles', async () => {
  let resolveSave;
  const pendingSave = new Promise(resolve => { resolveSave = resolve; });
  const f = harness('admin', (url, options) => {
    if (options.method === 'POST') return pendingSave;
    if (url.includes('/demands?')) return paged([]);
    return { buildings: ['演示楼栋'], departments: ['演示部门'], positions: ['演示岗位'] };
  });
  await f.render('recruitment');
  f.button('新建需求').click();
  const submit = f.button('保存');
  const editors = readNodes(f.container, node => node.tagName === 'FORM' && node.children.includes(submit));
  const first = editors[0].trigger('submit');
  const second = editors[0].trigger('submit');
  assert.equal(submit.disabled, true);
  assert.equal(f.requests.filter(({ options }) => options.method === 'POST').length, 1);
  resolveSave({});
  await Promise.all([first, second]);
  await nextTick();
  assert.match(f.container.textContent, /已保存/);
});
