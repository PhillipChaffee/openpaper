# Firefox capture consent

The Firefox package declares optional `browsingActivity` (page addresses) and
`websiteContent` (article text and titles). The built-in permission system is
available on desktop Firefox 140 and Android Firefox 142, the minimum versions
in this manifest. Firefox users can revoke either permission in the extension's
Permissions and data panel in `about:addons`.

Local extension saves require neither data permission. The linked reader asks
for the two permissions on Send or Retry before collecting a new article or
sending an existing draft. Both grants must still be present before page content
is given to the linked reader document. The existing desktop capture also
requires both data permissions and its native messaging permission, including
on replay. A revoked permission stops the next outbound native frame. A failed
send leaves a previously frozen outbox entry available for retry.

The Firefox package disallows private browsing, and capture and reader linking
reject a private active tab before reading it. Chrome keeps its existing
permission declarations and request behavior.

`npm --prefix browser/glue run test:extension-capture` checks the generated
manifest, packaged runtime and the consent, denial, revocation and replay unit
cases.

## Installed Firefox qualification

Build the Firefox package and run the headless check from the repository root.

```sh
npm --prefix browser/glue run build:extension
node tests/platform/extension-capture/firefox-installed.mjs
```

Set `OPENPAPER_FIREFOX` to the Firefox executable if it is installed in another
location. The test uses Firefox's native WebDriver BiDi temporary extension
installation, a disposable offline profile and a rejecting loopback proxy.
It installs the original package, checks the add-on ID and the registered
extension UUID, probes navigation to its installed popup, and removes the
temporary add-on.

On macOS, Firefox 162.0.2 accepted the package from commit
`99e02ef280fb684d2f16ebb71cacc5bebfb507e1`, registered the UUID and removed the
temporary add-on. Normal BiDi navigation to the installed `moz-extension:`
popup and to `about:debugging` returned `unsupported operation` with the
message `Navigation ... is not allowed in this context`. The headless check
does not use elevated browser privileges or change signature validation. Its popup navigation limitation is separate from the
interactive results below.

## Manual browser UI qualification

On macOS, Firefox 162.0.2 was tested interactively at commit
`fe9f368e7cedb7d5dad475d9f127b368f2a7c928` with a temporary unpacked add-on
and isolated profiles. With all optional grants off, Save URL and Save
visible page text each produced one receipt that remained after closing and
reopening the toolbar popup.

The linked delivery test used synthetic loopback articles, a separate Rust
reader and a fresh database. Declining consent created neither an article
nor a draft. Granting consent delivered one visible article with Unicode and
omitted a hidden marker, the query and the fragment. After reception was
turned off, a second draft stayed pending. Website content permission was
revoked and the same account relinked. Retrying on a different active tab
prompted again. Denial kept the original draft and a later grant delivered
exactly one copy of that article. No native messaging grant was made.

Use a new disposable Firefox profile and synthetic loopback content. The
reader must be a separate local deployment with a synthetic database and
account. Use the reader package and API arrangement in
[self-hosting](../../../docs/self-hosting.md). Keep both the reader and article
origins on loopback.

1. Open `about:debugging#/runtime/this-firefox`, choose Load Temporary Add-on,
   and select `target/extension/firefox/manifest.json`.
2. In `about:addons`, open Openpaper's Permissions and data panel. Verify that
   the optional browsing activity and website content permissions are off.
3. Open the extension and expand Other save options. Enter a synthetic
   loopback article URL with a query in the Page URL field, leave Desktop
   library ID blank, and choose Save URL. Confirm the extension reports a save
   without a consent request and one item appears under Saved receipts. Close
   and reopen the popup in the same profile and confirm the receipt remains.
   The two data permissions should still be off. Open a synthetic loopback
   article tab, open Openpaper from the toolbar and choose Save visible page
   text. Confirm its receipt remains after reopening the popup.
4. Sign in to the local reader as the synthetic user, open Settings and
   choose Allow extension saves in this tab. On that reader tab, open the
   extension, choose Link this reader, review the displayed loopback destination
   and confirm the link.
5. Open a second loopback tab with a synthetic visible article. From the
   toolbar, choose Send page text to reader and decline the Firefox consent
   request. Confirm neither a pending draft nor a new reader article appears.
6. Choose Send page text to reader again and accept the two data permissions.
   Confirm the reader receives the synthetic article once, with hidden text,
   source URL query and fragment omitted.
7. Stop receiving extension saves in the reader and send a second synthetic
   article. Wait for the extension to report an unconfirmed save and expose
   Retry send. In `about:addons`, revoke the website content permission.
8. Reopen and relink the same local reader account if necessary. Choose Retry
   send on a different active tab and decline the permission request. Confirm
   the pending article is retained and the reader still has no copy. Retry
   again, grant consent, and confirm there is exactly one copy of the second
   article.
9. Remove the temporary add-on and discard the test profile and local fixtures.

Firefox removes temporary add-ons on browser restart. Neither the automated
nor interactive check establishes persistence across a restart or
signed-install behavior.

## Mozilla references

- [Firefox built-in data consent](https://www.extensionworkshop.com/documentation/develop/firefox-builtin-data-consent/)
- [Add-on policies, section 6](https://extensionworkshop.com/documentation/publish/add-on-policies/)
- [Permissions API request](https://developer.mozilla.org/en-US/docs/Mozilla/Add-ons/WebExtensions/API/permissions/request)
- [Native BiDi connection](https://developer.mozilla.org/en-US/docs/Web/WebDriver/How_to/Create_BiDi_connection)
- [BiDi temporary extension installation](https://developer.mozilla.org/en-US/docs/Mozilla/Firefox/Releases/138)
- [Temporary extension installation](https://extensionworkshop.com/documentation/develop/temporary-installation-in-firefox/)
- [Testing permission prompts](https://extensionworkshop.com/documentation/develop/test-permission-requests/)
