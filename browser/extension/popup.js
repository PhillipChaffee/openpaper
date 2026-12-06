import { api, openLibrary, replay } from "./client.js";
import { readActivePage } from "./extension-page.js";
import { stagePage } from "./extension-capture.js";

const output = document.querySelector("output");
const buttons = [...document.querySelectorAll("button")];
try {
  const { db, library } = await openLibrary();
  const show = async (requested) => {
    const receipts = (await replay(db)).map(
      (bytes) => JSON.parse(new TextDecoder().decode(bytes)).payload.Receipt,
    );
    const receipt = requested
      ? receipts.find((value) => value.capture === requested)
      : receipts.at(-1);
    output.textContent = receipt
      ? "Saved in extension library " +
        receipt.destination.Local +
        " · " +
        receipt.item
      : "Destination " + library;
  };
  const save = async (collect) => {
    buttons.forEach((button) => {
      button.disabled = true;
    });
    try {
      const file = document.querySelector("#attachment").files[0];
      const id = await stagePage(db, library, { ...(await collect()), file });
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
