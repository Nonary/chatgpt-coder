const { h, replace, shortCommit } = require('../dom');

const BRANCH_PAGE_SIZE = 150;

function matchingBranches(repositories, query, { selected, selectedOnly = false } = {}) {
  const terms = String(query || '').trim().toLowerCase().split(/\s+/).filter(Boolean);
  return repositories.map(({ repository, branches }) => ({
    repository,
    branches: branches.filter((branch) => {
      if (selectedOnly && (branch.current || !selected?.get(repository.path)?.has(branch.ref))) return false;
      const searchable = `${repository.name} ${repository.path} ${branch.name} ${branch.ref}`.toLowerCase();
      return terms.every((term) => searchable.includes(term));
    }),
  }));
}

// The same picker is used for task creation and standalone export. The checkout
// is always included by the agent; additional refs are explicit choices here.
function openBundleExport({ shell, api, input, onExport, onChoose, initialSelections = [] }) {
  const choosing = typeof onChoose === 'function';
  const searchInput = h('input', {
    type: 'search', class: 'field-control picker-search',
    placeholder: 'Search branches or repositories…',
    'aria-label': choosing ? 'Search task branches' : 'Search export branches', autocomplete: 'off',
  });
  const help = h('p', { class: 'field-help' },
    `The current checkout is always included (even when detached). Select additional local or remote branches to ${choosing ? 'include in the task package' : 'export'}.`);
  const branchList = h('div', { class: 'export-branch-list', 'aria-label': 'Repository branches', role: 'region', tabIndex: 0 },
    h('p', { class: 'field-help' }, 'Loading branches…'));
  const resultStatus = h('span', { class: 'field-help', role: 'status' }, 'Loading branches…');
  const matchStatus = h('span', { class: 'field-help export-branch-match-count' });
  const errorStatus = h('p', { class: 'export-branch-error', role: 'alert', hidden: true });
  const downloadButton = h('button', { class: 'primary', disabled: true }, choosing ? 'Use selected branches' : 'Export bundle');
  let repositories = [];
  const selected = new Map();
  const collapsed = new Set();
  let groupCounters = new Map();
  let loading = true;
  let exporting = false;
  let selectedOnly = false;
  let visibleLimit = BRANCH_PAGE_SIZE;
  let handle;

  const extraCount = (repository, branches) => branches.filter((branch) =>
    !branch.current && selected.get(repository.path)?.has(branch.ref)).length;
  const totalExtras = () => repositories.reduce((total, { repository, branches }) =>
    total + extraCount(repository, branches), 0);
  const showAllButton = h('button', {
    class: 'export-branch-tab', type: 'button', 'aria-pressed': 'true',
    onclick: () => changeView(false),
  }, 'All branches');
  const showSelectedButton = h('button', {
    class: 'export-branch-tab', type: 'button', 'aria-pressed': 'false',
    onclick: () => changeView(true),
  }, 'Selected (0)');
  const selectMatchesButton = h('button', {
    class: 'text-button', type: 'button', onclick: () => bulk(true),
  }, 'Select all matches');
  const clearMatchesButton = h('button', {
    class: 'text-button', type: 'button', onclick: () => bulk(false),
  }, 'Clear matches');
  const controls = h('div', { class: 'export-branch-controls' },
    h('div', { class: 'export-branch-tabs', role: 'group', 'aria-label': 'Branches to display' },
      showAllButton, showSelectedButton),
    h('div', { class: 'export-branch-bulk-actions' }, selectMatchesButton, clearMatchesButton),
    matchStatus);

  const sync = () => {
    downloadButton.disabled = loading || exporting;
    downloadButton.textContent = exporting ? (choosing ? 'Saving…' : 'Exporting…') : (choosing ? 'Use selected branches' : 'Export bundle');
    showAllButton.disabled = loading;
    showSelectedButton.disabled = loading;
    showAllButton.setAttribute('aria-pressed', String(!selectedOnly));
    showSelectedButton.setAttribute('aria-pressed', String(selectedOnly));
    showSelectedButton.textContent = `Selected (${totalExtras()})`;
    const matches = matchingBranches(repositories, searchInput.value, { selected, selectedOnly });
    const matchCount = matches.reduce((total, { branches }) => total + branches.length, 0);
    matchStatus.textContent = searchInput.value.trim() || selectedOnly
      ? `${matchCount} matching branch${matchCount === 1 ? '' : 'es'}`
      : `${matchCount} branches available`;
    selectMatchesButton.hidden = selectedOnly;
    selectMatchesButton.disabled = loading || exporting || matchCount === 0;
    clearMatchesButton.disabled = loading || exporting || !matches.some(({ repository, branches }) =>
      branches.some((branch) => !branch.current && selected.get(repository.path)?.has(branch.ref)));
    for (const { repository, branches } of repositories) {
      const counter = groupCounters.get(repository.path);
      if (counter) counter.textContent = `${extraCount(repository, branches)} extra selected`;
    }
    if (loading) return;
    const extra = totalExtras();
    resultStatus.textContent = `${repositories.length} checkout${repositories.length === 1 ? '' : 's'} + ${extra} additional branch${extra === 1 ? '' : 'es'}`;
  };

  const render = ({ resetScroll = false } = {}) => {
    if (loading) return;
    const scrollTop = resetScroll ? 0 : branchList.scrollTop;
    const groups = matchingBranches(repositories, searchInput.value, { selected, selectedOnly });
    const totalMatches = groups.reduce((total, { branches }) => total + branches.length, 0);
    let remaining = visibleLimit;
    const entries = [];
    groupCounters = new Map();
    for (const { repository, branches } of groups) {
      const visible = branches.slice(0, remaining);
      remaining -= visible.length;
      if (!visible.length) {
        if (!selectedOnly && !searchInput.value.trim() && repository.branch === '(detached HEAD)'
          && branches.length === 0) {
          entries.push(h('section', { class: 'export-branch-repository' },
            h('div', { class: 'export-branch-heading' },
              h('span', { class: 'export-branch-repo-name' },
                h('strong', {}, repository.name),
                h('span', { class: 'field-help', title: repository.path }, repository.path))),
            h('p', { class: 'field-help export-branch-detached' },
              `Detached HEAD · ${shortCommit(repository.baseCommit)} · Included automatically`)));
        }
        continue;
      }
      const countLabel = h('span', { class: 'export-branch-count' });
      groupCounters.set(repository.path, countLabel);
      const autoExpand = Boolean(searchInput.value.trim()) || selectedOnly;
      entries.push(h('details', {
        class: 'export-branch-repository', open: autoExpand || !collapsed.has(repository.path),
        ontoggle: (event) => {
          // Filtering temporarily expands matching groups without forgetting
          // which repositories the user collapsed in the unfiltered view.
          if (autoExpand || !event.target.isConnected) return;
          if (event.target.open) collapsed.delete(repository.path);
          else collapsed.add(repository.path);
        },
      },
      h('summary', { class: 'export-branch-heading' },
        h('span', { class: 'export-branch-repo-name' },
          h('strong', {}, repository.name),
          h('span', { class: 'field-help', title: repository.path }, repository.path)),
        countLabel),
      ...visible.map((branch) => h('label', {
        class: 'export-branch-option', title: branch.ref,
      },
      h('input', {
        type: 'checkbox', checked: selected.get(repository.path).has(branch.ref),
        disabled: branch.current || exporting,
        onchange: (event) => {
          if (exporting || branch.current) return;
          if (event.target.checked) selected.get(repository.path).add(branch.ref);
          else selected.get(repository.path).delete(branch.ref);
          // Keep the scroll position and focused checkbox in the all-branches
          // view; selected-only rows must disappear as they are unchecked.
          if (selectedOnly) {
            const checkboxes = [...branchList.querySelectorAll('input[type="checkbox"]:not(:disabled)')];
            const position = checkboxes.indexOf(event.target);
            render();
            const remaining = branchList.querySelectorAll('input[type="checkbox"]:not(:disabled)');
            if (remaining.length) remaining[Math.min(position, remaining.length - 1)].focus({ preventScroll: true });
            else showAllButton.focus({ preventScroll: true });
          } else sync();
        },
      }),
      h('span', { class: 'export-branch-description' },
        h('span', { class: 'title' }, branch.name),
        h('span', { class: 'subtitle' }, `${branch.kind === 'local' ? 'Local' : 'Remote'} · ${shortCommit(branch.commit)}${branch.current ? ' · Current checkout (required)' : ''}`)),
      ))));
      if (remaining === 0) break;
    }
    if (!entries.length) {
      entries.push(h('p', { class: 'field-help export-branch-empty' },
        selectedOnly ? 'No additional branches selected match this view. Switch to All branches to add some.'
          : searchInput.value.trim() ? 'No branches match your search.'
            : 'No named branches found. The current checkout will still be exported.'));
    }
    if (totalMatches > visibleLimit) {
      entries.push(h('div', { class: 'export-branch-more' },
        h('span', { class: 'field-help' }, `Showing ${visibleLimit} of ${totalMatches} matching branches.`),
        h('button', { class: 'secondary', type: 'button',
          onclick: () => {
            visibleLimit += BRANCH_PAGE_SIZE;
            render();
            // Keep keyboard users in the scroll region after this button is replaced.
            branchList.focus({ preventScroll: true });
          },
        }, 'Show more branches')));
    }
    replace(branchList, ...entries);
    branchList.scrollTop = scrollTop;
    sync();
  };

  const changeView = (nextSelectedOnly) => {
    if (loading || selectedOnly === nextSelectedOnly) return;
    selectedOnly = nextSelectedOnly;
    visibleLimit = BRANCH_PAGE_SIZE;
    render({ resetScroll: true });
  };

  const bulk = (add) => {
    if (loading || exporting) return;
    for (const { repository, branches } of matchingBranches(repositories, searchInput.value, { selected, selectedOnly })) {
      for (const branch of branches) {
        if (branch.current) continue;
        if (add) selected.get(repository.path).add(branch.ref);
        else selected.get(repository.path).delete(branch.ref);
      }
    }
    render();
  };

  const load = async () => {
    loading = true;
    sync();
    errorStatus.hidden = true;
    replace(branchList, h('p', { class: 'field-help' }, 'Loading branches…'));
    try {
      const response = await api.exportBranches(input);
      if (!handle.backdrop.isConnected) return;
      repositories = response.repositories || [];
      selected.clear();
      for (const { repository, branches } of repositories) {
        const previouslySelected = initialSelections.find((entry) => entry.path === repository.path)?.refs || [];
        const available = new Set(branches.map((branch) => branch.ref));
        selected.set(repository.path, new Set([
          ...branches.filter((branch) => branch.current).map((branch) => branch.ref),
          ...previouslySelected.filter((ref) => available.has(ref)),
        ]));
      }
      loading = false;
      render({ resetScroll: true });
    } catch (error) {
      errorStatus.textContent = `Could not load branches: ${error.message}`;
      errorStatus.hidden = false;
      replace(branchList, h('button', { class: 'secondary', onclick: load }, 'Retry loading branches'));
      resultStatus.textContent = 'Branch list unavailable.';
    }
  };

  downloadButton.addEventListener('click', async () => {
    if (loading || exporting) return;
    exporting = true;
    errorStatus.hidden = true;
    render();
    try {
      await (choosing ? onChoose : onExport)(repositories.map(({ repository, branches }) => ({
        path: repository.path,
        refs: [...selected.get(repository.path)].filter((ref) => !choosing
          || !branches.some((branch) => branch.current && branch.ref === ref)),
      })));
      handle.close();
    } catch (error) {
      errorStatus.textContent = `${choosing ? 'Could not save branches' : 'Export failed'}: ${error.message}`;
      errorStatus.hidden = false;
    } finally {
      exporting = false;
      if (handle.backdrop.isConnected) render();
    }
  });
  searchInput.addEventListener('input', () => {
    visibleLimit = BRANCH_PAGE_SIZE;
    render({ resetScroll: true });
  });
  searchInput.addEventListener('keydown', (event) => {
    if (event.key === 'Escape' && searchInput.value) {
      event.stopPropagation();
      searchInput.value = '';
      visibleLimit = BRANCH_PAGE_SIZE;
      render({ resetScroll: true });
    }
  });

  handle = shell.modal({
    title: choosing ? 'Choose branches for new task' : 'Export repository branches',
    width: 'min(780px, 100%)', className: 'branch-picker-modal',
    body: h('div', { class: 'repository-picker export-branch-picker' },
      h('div', { class: 'export-branch-top' }, searchInput, help, controls), branchList, errorStatus),
    footer: [resultStatus,
      h('div', { class: 'export-branch-footer-actions' },
        h('button', { class: 'secondary', onclick: () => handle.close() }, 'Cancel'), downloadButton)],
  });
  load();
  searchInput.focus?.();
  return handle;
}

module.exports = { matchingBranches, openBundleExport };
