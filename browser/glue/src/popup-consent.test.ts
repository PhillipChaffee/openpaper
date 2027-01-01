import { expect, it, vi } from "vitest";
import {
  fixture,
  library,
  snapshot,
  request,
  getAll,
  query,
  stagePage,
  executeScript,
  replay,
  receipt,
  desktop,
  permission,
} from "./popup-test-fixture";

it("keeps initial Firefox desktop denial and private tabs out of the outbox while local Save remains available", async () => {
  vi.stubGlobal("location", { protocol: "moz-extension:" });
  const view = fixture();
  await import("./popup");
  expect(request).not.toHaveBeenCalled();
  view.target.value = desktop;
  request.mockResolvedValueOnce(false);
  const denied = view.page.onclick();
  expect(request).toHaveBeenCalledExactlyOnceWith({
    ...permission,
    data_collection: ["browsingActivity", "websiteContent"],
  });
  await denied;
  expect(view.output.textContent).toContain("Firefox data sharing permission");
  expect(query).not.toHaveBeenCalled();
  expect(stagePage).not.toHaveBeenCalled();
  view.target.value = "";
  query.mockResolvedValueOnce([{ id: 42, incognito: true }]);
  await view.page.onclick();
  expect(view.output.textContent).toContain("private browsing");
  expect(executeScript).not.toHaveBeenCalled();
  replay.mockResolvedValueOnce([receipt()]);
  await view.page.onclick();
  expect(view.output.textContent).toContain("Saved in extension library");
  expect(request).toHaveBeenCalledOnce();
  expect(getAll).not.toHaveBeenCalled();
});

it("keeps reader data out of local storage while allowing a manual URL", async () => {
  const view = fixture();
  await import("./popup");
  executeScript.mockResolvedValueOnce([{ result: "reader" }]);
  await view.page.onclick();
  expect(view.output.textContent).toContain("Open the original article");
  expect(stagePage).not.toHaveBeenCalled();
  view.form.onsubmit({ preventDefault: vi.fn() });
  await vi.waitFor(() => {
    expect(stagePage).toHaveBeenCalledWith(view.db, library, {
      url: snapshot.url,
    });
  });
  expect(executeScript).toHaveBeenCalledOnce();
});
