import { api, openLibrary, replay } from "./client.js";
import { readActivePage } from "./extension-page.js";
import { stagePage } from "./extension-capture.js";

const output = document.querySelector("output");
const buttons = [...document.querySelectorAll("button")];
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
    let quotaBlocked = false;
    const receipts = (
      await replay(db, (id, error) => {
        pending.push(id);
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
      ? "Saved in extension library " +
        receipt.destination.Local +
        " · " +
        receipt.item
      : "Destination " + library;
    if (pending.length)
      output.textContent += " · Queued for retry: " + pending.join(", ");
    if (quotaBlocked)
      output.textContent +=
        " · Browser storage is full. Free device storage, then reopen Openpaper to retry the queued capture.";
  };
  const save = async (collect) => {
    buttons.forEach((button) => {
      button.disabled = true;
    });
    try {
      const picker = document.querySelector("#attachment");
      const file = picker.files[0];
      const page = await collect();
      await withLibrary(async (db, library) => {
        const id = await stagePage(db, library, { ...page, file });
        if (picker.files[0] === file) picker.value = "";
        output.textContent = "Queued in extension storage";
        await show(db, library, id);
      });
    } catch (error) {
      output.textContent =
        error?.name === "QuotaExceededError"
          ? "Browser storage is full. Choose a smaller attachment or free device storage, then save again."
          : String(error);
    } finally {
      buttons.forEach((button) => {
        button.disabled = false;
      });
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
  await withLibrary(show);
  buttons.forEach((button) => {
    button.disabled = false;
  });
} catch (error) {
  output.textContent = String(error);
}
