# Extension capture tests

The Browser TypeScript workflow runs all three tests with the pinned full
Chromium build. Each installed test uses a separate disposable profile.

`browser.mjs` exercises packaged modules on a loopback page. `installed.mjs`
loads the unmodified Chromium package in a temporary persistent profile using
[Playwright's Chromium extension guidance](https://playwright.dev/docs/chrome-extensions).
Build and run the installed test from the repository root.

```sh
npm --prefix browser/glue run build:extension
node tests/platform/extension-capture/installed.mjs
```

Set `OPENPAPER_CHROMIUM` to a full Chromium executable if the pinned Playwright
browser is installed elsewhere. The test uses an offline context, the actual
extension service worker and popup URL, and a synthetic manually entered
address. It checks the local receipt and library records before and after
reopening the same profile, and checks the browser's granted permissions.
The profile is removed at the end of the test. Opening the popup by its URL
does not exercise the temporary `activeTab` grant.

`toolbar.mjs` uses the pinned Chromium browser's
[default-action command](https://chromedevtools.github.io/devtools-protocol/tot/Extensions/#method-triggerAction)
to open the actual toolbar popup on a synthetic loopback tab. The test checks
that the browser withholds the active tab's address before the action, clicks
the visible capture button through browser mouse input, and checks the stored
visible text, receipt, and granted permissions. This requires the full pinned
Chromium executable with the default-action command available.

```sh
node tests/platform/extension-capture/toolbar.mjs
```
