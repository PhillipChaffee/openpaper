import { orderProjection } from "./order-intent";
import { option } from "./folder-filter";
import type { ArticleOrganization, ArticleSnapshot } from "./resources";

const all = "all";
const untagged = "untagged";

/** Keep a native tag filter beside the sort control whenever the library has tags.
 * @param tools - Container holding the installed reader's sort control.
 * @param sort - Focus target when the last tag disappears.
 * @returns Retained selector and its literal option and result labels.
 */
function tagPicker(tools: HTMLElement, sort: HTMLSelectElement) {
  const caption = document.createElement("label");
  caption.className = "article-order folio-tag";
  caption.textContent = "Filter by tag";
  const select = document.createElement("select");
  select.id = "article-tag-filter";
  select.append(option(all, "All tags"), option(untagged, "Untagged"));
  select.value = all;
  caption.append(select);
  let titles = new Map<string, string>();
  const update = (
    ids: readonly string[],
    names: ReadonlyMap<string, string>,
  ) => {
    const next = new Map(
      ids.map((id, index) => {
        const ordinal = "Tag " + String(index + 1);
        const name = names.get(id);
        return [id, name ? name + " · " + ordinal : ordinal];
      }),
    );
    if (
      next.size === titles.size &&
      ids.every((id) => next.get(id) === titles.get(id))
    )
      return false;
    titles = next;
    const selected = select.value;
    select.replaceChildren(
      option(all, "All tags"),
      option(untagged, "Untagged"),
      ...Array.from(titles, ([id, title]) => option(id, title)),
    );
    select.value =
      ids.length && (selected === untagged || titles.has(selected))
        ? selected
        : all;
    if (!ids.length && caption.contains(document.activeElement)) sort.focus();
    caption.hidden = !ids.length;
    if (ids.length && !tools.contains(caption)) tools.append(caption);
    return true;
  };
  return {
    select,
    title: (id: string) => titles.get(id),
    entries: (
      attached: ReadonlyMap<string, readonly string[]> | undefined,
      names: ReadonlyMap<string, string>,
    ) =>
      Array.from(titles, ([id, title]) => ({
        id,
        title,
        named: names.has(id),
        observed: attached?.get(id) ?? [],
      })),
    update,
    scope: () =>
      select.value === untagged ? "Untagged" : titles.get(select.value),
  };
}

/** Track an immutable display key without serializing it on every gesture.
 * @returns The current key and a revision that advances only on change.
 */
function selectionRevision() {
  let signature: string | undefined;
  let version = 0;
  return {
    key: () => signature,
    version: () => version,
    update(next: string) {
      if (signature === next) return false;
      signature = next;
      version++;
      return true;
    },
  };
}

/** Index confirmed memberships and order from the same checkpoint as the visible rows.
 * @param sort - Retained native sort control with its literal caption.
 * @param sort.caption - Label sharing a toolbar group with the optional tag filter.
 * @param sort.select - Focusable sort menu.
 * @returns Installed organization predicates, selectors and a selection revision.
 */
export function folioOrganization(sort: {
  caption: HTMLElement;
  select: HTMLSelectElement;
}) {
  const tools = document.createElement("div");
  tools.className = "folio-order-tools";
  tools.append(sort.caption);
  const picker = tagPicker(tools, sort.select);
  const members = new Map<string, Map<string, readonly string[]>>();
  let snapshot: ArticleOrganization | undefined;
  const organization = selectionRevision();
  const manual = selectionRevision();
  let names: ReadonlyMap<string, string> = new Map();
  let order: readonly string[] = [];
  const update = (articles: ArticleSnapshot) => {
    manual.update(orderProjection(articles));
    order =
      articles.organization?.order ?? articles.summaries.map(({ id }) => id);
    if (!organization.update(JSON.stringify(articles.organization ?? order)))
      return false;
    snapshot = articles.organization;
    members.clear();
    for (const { item, tag, observed } of snapshot?.memberships ?? []) {
      const tags = members.get(item) ?? new Map<string, readonly string[]>();
      tags.set(tag, observed);
      members.set(item, tags);
    }
    picker.update(snapshot?.tags ?? [], names);
    return true;
  };
  return {
    tools,
    select: picker.select,
    scope: picker.scope,
    title: picker.title,
    named: (id: string) => names.has(id),
    entries: (item: string) => picker.entries(members.get(item), names),
    get ids() {
      return snapshot?.tags ?? [];
    },
    update,
    projection: manual.key,
    revision: (manualOrder: boolean) =>
      manualOrder ? manual.version() : organization.version(),
    get order() {
      return order;
    },
    includes(id: string) {
      const choice = picker.select.value;
      if (choice === all) return true;
      if (choice === untagged) return !members.has(id);
      return members.get(id)?.has(choice) ?? false;
    },
    setNames(verified: ReadonlyMap<string, string>) {
      names = verified;
      return picker.update(snapshot?.tags ?? [], names);
    },
  };
}
