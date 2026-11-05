const { repositoryPathKey } = require('../../shared/repository-paths');

function repositoryAccess(repository) {
  if (repository?.access === 'context' || repository?.access === 'edit') return repository.access;
  return repository?.readOnly === true ? 'context' : 'edit';
}

function repositorySelection(value) {
  const repositories = [];
  const seen = new Set();
  for (const item of Array.isArray(value?.repositories) ? value.repositories : []) {
    if (typeof item?.path !== 'string' || !item.path.trim()) continue;
    const key = repositoryPathKey(item.path);
    if (seen.has(key)) continue;
    seen.add(key);
    repositories.push({ path: item.path, name: typeof item.name === 'string' && item.name ? item.name : item.path, access: repositoryAccess(item) });
  }
  const selections = Object.create(null);
  const source = value?.submodules?.selections;
  if (source && typeof source === 'object' && !Array.isArray(source)) {
    for (const [key, item] of Object.entries(source)) {
      selections[key] = { included: item?.included === true, access: item?.access === 'edit' ? 'edit' : 'context' };
    }
  }
  return {
    repositories,
    submodules: {
      mode: ['none', 'all', 'select'].includes(value?.submodules?.mode) ? value.submodules.mode : 'none',
      selections,
    },
  };
}

function repositorySelectionKey(value) {
  const selection = repositorySelection(value);
  return JSON.stringify({
    repositories: selection.repositories.map(({ path, access }) => [repositoryPathKey(path), access])
      .sort(([a], [b]) => a.localeCompare(b)),
    mode: selection.submodules.mode,
    selections: Object.entries(selection.submodules.selections).sort(([a], [b]) => a.localeCompare(b)),
  });
}

function repositorySelectionLabel(value) {
  return value.repositories.map((repository) => repository.name).join(', ');
}

function readRepositoryProjects(value) {
  const seen = new Set();
  return (Array.isArray(value) ? value : []).flatMap((item) => {
    if (typeof item?.id !== 'string' || !item.id || typeof item.name !== 'string' || !item.name.trim() || seen.has(item.id)) return [];
    const selection = repositorySelection(item);
    if (!selection.repositories.length) return [];
    seen.add(item.id);
    return [{ id: item.id, name: item.name.trim().slice(0, 100), ...selection }];
  });
}

module.exports = { repositoryAccess, repositorySelection, repositorySelectionKey, repositorySelectionLabel, readRepositoryProjects };
