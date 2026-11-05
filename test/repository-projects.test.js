const assert = require('node:assert/strict');
const { test } = require('node:test');
const { Store } = require('../src/userscript/src/store');
// Match the userscript tests' CSS import shim without building the browser bundle.
const stylesPath = require.resolve('../src/userscript/src/ui/styles.css');
const previousStyles = require.cache[stylesPath];
require.cache[stylesPath] = { exports: '' };
const { App } = require('../src/userscript/src/app');
if (previousStyles) require.cache[stylesPath] = previousStyles;
else delete require.cache[stylesPath];
const { createTaskInput } = require('../src/userscript/src/task-input');
const { repositoryAccess, repositorySelectionKey } = require('../src/userscript/src/repository-selections');

function storage(context) {
  const original = Object.getOwnPropertyDescriptor(global, 'localStorage');
  const data = new Map();
  Object.defineProperty(global, 'localStorage', { configurable: true, value: {
    getItem: (key) => data.get(key) ?? null,
    setItem: (key, value) => data.set(key, value),
    removeItem: (key) => data.delete(key),
  } });
  context.after(() => {
    if (original) Object.defineProperty(global, 'localStorage', original);
    else delete global.localStorage;
  });
  return data;
}

function select(store, paths) {
  store.set({ repositories: paths.map((path) => ({ path, name: path })) }, 'silent');
  store.setRepositoryScope(paths);
}

test('projects retain access and submodules across save, rename, replace, delete, and reload', (context) => {
  storage(context);
  const store = new Store();
  select(store, ['/api', '/docs']);
  store.setComposer({
    repositories: [{ path: '/api', access: 'edit' }, { path: '/docs', access: 'context' }],
    submodules: { mode: 'select', selections: { child: { included: true, access: 'context' } } },
  });
  const saved = store.saveRepositoryProject('Website');
  const key = repositorySelectionKey(saved);
  store.setRepositoryScope(['/api']);
  store.saveRepositoryProject('Renamed', saved.id, { updateSelection: false });
  assert.equal(repositorySelectionKey(store.state.repositoryProjects[0]), key);
  const reloaded = new Store();
  assert.equal(reloaded.state.repositoryProjects[0].name, 'Renamed');
  assert.equal(reloaded.state.repositoryProjects[0].repositories[1].access, 'context');
  assert.equal(reloaded.state.repositoryProjects[0].submodules.selections.child.access, 'context');
  assert.throws(() => store.saveRepositoryProject('renamed'), /already exists/);
  store.saveRepositoryProject('Renamed', saved.id);
  assert.equal(store.state.repositoryProjects[0].repositories.length, 1);
  store.removeRepositoryProject(saved.id);
  assert.equal(new Store().state.repositoryProjects.length, 0);
  store.setRepositoryScope([]);
  assert.throws(() => store.saveRepositoryProject('Empty'), /at least one repository/);
});

test('recent selections retain outgoing settings, deduplicate, and stay bounded', (context) => {
  storage(context);
  const store = new Store();
  select(store, ['/a', '/b']);
  store.setRepositoryScope(['/a']);
  store.setComposer({ repositories: [{ path: '/a', access: 'context' }] });
  store.setRepositoryScope(['/b']);
  assert.equal(store.state.recentRepositorySelections[0].repositories[0].access, 'context');
  store.rememberRepositorySelection();
  store.rememberRepositorySelection();
  assert.equal(store.state.recentRepositorySelections.filter((item) => item.repositories[0].path === '/b').length, 1);
  for (let index = 0; index < 12; index += 1) {
    store.setComposer({ repositories: [{ path: `/repo-${index}` }] });
    store.rememberRepositorySelection();
  }
  assert.equal(new Store().state.recentRepositorySelections.length, 8);
});

test('explicit access survives refresh, reload, and both task modes despite stale readOnly flags', (context) => {
  storage(context);
  assert.equal(repositoryAccess({ access: 'edit', readOnly: true }), 'edit');
  assert.equal(repositoryAccess({ readOnly: true }), 'context');
  const store = new Store();
  select(store, ['/docs']);
  store.setComposer({ repositories: [{ path: '/docs', access: 'context', readOnly: false }] });
  store.setRepositoryScope(['/docs']);
  assert.equal(store.state.composer.repositories[0].readOnly, true);
  const reloaded = new Store();
  for (const mode of ['ask', 'agent']) {
    const input = createTaskInput({ ...reloaded.state.composer, mode });
    assert.deepEqual(input.repositories, [{ path: '/docs', access: 'context', readOnly: true }]);
    assert.equal(input.answerOnly, mode === 'ask');
  }
});

function appFor(store, api) {
  const app = Object.create(App.prototype);
  Object.assign(app, {
    store, api, renderActiveView: () => {}, refreshSourcePaths: async () => {},
    toast: () => {}, persist: () => {},
  });
  app.actions = app.buildActions();
  return app;
}

test('project switching is atomic on failure and the latest requested group wins', async (context) => {
  storage(context);
  const store = new Store();
  select(store, ['/current']);
  store.setComposer({ taskText: 'Keep my draft', treeSelection: 'old-tree', skillIds: ['old-skill'] });
  const pending = [];
  const app = appFor(store, { addRepositories: () => new Promise((resolve, reject) => pending.push({ resolve, reject })) });
  const failed = app.actions.switchRepositorySelection({ repositories: [{ path: '/missing' }] });
  pending[0].reject(new Error('Missing repository'));
  await assert.rejects(failed, /Missing repository/);
  assert.deepEqual(store.state.repositoryScopePaths, ['/current']);
  assert.equal(store.state.composer.treeSelection, 'old-tree');

  const first = app.actions.switchRepositorySelection({ repositories: [{ path: '/first' }] });
  const second = app.actions.switchRepositorySelection({ repositories: [{ path: '/second', access: 'context' }] });
  pending[2].resolve({ repositories: [{ path: '/second', name: 'second' }] });
  await second;
  pending[1].resolve({ repositories: [{ path: '/first', name: 'first' }] });
  await first;
  assert.deepEqual(store.state.repositoryScopePaths, ['/second']);
  assert.equal(store.state.composer.repositories[0].readOnly, true);
  assert.equal(store.state.composer.taskText, 'Keep my draft');
  assert.equal(store.state.composer.treeSelection, '');
  assert.deepEqual(store.state.composer.skillIds, []);
});

test('Ask mode lets users change repository access in composer settings', async (context) => {
  storage(context);
  const store = new Store();
  select(store, ['/docs']);
  const nodes = [];
  const h = (tag, attributes = {}, ...children) => {
    const node = { tag, attributes, children, value: attributes.value || '', addEventListener() {} };
    nodes.push(node);
    return node;
  };
  const vm = require('node:vm');
  const fs = require('node:fs');
  const path = require('node:path');
  const moduleContext = vm.createContext({
    module: { exports: {} },
    require: (specifier) => specifier === '../dom'
      ? { h, option: (value, label) => h('option', { value }, label), replace: (node, ...children) => { node.children = children; } }
      : { repositoryAccess },
  });
  vm.runInContext(fs.readFileSync(path.join(__dirname, '../src/userscript/src/ui/dialogs/composer-settings.js'), 'utf8'), moduleContext);
  moduleContext.module.exports.openComposerSettings({
    ctx: {
      store, api: { submodules: async () => ({ submodules: [] }) },
      shell: { modal: () => ({ close() {}, backdrop: { addEventListener() {} } }) },
      actions: {}, persist() {}, renderActiveView() {},
    },
    newTreeValue: '__new__', newProjectValue: '__new__',
  });
  await Promise.resolve();
  const accessSelect = nodes.filter((node) => node.attributes.title?.startsWith('Agent access for')).at(-1);
  assert.ok(accessSelect);
  assert.notEqual(accessSelect.attributes.disabled, true);
  accessSelect.value = 'context';
  accessSelect.attributes.onchange();
  assert.equal(store.state.composer.repositories[0].access, 'context');
  assert.equal(store.state.composer.repositories[0].readOnly, true);
  assert.equal(createTaskInput(store.state.composer).repositories[0].readOnly, true);
});

test('status refreshes from an old group cannot replace the new group status', async (context) => {
  storage(context);
  const store = new Store();
  select(store, ['/a', '/b']);
  store.setRepositoryScope(['/a']);
  let resolveStatus;
  const app = appFor(store, { gitStatus: () => new Promise((resolve) => { resolveStatus = resolve; }) });
  const pending = App.prototype.refreshSourcePaths.call(app, ['/a']);
  app.setRepositoryScope(['/b']);
  store.set({ sourceStatuses: { '/b': { changes: [] } } });
  resolveStatus({ changes: [{ path: 'old.txt' }] });
  await pending;
  assert.deepEqual(Object.keys(store.state.sourceStatuses), ['/b']);
});
