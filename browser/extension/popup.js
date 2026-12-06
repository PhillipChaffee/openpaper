import { api, openLibrary, replay } from "./client.js";
import { readActivePage } from "./extension-page.js";
import { stagePage } from "./extension-capture.js";

const output = document.querySelector("output");
const buttons = [...document.querySelectorAll("button")];
try {
  const { db, library } = await openLibrary();
  const show = async (requested) => {
    const pending = [];
    const receipts = (await replay(db, (id) => pending.push(id))).map(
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
  };
  const save = async (collect) => {
    buttons.forEach((button) => {
      button.disabled = true;
    });
    try {
      const picker = document.querySelector("#attachment");
      const file = picker.files[0];
      const id = await stagePage(db, library, { ...(await collect()), file });
      if (picker.files[0] === file) picker.value = "";
      output.textContent = "Queued in extension storage";
      await show(id);
    } catch (error) {
      output.textContent = String(error);
    } finally {
      buttons.forEach((button) => {
        button.disabled = false;
      });
    }
  };
  document.querySelector("#page").onclick = () =>
    save(async () => {
      const [tab] = await api.tabs.query({ active: true, currentWindow: true });
      const [frame] = await api.scripting.executeScript({
        target: { tabId: tab.id },
        func: readActivePage,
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
  await show();
  buttons.forEach((button) => {
    button.disabled = false;
  });
} catch (error) {
  output.textContent = String(error);
}
