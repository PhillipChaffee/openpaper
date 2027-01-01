import { expect, it, vi } from "vitest";
import {
  first,
  librarySnapshot,
  list,
  search,
  setup,
} from "./articles-fixture";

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

it("shows a recovery example and limits in the live status until a search succeeds", async () => {
  const { root, show } = setup();
  const saved = librarySnapshot([first]);
  list.mockResolvedValueOnce(saved);
  await show();
  const input = root.at("input");
  const form = root.at("form");
  const notice = root.at("p");
  input.value = 'title:"';
  search.mockResolvedValueOnce(undefined);
  await form.onsubmit({ preventDefault: vi.fn() });
  expect(notice.setAttribute).toHaveBeenCalledWith("role", "status");
  expect(notice).toMatchObject({ className: "article-search-invalid" });
  expect(notice.textContent).toContain('title:"summer reading"');
  expect(notice.textContent).toContain("32 terms and 1,024 UTF-8 bytes");
  input.value = "harbor";
  search.mockResolvedValueOnce({ ...saved, matches: [first.id] });
  await form.onsubmit({ preventDefault: vi.fn() });
  expect(notice).toMatchObject({
    className: "",
    textContent: "1 matching article.",
  });
});
