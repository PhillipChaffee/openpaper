import { afterEach, vi } from "vitest";
import { binding } from "./resource-page-fixture";
import { submitArticleTag, type TagSubmission } from "./article-tag-action";
import { readTagNames } from "./tag-names";
import {
  db,
  displayed,
  read,
  reply,
  tag,
  tagService,
} from "./tag-outbox-fixture";

afterEach(() => vi.unstubAllGlobals());

const label = "Résumé 雪";
const current = () => true;
const make = { kind: "create", name: label } as const;
const name = { kind: "name", tag, name: label } as const;
const named = () => readTagNames(db, binding, [tag]);
const namePath = "/v2/tags/name";

/** Serve only this test library's session, mutation and name endpoints.
 * @returns Controlled downloads, observed wire requests and a mounted reader.
 */
function reader() {
  const service = tagService();
  const names = vi.fn<typeof fetch>((_, init) =>
    Promise.resolve(new Response(init?.body)),
  );
  const order: string[] = [];
  vi.stubGlobal("fetch", (path: string, init?: RequestInit) => {
    if (path === namePath) {
      order.push("name");
      return names(path, init);
    }
    return service.fetcher(path, init);
  });
  const settle =
    (result: unknown = "Accepted") =>
    async () => {
      const pending = await read();
      if (!pending) throw Error("Missing reservation");
      order.push(pending.command.command);
      return new Response(reply(pending, result));
    };
  service.post.mockImplementation(settle());
  const view = {
    ...service.selected,
    active: vi.fn(current),
    refresh: vi.fn(async () => {}),
    recheck: vi.fn(async () => {}),
    download: vi.fn(() => {
      order.push("download");
      return Promise.resolve(true);
    }),
  };
  const submit = (choice: TagSubmission["choice"]) =>
    submitArticleTag(
      db,
      view,
      choice.kind === "retry"
        ? { current, choice }
        : { current, displayed, choice },
    );
  return { ...service, view, names, order, submit, settle };
}

export { reader, label, current, make, name, named };
