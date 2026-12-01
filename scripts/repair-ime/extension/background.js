const HOST = 'com.yoshidawatchrepair.repair_ime_poc';
const ORIGIN = /^https:\/\/yoshidawatchrepair\.com(?:[/?#]|$)/;
const ROUTE = /^https:\/\/yoshidawatchrepair\.com\/repairs\/(?:[0-9]+|new)\/?(?:[?#].*)?$/;
const MODES = new Set(['ascii', 'japanese']);

async function updateBadge() {
  const { enabled = false } = await chrome.storage.local.get('enabled');
  await chrome.action.setBadgeText({ text: enabled ? 'ON' : 'OFF' });
  await chrome.action.setBadgeBackgroundColor({ color: enabled ? '#16703d' : '#666666' });
  await chrome.action.setTitle({ title: `Repair IME: ${enabled ? 'ON' : 'OFF'}` });
}
chrome.runtime.onInstalled.addListener(updateBadge);
chrome.runtime.onStartup.addListener(updateBadge);
chrome.action.onClicked.addListener(async () => {
  const { enabled = false } = await chrome.storage.local.get('enabled');
  await chrome.storage.local.set({ enabled: !enabled });
  await updateBadge();
});

chrome.runtime.onMessage.addListener((message, sender) => {
  if (message?.kind !== 'focus') return;
  void routeFocus(message, sender).catch(() => {});
});

async function routeFocus(message, sender) {
  if (!MODES.has(message.mode) || !Number.isSafeInteger(message.sequence) ||
      !Number.isSafeInteger(message.deadlineMs) || Date.now() > message.deadlineMs ||
      message.deadlineMs - Date.now() > 500 || sender.frameId !== 0 ||
      !sender.tab?.id || !ORIGIN.test(sender.url || '') || !ROUTE.test(sender.tab.url || '')) return;
  const { enabled = false } = await chrome.storage.local.get('enabled');
  if (!enabled || Date.now() > message.deadlineMs) return;
  const [active] = await chrome.tabs.query({ active: true, windowId: sender.tab.windowId });
  const window = await chrome.windows.get(sender.tab.windowId);
  if (!window.focused || active?.id !== sender.tab.id || !ROUTE.test(active.url || '') ||
      Date.now() > message.deadlineMs) return;
  let probe;
  try {
    probe = await chrome.tabs.sendMessage(sender.tab.id,
      { kind: 'probe', sequence: message.sequence, mode: message.mode },
      sender.documentId ? { documentId: sender.documentId } : { frameId: 0 });
  } catch { return; }
  if (probe?.valid !== true || Date.now() > message.deadlineMs) return;
  const [latest, state] = await Promise.all([
    chrome.tabs.query({ active: true, windowId: sender.tab.windowId }),
    chrome.storage.local.get('enabled'),
  ]);
  const currentTab = await chrome.tabs.get(sender.tab.id);
  if (!state.enabled || latest[0]?.id !== sender.tab.id ||
      !ROUTE.test(latest[0]?.url || '') || !ROUTE.test(currentTab?.url || '') ||
      !(await chrome.windows.get(sender.tab.windowId)).focused ||
      Date.now() > message.deadlineMs) return;
  try {
    probe = await chrome.tabs.sendMessage(sender.tab.id,
      { kind: 'probe', sequence: message.sequence, mode: message.mode },
      sender.documentId ? { documentId: sender.documentId } : { frameId: 0 });
  } catch { return; }
  if (probe?.valid !== true || Date.now() > message.deadlineMs) return;
  // One short-lived native request; no resident process or content is transferred.
  try {
    await chrome.runtime.sendNativeMessage(HOST,
      { mode: message.mode, deadlineMs: message.deadlineMs });
  } catch { /* Missing host and unsupported IME fail closed. */ }
}
