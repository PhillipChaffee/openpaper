import { beforeEach, expect, it, vi } from "vitest";
import { editable, stories } from "./folio-selection-fixture";
import { list, read, savedBody } from "./articles-fixture";
import { type Element } from "./folio-fixture";
import { submitArticleTag } from "./article-tag-action";
import { readTagNames } from "./tag-names";

vi.mock("./article-tag-action", () => ({
  submitArticleTag: vi.fn(),
  validTagName: () => true,
}));
vi.mock("./tag-names", () => ({
  readTagNames: vi.fn(),
  refreshTagNames: vi.fn(async () => {}),
}));

const submit = vi.mocked(submitArticleTag);
const names = vi.mocked(readTagNames);
const tag = "tag:a";
const label = "Literature";
const save = "Save tag name";
const saved = "Tag named.";
const created =
  "Tag created and named. Download again to see the latest library. Add the existing tag to the article.";

beforeEach(() => {
  vi.resetAllMocks();
  vi.stubGlobal("navigator", { onLine: true });
  names.mockResolvedValue(new Map());
  read.mockResolvedValue({ text: savedBody, articleGeneration: 1 });
  submit.mockResolvedValue({ confirmed: true, message: saved });
});

const mount = async () => {
  const f = await editable();
  await f.button("Cancel").onclick();
  list.mockResolvedValue({
    summaries: stories,
    folders: [],
    organization: {
      order: stories.map((s) => s.id),
      tags: [tag],
      memberships: [],
    },
  });
  await f.refresh();
  await f.story().onclick({});
  const panel = f.root
    .find("details")
    .find((c) => (c as Element).className === "article-tags");
  if (!panel) throw Error("Missing tag panel");
  Object.assign(panel, { open: true });
  const input = panel.at("input");
  const status = () => panel.find("p").at(-1)?.textContent;
  return { ...f, panel, input, status };
};

it("reports accepted creation through a failed snapshot read without resuming the interrupted add", async () => {
  const { panel, input, button, refresh, status } = await mount();
  const picker = panel.at("select");
  picker.value = "";
  picker.onchange();
  input.value = label;
  const checks: boolean[] = [];
  submit.mockImplementationOnce(async (_db, _view, request) => {
    list.mockRejectedValueOnce(Error("secret"));
    await refresh();
    checks.push(request.current());
    return { confirmed: true, message: created };
  });
  await button("Create and add").onclick();
  expect(checks).toEqual([false]);
  expect(status()).toContain(created);
  expect(input.value).toBe("");
  await refresh();
  expect(status()).toBe(created);
  expect(submit.mock.calls[0]?.[2].current()).toBe(false);
  expect(submit).toHaveBeenCalledOnce();
});

it("keeps download guidance and the draft after consecutive first-name failures", async () => {
  const { input, button, status } = await mount();
  const message = "Name unconfirmed. Download again to check its current name.";
  submit.mockResolvedValue({ confirmed: false, message });
  input.value = label;
  await button(save).onclick();
  expect(status()).toBe(message);
  await button(save).onclick();
  expect(submit).toHaveBeenCalledTimes(2);
  expect(status()).toBe(message);
  expect(input.value).toBe(label);
});

it("keeps filing unavailable while the name cache is checked", async () => {
  const { input, button, control, status } = await mount();
  input.value = label;
  let release!: () => void;
  const held = new Promise<Map<string, string>>((resolve) => {
    release = () => {
      resolve(new Map([[tag, label]]));
    };
  });
  names.mockClear();
  names.mockReturnValueOnce(held);
  const saving = button(save).onclick();
  await vi.waitFor(() => {
    expect(names).toHaveBeenCalledOnce();
  });
  const filingDisabled = control("Move to Trash").disabled;
  release();
  await saving;
  expect(filingDisabled).toBe(true);
  expect(control("Move to Trash").disabled).toBe(false);
  expect(status()).toBe(saved);
});

it.each(["read failed", "entry absent"])(
  "reports a confirmed first label that still needs a cache refresh when %s",
  async (reason) => {
    const { input, button, status } = await mount();
    input.value = label;
    if (reason === "read failed") names.mockRejectedValueOnce(Error("secret"));
    await button(save).onclick();
    expect(status()).toContain(saved);
    expect(status()).toContain("Download again");
    expect(status()).not.toContain("secret");
    expect(input.value).toBe("");
  },
);

it("keeps a confirmed partial creation out of a later opening of the same story", async () => {
  const { panel, input, button, story, root } = await mount();
  const picker = panel.at("select");
  picker.value = "";
  picker.onchange();
  input.value = label;
  let finish!: () => void;
  submit.mockReturnValueOnce(
    new Promise((resolve) => {
      finish = () => {
        resolve({ confirmed: true, message: created });
      };
    }),
  );
  const saving = button("Create and add").onclick();
  await button("← Back to articles").onclick();
  await story().onclick({});
  expect(submit.mock.calls[0]?.[2].current()).toBe(false);
  finish();
  await saving;
  expect(panel.isConnected).toBe(false);
  expect(root.find("p").some((p) => p.textContent.includes(created))).toBe(
    false,
  );
});
