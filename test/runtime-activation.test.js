const assert = require('node:assert/strict');
const fs = require('node:fs');
const path = require('node:path');
const vm = require('node:vm');
const { test } = require('node:test');

test('agent rebuild requires explicit page reload to activate the browser runtime', async () => {
  let reloads = 0;
  const context = vm.createContext({
    module: { exports: {} },
    require: () => ({}),
    window: { location: { reload: () => { reloads += 1; } } },
  });
  vm.runInContext(fs.readFileSync(path.join(__dirname, '../src/userscript/src/app.js'), 'utf8'), context);
  const { App } = context.module.exports;
  for (const rebuild of [false, true]) {
    const notices = [];
    const revisions = [];
    const app = {
      shell: {
        confirm: async () => true,
        setUpdateNotice: (notice) => notices.push(notice),
        setStatus: () => {},
      },
      api: { applyUpdate: async (options) => {
        assert.equal(options.rebuild, rebuild);
        return { revision: 'rebuilt-revision' };
      } },
      waitForRevision: async (revision) => revisions.push(revision),
      transport: { kind: 'bridge' },
      toast: () => {},
      checkForUpdate: async () => assert.fail('successful rebuild should not enter error path'),
    };
    const before = reloads;
    await App.prototype.buildActions.call(app).updateAgent({ rebuild });
    assert.deepEqual(revisions, ['rebuilt-revision']);
    const final = notices.at(-1);
    assert.match(final.message, /Reload ChatGPT.*runtime/);
    assert.match(final.message, /bookmarklet/);
    assert.equal(final.actionLabel, 'Reload ChatGPT');
    assert.equal(reloads, before, 'do not discard an active chat without an explicit click');
    final.onAction();
    assert.equal(reloads, before + 1);
  }
});
