const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const vm = require('node:vm');
const path = require('node:path');

const extension = path.join(__dirname, 'extension');
const url = 'https://yoshidawatchrepair.com/repairs/123';
const listener = () => ({ addListener() {} });
const flush = () => new Promise(resolve => setImmediate(resolve));

test('background routes only enabled, current, top-frame repair focus', async () => {
  let onMessage, enabled = true, focused = true, probe = true, sent = [], activeUrl = url, probeOptions;
  let probeResponses = [], probeCount = 0;
  let afterProbe = () => {};
  const chrome = {
    runtime: {
      onInstalled: listener(), onStartup: listener(),
      onMessage: { addListener(fn) { onMessage = fn; } },
      sendNativeMessage: async (_host, message) => { sent.push(message); return { status: 'unsupported' }; },
    },
    action: { onClicked: listener(), setBadgeText: async () => {},
      setBadgeBackgroundColor: async () => {}, setTitle: async () => {} },
    storage: { local: { get: async () => ({ enabled }), set: async () => {} } },
    tabs: { query: async () => [{ id: 7, url: activeUrl }], get: async () => ({ id: 7, url: activeUrl }),
      sendMessage: async (_id, _message, options) => {
        probeOptions = options; probeCount += 1; afterProbe();
        return { valid: probeResponses.length ? probeResponses.shift() : probe };
      } },
    windows: { get: async () => ({ focused }) },
  };
  vm.runInNewContext(fs.readFileSync(path.join(extension, 'background.js'), 'utf8'), { chrome, Date, Set });
  const sender = { frameId: 0, documentId: 'document-a', url, tab: { id: 7, windowId: 2, url } };
  const focus = () => ({ kind: 'focus', mode: 'japanese', sequence: 1, deadlineMs: Date.now() + 500 });
  const staleSender = { ...sender, url: 'https://yoshidawatchrepair.com/repairs' };
  onMessage(focus(), staleSender); await flush();
  assert.equal(sent.length, 1);
  assert.equal(probeCount, 2);
  assert.equal(probeOptions.documentId, 'document-a');
  activeUrl = 'https://yoshidawatchrepair.com/admin'; onMessage(focus(), sender); await flush();
  activeUrl = url;
  afterProbe = () => { enabled = false; };
  onMessage(focus(), sender); await flush();
  assert.equal(sent.length, 1);
  enabled = true;
  afterProbe = () => { activeUrl = 'https://yoshidawatchrepair.com/repairs'; };
  onMessage(focus(), sender); await flush();
  assert.equal(sent.length, 1);
  activeUrl = url; afterProbe = () => {};
  enabled = false; onMessage(focus(), sender); await flush();
  focused = false; enabled = true; onMessage(focus(), sender); await flush();
  focused = true; probe = false; onMessage(focus(), sender); await flush();
  probe = true; onMessage(focus(), { ...sender, frameId: 1 }); await flush();
  onMessage(focus(), { ...sender, url: 'https://other.example/repairs/123' }); await flush();
  onMessage(focus(), { ...sender, url: 'http://yoshidawatchrepair.com/repairs/123' }); await flush();
  onMessage(focus(), { ...sender, url: 'https://yoshidawatchrepair.com.evil.example/repairs/123' }); await flush();
  onMessage({ ...focus(), mode: 'other' }, sender); await flush();
  onMessage({ ...focus(), deadlineMs: Date.now() - 1 }, sender); await flush();
  assert.equal(sent.length, 1);
  assert.deepEqual(Object.keys(sent[0]).sort(), ['deadlineMs', 'mode']);
  const querySender = { ...sender, url: `${url}?tab=1#form`, tab: { ...sender.tab, url: `${url}?tab=1#form` } };
  activeUrl = querySender.url; onMessage(focus(), querySender); await flush();
  assert.equal(sent.length, 2);
  onMessage(focus(), { ...querySender, documentId: 'document-b' }); await flush();
  assert.equal(probeOptions.documentId, 'document-b');
  const spaUrl = 'https://yoshidawatchrepair.com/repairs/999999999?tab=main#fixture';
  const spaSender = { ...staleSender, tab: { ...sender.tab, url: spaUrl } };
  activeUrl = spaUrl; onMessage(focus(), spaSender); await flush();
  assert.equal(sent.length, 4);
  const beforeStale = sent.length;
  probeResponses = [true, false];
  onMessage(focus(), spaSender); await flush();
  assert.equal(sent.length, beforeStale);
  assert.equal(probeResponses.length, 0);
  const newUrl = 'https://yoshidawatchrepair.com/repairs/new?tab=items#price';
  const newSender = { ...sender, tab: { ...sender.tab, url: newUrl } };
  activeUrl = newUrl;
  for (const mode of ['ascii', 'japanese']) {
    onMessage({ ...focus(), mode }, newSender); await flush();
    assert.equal(sent.at(-1).mode, mode);
  }
  assert.equal(sent.length, beforeStale + 2);
  activeUrl = 'https://yoshidawatchrepair.com/repairs/newer';
  onMessage(focus(), newSender); await flush();
  assert.equal(sent.length, beforeStale + 2);
});

test('content emits only marked focus and rejects stale or composing focus', () => {
  let listeners = {}, onMessage, activeElement, focused = true, messages = [];
  class HTMLElement {
    constructor(mode) { this.dataset = { repairIme: mode }; this.disabled = false; this.readOnly = false; }
    matches(selector) { return selector === 'input, textarea'; }
  }
  const document = {
    addEventListener(name, fn) { listeners[name] = fn; },
    get activeElement() { return activeElement; }, hasFocus() { return focused; },
  };
  const window = { addEventListener(name, fn) { listeners[name] = fn; } }; window.top = window;
  const location = { pathname: '/repairs' };
  const chrome = { runtime: { sendMessage: message => messages.push(message),
    onMessage: { addListener(fn) { onMessage = fn; } } } };
  vm.runInNewContext(fs.readFileSync(path.join(extension, 'content.js'), 'utf8'),
    { window, location, document, HTMLElement, chrome, Date });
  const probe = message => { let answer; onMessage(message, {}, value => { answer = value; }); return answer.valid; };
  const element = new HTMLElement('ascii'); activeElement = element;
  listeners.focusin({ target: element });
  assert.equal(messages.length, 0);
  location.pathname = '/repairs/123';
  listeners.focusin({ target: element });
  assert.equal(messages.length, 1);
  assert.equal(probe({ kind: 'probe', mode: 'ascii', sequence: 2 }), true);
  listeners.beforeinput();
  assert.equal(probe({ kind: 'probe', mode: 'ascii', sequence: 2 }), false);
  listeners.compositionstart();
  assert.equal(probe({ kind: 'probe', mode: 'ascii', sequence: 2 }), false);
  listeners.focusin({ target: element });
  assert.equal(messages.length, 1);
  listeners.compositionend();
  location.pathname = '/admin'; listeners.popstate();
  activeElement = new HTMLElement(undefined);
  listeners.focusin({ target: activeElement });
  assert.equal(probe({ kind: 'probe', mode: 'ascii', sequence: 1 }), false);
  assert.equal(messages.length, 1);
  focused = false; listeners.blur();
  assert.equal(probe({ kind: 'probe', mode: 'ascii', sequence: 2 }), false);
  focused = true;
  location.pathname = '/repairs/new';
  for (const mode of ['ascii', 'japanese']) {
    activeElement = new HTMLElement(mode);
    listeners.focusin({ target: activeElement });
    assert.equal(messages.at(-1).mode, mode);
    assert.equal(probe({ kind: 'probe', mode, sequence: messages.at(-1).sequence }), true);
  }
  const accepted = messages.length;
  location.pathname = '/repairs/newer';
  listeners.focusin({ target: activeElement });
  assert.equal(messages.length, accepted);
});
