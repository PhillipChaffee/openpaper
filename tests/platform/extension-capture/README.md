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
that the browser withholds the tab's address before the action. It clicks
**Save visible page text** with browser mouse input and checks the stored text,
receipt and permissions. In a second article, it selects the later of two
occurrences of `orbit 😀` directly adjoining `<b>ember</b>` in separate inline
elements. The saved text separates those elements with a line feed. It opens
**Read saved page** and checks that the copy marks and focuses that occurrence.
It reloads the original article and checks that opening **Saved receipts**
leaves the selection empty. It checks the privacy notice, then clicks
**Select on this page** and verifies the selection spans the later occurrence.
The test adds a rendered space between those elements and selects `Lead` elsewhere
on the page. It checks that the action reports failure and preserves `Lead`, then
removes the space and verifies that the action selects the saved passage again.
It also changes the words in the later occurrence and verifies that the action
preserves the current selection even though the earlier occurrence still matches.
After navigating the source tab away, it reopens the copy by title under
**Saved receipts**. It then closes the source tab, reloads the copy offline
and checks the text, passage focus and permissions again. In the saved copy,
the test opens **Passage note**, saves a local note and checks that **Done**
returns focus to the entry button. It reopens the note offline, cancels an edit,
cancels and then confirms removal, and reloads to verify the removal persists.
It also checks that print mode hides the editor. This requires the
full pinned Chromium executable with the default-action command available.

```sh
node tests/platform/extension-capture/toolbar.mjs
```

From `browser/glue`, run the isolated passage and note storage proofs after
building the extension. They use synthetic pages and local browser storage.

```sh
node --test extension-passage-proof.mjs saved-note-store.test.mjs
```
