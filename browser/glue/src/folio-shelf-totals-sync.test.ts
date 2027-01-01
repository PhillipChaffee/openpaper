import { expect, it, vi } from "vitest";
import {
  first as article,
  list,
  librarySnapshot,
  search,
} from "./articles-fixture";
import { installed, type Element } from "./folio-fixture";
import { showArticles } from "./articles";
import { mountFavorites } from "./favorite-controls";
import { openFavoriteSync, guard } from "./favorite-sync-fixture";
import { binding, identity, entry } from "./favorites-transport-fixture";
import { folioPreferences } from "./folio-preferences";
import { sessionKey } from "./session";

const story = { ...article, id: entry.item, generation: entry.generation };
const description = "aria-description";
const readingList = "Reading list";
const one = "1 downloaded article";
const zero = "0 downloaded articles";
const mount = async (enrolled = true) => {
  const ui = installed();
  const { db, store } = await openFavoriteSync();
  if (enrolled) {
    const token = await store.enable([], guard);
    await store.receive(
      token,
      { after: 0, entries: [entry], more: false },
      guard,
    );
  }
  ui.values.set(
    sessionKey,
    JSON.stringify({ device: identity.device, csrf: "synthetic" }),
  );
  vi.stubGlobal("navigator", { onLine: false });
  const checkbox = {
    disabled: true,
    checked: false,
    isConnected: true,
  } as HTMLInputElement;
  const status = { value: "" } as HTMLOutputElement;
  const favorites = mountFavorites(
    db,
    { checkbox, status },
    { binding, identity, verified: false, current: () => true },
  );
  const show = () =>
    showArticles(ui.root as unknown as HTMLElement, db, { binding, favorites });
  const badge = (name: string) =>
    ui
      .button(name)
      .find("span")
      .find((node) => (node as Element).className === "folio-shelf-total")
      ?.textContent;
  const stop = () => {
    favorites.stop();
    db.close();
  };
  return { ...ui, db, status, show, badge, stop };
};

it("waits for the enrolled star's IndexedDB value on first mount and on a later eligible generation", async () => {
  const ui = await mount();
  try {
    list.mockResolvedValue(librarySnapshot([story]));
    const refresh = await ui.show();
    const favorites = ui.button("Favorites") as Element;
    expect(ui.badge(readingList)).toBe("1");
    expect(ui.badge("Favorites")).toBe("");
    expect(favorites.setAttribute).not.toHaveBeenCalledWith(description, zero);
    await vi.waitFor(() => {
      expect(ui.badge("Favorites")).toBe("1");
    });
    expect(favorites.setAttribute).toHaveBeenCalledWith(description, one);
    list.mockResolvedValue(
      librarySnapshot([{ ...story, generation: story.generation + 1 }]),
    );
    await refresh();
    expect(ui.badge("Favorites")).toBe("");
    expect(favorites.removeAttribute).toHaveBeenCalledWith(description);
    await vi.waitFor(() => {
      expect(ui.badge("Favorites")).toBe("0");
    });
  } finally {
    ui.stop();
  }
});

it("keeps a failed enrollment read unknown until a successful recheck and counts all-Trash as zero", async () => {
  const ui = await mount();
  try {
    const read = vi.spyOn(ui.db, "transaction").mockImplementation(() => {
      throw Error("Store unavailable");
    });
    list.mockResolvedValue(librarySnapshot([story]));
    const refresh = await ui.show();
    await vi.waitFor(() => {
      expect(ui.status.value).toMatch(/unavailable/iu);
    });
    expect(ui.badge("Favorites")).toBe("");
    expect(ui.badge(readingList)).toBe("1");
    await ui.button("Unread").onclick();
    expect(ui.button("Favorites").setAttribute).not.toHaveBeenCalledWith(
      description,
      zero,
    );
    list.mockResolvedValueOnce(
      librarySnapshot([{ ...story, lifecycle: "Trashed" }]),
    );
    await refresh();
    expect(ui.badge("Trash")).toBe("1");
    expect(ui.badge("Favorites")).toBe("0");
    read.mockRestore();
    await refresh();
    await vi.waitFor(() => {
      expect(ui.badge("Favorites")).toBe("1");
    });
  } finally {
    ui.stop();
  }
});

it("counts the local mirror once the consent read confirms this device is unenrolled", async () => {
  const ui = await mount(false);
  try {
    folioPreferences(binding, story).toggle();
    list.mockResolvedValue(librarySnapshot([story]));
    await ui.show();
    expect(ui.badge("Favorites")).toBe("");
    await vi.waitFor(() => {
      expect(ui.badge("Favorites")).toBe("1");
    });
    expect(ui.button("Favorites").setAttribute).toHaveBeenCalledWith(
      description,
      one,
    );
  } finally {
    ui.stop();
  }
});

it("preserves the confirmed total and description during searches of the same rows", async () => {
  const ui = await mount();
  try {
    const snapshot = librarySnapshot([story]);
    list.mockResolvedValue(snapshot);
    await ui.show();
    await vi.waitFor(() => {
      expect(ui.badge("Favorites")).toBe("1");
    });
    const button = ui.button("Favorites") as Element;
    button.setAttribute.mockClear();
    const input = ui.root.at("input");
    input.value = "other";
    search.mockResolvedValueOnce({ ...snapshot, matches: [] });
    await ui.root.at("form").onsubmit({ preventDefault: vi.fn() });
    expect(ui.visibility()).toEqual([false]);
    expect(ui.badge("Favorites")).toBe("1");
    input.value = "";
    await input.oninput();
    expect(ui.visibility()).toEqual([true]);
    expect(ui.badge("Favorites")).toBe("1");
    expect(button.removeAttribute).not.toHaveBeenCalledWith(description);
    expect(button.setAttribute).not.toHaveBeenCalledWith(description, one);
  } finally {
    ui.stop();
  }
});

it("withdraws a previously confirmed total on a failed reread and across enrollment changes", async () => {
  const ui = await mount();
  try {
    list.mockResolvedValue(librarySnapshot([story]));
    const refresh = await ui.show();
    await vi.waitFor(() => {
      expect(ui.badge("Favorites")).toBe("1");
    });
    const read = vi.spyOn(ui.db, "transaction").mockImplementation(() => {
      throw Error("Unavailable");
    });
    await refresh();
    await vi.waitFor(() => {
      expect(ui.badge("Favorites")).toBe("");
    });
    expect(
      (ui.button("Favorites") as Element).removeAttribute,
    ).toHaveBeenCalledWith(description);
    read.mockRestore();
    await refresh();
    await vi.waitFor(() => {
      expect(ui.badge("Favorites")).toBe("1");
    });
    ui.events.dispatchEvent(
      Object.assign(new Event("storage"), {
        key: null,
        storageArea: localStorage,
      }),
    );
    expect(ui.badge("Favorites")).toBe("");
    await vi.waitFor(() => {
      expect(ui.badge("Favorites")).toBe("1");
    });
  } finally {
    ui.stop();
  }
});

it("requires fresh favorite confirmation for a new identity or a remounted row", async () => {
  const ui = await mount();
  try {
    list.mockResolvedValue(librarySnapshot([story]));
    const refresh = await ui.show();
    await vi.waitFor(() => {
      expect(ui.badge("Favorites")).toBe("1");
    });
    const next = { ...story, id: story.id.replace(/0$/u, "1") };
    list.mockResolvedValue(librarySnapshot([story, next]));
    await refresh();
    expect(ui.badge(readingList)).toBe("2");
    expect(ui.badge("Favorites")).toBe("");
    await vi.waitFor(() => {
      expect(ui.badge("Favorites")).toBe("1");
    });
    await ui.show();
    expect(ui.badge("Favorites")).toBe("");
    await vi.waitFor(() => {
      expect(ui.badge("Favorites")).toBe("1");
    });
  } finally {
    ui.stop();
  }
});
