'use strict';
const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const path = require('node:path');
const {createHash} = require('node:crypto');

const read = name => fs.readFileSync(path.join(__dirname,'..',name),'utf8');

test('login, registration and sidebar retain the transparent original logo without a light tile', () => {
  const css = read('css/brand-logo.css');
  const encoded = css.match(/data:image\/png;base64,([A-Za-z0-9+/=]+)/)[1];
  const image = Buffer.from(encoded,'base64');
  assert.equal(createHash('sha256').update(image).digest('hex'),'50adb06433df0d9c70d6d61d71c6616a06e31414d1daf25a5e47c31c57981b20');
  assert.equal(image.readUInt32BE(16),354);
  assert.equal(image.readUInt32BE(20),49);
  assert.equal(image[25],6);
  assert.match(css,/aspect-ratio:\s*354\s*\/\s*49/);
  assert.match(css,/\.hr-brand-mark\s*\{[^}]*background:\s*transparent;/);
  assert.doesNotMatch(css,/\b(?:border|box-shadow|background-color)\s*:|#f8faff|#dbe7fa/i);
  for (const page of ['index.html','login.html']) {
    const html = read(page);
    assert.equal(html.match(/css\/brand-logo\.css\?v=20261229-transparent/g)?.length,1);
    assert.match(html,/class="hr-brand-mark" role="img" aria-label="世纪互联 VNET"/);
  }
});
