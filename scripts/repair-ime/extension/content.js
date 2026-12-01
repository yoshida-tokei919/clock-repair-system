(() => {
  const route = /^\/repairs\/(?:[0-9]+|new)\/?$/;
  if (window.top !== window) return;
  let sequence = 0;
  let composing = false;
  const eligible = element =>
    element instanceof HTMLElement &&
    (element.matches('input, textarea')) &&
    !element.disabled && !element.readOnly &&
    ['ascii', 'japanese'].includes(element.dataset.repairIme);
  const invalidate = () => { sequence += 1; };

  document.addEventListener('focusout', invalidate, true);
  document.addEventListener('beforeinput', invalidate, true);
  document.addEventListener('input', invalidate, true);
  window.addEventListener('blur', invalidate, true);
  window.addEventListener('popstate', invalidate, true);
  window.addEventListener('hashchange', invalidate, true);
  if (window.navigation) window.navigation.addEventListener('navigate', invalidate);
  document.addEventListener('compositionstart', () => { composing = true; invalidate(); }, true);
  document.addEventListener('compositionend', () => { composing = false; }, true);
  document.addEventListener('focusin', event => {
    sequence += 1;
    const element = event.target;
    if (composing || !route.test(location.pathname) || !eligible(element)) return;
    const current = sequence;
    const mode = element.dataset.repairIme;
    chrome.runtime.sendMessage({ kind: 'focus', mode, sequence: current, deadlineMs: Date.now() + 500 });
  }, true);
  chrome.runtime.onMessage.addListener((message, _sender, respond) => {
    if (message?.kind !== 'probe') return;
    respond({ valid: !composing && sequence === message.sequence &&
      eligible(document.activeElement) &&
      document.activeElement.dataset.repairIme === message.mode &&
      route.test(location.pathname) && document.hasFocus() });
  });
})();
