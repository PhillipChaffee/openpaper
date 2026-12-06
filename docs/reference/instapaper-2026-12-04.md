# Instapaper reference audit, 2026-12-04

The [traceability register](../verification/parity.csv) records documented
behavior, each planned implementation owner and a proposed acceptance check.
No reference-client behavior was directly observed. Two attempts to initialize
app control failed because CUA_REPL_ENABLED_SURFACES was unavailable. No private
library data was accessed or changed. Screenshots and exact UI defaults remain pending.

## Reading and capture

Verify save destination and acknowledgment across browser and native share
surfaces. In library, reader, notes, settings, search and audio, record the
starting state, exact input, resulting focus or position and platform version.
Check archive versus deletion, selection restoration, grouped notes and return
from search. Record typography defaults, swipe assignments, player interruption
and in-article match traversal on each client. These are outstanding observations.

## Currentness

The historical Watch announcement establishes an earlier release. Current
installation and functionality remain pending. Browse, friends and Weekly need
separate discovery checks. Browser extension documentation alone cannot establish
bookmarklet support on each engine. Verify installation and save acknowledgment.
Test current web navigation, native opening destination, keyboard shortcuts and
search operators for phrase, domain and author independently before freezing UI
contracts. The [platform matrix](platform-matrix.md) defines the observation scope.

## Locales and ownership

The announced locales are English, Dutch, German, French, Italian, Japanese,
Korean, Polish, Portuguese, Russian, Spanish, Turkish, Simplified Chinese and
Traditional Chinese. The release describes iOS and Android coverage and ongoing
web translation. Openpaper UI maintainers own message keys and fallback behavior.
Locale reviewers must verify translated strings before labeling a locale supported.
Test Arabic prose containing an English URL, code and numbers across selection,
note restoration, RTL display and speech. Arabic source content exercises layout
independently of translated interface availability.
[Localization release](https://blog.instapaper.com/post/791134578856378368/pdf-support-localization-and-international)
