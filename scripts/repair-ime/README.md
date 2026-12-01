# Repair detail IME proof of concept

This is local, opt-in preview code. Nothing here registers a native host, installs an
extension, changes Edge policy, or activates production behavior. The extension's
toolbar action starts **OFF** and toggles only this extension's local `enabled` state.
The next eligible focus after enabling triggers a request. It handles only the top
frame of `https://yoshidawatchrepair.com/repairs/<numeric id>` or
`https://yoshidawatchrepair.com/repairs/new`.
The content script loads across the same app origin so Next.js navigation from
`/repairs` or `/admin` can enter a repair page. Focus processing is limited to
those repair paths, including query strings and hashes.

## Setup preview (not performed)

1. Compile `RepairImeHost.cs` as .NET Framework 4.x `/target:winexe`, referencing
   `System.Web.Extensions.dll`, to a user-controlled local path.
2. In Edge's extensions page, load `extension/` unpacked and copy its **actual** ID.
3. Copy `native-host.template.json` to a private user path. Replace the executable
   path with its absolute path and the single `allowed_origins` entry with
   `chrome-extension://<actual Edge extension ID>/`. Do not use a wildcard.
4. Register only for the current user under
   `HKCU\Software\Microsoft\Edge\NativeMessagingHosts\com.yoshidawatchrepair.repair_ime_poc`,
   with the default value set to that manifest's absolute path. No machine-wide
   registration or browser policy is needed. Remove that key to unregister.
5. On a non-customer fixture repair detail page, click the toolbar action to ON.
   Click it again for OFF. The badge shows the current state.

The extension sends only the enum `ascii` or `japanese` and a short deadline. It
does not read or transmit values or keystrokes. It does not act during composition.
Manual IME changes after a focus remain in effect until the next focus transition.
The native helper has no network, keyboard injection, global hook, persistent
process, or filesystem reads. An unsupported focus or IME returns `unsupported`.

The MV3 service worker has no target HWND, so this is **not** strict binding to the
DOM input. Active-tab and focus probes, a 500 ms deadline, and foreground Edge
checks reduce stale requests but cannot eliminate a race after the probe. Also,
Windows' legacy `WM_IME_CONTROL`/`ImmGetDefaultIMEWnd` path may fail with modern
Edge/TSF, and IME open status alone does not guarantee the Japanese conversion
submode. Real Edge IME behavior and zero popups require later live validation
before any activation decision. The latest Windows Edge fixture run passed native
IME open/close, `abc` and kana `ka` typing, preserved composition, 806 foreground
samples with zero losses, and 12 rapid Tab roundtrips with the correct final mode.
These fixture results do not eliminate the remaining race between the final DOM
probe and the native mode switch.

Final isolated Edge fixture (2026-12-01): same-document list-to-detail navigation with query/hash, native ASCII abc and Japanese kana typing, composition retained and committed, 809 foreground samples with zero losses, 12 rapid Tab/Shift+Tab roundtrips, and no switch outside repair routes all passed. Temporary native host registration was removed. This is not proof of zero races in all live use. Keep the feature opt-in and disable if a focus or conversion issue is observed.
