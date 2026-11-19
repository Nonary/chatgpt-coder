const { h, option, replace } = require('../dom');
const { mergeRepositoryCatalog } = require('./repository-picker');

// No task, snapshot or checkout identity is assumed. Mapping is an explicit
// operator choice so a result from another machine cannot silently target a
// similarly named, unrelated repository.
function openStandaloneImport({ shell, api, preview, text, knownRepositories = [], onApplied, onResolve }) {
  const changed = preview.repositories.filter((repository) => repository.changed);
  const notice = h('p', { class: 'field-help' },
    'Choose a local Git repository for each changed patch. The original task and base commit are not required. '
    + 'Patchwork checks every target before applying anything; incompatible changes are not forced. '
    + 'Changes are left uncommitted.');
  const listing = h('div', { class: 'standalone-import-list' });
  const errorStatus = h('p', { class: 'export-branch-error', role: 'alert', hidden: true });
  const applyButton = h('button', { class: 'primary', disabled: true }, 'Apply imported result');
  const resolveButton = h('button', { class: 'primary', hidden: true }, 'Resolve in a new chat');
  const selected = new Map();
  const selectors = new Map();
  let catalog = mergeRepositoryCatalog(knownRepositories);
  let importing = false;
  let conflictTask = null;
  let handle;

  const refresh = () => {
    applyButton.hidden = Boolean(conflictTask);
    applyButton.disabled = importing || Boolean(conflictTask) || changed.length === 0
      || changed.some((repository) => !selected.get(repository.id))
      || new Set([...selected.values()].filter(Boolean)).size !== changed.length;
    applyButton.textContent = importing ? 'Applying…' : `Apply ${changed.length} patch${changed.length === 1 ? '' : 'es'}`;
    resolveButton.disabled = importing;
  };
  const renderOptions = () => {
    for (const [id, selector] of selectors) {
      const current = selected.get(id) || '';
      replace(selector,
        option('', 'Choose a local repository…', current === ''),
        ...catalog.map((repository) => option(repository.path,
          `${repository.name} · ${repository.path}`, current === repository.path)));
      selector.value = current;
    }
    refresh();
  };
  const browse = async (id) => {
    errorStatus.hidden = true;
    try {
      const { path } = await api.selectDirectory();
      if (!path) return;
      catalog = mergeRepositoryCatalog(catalog, [{ path, name: path.split(/[\\/]/).filter(Boolean).pop() || path }]);
      selected.set(id, path);
      conflictTask = null;
      resolveButton.hidden = true;
      renderOptions();
    } catch (error) {
      errorStatus.textContent = `Could not choose repository: ${error.message}`;
      errorStatus.hidden = false;
    }
  };

  for (const repository of changed) {
    const select = h('select', {
      class: 'field-control', 'aria-label': `Apply ${repository.id} to repository`,
      onchange: () => {
        selected.set(repository.id, select.value);
        conflictTask = null;
        resolveButton.hidden = true;
        errorStatus.hidden = true;
        refresh();
      },
    });
    selectors.set(repository.id, select);
    listing.append(h('div', { class: 'export-branch-repository standalone-import-entry' },
      h('div', { class: 'export-branch-heading' },
        h('strong', {}, repository.id),
        h('span', { class: 'field-help' },
          `${repository.bytes.toLocaleString()} patch bytes · Source base: ${repository.baseCommit || 'not supplied'}`)),
      h('div', { class: 'row wrap standalone-import-target' },
        select,
        h('button', { class: 'secondary', onclick: () => browse(repository.id) }, 'Browse folder…'))));
  }
  renderOptions();
  applyButton.addEventListener('click', async () => {
    if (applyButton.disabled || importing) return;
    importing = true;
    refresh();
    errorStatus.hidden = true;
    try {
      const result = await onApplied(text, changed.map(({ id }) => ({ id, path: selected.get(id) })));
      if (result?.conflictTask) {
        conflictTask = result.conflictTask;
        errorStatus.textContent = 'The imported patch could not be merged automatically. '
          + 'No files were changed. The original patches and selected targets have been saved '
          + 'so you can submit a conflict-resolution task in a new chat.';
        errorStatus.hidden = false;
        resolveButton.hidden = false;
      } else {
        handle.close();
      }
    } catch (error) {
      errorStatus.textContent = `Import failed: ${error.message}`;
      errorStatus.hidden = false;
    } finally {
      importing = false;
      if (handle.backdrop.isConnected) refresh();
    }
  });

  resolveButton.addEventListener('click', () => {
    if (!conflictTask || importing) return;
    const taskId = conflictTask.taskId;
    handle.close();
    onResolve(taskId);
  });

  handle = shell.modal({
    title: 'Import result without a task', width: 'min(740px, 100%)',
    body: h('div', { class: 'repository-picker' },
      h('p', { class: 'muted' }, preview.summary || 'Patchwork result'),
      notice,
      changed.length ? listing : h('p', { class: 'field-help' }, 'This result contains no file changes.'),
      errorStatus),
    footer: [h('span', { class: 'field-help' }, `${changed.length} changed repositor${changed.length === 1 ? 'y' : 'ies'}`),
      h('div', { class: 'spacer' }),
      h('button', { class: 'secondary', onclick: () => handle.close() }, 'Cancel'),
      applyButton,
      resolveButton],
  });
  api.repositoryCatalog().then(({ repositories }) => {
    if (!handle.backdrop.isConnected) return;
    catalog = mergeRepositoryCatalog(catalog, repositories || []);
    renderOptions();
  }).catch((error) => {
    if (!handle.backdrop.isConnected) return;
    errorStatus.textContent = `Could not load remembered repositories: ${error.message}. You can still browse for a folder.`;
    errorStatus.hidden = false;
  });
  return handle;
}

module.exports = { openStandaloneImport };
