import { expect, it, vi } from "vitest";
import {
  binding,
  close,
  type Control,
  db,
  first,
  list,
  librarySnapshot,
  position,
  read,
  savedBody,
  search,
  second,
  setup,
  title,
  untitled,
} from "./articles-fixture";

it("opens duplicate titles by ID, keeps text literal and returns focus to the clicked row", async () => {
  const { root, show } = setup();
  list.mockResolvedValueOnce(librarySnapshot([first, second, untitled]));
  await show();
  const button = root.at("li", 1).at("button");
  expect(root.find("li")).toHaveLength(3);
  expect(root.at("strong", 2).textContent).toBe("Untitled article");
  expect(button.at("strong").setAttribute).toHaveBeenCalledWith("dir", "auto");
  expect(root.at("li").at("small").setAttribute).toHaveBeenCalledWith(
    "dir",
    "ltr",
  );
  const literal = "<img src=x>\n" + title;
  read.mockResolvedValueOnce({ text: literal });
  await button.onclick();
  expect(read).toHaveBeenCalledWith(db, binding, second.id);
  expect(root.at("h2").focus).toHaveBeenCalled();
  expect(root.at("h2").setAttribute).toHaveBeenCalledWith("dir", "auto");
  const body = root.at("div", 2);
  expect(body.textContent).toBe(literal);
  expect(body.hidden).toBe(false);
  expect(body.tabIndex).toBe(0);
  expect(body.setAttribute).toHaveBeenCalledWith("role", "region");
  expect(body.setAttribute).toHaveBeenCalledWith("aria-label", "Article text");
  expect(body.setAttribute).not.toHaveBeenCalledWith(
    "aria-live",
    expect.anything(),
  );
  const size = root.at("button", 1);
  expect(size.textContent).toBe("Large type");
  expect(size.hidden).toBe(false);
  const indicator = root.at("p");
  const estimate = root.at("p", 1);
  expect(indicator.hidden).toBe(false);
  expect(indicator.setAttribute).not.toHaveBeenCalled();
  expect(estimate.hidden).toBe(false);
  expect(estimate.setAttribute).not.toHaveBeenCalled();
  expect(position.mock.calls).toMatchObject([
    [
      body,
      "position-key",
      {
        button: size,
        indicator,
        estimate,
        words: new Uint32Array(),
        style: { panel: root.at("details", 1) },
      },
    ],
  ]);
  expect(root.at("div", 1).textContent).toBe("");
  await root.at("button").onclick();
  expect(close).toHaveBeenCalledOnce();
  expect(button.focus).toHaveBeenCalled();
  read.mockResolvedValueOnce({ text: "" });
  await root.at("li").at("button").onclick();
  expect(root.at("div", 2).textContent).toBe("");
  expect(root.at("small").textContent).toBe(first.url);
  expect(root.at("small").setAttribute).toHaveBeenCalledWith("dir", "ltr");
});

it("offers printing only for a ready selected article", async () => {
  const { root, show } = setup();
  list.mockResolvedValueOnce(librarySnapshot([first]));
  await show();
  read.mockResolvedValueOnce({ text: savedBody });
  const opening = root.at("li").at("button").onclick();
  const menu = root.at("details");
  expect(menu.hidden).toBe(true);
  const control = menu.at("button", 1);
  expect(control.hidden).toBe(true);
  await control.onclick();
  await opening;
  expect(menu.hidden).toBe(false);
  expect(menu.at("summary").textContent).toBe("Export and print");
  expect(control.hidden).toBe(false);
  expect(control.textContent).toBe("Print article");
  await root.at("button").onclick();
  await control.onclick();
});

it("shows no unconfirmed rows and handles missing or unreadable local checkpoints", async () => {
  const { root, show } = setup();
  list.mockResolvedValueOnce(librarySnapshot([]));
  await show();
  expect(root.find("li")).toHaveLength(0);
  list.mockRejectedValueOnce(Error());
  await show();
  expect(root.at("p", 1).textContent).toContain("unavailable");
  list.mockResolvedValueOnce(librarySnapshot([untitled]));
  await show();
  read.mockResolvedValueOnce({ text: undefined });
  await root.at("li").at("button").onclick();
  expect(root.at("div", 1).textContent).toContain("unavailable");
});

it("announces a read failure after focusing the article heading", async () => {
  const { root, show } = setup();
  list.mockResolvedValueOnce(librarySnapshot([first]));
  await show();
  read.mockRejectedValueOnce(Error());
  const opening = root.at("li").at("button").onclick();
  const notice = root.at("div", 1);
  expect(root.at("h2").focus).toHaveBeenCalledOnce();
  expect(notice.setAttribute).toHaveBeenCalledWith("role", "status");
  expect(notice.textContent).toBe("Opening article…");
  await opening;
  expect(notice.textContent).toContain("unavailable");
  expect(root.at("div", 2).hidden).toBe(true);
  expect(root.at("button", 1).hidden).toBe(true);
});

it("ignores late list and body reads after switching or leaving the selection", async () => {
  const { root, show } = setup();
  list.mockResolvedValueOnce(librarySnapshot([first]));
  const stale = show();
  root.replaceChildren();
  await stale;
  expect(root.children).toEqual([]);
  list.mockResolvedValueOnce(librarySnapshot([second]));
  await show();
  read.mockResolvedValueOnce({ text: "old account" });
  const late = root.at("li").at("button").onclick();
  const body = root.at("div", 2);
  root.replaceChildren();
  await late;
  expect(body.textContent).not.toContain("old account");
  expect(root.children).toEqual([]);
});

it("ignores late errors after leaving the library", async () => {
  const { root, show } = setup();
  list.mockRejectedValueOnce(Error());
  const early = show();
  const status = root.at("p", 1);
  root.replaceChildren();
  await early;
  expect(status.textContent).not.toContain("unavailable");
  list.mockResolvedValueOnce(librarySnapshot([first]));
  await show();
  read.mockRejectedValueOnce(Error());
  const late = root.at("li").at("button").onclick();
  const notice = root.at("div", 1);
  await root.at("button").onclick();
  await late;
  expect(notice.textContent).toBe("Opening article…");
});

it("adds newly verified rows without replacing an open article or its return focus", async () => {
  const { root, show } = setup();
  list.mockResolvedValueOnce(librarySnapshot([first]));
  const refresh = await show();
  const original = root.at("li").at("button");
  read.mockResolvedValueOnce({ text: savedBody });
  await original.onclick();
  const heading = root.at("h2");
  list.mockResolvedValueOnce(librarySnapshot([first, second]));
  await refresh();
  expect(root.at("h2")).toBe(heading);
  expect(root.at("div", 2).textContent).toBe(savedBody);
  await root.at("button").onclick();
  expect(root.at("li").at("button")).toBe(original);
  expect(original.focus).toHaveBeenCalledOnce();
  expect(root.find("li")).toHaveLength(2);
});

const submitQuery = (root: Control, value: string) => {
  root.at("input").value = value;
  return root.at("form").onsubmit({ preventDefault() {} });
};

const snapshot = (
  matches: string[],
  summaries: Parameters<typeof librarySnapshot>[0] = [first, second],
) => ({
  matches,
  ...librarySnapshot(summaries),
});

const delaySearch = () => {
  let resolve!: (result: ReturnType<typeof snapshot>) => void;
  search.mockReturnValueOnce(
    new Promise<ReturnType<typeof snapshot>>((done) => {
      resolve = done;
    }),
  );
  return resolve;
};

it("hides obsolete rows synchronously and uses visible Back focus after refresh", async () => {
  const { root, show } = setup();
  list.mockResolvedValueOnce(librarySnapshot([first, second]));
  const refresh = await show();
  const input = root.at("input");
  const row = root.at("li");
  const button = row.at("button");
  search.mockResolvedValueOnce(snapshot([first.id]));
  await submitQuery(root, "first");
  const resolve = delaySearch();
  const next = submitQuery(root, "second");
  expect(row.hidden).toBe(true);
  await button.onclick();
  expect(read).not.toHaveBeenCalled();
  resolve(snapshot([first.id]));
  await next;
  search.mockRejectedValueOnce(Error());
  const background = refresh();
  expect(row.hidden).toBe(false);
  read.mockResolvedValueOnce({ text: savedBody });
  await button.onclick();
  await background;
  await root.at("button").onclick();
  expect(row.hidden).toBe(true);
  expect(input.focus).toHaveBeenCalledOnce();
  expect(button.focus).not.toHaveBeenCalled();
});

it("renders newly downloaded IDs from the queried snapshot without refreshing the old list", async () => {
  const { root, show } = setup();
  list.mockResolvedValueOnce(librarySnapshot([first]));
  await show();
  search.mockResolvedValueOnce(snapshot([second.id]));
  await submitQuery(root, "new");
  expect(list).toHaveBeenCalledOnce();
  expect(root.find("li").map((row) => row.hidden)).toEqual([true, false]);
  expect(root.at("p").textContent).toBe("1 matching article.");
  const button = root.at("li", 1).at("button");
  read.mockResolvedValueOnce({ text: "Newly downloaded body" });
  await button.onclick();
  expect(read).toHaveBeenCalledWith(db, binding, second.id);
  await root.at("button").onclick();
  expect(button.focus).toHaveBeenCalledOnce();
});

it("offers collapsed article search tips in Library settings", async () => {
  const shell = await vi.importActual<{ default: string }>(
    "../offline-index.html?raw",
  );
  const settings = shell.default
    .split('id="library-settings"')[1]
    ?.split("</aside>")[0];
  const tips = settings?.match(
    /<details class="library-search-tips">\s*<summary>Search tips<\/summary>([\s\S]*?)<\/details>/,
  )?.[1];
  expect(tips).toContain('title:"summer reading"');
  expect(tips).toContain("body:harbor");
  expect(tips).toContain("domain:example.org");
});

it("filters IDs, clears invalid searches and fences obsolete results", async () => {
  const { root, show } = setup();
  list.mockResolvedValueOnce(librarySnapshot([first, second]));
  const refresh = await show();
  const submit = (value: string) => submitQuery(root, value);
  const hidden = () => root.find("li").map((row) => row.hidden);
  search.mockResolvedValueOnce(snapshot([second.id]));
  await submit("title");
  expect(hidden()).toEqual([true, false]);
  expect(root.at("p").textContent).toBe("1 matching article.");
  search.mockResolvedValueOnce(undefined);
  await submit('"');
  expect(hidden()).toEqual([true, true]);
  const notice = root.at("p");
  expect(notice.setAttribute).toHaveBeenCalledWith("role", "status");
  expect(notice.className).toBe("article-search-invalid");
  expect(notice.textContent).toContain("Invalid search");
  expect(notice.textContent).toContain('title:"summer reading"');
  expect(notice.textContent).toContain("32 terms and 1,024 UTF-8 bytes");
  search.mockResolvedValueOnce(snapshot([]));
  await submit("no match");
  expect(notice.className).toBe("");
  expect(notice.textContent).toContain("No matching");
  list.mockResolvedValueOnce(librarySnapshot([first, second]));
  await root.at("button", 1).onclick();
  expect(hidden()).toEqual([false, false]);
  const resolve = delaySearch();
  const obsolete = submit("old");
  search.mockResolvedValueOnce(snapshot([first.id]));
  await submit("new");
  resolve(snapshot([second.id]));
  await obsolete;
  expect(hidden()).toEqual([false, true]);
  search.mockResolvedValueOnce(
    snapshot([first.id, untitled.id], [first, second, untitled]),
  );
  await refresh();
  expect(hidden()).toEqual([false, true, false]);
  search.mockRejectedValueOnce(Error());
  await submit("failed");
  expect(root.at("p").textContent).toContain("unavailable");
  search.mockResolvedValueOnce(snapshot([first.id]));
  const stale = submit("stale");
  root.replaceChildren();
  await stale;
  expect(root.children).toEqual([]);
});

it("drops the submitted filter and rejects a pending refresh when search is erased", async () => {
  const { root, show } = setup();
  list.mockResolvedValueOnce(librarySnapshot([first, second]));
  const refresh = await show();
  const input = root.at("input");
  search.mockResolvedValueOnce(snapshot([first.id]));
  await submitQuery(root, "first");
  input.value = "fir";
  await input.oninput();
  expect(root.at("li", 1).hidden).toBe(true);
  const resolve = delaySearch();
  const pending = refresh();
  list.mockResolvedValueOnce(librarySnapshot([first, second, untitled]));
  input.value = "";
  await input.oninput();
  resolve(snapshot([first.id]));
  await pending;
  expect(root.find("li").filter((row) => !row.hidden)).toHaveLength(3);
});
