const COMPOSER_SELECTORS = [
  '#prompt-textarea',
  '[data-testid="prompt-textarea"]',
  'textarea[placeholder]',
  '[contenteditable="true"][role="textbox"]',
];

const FILE_INPUT_SELECTORS = [
  '#upload-files',
  'input[type="file"][multiple]',
  'input[type="file"]',
];

// execCommand is still the most compatible way to put text into ChatGPT's
// contenteditable composer, but one very large command monopolizes the page's
// main thread. Keep each native edit bounded and yield between edits so the
// browser can paint and process input while a large task/follow-up is loaded.
const PROMPT_INSERT_CHUNK_SIZE = 16 * 1024;

function delay(milliseconds) {
  return new Promise((resolve) => setTimeout(resolve, milliseconds));
}

// ChatGPT renders parts of the composer inside shadow roots, so every lookup
// walks them as well.
function deepQueryAll(selector, root = document) {
  const found = [];
  const roots = [root];
  const visited = new Set();
  while (roots.length > 0) {
    const current = roots.shift();
    if (!current || visited.has(current)) continue;
    visited.add(current);
    found.push(...current.querySelectorAll(selector));
    for (const element of current.querySelectorAll('*')) {
      if (element.shadowRoot) roots.push(element.shadowRoot);
    }
  }
  return found;
}

function deepQuery(selector, root = document) {
  return deepQueryAll(selector, root)[0] || null;
}

function parentOrHost(element) {
  return element.parentElement || element.host || element.getRootNode?.()?.host || null;
}

function belongsToDock(element) {
  for (let current = element; current; current = parentOrHost(current)) {
    if (current.id === 'patchwork-root' || current.getAttribute?.('id') === 'patchwork-root') return true;
  }
  return false;
}

function hasHiddenAncestor(element) {
  for (let current = element; current; current = parentOrHost(current)) {
    if (current.getAttribute?.('hidden') != null || current.getAttribute?.('inert') != null
      || current.getAttribute?.('aria-hidden') === 'true') return true;
    const style = typeof getComputedStyle === 'function' && current.nodeType !== 11
      ? getComputedStyle(current) : null;
    if (style?.display === 'none' || style?.visibility === 'hidden' || style?.visibility === 'collapse') return true;
  }
  return false;
}

function isVisible(element) {
  if (!element || belongsToDock(element) || hasHiddenAncestor(element)) return false;
  const bounds = element.getBoundingClientRect();
  return bounds.width > 0 && bounds.height > 0;
}

function findComposer() {
  for (const selector of COMPOSER_SELECTORS) {
    const element = deepQueryAll(selector).find((candidate) => isVisible(candidate)
      && !candidate.disabled && candidate.getAttribute('aria-disabled') !== 'true');
    if (element) return element;
  }
  return null;
}

// ChatGPT can keep a previous conversation's form mounted under display:none
// beside the home composer. The prompt, file input, upload card and Send must
// all belong to the same active form, not the first global selector match.
function composerRoot() {
  for (let current = findComposer(); current; current = parentOrHost(current)) {
    if (current.matches?.('[data-chatgpt-composer], form')) return current;
  }
  return document;
}

async function waitForComposer(timeoutMilliseconds = 15_000) {
  const startedAt = Date.now();
  while (Date.now() - startedAt < timeoutMilliseconds) {
    const composer = findComposer();
    if (composer) return composer;
    await delay(250);
  }
  return null;
}

function setPrompt(prompt) {
  const composer = findComposer();
  if (!composer) throw new Error('Could not find the prompt composer. Reload the page and try again.');
  const value = String(prompt ?? '');
  composer.focus();
  if (composer instanceof HTMLTextAreaElement || composer instanceof HTMLInputElement) {
    const prototype = composer instanceof HTMLTextAreaElement
      ? HTMLTextAreaElement.prototype
      : HTMLInputElement.prototype;
    // React tracks the last value it wrote, so the native setter is required.
    Object.getOwnPropertyDescriptor(prototype, 'value').set.call(composer, value);
    composer.dispatchEvent(new Event('input', { bubbles: true }));
    composer.dispatchEvent(new Event('change', { bubbles: true }));
    return composer;
  }

  const selection = window.getSelection();
  const range = document.createRange();
  range.selectNodeContents(composer);
  selection.removeAllRanges();
  selection.addRange(range);

  const insertChunk = (chunk) => {
    document.execCommand('insertText', false, chunk);
  };
  if (value.length <= PROMPT_INSERT_CHUNK_SIZE) {
    insertChunk(value);
    composer.dispatchEvent(new InputEvent('input', { bubbles: true, inputType: 'insertText', data: value }));
    return composer;
  }

  return (async () => {
    for (let offset = 0; offset < value.length;) {
      let end = Math.min(offset + PROMPT_INSERT_CHUNK_SIZE, value.length);
      // Do not split a UTF-16 surrogate pair across native edits. ChatGPT's
      // editor normally handles Unicode as text, but separate insertions can
      // otherwise turn an emoji at a chunk boundary into replacement glyphs.
      if (end < value.length) {
        const previousCodeUnit = value.charCodeAt(end - 1);
        if (previousCodeUnit >= 0xd800 && previousCodeUnit <= 0xdbff) end -= 1;
      }
      if (end === offset) end = Math.min(offset + PROMPT_INSERT_CHUNK_SIZE + 1, value.length);
      if (offset > 0) await delay(0);
      insertChunk(value.slice(offset, end));
      offset = end;
    }
    // execCommand emits input in current Chromium builds, but dispatching one
    // final event keeps React-based composers that only observe synthetic input
    // in sync across browsers and after a chunked insertion.
    composer.dispatchEvent(new InputEvent('input', { bubbles: true, inputType: 'insertText', data: value }));
    return composer;
  })();
}

function findFileInput() {
  const root = composerRoot();
  for (const selector of FILE_INPUT_SELECTORS) {
    const element = deepQueryAll(selector, root).find((candidate) => {
      const accepted = String(candidate.getAttribute('accept') || '').toLowerCase()
        .split(',').map((value) => value.trim()).filter(Boolean);
      const mediaOnly = accepted.length > 0 && accepted.every((value) =>
        /^(?:image|video|audio)\//.test(value)
        || /^\.(?:png|jpe?g|gif|webp|heic|heif|bmp|svg|avif|mp4|mov|webm|mkv|avi|mp3|wav|m4a|ogg|flac)$/.test(value));
      // File inputs themselves are intentionally hidden. Only their containing
      // form/ancestors must be active; requiring a visible input rejects all of
      // ChatGPT's native upload controls.
      return !candidate.disabled && !mediaOnly && !belongsToDock(candidate)
        && !hasHiddenAncestor(parentOrHost(candidate));
    });
    if (element) return element;
  }
  return null;
}

async function openAttachmentMenu() {
  const buttons = deepQueryAll('button, [role="button"]', composerRoot()).filter(isVisible);
  const button = buttons.find((item) => item.getAttribute('data-testid') === 'composer-plus-btn')
    || buttons.find((item) => /attach|add files|upload/i.test([
      item.getAttribute('aria-label'), item.getAttribute('title'), item.textContent,
    ].filter(Boolean).join(' ')));
  if (!button) return false;
  button.click();
  await delay(400);
  return true;
}

async function requireFileInput() {
  let input = findFileInput();
  if (input) return input;
  await openAttachmentMenu();
  input = findFileInput();
  if (!input) throw new Error('Could not locate the attachment input. Reload the page and try again.');
  return input;
}

// v2 needed Chrome DevTools Protocol here because the file only existed on disk.
// In the page the bytes are already in hand, so a DataTransfer is enough.
async function attachFile(file) {
  const input = await requireFileInput();
  const transfer = new DataTransfer();
  transfer.items.add(file);
  input.files = transfer.files;
  input.dispatchEvent(new Event('input', { bubbles: true }));
  input.dispatchEvent(new Event('change', { bubbles: true }));
  return input;
}

function redispatchSelection(filename) {
  const input = deepQueryAll('input[type="file"]', composerRoot())
    .find((element) => !hasHiddenAncestor(parentOrHost(element)) && !belongsToDock(element)
      && [...(element.files || [])].some((file) => file.name === filename));
  if (!input) return false;
  input.dispatchEvent(new Event('input', { bubbles: true }));
  input.dispatchEvent(new Event('change', { bubbles: true }));
  return true;
}

function attachmentStatus(filename, dismissDuplicateNotice = false) {
  const target = String(filename).toLowerCase();
  const root = composerRoot();

  const notices = deepQueryAll('[role="dialog"], [role="alert"], [aria-live]');
  const duplicateNotice = notices.filter(isVisible).find((element) => /already (?:been )?uploaded|duplicate file/i.test(
    [element.textContent, element.getAttribute('aria-label')].filter(Boolean).join(' '),
  ));
  let dismissedDuplicate = false;
  if (duplicateNotice && dismissDuplicateNotice) {
    const dismiss = [...duplicateNotice.querySelectorAll('button')].find((button) => /^(?:got it|close|dismiss|ok|okay)$/i.test(
      [button.textContent, button.getAttribute('aria-label'), button.getAttribute('title')]
        .filter(Boolean).join(' ').trim(),
    )) || duplicateNotice.querySelector('button[data-testid*="close"], button[aria-label="Close"]');
    if (dismiss) {
      dismiss.click();
      dismissedDuplicate = true;
    }
  }

  const selectedByInput = deepQueryAll('input[type="file"]', root)
    .some((input) => !hasHiddenAncestor(parentOrHost(input)) && !belongsToDock(input)
      && [...(input.files || [])].some((file) => file.name === filename));

  // An outer upload container can contain both this filename and an unrelated
  // processing indicator. Start at the innermost filename node so its nearest
  // attachment card, not the whole container, determines readiness.
  const attachment = deepQueryAll('[data-testid*="file"], [data-testid*="attach"], [aria-label], [title], span, div', root)
    .reverse()
    .find((element) => {
      if (!isVisible(element)) return false;
      const labels = [element.textContent, element.getAttribute('aria-label'), element.getAttribute('title')]
        .filter(Boolean)
        .map((value) => String(value).replace(/\s+/g, ' ').trim().toLowerCase());
      if (!labels.some((value) => value.includes(target))) return false;
      return Boolean(element.closest?.('[data-testid*="file"], [data-testid*="attach"]'))
        || labels.some((value) => value === target)
        || /file|attach/i.test([element.getAttribute('data-testid'), element.getAttribute('aria-label')]
          .filter(Boolean).join(' '));
    });

  if (!attachment) {
    return {
      attached: false,
      busy: selectedByInput,
      selectedByInput,
      duplicateNotice: Boolean(duplicateNotice),
      dismissedDuplicate,
    };
  }

  const card = attachment.closest?.('[data-testid*="file"], [data-testid*="attach"]')
    || attachment.closest?.('[role="group"][aria-label]')
    || attachment.parentElement
    || attachment;
  const statusText = [card?.textContent, card?.getAttribute?.('aria-label')].filter(Boolean).join(' ');
  const busy = /uploading|processing|attaching/i.test(statusText)
    || Boolean(card?.matches?.('.cursor-wait, [aria-busy="true"]'))
    || Boolean(card?.querySelector?.('.cursor-wait, [role="progressbar"], progress, [aria-busy="true"]'));
  return {
    attached: true,
    busy,
    selectedByInput,
    duplicateNotice: Boolean(duplicateNotice),
    dismissedDuplicate,
  };
}

async function waitForAttachment(filename, timeoutMilliseconds = 60_000) {
  const startedAt = Date.now();
  let readyChecks = 0;
  let redispatched = false;
  while (Date.now() - startedAt < timeoutMilliseconds) {
    const status = attachmentStatus(filename, true);
    readyChecks = status.attached && !status.busy ? readyChecks + 1 : 0;
    if (readyChecks >= 2) return true;
    if (!status.attached && status.selectedByInput && !redispatched && Date.now() - startedAt >= 1_000) {
      redispatched = true;
      redispatchSelection(filename);
    }
    await delay(500);
  }
  const status = attachmentStatus(filename);
  const error = new Error(`The attachment ${filename} was never confirmed (selected input: ${status.selectedByInput ? 'yes' : 'no'}, upload chip: ${status.attached ? 'found' : 'missing'}, processing: ${status.busy ? 'yes' : 'no'}). Nothing was sent.`);
  error.diagnostics = {
    kind: 'attachment',
    revision: 'upload-input-v1',
    ...status,
    inputs: deepQueryAll('input[type="file"]').slice(0, 8).map((input) => ({
      accept: String(input.getAttribute('accept') || '').slice(0, 200),
      disabled: Boolean(input.disabled),
      selected: [...(input.files || [])].some((file) => file.name === filename),
    })),
  };
  throw error;
}

function sendButtonState(allowClick) {
  const candidates = deepQueryAll('button, [role="button"]', composerRoot()).filter(isVisible);
  const stop = candidates.find((item) => {
    const label = [item.getAttribute('data-testid'), item.getAttribute('aria-label'), item.getAttribute('title')]
      .filter(Boolean).join(' ');
    return /stop-button|stop generating|stop response/i.test(label)
      && !item.disabled && item.getAttribute('aria-disabled') !== 'true';
  });
  if (stop) return { found: true, enabled: false, submitted: true, clicked: false };

  const button = candidates.find((item) => item.getAttribute('data-testid') === 'send-button')
    || candidates.find((item) => /send prompt|send message|^send$/i.test(
      [item.getAttribute('aria-label'), item.getAttribute('title'), item.textContent]
        .filter(Boolean).join(' ').trim(),
    ));
  if (!button) return { found: false, enabled: false, submitted: false, clicked: false };
  const enabled = !button.disabled && button.getAttribute('aria-disabled') !== 'true';
  if (!enabled || !allowClick) return { found: true, enabled, submitted: false, clicked: false };
  button.scrollIntoView?.({ block: 'center', inline: 'center' });
  button.click();
  return { found: true, enabled: true, submitted: false, clicked: true };
}

async function clickSend({ isConversationOpen, isSubmissionObserved, attachmentFilename, timeoutMilliseconds = 90_000 } = {}) {
  const startedAt = Date.now();
  let clicked = false;
  while (Date.now() - startedAt < timeoutMilliseconds) {
    if (clicked && (isConversationOpen?.() || isSubmissionObserved?.())) return true;
    // A second click is not a retry. ChatGPT can leave Send enabled for a short
    // time while it is preparing the request, and clicking again in that window
    // creates a second turn (or clears the first one). Once the real control has
    // been clicked, only observe the composer until the request or generation is
    // visibly underway.
    const state = sendButtonState(!clicked);
    if (state.submitted || (clicked && state.found && !state.enabled)) return true;
    if (clicked && isSubmissionObserved?.()) return true;
    if (state.clicked) {
      clicked = true;
    }
    await delay(clicked ? 250 : 500);
  }
  const finalState = sendButtonState(false);
  const attachment = attachmentFilename ? attachmentStatus(attachmentFilename) : null;
  const error = new Error(clicked
    ? 'ChatGPT did not start a conversation after Send was clicked. Submission may be uncertain.'
    : 'ChatGPT kept Send disabled after the task package was attached. No submission occurred.');
  // A fresh composer is safe only when Patchwork never clicked Send. If the
  // click happened but navigation/request observation failed, the message may
  // already have been submitted and an automatic retry could duplicate it.
  error.retrySubmission = !clicked;
  error.diagnostics = {
    kind: 'send-readiness',
    revision: 'send-button-ready-v1',
    clicked,
    sendButtonFound: finalState.found,
    sendButtonEnabled: finalState.enabled,
    attachmentChipFound: Boolean(attachment?.attached),
    attachmentBusy: Boolean(attachment?.busy),
    submissionObserved: Boolean(isSubmissionObserved?.()),
    conversationOpen: Boolean(isConversationOpen?.()),
  };
  throw error;
}

module.exports = {
  attachFile,
  attachmentStatus,
  clickSend,
  deepQuery,
  deepQueryAll,
  delay,
  findComposer,
  findFileInput,
  redispatchSelection,
  sendButtonState,
  setPrompt,
  waitForAttachment,
  waitForComposer,
};
