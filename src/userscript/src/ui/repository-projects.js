const { h, option, replace } = require('./dom');
const { repositorySelectionKey, repositorySelectionLabel } = require('../repository-selections');

function renderRepositoryProjects(ctx) {
  const select = h('select', {
    class: 'field-control repository-project-select',
    'aria-label': 'Switch repository project or recent selection',
    onchange: async () => {
      const [type, index] = select.value.split(':');
      const selection = type === 'saved'
        ? ctx.store.state.repositoryProjects[Number(index)]
        : ctx.store.state.recentRepositorySelections[Number(index)];
      if (!selection) return;
      select.disabled = true;
      try {
        await ctx.actions.switchRepositorySelection(selection);
      } catch {
        // The action reports errors and keeps the current selection intact.
      } finally {
        select.disabled = false;
        root.updateProjects();
      }
    },
  });
  const root = h('div', { class: 'row repository-project-controls' }, select,
    h('button', { class: 'secondary', type: 'button', onclick: () => openRepositoryProjects(ctx) }, 'Save / manage projects'));
  root.updateProjects = () => {
    const { state } = ctx.store;
    const currentKey = repositorySelectionKey(state.composer);
    let selected = '';
    const saved = (state.repositoryProjects || []).map((project, index) => {
      const value = `saved:${index}`;
      if (!selected && repositorySelectionKey(project) === currentKey) selected = value;
      return option(value, project.name);
    });
    const recent = (state.recentRepositorySelections || []).map((selection, index) => {
      const value = `recent:${index}`;
      if (!selected && repositorySelectionKey(selection) === currentKey) selected = value;
      return option(value, repositorySelectionLabel(selection));
    });
    replace(select, option('', 'Switch repository project…'),
      h('optgroup', { label: 'Saved projects' }, ...saved),
      h('optgroup', { label: 'Recent selections' }, ...recent));
    select.value = selected;
  };
  root.updateProjects();
  return root;
}

function openRepositoryProjects(ctx) {
  const name = h('input', { class: 'field-control', type: 'text', maxlength: 100, placeholder: 'For example: Website and API' });
  const list = h('div', { class: 'list' });
  const apply = (work) => {
    try {
      work();
      sync();
      ctx.renderActiveView();
    } catch (error) {
      ctx.shell.showToast(error.message, true);
    }
  };
  const sync = () => replace(list, ...ctx.store.state.repositoryProjects.map((project) => {
    const title = h('input', { class: 'field-control', value: project.name, maxlength: 100, 'aria-label': `Name for ${project.name}` });
    return h('div', { class: 'repository-project-entry' },
      title,
      h('span', { class: 'field-help' }, project.repositories.map((repository) => `${repository.name} (${repository.access})`).join(', ')),
      h('div', { class: 'row repository-project-actions' },
        h('button', { type: 'button', class: 'primary', onclick: async () => {
          try {
            await ctx.actions.switchRepositorySelection(project);
            handle.close();
          } catch { /* The action reports the error. */ }
        } }, 'Switch'),
        h('button', { type: 'button', class: 'secondary', onclick: () => apply(() => ctx.store.saveRepositoryProject(title.value, project.id, { updateSelection: false })) }, 'Rename'),
        h('button', { type: 'button', class: 'secondary', onclick: () => apply(() => ctx.store.saveRepositoryProject(title.value, project.id)) }, 'Replace with current'),
        h('button', { type: 'button', class: 'danger', onclick: () => apply(() => ctx.store.removeRepositoryProject(project.id)) }, 'Delete')));
  }), ctx.store.state.repositoryProjects.length ? null : h('p', { class: 'field-help' }, 'No saved repository projects yet.'));
  const handle = ctx.shell.modal({
    title: 'Repository projects', width: 'min(720px, calc(100vw - 48px))',
    body: h('div', { class: 'repository-project-manager' },
      h('p', { class: 'field-help' }, 'Save the current repositories, Edit/Context choices, and submodule settings as a named project. Projects and recent selections are stored in this browser, separately from ChatGPT projects.'),
      h('label', { class: 'field' }, h('span', {}, 'New repository project name'), name),
      h('button', { class: 'primary', type: 'button', onclick: () => apply(() => {
        ctx.store.saveRepositoryProject(name.value);
        name.value = '';
      }) }, 'Save current selection'),
      list),
  });
  sync();
  return handle;
}

module.exports = { renderRepositoryProjects, openRepositoryProjects };
