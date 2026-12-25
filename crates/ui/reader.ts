import initializeReader from "./openpaper_ui.js";
import { mountLibrary } from "./captured-reader.js";

const bridge = window.__TAURI_INTERNALS__;
if (bridge) {
  const invoke = (command, args) => bridge.invoke(command, args);
  try {
    const entries = await invoke("saved_articles");
    mountLibrary(entries, invoke);
  } catch (error) {
    await initializeReader();
    const button = document.createElement("button");
    button.textContent = "Saved articles";
    const status = document.createElement("p");
    status.setAttribute("role", "status");
    button.onclick = async () => {
      try {
        mountLibrary(await invoke("saved_articles"), invoke);
      } catch (failure) {
        status.textContent = String(failure);
      }
    };
    document.body.prepend(button, status);
  }
} else {
  await initializeReader();
}
