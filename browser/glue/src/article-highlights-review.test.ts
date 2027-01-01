import { afterEach, expect, it, vi } from "vitest";
import {
  add,
  store,
  first,
  digest,
  ref,
} from "./article-highlight-store-fixture";
import { setup } from "./article-highlights-fixture";

const refreshLabel = "Refresh highlights";
const saveLabel = "Save note";
const actionLabel = "Highlight selection";
const editLabel = "Edit note";
const noteLabel = "textarea";
const jumpLabel = "Jump to passage";
const draft = "Morning light";
const refreshSuccess = "Highlights refreshed. Review any unsaved draft.";
const savedLabel = "Highlight saved on this device.";
const offscreenClass = "article-highlight-context-offscreen";

/** Open one existing note from the real local image.
 * @param fixture - Mounted reader and its original account scope.
 * @returns Current editable draft control.
 */
async function edit(fixture: ReturnType<typeof setup>) {
  await vi.waitFor(() => {
    expect(fixture.host.get(editLabel)).toBeDefined();
  });
  fixture.host.get(editLabel).click();
  const input = fixture.host.get(noteLabel);
  input.value = draft;
  input.dispatchEvent(new Event("input"));
  return input;
}

afterEach(() => {
  vi.unstubAllGlobals();
});

it("restores the focused editor with its exact selection after a refresh", async () => {
  await store.change(add);
  const f = setup();
  const input = await edit(f);
  f.host.get(refreshLabel).click();
  input.focus();
  input.setSelectionRange(2, 5, "backward");
  await vi.waitFor(() => {
    expect(f.host.get(refreshSuccess)).toBeDefined();
  });
  const retained = f.host.get(noteLabel);
  expect(f.document.activeElement).toBe(retained);
  expect([
    retained.selectionStart,
    retained.selectionEnd,
    retained.selectionDirection,
  ]).toEqual([2, 5, "backward"]);
  f.stop();
});

it("preserves a surviving row button focused during a checked update", async () => {
  await store.change(add);
  const f = setup();
  await vi.waitFor(() => {
    expect(f.host.get(editLabel)).toBeDefined();
  });
  f.host.get(refreshLabel).click();
  f.host.get(jumpLabel).focus();
  await vi.waitFor(() => {
    expect(f.host.get(refreshSuccess)).toBeDefined();
  });
  expect(f.document.activeElement).toBe(f.host.get(jumpLabel));
  f.stop();
});

it("retains the focused draft and caret when a separate source selection is saved", async () => {
  await store.change(add);
  let finish!: () => void;
  const f = setup((actual) => ({
    ...actual,
    change: async (action) => {
      await new Promise<void>((resolve) => {
        finish = resolve;
      });
      return actual.change(action);
    },
  }));
  const input = await edit(f);
  f.range.startOffset = 13;
  f.range.endOffset = 19;
  f.document.dispatchEvent(new Event("selectionchange"));
  f.host.get(actionLabel).click();
  input.focus();
  input.setSelectionRange(4, 4, "none");
  input.scrollTop = 7;
  finish();
  await vi.waitFor(() => {
    expect(f.host.get(savedLabel)).toBeDefined();
  });
  const retained = f.host.get(noteLabel);
  expect(f.document.activeElement).toBe(retained);
  expect([
    retained.selectionStart,
    retained.selectionEnd,
    retained.scrollTop,
  ]).toEqual([4, 4, 7]);
  expect(retained.value).toBe(draft);
  f.stop();
});

it("does not steal focus from a deliberate jump while saving a note", async () => {
  await store.change(add);
  let finish!: () => void;
  const f = setup((actual) => ({
    ...actual,
    change: async (action) => {
      await new Promise<void>((resolve) => {
        finish = resolve;
      });
      return actual.change(action);
    },
  }));
  await edit(f);
  const save = f.host.get(saveLabel);
  save.focus();
  save.click();
  f.host.get(jumpLabel).click();
  expect(f.document.activeElement).toBe(f.body);
  finish();
  await vi.waitFor(() => {
    expect(f.host.get(draft)).toBeDefined();
  });
  expect(f.document.activeElement).toBe(f.body);
  f.stop();
});

it("returns focus to the surviving editor action when Save still owns it", async () => {
  await store.change(add);
  const f = setup();
  await edit(f);
  const save = f.host.get(saveLabel);
  save.focus();
  save.click();
  await vi.waitFor(() => {
    expect(f.host.get(draft)).toBeDefined();
  });
  expect(f.document.activeElement).toBe(f.host.get(editLabel));
  expect(f.host.get(editLabel).scrollIntoView).toHaveBeenCalledWith({
    block: "nearest",
  });
  f.stop();
});

it.each(["pointerdown", "focusin", "keydown"])(
  "a later %s relinquishes the save's focus claim",
  async (kind) => {
    await store.change(add);
    let finish!: () => void;
    const f = setup((actual) => ({
      ...actual,
      change: async (action) => {
        await new Promise<void>((resolve) => {
          finish = resolve;
        });
        return actual.change(action);
      },
    }));
    await edit(f);
    const save = f.host.get(saveLabel);
    save.focus();
    save.click();
    f.document.dispatchEvent(Object.assign(new Event(kind), { key: "Tab" }));
    finish();
    await vi.waitFor(() => {
      expect(f.host.get(draft)).toBeDefined();
    });
    expect(f.host.get(editLabel).focus).not.toHaveBeenCalled();
    expect(f.host.get(editLabel).scrollIntoView).not.toHaveBeenCalled();
    f.stop();
  },
);

it("keeps pending and outcome feedback when the reader scrolls or interacts during an add", async () => {
  let finish!: () => void;
  const f = setup((actual) => ({
    ...actual,
    change: async (action) => {
      await new Promise<void>((resolve) => {
        finish = resolve;
      });
      return actual.change(action);
    },
  }));
  await vi.waitFor(() => {
    expect(f.host.get("No highlights yet.")).toBeDefined();
  });
  f.host.get(actionLabel).click();
  const context = f.host.get("article-highlight-context");
  f.body.getBoundingClientRect = () => ({ top: 800, bottom: 900 });
  window.dispatchEvent(new Event("scroll"));
  expect(context.classList.toggle).toHaveBeenLastCalledWith(
    offscreenClass,
    true,
  );
  window.dispatchEvent(new Event("resize"));
  f.document.dispatchEvent(new Event("pointerdown"));
  expect(f.host.get("Saving highlight…")).toBeDefined();
  finish();
  await vi.waitFor(() => {
    expect(f.host.get(savedLabel)).toBeDefined();
  });
  expect(context.classList.toggle).toHaveBeenLastCalledWith(
    offscreenClass,
    true,
  );
  f.body.getBoundingClientRect = () => ({ top: 100, bottom: 500 });
  window.dispatchEvent(new Event("scroll"));
  expect(context.classList.toggle).toHaveBeenLastCalledWith(
    offscreenClass,
    false,
  );
  f.stop();
});

it("revalidates a cached duplicate which another opening has removed", async () => {
  await store.change(add);
  const f = setup();
  await vi.waitFor(() => {
    expect(f.host.get(editLabel)).toBeDefined();
  });
  await store.change({ op: "remove", id: first, revision: 1 });
  f.host.get(actionLabel).click();
  await vi.waitFor(() => {
    expect(f.host.get(savedLabel)).toBeDefined();
  });
  expect(await store.read()).toEqual([
    expect.objectContaining({ quote: "repeat", note: "" }),
  ]);
  f.stop();
});

it("advises shortening an oversized UTF-8 note and allows immediate correction", async () => {
  await store.change(add);
  const f = setup();
  const input = await edit(f);
  input.value = "😀".repeat(4097);
  input.dispatchEvent(new Event("input"));
  f.host.get(saveLabel).click();
  await vi.waitFor(() => {
    expect(
      f.host.get("Shorten the note to 16,384 UTF-8 bytes or fewer."),
    ).toBeDefined();
  });
  expect(input.value).toHaveLength(8194);
  input.value = draft;
  input.dispatchEvent(new Event("input"));
  f.host.get(saveLabel).click();
  await vi.waitFor(async () => {
    expect((await store.read())[0]?.note).toBe(draft);
  });
  f.stop();
});

it("advises shortening an oversized selection and accepts a shorter one immediately", async () => {
  const text = "😀".repeat(4097);
  const source = { text, ref: { ...ref, digest: await digest(text) } };
  const f = setup(undefined, source);
  await vi.waitFor(() => {
    expect(f.host.get("No highlights yet.")).toBeDefined();
  });
  f.range.startOffset = 0;
  f.range.endOffset = text.length;
  f.document.dispatchEvent(new Event("selectionchange"));
  f.host.get(actionLabel).click();
  await vi.waitFor(() => {
    expect(
      f.host.get("Select a shorter passage of 16,384 UTF-8 bytes or fewer."),
    ).toBeDefined();
  });
  f.range.endOffset = 4;
  f.document.dispatchEvent(new Event("selectionchange"));
  f.host.get(actionLabel).click();
  await vi.waitFor(() => {
    expect(f.host.get(savedLabel)).toBeDefined();
  });
  f.stop();
});

it.each([
  [editLabel, noteLabel, add.note],
  ["Add note", noteLabel, ""],
  ["Remove highlight", "Confirm removal", add.note],
] as const)(
  "reveals %s and its return target on a short phone screen",
  async (action, target, note) => {
    await store.change({ ...add, note });
    const f = setup();
    window.innerHeight = 320;
    await vi.waitFor(() => {
      expect(f.host.get(action)).toBeDefined();
    });
    f.host.get(action).click();
    const editor = f.host.get(target);
    expect(f.document.activeElement).toBe(editor);
    expect(editor.scrollIntoView).toHaveBeenCalledWith({ block: "nearest" });
    f.host.get("Cancel").click();
    const back = f.host.get(action);
    expect(f.document.activeElement).toBe(back);
    expect(back.scrollIntoView).toHaveBeenCalledWith({ block: "nearest" });
    expect(f.body.scrollIntoView).not.toHaveBeenCalled();
    f.stop();
  },
);
