const assert = require('node:assert/strict');
const fs = require('node:fs');
const path = require('node:path');
const vm = require('node:vm');
const { test } = require('node:test');

const source = fs.readFileSync(path.join(__dirname, '../src/userscript/src/ui/shell.js'), 'utf8');

test('push layout reserves dock width exactly once across resize, overlay, and close', () => {
  const declarations = new Map();
  const classes = new Set();
  const root = {
    style: { setProperty: (name, value) => declarations.set(name, value) },
    classList: { toggle: (name, on) => (on ? classes.add(name) : classes.delete(name)) },
  };
  const context = vm.createContext({
    module: { exports: {} },
    require: () => ({}),
    document: { documentElement: root },
    window: { innerWidth: 2048 },
    requestAnimationFrame: () => {},
  });
  vm.runInContext(source, context);
  const { Shell } = context.module.exports;
  const dock = { hidden: false, getBoundingClientRect: () => ({ width: 632 }) };
  const shell = { layoutMode: 'push', dock };

  Shell.prototype.applyPageLayout.call(shell);
  assert.equal(declarations.get('--patchwork-dock-width'), '632px');
  assert.equal(declarations.get('--patchwork-page-width'), '1416px');
  assert.equal(classes.has('patchwork-pushed'), true);

  context.window.innerWidth = 1600;
  Shell.prototype.applyPageLayout.call(shell);
  assert.equal(declarations.get('--patchwork-page-width'), '968px');

  shell.layoutMode = 'overlay';
  Shell.prototype.applyPageLayout.call(shell);
  assert.equal(declarations.get('--patchwork-page-width'), '1600px');
  assert.equal(classes.has('patchwork-pushed'), false);

  shell.layoutMode = 'push';
  dock.hidden = true;
  Shell.prototype.applyPageLayout.call(shell);
  assert.equal(declarations.get('--patchwork-dock-width'), '0px');
  assert.equal(classes.has('patchwork-pushed'), false);

  assert.match(source, /html\.patchwork-pushed > body \{\s*width: var\(--patchwork-page-width\)/);
  assert.doesNotMatch(source, /calc\(100% - var\(--patchwork-dock-width/);
});

test('pushed body cannot be scrolled sideways by composer focus', () => {
  const bodyRule = source.match(/html\.patchwork-pushed > body \{([\s\S]*?)\n\}/)[1];
  assert.match(bodyRule, /overflow: clip !important/);
  assert.doesNotMatch(bodyRule, /overflow(?:-x|-y)?: (?:hidden|auto|scroll)/);
});
