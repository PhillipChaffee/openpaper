import { expect, it, vi } from "vitest";
import { bindArticleExport } from "./article-export";

it("saves only on request and ignores an old export control after leaving the article", async () => {
  const url = "blob:article";
  const create = vi.fn(() => url);
  const revoke = vi.fn();
  const link = { click: vi.fn(), download: "", href: "" };
  const save = { hidden: true, isConnected: true, onclick: () => {} };
  const status = { textContent: "" };
  const button = save as unknown as HTMLButtonElement;
  const notice = status as HTMLElement;
  vi.stubGlobal("URL", { createObjectURL: create, revokeObjectURL: revoke });
  vi.stubGlobal("document", { createElement: () => link });
  vi.useFakeTimers();
  try {
    bindArticleExport(button, notice, undefined);
    expect(save.hidden).toBe(true);
    bindArticleExport(button, notice, "checked article JSON");
    expect(save.hidden).toBe(false);
    expect(create).not.toHaveBeenCalled();
    save.onclick();
    expect(create).toHaveBeenCalledOnce();
    expect(link.click).toHaveBeenCalledOnce();
    expect(link.download).toBe("openpaper-article.json");
    await vi.runAllTimersAsync();
    expect(revoke).toHaveBeenCalledWith(url);
    create.mockImplementationOnce(() => {
      throw Error("download unavailable");
    });
    save.onclick();
    expect(status.textContent).toContain("Unable to save");
    save.isConnected = false;
    save.onclick();
    expect(link.click).toHaveBeenCalledOnce();
  } finally {
    vi.unstubAllGlobals();
    vi.useRealTimers();
  }
});
