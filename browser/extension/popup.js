import { api, openLibrary, replay } from "./client.js";
import { readActivePage } from "./extension-page.js";
import { readRow } from "./storage.js";
import { stagePage } from "./extension-capture.js";

const output = document.querySelector("output");
const buttons = [...document.querySelectorAll("#page, form button")];
const retry = document.querySelector("#retry");
let staged;
let desktopDestination;
let needsNativeGrant = false;
const nativePermission = { permissions: ["nativeMessaging"] };
api?.permissions?.onRemoved?.addListener(({ permissions }) => {
  if (permissions?.includes("nativeMessaging")) needsNativeGrant = true;
});
const enableSave = (enabled) => {
  buttons.forEach((button) => {
    button.disabled = !enabled;
  });
};
try {
  const withLibrary = async (action) => {
    const { db, library } = await openLibrary();
    try {
      return await action(db, library);
    } finally {
      db.close();
    }
  };
  const show = async (db, library, requested) => {
    const pending = [];
    const failedIds = [];
    let quotaBlocked = false;
    const receipts = (
      await replay(db, (id, error) => {
        failedIds.push(id);
        pending.push(id + (error ? " (" + String(error) + ")" : ""));
        if (error?.name === "QuotaExceededError") quotaBlocked = true;
      })
    ).map(
      (bytes) => JSON.parse(new TextDecoder().decode(bytes)).payload.Receipt,
    );
    const history = document.createDocumentFragment();
    for (const receipt of receipts) {
      const entry = document.createElement("li");
      entry.textContent = receipt.item + " · " + receipt.destination.Local;
      history.append(entry);
    }
    document.querySelector("#receipts").replaceChildren(history);
    const receipt = receipts.find((value) => value.capture === requested);
    output.textContent = receipt
      ? (!desktopDestination
          ? "Saved in extension library "
          : "Saved in desktop library ") +
        receipt.destination.Local +
        " · " +
        receipt.item
      : "Destination " + library;
    if (pending.length)
      output.textContent += " · Queued for retry: " + pending.join(", ");
    if (quotaBlocked)
      output.textContent +=
        " · Browser storage is full. Free device storage, then reopen Openpaper to retry the queued capture.";
    const desktops = [];
    for (const id of failedIds) {
      const draft = await readRow(db, ["extension-outbox", id], "pending");
      if (draft?.native)
        desktops.push({ id, library: draft.destination.Local });
    }
    if (desktops.length) {
      const active =
        desktops.find((draft) => draft.id === requested) ?? desktops[0];
      needsNativeGrant = !(await api.permissions.contains(nativePermission));
      staged = active.id;
      desktopDestination = active.library;
      throw new Error(
        "Unconfirmed desktop captures: " +
          desktops
            .map((draft) => draft.id + " in " + draft.library)
            .join(", ") +
          ". " +
          pending.join(", "),
      );
    }
    if (requested && desktopDestination && !receipt)
      throw new Error(
        "Desktop library " +
          desktopDestination +
          " has no confirmed receipt. " +
          pending.join(", "),
      );
  };
  const recover = async (userInitiated = false) => {
    retry.disabled = true;
    try {
      if (
        userInitiated &&
        staged &&
        desktopDestination &&
        needsNativeGrant &&
        !(await api.permissions.request(nativePermission))
      ) {
        throw new Error(
          "Desktop host access was declined for " +
            desktopDestination +
            ". Allow access to retry this capture.",
        );
      }
      if (userInitiated) needsNativeGrant = false;
      await withLibrary((db, library) => show(db, library, staged));
      staged = undefined;
      retry.hidden = true;
      enableSave(true);
    } catch (error) {
      offerRetry(error);
    } finally {
      retry.disabled = false;
    }
  };
  const offerRetry = (error) => {
    output.textContent =
      (staged
        ? "Capture " + staged + " is queued for retry. "
        : "Library unavailable. ") +
      "Choose Retry to check saved receipts. " +
      String(error);
    retry.hidden = false;
  };
  retry.onclick = () => recover(true);
  const save = async (collect) => {
    if (staged || !retry.hidden) return;
    buttons.forEach((button) => {
      button.disabled = true;
    });
    try {
      const picker = document.querySelector("#attachment");
      const file = picker.files[0];
      const desktop = document.querySelector("#desktop").value.trim();
      desktopDestination = desktop;
      if (desktop && !(await api.permissions.request(nativePermission)))
        throw new Error(
          "Desktop host access was declined. Allow it to save to the desktop, or clear the desktop library ID to save in the extension.",
        );
      const page = await collect();
      await withLibrary(async (db, library) => {
        staged = await stagePage(db, desktop ? { desktop } : library, {
          ...page,
          file,
        });
        if (picker.files[0] === file) picker.value = "";
        output.textContent = "Queued in extension storage";
        await show(db, library, staged);
        staged = undefined;
      });
    } catch (error) {
      if (staged) {
        offerRetry(error);
        return;
      }
      output.textContent =
        error?.name === "QuotaExceededError"
          ? "Browser storage is full. Choose a smaller attachment or free device storage, then save again."
          : String(error);
    } finally {
      enableSave(!staged);
    }
  };
  document.querySelector("#page").onclick = () =>
    save(async () => {
      const [tab] = await api.tabs.query({ active: true, currentWindow: true });
      const [frame] = await api.scripting
        .executeScript({
          target: { tabId: tab.id },
          func: readActivePage,
        })
        .catch((error) => {
          if (
            /missing host permission|cannot access contents of/i.test(
              error.message,
            )
          )
            throw new Error(
              "Page access is unavailable. Open Openpaper from the toolbar on this page and try again, or enter its address and choose Save URL.",
            );
          throw error;
        });
      if (!frame?.result)
        throw new Error(
          "Page unavailable. Use Save URL for an HTTP or HTTPS address.",
        );
      return frame.result;
    });
  document.querySelector("form").onsubmit = (event) => {
    event.preventDefault();
    void save(() => ({ url: document.querySelector("input[type=url]").value }));
  };
  await recover();
} catch (error) {
  output.textContent = String(error);
}
