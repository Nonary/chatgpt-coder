const assert = require('node:assert/strict');
const fs = require('node:fs');
const path = require('node:path');
const { test } = require('node:test');

const ROOT = path.join(__dirname, '..');
const EXTENSION = path.join(ROOT, 'src', 'proxy-extension');

function readJson(file) {
  return JSON.parse(fs.readFileSync(path.join(EXTENSION, file), 'utf8'));
}

test('proxy compatibility extension is a static Manifest V3 ruleset', () => {
  const manifest = readJson('manifest.json');

  assert.equal(manifest.manifest_version, 3);
  assert.deepEqual(manifest.permissions, ['declarativeNetRequestWithHostAccess']);
  assert.deepEqual(manifest.host_permissions, [
    'https://chatgpt.com/*',
    'https://chat.openai.com/*',
  ]);
  assert.deepEqual(manifest.declarative_net_request.rule_resources, [{
    id: 'chatgpt_proxy_compatibility',
    enabled: true,
    path: 'rules.json',
  }]);
  assert.equal(manifest.background, undefined);
  assert.equal(manifest.content_scripts, undefined);
});

test('proxy compatibility rule disables Brotli for ChatGPT CDN scripts', () => {
  const rules = readJson('rules.json');
  assert.equal(rules.length, 1);

  const [rule] = rules;
  assert.equal(rule.action.type, 'modifyHeaders');
  assert.deepEqual(rule.condition.resourceTypes, ['script']);
  const filter = new RegExp(rule.condition.regexFilter);
  assert.equal(filter.test('https://chatgpt.com/cdn/assets/385910.aeffdd7622.js'), true);
  assert.equal(filter.test('https://chat.openai.com/cdn/assets/385910.example.js'), true);
  assert.equal(filter.test('https://chatgpt.com/cdn/assets/908190.example.js'), false);
  assert.equal(filter.test('https://chatgpt.com/backend-api/conversation'), false);

  const headers = Object.fromEntries(rule.action.requestHeaders.map((entry) => [entry.header, entry]));
  assert.deepEqual(headers['accept-encoding'], {
    header: 'accept-encoding',
    operation: 'set',
    value: 'identity',
  });
  assert.equal(headers['cache-control'], undefined);
  assert.equal(headers.pragma, undefined);
});
