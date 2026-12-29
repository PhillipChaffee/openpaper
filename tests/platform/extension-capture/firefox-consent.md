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
cases. To exercise Firefox's actual prompt, install the Firefox package in a
fresh test profile, link a test reader, choose Send, and decline the request.
Confirm no new draft appears. Grant permission on Send and revoke either data
permission in `about:addons` before retrying a previously queued draft. Confirm
that Firefox prompts again and that the queued article survives a denial.

## Mozilla references

- [Firefox built-in data consent](https://www.extensionworkshop.com/documentation/develop/firefox-builtin-data-consent/)
- [Add-on policies, section 6](https://extensionworkshop.com/documentation/publish/add-on-policies/)
- [Permissions API request](https://developer.mozilla.org/en-US/docs/Mozilla/Add-ons/WebExtensions/API/permissions/request)
