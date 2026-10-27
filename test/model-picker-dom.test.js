const assert = require('node:assert/strict');
const fs = require('node:fs');
const path = require('node:path');
const vm = require('node:vm');
const { test } = require('node:test');
const { StubElement, compileSelector } = require('./helpers/dom-stub');

// Exercise the real install/replacement lifecycle without depending on a live
// ChatGPT session. Only browser primitives and theme observation are stubbed.
function fixture() {
  let document;
  class Element extends StubElement {
    constructor(tag, attributes = {}, children = []) {
      super(tag, attributes, children);
      this.style = {};
      this.dataset = {};
      this.nodeType = 1;
    }

    get id() { return this.getAttribute('id'); }
    set id(value) { this.setAttribute('id', value); }
    hasAttribute(name) { return this.getAttribute(name) !== null; }
    removeAttribute(name) { this.attributes.delete(name); }
    get isConnected() { return Boolean(document?.contains(this) || this.parentElement?.isConnected || this.host?.isConnected); }
    get firstChild() { return this.children[0] || null; }
    contains(node) { return this === node || this.descendants().includes(node); }
    closest(selector) {
      const matchers = selector.split(',').map((part) => {
        const name = part.trim();
        return /^[a-z][\w-]*$/i.test(name)
          ? (element) => element.tagName.toLowerCase() === name.toLowerCase()
          : compileSelector(name);
      });
      let current = this;
      while (current) {
        if (matchers.some((matches) => matches(current))) return current;
        current = current.parentElement;
      }
      return null;
    }
    append(child) {
      if (typeof child === 'string') {
        const value = new Element('span');
        value.text = child;
        child = value;
      }
      child.remove?.();
      return super.append(child);
    }
    remove() {
      if (this.parentElement) {
        this.parentElement.children = this.parentElement.children.filter((child) => child !== this);
        this.parentElement = null;
      }
    }
    insertBefore(child, before) {
      child.remove();
      child.parentElement = this;
      const index = before ? this.children.indexOf(before) : this.children.length;
      this.children.splice(index, 0, child);
    }
    replaceWith(node) {
      this.parentElement.insertBefore(node, this);
      this.remove();
    }
    querySelectorAll(selector) {
      return [...new Set(selector.split(',').flatMap((part) => {
        const normalized = part.trim().replace(/\s+i\]/g, ']');
        if (normalized.startsWith(':scope > ')) {
          return this.children.filter(compileSelector(normalized.slice(9)));
        }
        if (normalized.includes(' > ')) {
          const [parent, child] = normalized.split(' > ');
          return this.descendants().filter(compileSelector(parent))
            .flatMap((node) => node.children.filter(compileSelector(child)));
        }
        return this.descendants().filter(compileSelector(normalized));
      }))];
    }
    attachShadow() {
      this.shadowRoot = new Element('shadow-root');
      this.shadowRoot.host = this;
      return this.shadowRoot;
    }
  }
  const node = (tag, attributes = {}, children = []) => new Element(tag, attributes, children);
  document = node('html');
  document.head = node('head');
  document.body = node('body');
  document.append(document.head);
  document.append(document.body);
  document.createElement = (tag) => node(tag);
  document.createElementNS = (_, tag) => node(tag);
  document.getElementById = (id) => document.querySelector(`#${id}`);
  document.removeEventListener = () => {};
  const observers = [];
  const timers = [];
  const module = { exports: {} };
  let composer;
  const context = vm.createContext({
    module, document,
    require: (name) => {
      if (name === '../ui/theme') return { isDarkTheme: () => true, observeTheme: () => () => {} };
      if (name === './composer') return composer;
      return require('../src/shared/chatgpt');
    },
    MutationObserver: class {
      constructor(callback) { this.callback = callback; observers.push(this); }
      observe() {}
      disconnect() {}
    },
    CSSStyleSheet: class { replaceSync() {} },
    requestAnimationFrame: (callback) => callback(),
    setTimeout: (callback) => timers.push(callback),
    fetch: async () => ({}),
  });
  composer = vm.runInContext(`(function () {
    const module = { exports: {} };
    ${fs.readFileSync(path.join(__dirname, '../src/userscript/src/chatgpt/composer.js'), 'utf8')}
    return module.exports;
  })()`, context);
  vm.runInContext(fs.readFileSync(path.join(__dirname, '../src/userscript/src/chatgpt/model-picker.js'), 'utf8'), context);
  return { document, node, picker: module.exports, observers, timers, context, composer };
}

test('picker hides a nested Radix SVG model trigger without removing unrelated menus', () => {
  const { document, node, picker, observers, timers } = fixture();
  const native = node('div', { role: 'combobox', 'aria-expanded': 'false' }, [
    node('span', { id: 'radix-generated-1' }, [node('svg')]),
  ]);
  const modelGroup = node('div', {}, [node('span', {}, ['GPT-6 Luna']), native]);
  const attach = node('button', { 'aria-haspopup': 'menu', 'aria-label': 'Attach files' }, [
    node('span', { id: 'radix-generated-2' }, [node('svg')]),
  ]);
  const actionRow = node('div', {}, [modelGroup, attach]);
  document.body.append(actionRow);

  assert.equal(picker.install({ model: 'gpt-6-luna', reasoningMode: 'high' }).installed, true);
  const slot = document.getElementById(picker.SLOT_ID);
  assert.equal(slot.parentElement, modelGroup);
  assert.equal(document.getElementById(picker.PICKER_ID).parentElement, slot);
  assert.equal(native.isConnected, true);
  assert.equal(native.hasAttribute('data-patchwork-native-model-hidden'), true);
  assert.equal(attach.isConnected, true);
  // React must still be able to reconcile its original control after completion.
  native.setAttribute('aria-expanded', 'true');
  assert.equal(native.parentElement, modelGroup);

  // React can replace the entire anchor. The throttled observer must recognize
  // a new generated id even when it skips the expensive all-button label scan.
  slot.remove();
  const remounted = node('button', { 'aria-haspopup': 'menu', 'aria-label': 'Choose model' }, [
    node('span', { id: 'radix-new-generated-id' }, [node('svg')]),
  ]);
  modelGroup.append(remounted);
  observers[0].callback([{ target: modelGroup }]);
  timers.shift()();
  assert.equal(remounted.isConnected, true);
  assert.equal(remounted.hasAttribute('data-patchwork-native-model-hidden'), true);
  assert.equal(document.getElementById(picker.SLOT_ID).parentElement, modelGroup);
  assert.equal(attach.isConnected, true);
  picker.uninstall();
  assert.equal(remounted.isConnected, true);
  assert.equal(remounted.hasAttribute('data-patchwork-native-model-hidden'), false);
});

test('picker falls back to the HAR composer surface variant and reuses its mounted control', () => {
  const { document, node, picker } = fixture();
  const prompt = node('div', { id: 'prompt-textarea' });
  const attach = node('button', { 'aria-label': 'Attach files' });
  const send = node('button', { 'data-testid': 'send-button' });
  const row = node('div', {}, [attach, send]);
  const surface = node('div', { 'data-composer-surface-variant': 'primary' }, [prompt, row]);
  document.body.append(surface);
  assert.equal(picker.install({ model: 'gpt-6-sol' }).installed, true);
  const slot = document.getElementById(picker.SLOT_ID);
  const control = document.getElementById(picker.PICKER_ID);
  assert.equal(slot.parentElement, row);
  assert.equal(control.parentElement, slot);
  assert.equal(slot.getAttribute('data-fallback'), 'composer-actions');
  assert.equal(picker.install({ model: 'gpt-6-luna', taskId: 'task-1' }).installed, true);
  assert.equal(document.getElementById(picker.PICKER_ID), control);
  assert.equal(attach.isConnected, true);
  assert.equal(send.isConnected, true);
});

test('an unrelated icon-only Radix menu is not treated as a model selector', () => {
  const { document, node, picker } = fixture();
  const attach = node('button', { 'aria-haspopup': 'menu', 'aria-label': 'Attach files' }, [
    node('span', { id: 'radix-attach' }, [node('svg')]),
  ]);
  document.body.append(node('div', {}, [node('span', {}, ['Upload files with GPT-6 Luna']), attach]));
  assert.equal(picker.install({ model: 'gpt-6-luna' }).installed, false);
  assert.equal(attach.isConnected, true);
  assert.equal(document.getElementById(picker.PICKER_ID), null);
});

test('an empty voice-mode composer mounts its picker without a Send button', () => {
  const { document, node, picker } = fixture();
  const prompt = node('div', { contenteditable: 'true', role: 'textbox' });
  const row = node('div', { 'data-composer-footer-responsive': '' }, [
    node('button', { 'aria-label': 'Attach files' }),
    node('button', { 'aria-label': 'Start voice mode' }),
  ]);
  document.body.append(node('div', { 'data-composer-surface-variant': 'primary' }, [prompt, row]));
  assert.equal(picker.install({ model: 'gpt-6-luna' }).installed, true);
  assert.equal(document.getElementById(picker.SLOT_ID).parentElement, row);
});

test('picker hides the current Select ChatGPT model button without removing it', () => {
  const { document, node, picker } = fixture();
  const native = node('button', { 'aria-label': 'Select ChatGPT model', 'aria-haspopup': 'menu' }, [
    node('span', {}, ['5.6']), node('span', {}, ['Instant']),
  ]);
  const attach = node('button', { 'aria-label': 'Add files and more' });
  const composer = node('form', {}, [
    node('div', { id: 'prompt-textarea' }),
    node('div', { 'data-composer-footer-responsive': '' }, [attach, native]),
  ]);
  document.body.append(composer);

  assert.equal(picker.install({ model: 'gpt-6-sol' }).installed, true);
  const slot = document.getElementById(picker.SLOT_ID);
  assert.equal(slot.parentElement, attach.parentElement);
  assert.equal(slot.getAttribute('data-fallback'), null);
  assert.equal(native.isConnected, true);
  assert.equal(native.hasAttribute('data-patchwork-native-model-hidden'), true);
  assert.equal(document.getElementById(picker.PICKER_ID).parentElement, slot);
  assert.equal(attach.isConnected, true);
});

test('dock textarea cannot shadow ChatGPT composer when installing the picker', () => {
  const { document, node, picker, composer } = fixture();
  const dock = node('div', { id: 'patchwork-root' });
  const dockInput = node('textarea', { placeholder: 'Ask a question' });
  dock.attachShadow().append(node('form', {}, [dockInput, node('button', {}, ['Send'])]));
  document.body.append(dock);
  const prompt = node('div', { contenteditable: 'true', role: 'textbox' });
  const native = node('button', { 'aria-label': 'Select ChatGPT model' }, [node('span', {}, ['5.6 Instant'])]);
  const actions = node('div', { 'data-composer-footer-responsive': '' }, [
    node('button', { 'aria-label': 'Add files and more' }), native,
  ]);
  document.body.append(node('form', {}, [prompt, actions]));

  assert.equal(composer.findComposer(), prompt);
  assert.equal(picker.install({ model: 'gpt-6-luna' }).installed, true);
  assert.equal(native.isConnected, true);
  assert.equal(native.hasAttribute('data-patchwork-native-model-hidden'), true);
  assert.equal(document.getElementById(picker.SLOT_ID).parentElement, actions);
  assert.equal(dockInput.isConnected, true);
  assert.equal(dock.shadowRoot.querySelector(`#${picker.PICKER_ID}`), null);
});

test('composer fallback handles nested surfaces and never mounts on transcript controls', () => {
  const { document, node, picker } = fixture();
  const prompt = node('textarea', { placeholder: 'Ask anything' });
  const inner = node('div', { 'data-composer-surface-variant': 'input' }, [prompt]);
  const row = node('div', { 'data-composer-utility-bar-scroll-area': '' }, [
    node('button', { 'aria-label': 'Attach files' }),
  ]);
  const outer = node('section', {}, [inner, row]);
  document.body.append(outer);
  assert.equal(picker.install({ model: 'gpt-6-sol' }).installed, true);
  assert.equal(document.getElementById(picker.SLOT_ID).parentElement, row);

  picker.uninstall();
  outer.remove();
  document.body.append(node('main', {}, [
    node('div', {}, [node('div', { id: 'prompt-textarea' })]),
    node('div', {}, [node('button', { 'aria-label': 'Copy' })]),
  ]));
  assert.equal(picker.install({ model: 'gpt-6-sol' }).installed, false);
});

test('picker discovery shares shadow-aware composer lookup', () => {
  const { document, node, picker } = fixture();
  const host = node('composer-host');
  const shadow = host.attachShadow();
  const row = node('div', { 'data-composer-footer-responsive': '' }, [node('button', { 'aria-label': 'Start voice mode' })]);
  shadow.append(node('form', {}, [node('div', { id: 'prompt-textarea' }), row]));
  document.body.append(host);
  const diagnostics = picker.collectPickerDiagnostics();
  assert.equal(diagnostics.promptFound, true);
  assert.equal(diagnostics.actionRowFound, true);
  assert.equal(diagnostics.revision, 'empty-composer-v1');
  assert.equal(picker.install({ model: 'gpt-6-luna' }).installed, true);
  const control = row.querySelector(`#${picker.PICKER_ID}`);
  assert.ok(control);
  assert.equal(picker.isInstalled(), true);
  assert.equal(picker.install({ model: 'gpt-6-sol' }).installed, true);
  assert.equal(row.querySelector(`#${picker.PICKER_ID}`), control, 'shadow-mounted control is reused');
  picker.uninstall();
  assert.equal(row.querySelector(`#${picker.PICKER_ID}`), null);
});

test('attachment input discovery skips image-only and disabled upload controls', () => {
  const { document, node, composer } = fixture();
  const images = node('input', { id: 'upload-files', type: 'file', accept: 'image/png,image/jpeg', multiple: '' });
  const disabled = node('input', { type: 'file', multiple: '' });
  disabled.disabled = true;
  const files = node('input', { type: 'file', multiple: '', accept: '.zip,.txt' });
  document.body.append(node('form', {}, [images, disabled, files]));
  assert.equal(composer.findFileInput(), files);
});

test('attachment timeout exposes structural diagnostics and still refuses submission', async () => {
  const { document, node, composer, context } = fixture();
  const input = node('input', { type: 'file' });
  input.files = [{ name: 'task.zip' }];
  document.body.append(input);
  context.getComputedStyle = (element) => element.styles;
  await assert.rejects(composer.waitForAttachment('task.zip', 0), (error) => {
    assert.match(error.message, /Nothing was sent/);
    assert.equal(error.diagnostics.selectedByInput, true);
    assert.equal(error.diagnostics.attached, false);
    assert.equal(error.diagnostics.inputs[0].selected, true);
    assert.equal(JSON.stringify(error.diagnostics).includes('task.zip'), false);
    return true;
  });
});
