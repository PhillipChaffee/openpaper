import { api } from "./client";
import {
  pinPassageDocument,
  withSourceTab,
  stillCurrent,
} from "./popup-passage-tab";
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

/** Verify the complete original receipt before invoking the isolated main-frame adapter.
 * @param receipt - Receipt represented by the clicked row.
 * @param current - Whether the original row and popup remain available.
 * @returns True only for a verified selection on the pinned tab.
 */
async function select(receipt: Receipt, current: () => boolean) {
  return withSourceTab(async (tab, unchanged) => {
    if (!current() || !unchanged()) return false;
    return withSavedLibrary(async (db, active) => {
      const live = () => current() && active() && unchanged();
      if (!live()) return false;
      const target = await readSavedPassage(
        db,
        receipt,
        async () => live() && (await stillCurrent(tab)) && live(),
      );
      if (!live() || target?.url !== tab.source) return false;
      const pinned = await pinPassageDocument(tab, live);
      if (!pinned || !live()) return false;
      const { url, blob, length, start, end, joins } = target;
      const passage = {
        url,
        blob,
        length,
        start,
        end,
        ...(joins === undefined ? {} : { joins }),
      };
      const [result] = await api.scripting.executeScript({
        target: pinned.target,
        func: selectSavedPassage,
        args: [passage, pinned.proof],
      });
      if (!live() || result?.result !== true) return false;
      return (await stillCurrent(tab)) && live();
    });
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
      selected = await select(receipt, current);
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
