import { expect, it, vi } from "vitest";
import { bindArticleEpub, bindArticleExport } from "./article-export";

const checkedArticle = "checked article JSON";
const { convert } = vi.hoisted(() => ({ convert: vi.fn() }));
vi.mock("../../../target/browser-store/openpaper_browser", () => ({
  article_epub: convert,
}));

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
    bindArticleExport(button, notice, checkedArticle);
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

it("converts EPUB only when requested and reports conversion failures", async () => {
  const url = "blob:epub";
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
  vi.setSystemTime(new Date("2026-12-24T18:00:00.123Z"));
  convert.mockReturnValue(new Uint8Array([1, 2, 3]));
  try {
    bindArticleEpub(button, notice, undefined);
    expect(save.hidden).toBe(true);
    bindArticleEpub(button, notice, checkedArticle);
    expect(save.hidden).toBe(false);
    expect(convert).not.toHaveBeenCalled();
    save.onclick();
    expect(convert).toHaveBeenCalledWith(
      checkedArticle,
      "2026-12-24T18:00:00Z",
    );
    expect(create).toHaveBeenCalledWith(
      expect.objectContaining({ type: "application/epub+zip" }),
    );
    expect(link.download).toBe("openpaper-article.epub");
    await vi.runAllTimersAsync();
    expect(revoke).toHaveBeenCalledWith(url);
    convert.mockImplementationOnce(() => {
      throw new Error("Unrepresentable XML");
    });
    save.onclick();
    expect(status.textContent).toContain("Unable to save this article as EPUB");
    expect(create).toHaveBeenCalledOnce();
    convert.mockImplementationOnce(() => {
      throw new Error("Unsupported portable article version");
    });
    save.onclick();
    expect(status.textContent).toContain("format version is unsupported");
    convert.mockImplementationOnce(() => {
      throw new Error("Article contains characters unsupported by XML");
    });
    save.onclick();
    expect(status.textContent).toContain("characters cannot be represented");
    save.isConnected = false;
    save.onclick();
    expect(convert).toHaveBeenCalledTimes(4);
  } finally {
    vi.unstubAllGlobals();
    vi.useRealTimers();
  }
});
