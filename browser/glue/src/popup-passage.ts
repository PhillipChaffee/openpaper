import { api } from "./client";
import { requireNormalTab } from "./capture-consent";
import { selectSavedPassage } from "./extension-passage";
import { withSavedLibrary } from "./saved-page-library";
import { readSavedPassage } from "./saved-page-store";

type Receipt = Parameters<typeof readSavedPassage>[1];
let pending = false;
let noteId = 0;
const actionClass = "select-passage";

/** Keep every visible selection action focusable while one verification owns the popup.
 * @param busy - Whether another gesture must wait for completion.
 */
function setPending(busy: boolean) {
  pending = busy;
  for (const control of document.querySelectorAll("." + actionClass))
    control.setAttribute("aria-disabled", String(busy));
}

/** Pin the full browser-reported address for drift checks, and its public source for receipt matching.
 * @returns An eligible active tab, or null if the browser cannot identify one.
 */
async function sourceTab() {
  const [tab] = await api.tabs.query({ active: true, currentWindow: true });
  if (
    !tab ||
    tab.id === undefined ||
    !Number.isSafeInteger(tab.id) ||
    tab.id < 0 ||
    !tab.url
  )
    return null;
  requireNormalTab(tab);
  if (tab.incognito !== false) return null;
  const address = new URL(tab.url);
  if (
    !["https:", "http:"].includes(address.protocol) ||
    address.username ||
    address.password
  )
    return null;
  return {
    id: tab.id,
    url: tab.url,
    source: address.origin + address.pathname,
  };
}

/** Match the original browser tab across asynchronous storage and page work.
 * @param original - Active tab pinned at the gesture.
 * @returns Whether the browser still reports the same normal tab and full address.
 */
async function stillCurrent(
  original: NonNullable<Awaited<ReturnType<typeof sourceTab>>>,
) {
  const tab = await sourceTab();
  return tab?.id === original.id && tab.url === original.url;
}

/** Verify the complete original receipt before invoking the isolated main-frame adapter.
 * @param receipt - Receipt represented by the clicked row.
 * @param current - Whether the original row and popup remain available.
 * @returns True only for a verified selection on the pinned tab.
 */
async function select(receipt: Receipt, current: () => boolean) {
  const tab = await sourceTab();
  if (!tab || !current()) return false;
  return withSavedLibrary(async (db, active) => {
    const live = () => current() && active();
    if (!live()) return false;
    const target = await readSavedPassage(
      db,
      receipt,
      async () => live() && (await stillCurrent(tab)) && live(),
    );
    if (!live() || target?.url !== tab.source) return false;
    const { url, blob, length, start, end } = target;
    const [result] = await api.scripting.executeScript({
      target: { tabId: tab.id },
      func: selectSavedPassage,
      args: [{ url, blob, length, start, end }],
    });
    if (!live() || result?.result !== true) return false;
    return (await stillCurrent(tab)) && live();
  });
}

/** Append an explicit selection action with its persistent pre-click disclosure.
 * @param entry - Receipt row owning the controls.
 * @param receipt - Original local acknowledgement to verify at click time.
 * @param current - Whether the row belongs to the expanded history.
 */
export function appendPassageAction(
  entry: HTMLLIElement,
  receipt: Receipt,
  current: () => boolean,
) {
  const button = document.createElement("button");
  const note = document.createElement("p");
  const status = document.createElement("output");
  note.id = "passage-disclosure-" + String(++noteId);
  note.textContent = "This site can see your selection.";
  button.type = "button";
  button.className = actionClass;
  button.setAttribute("aria-disabled", String(pending));
  button.textContent = "Select on this page";
  button.setAttribute("aria-describedby", note.id);
  button.onclick = async () => {
    if (pending || !current()) return;
    setPending(true);
    status.textContent = "";
    let selected = false;
    try {
      selected = (await select(receipt, current)) === true;
    } catch {
      // Browser access can be revoked or the tab closed during verification.
    } finally {
      setPending(false);
      if (current())
        status.textContent = selected
          ? "Passage selected on this page."
          : "Couldn’t select this passage. Open the original article or read the saved copy above.";
    }
  };
  entry.append(note, button, status);
}
