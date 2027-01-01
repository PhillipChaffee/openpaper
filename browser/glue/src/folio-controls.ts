import { shelfTotals } from "./folio-shelf-totals";
import type { notesShelf } from "./notes-shelf";
import { label } from "./reading-controls";
import { completedPercent, type FolioPreferences } from "./folio-preferences";

const shelves = {
  inbox: "Reading list",
  favorites: "Favorites",
  archive: "Archive",
  notes: "Notes",
  trash: "Trash",
  folders: "Folders",
};
const filters = { all: "All saves", unread: "Unread", progress: "In progress" };
const libraryShelves = new Set(["inbox", "all"]);
const lifecycleShelves = new Map<string, keyof typeof shelves>([
  ["inbox", "inbox"],
  ["archive", "archive"],
  ["trash", "trash"],
]);
const pressed = "aria-pressed";

/** Render mutually exclusive controls with native keyboard interaction.
 * @param choices - Identifiers paired with their visible labels.
 * @param attribute - Stable control identifier used by the responsive stylesheet.
 * @param choose - Apply a newly selected value to this library view.
 * @returns Buttons and their selected-state painter.
 */
function choices<K extends string>(
  choices: Record<K, string>,
  attribute: string,
  choose: (key: K) => void,
) {
  const buttons = (Object.keys(choices) as K[]).map((key) => {
    const button = label("button", choices[key]);
    button.type = "button";
    button.setAttribute(attribute, key);
    button.onclick = () => {
      choose(key);
    };
    if (key === "inbox") {
      const long = label("span", choices[key]);
      long.className = "folio-long";
      const short = label("span", "Library");
      short.className = "folio-short";
      button.replaceChildren(long, short);
    }
    return { key, button };
  });
  return {
    buttons: Object.fromEntries(
      buttons.map(({ key, button }) => [key, button]),
    ) as Record<K, HTMLButtonElement>,
    paint(selected: K | undefined) {
      for (const { button, key } of buttons)
        button.setAttribute(pressed, String(key === selected));
    },
  };
}

/** Create the responsive navigation and accessible filter group.
 * @param selectShelf - Change the current collection from navigation or the compact Trash shortcut.
 * @param selectFilter - Change the reading status restriction.
 * @returns Persistent shelf controls for one selected library.
 */
function shelfElements(
  selectShelf: (shelf: keyof typeof shelves) => void,
  selectFilter: (filter: keyof typeof filters) => void,
) {
  const nav = document.createElement("nav");
  nav.className = "folio-nav";
  nav.setAttribute("aria-label", "Library");
  const group = document.createElement("div");
  group.tabIndex = -1;
  group.className = "folio-filters";
  group.setAttribute("role", "group");
  group.setAttribute("aria-label", "Reading status on this device");
  const trash = label("button", "Trash");
  trash.type = "button";
  trash.onclick = () => {
    selectShelf("trash");
  };
  trash.className = "folio-trash-shortcut";
  const navigation = choices(shelves, "data-shelf", selectShelf);
  const tabs = choices(filters, "data-filter", selectFilter);
  group.append(...Object.values(tabs.buttons));
  const toolbar = document.createElement("div");
  toolbar.className = "folio-toolbar";
  toolbar.append(group);
  const paint = (
    shelf: keyof typeof shelves | undefined,
    filter: keyof typeof filters,
  ) => {
    navigation.paint(shelf);
    tabs.paint(filter);
    trash.hidden = shelf !== "archive" && shelf !== "trash";
    trash.setAttribute(pressed, String(shelf === "trash"));
  };
  return {
    elements: { nav, group, toolbar, trash },
    buttons: navigation.buttons,
    paint,
  };
}

/** Describe the local predicates applied alongside the native selectors.
 * @param shelf - Current shelf, if the native lifecycle matches one.
 * @param filter - Independently selected reading status.
 * @returns Names of the local restrictions for the result announcement.
 */
function resultScope(
  shelf: keyof typeof shelves | undefined,
  filter: keyof typeof filters,
) {
  return [
    shelf === "favorites" && shelves.favorites,
    filter !== "all" && filters[filter],
  ]
    .filter(Boolean)
    .join(", ");
}

type Picker = {
  tags?: { select: HTMLSelectElement } | undefined;
  folder: HTMLSelectElement;
  folders: () => readonly { id: string }[];
};

/** Leave the settings fragment and reveal the selected shelf.
 * @param picker - Folder selector when navigating to Folders.
 */
function revealShelf(picker?: Picker) {
  if (location.hash === "#library-settings")
    history.replaceState(
      history.state,
      "",
      location.pathname + location.search,
    );
  window.scrollTo(0, 0);
  const first = picker?.folders()[0];
  if (!picker || !first) return;
  const { folder } = picker;
  if (folder.value === "all" || folder.value === "root") {
    folder.value = first.id;
    folder.dispatchEvent(new Event("change"));
  }
  folder.focus();
}

/** Match the device-local reading filter.
 * @param filter - Selected reading status.
 * @param state - Latest progress for this story.
 * @returns Whether the story matches the reading status.
 */
function matchesProgress(
  filter: keyof typeof filters,
  state?: FolioPreferences,
) {
  if (filter === "unread") return state?.progress === undefined;
  if (filter === "progress")
    return state?.progress !== undefined && state.progress < completedPercent;
  return true;
}

type Filter = { caption: HTMLElement; select: HTMLSelectElement };
type ListFilters = {
  menus: HTMLElement;
  status: HTMLElement;
  rows: HTMLElement;
  lifecycle: Filter;
  folder: Filter;
};

/** Keep selectors in reading order without detaching the stories or folder editor.
 * @param controls - Native selectors and stable anchors above and below the stories.
 * @param group - Reading status buttons preceding desktop tools.
 * @returns Reconcile filter positions when the shelf, width or folder changes.
 */
function filterLayout(controls: ListFilters, group: HTMLElement) {
  const { lifecycle, folder, rows, status, menus } = controls;
  let toolsBelow = false;
  let lifecycleBelow = false;
  let folderBelow = false;
  const moveTools = (compact: boolean, start?: HTMLButtonElement) => {
    const focused = document.activeElement;
    const selection = start ? [start] : [];
    if (compact) rows.after(menus, ...selection);
    else group.after(...selection, menus);
    toolsBelow = compact;
    if (focused && (focused === start || menus.contains(focused)))
      (focused as HTMLElement).focus({ preventScroll: true });
  };
  return (
    compact: boolean,
    readingList: boolean,
    start?: HTMLButtonElement,
  ) => {
    const inbox = compact && readingList;
    const neutral = inbox && folder.select.value === "all";
    const focused = document.activeElement;
    if (compact !== toolsBelow) moveTools(compact, start);
    if (inbox !== lifecycleBelow) {
      (inbox ? (start ?? menus) : status).after(lifecycle.caption);
      lifecycleBelow = inbox;
      if (focused === lifecycle.select)
        lifecycle.select.focus({ preventScroll: true });
    }
    if (neutral !== folderBelow) {
      (inbox && !neutral ? status : lifecycle.caption).after(folder.caption);
      folderBelow = neutral;
      if (focused === folder.select)
        folder.select.focus({ preventScroll: true });
    }
  };
}

/** Keep shelf source order aligned with the painted layout until account removal.
 * @param panel - Retained account-scoped reader root.
 * @param layout - Shelf navigation and original home of the settings link.
 * @param layout.nav - Navigation retained while reading an article.
 * @param layout.group - Reading status buttons in the toolbar.
 * @param layout.inbox - Whether the Inbox shelf is selected.
 * @param layout.actions - Library toolbar outside the selected reader.
 * @param buttons - The existing shelf buttons, with no replacement controls.
 * @returns Register selection and list filters for the current breakpoint.
 */
function responsiveShelves(
  panel: HTMLElement,
  layout: {
    group: HTMLElement;
    nav: HTMLElement;
    actions: Element | null;
    inbox: () => boolean;
  },
  buttons: Record<keyof typeof shelves, HTMLButtonElement>,
) {
  const { folders, favorites, archive, trash } = buttons;
  const { nav, actions } = layout;
  const settings =
    actions?.querySelector('a[href="#library-settings"]') ?? null;
  nav.append(...Object.values(buttons));
  if (settings) nav.append(settings);
  const media = window.matchMedia("screen and (max-width: 760px)");
  let selection: HTMLButtonElement | undefined;
  let arrangeFilters = () => {};
  const arrange = () => {
    const focused = document.activeElement;
    if (media.matches && focused === trash)
      archive.focus({ preventScroll: true });
    trash.hidden = media.matches;
    nav.insertBefore(folders, media.matches ? favorites : settings);
    if (focused === folders) folders.focus({ preventScroll: true });
    arrangeFilters();
  };
  arrange();
  const change = () => {
    if (panel.isConnected) arrange();
  };
  media.addEventListener("change", change);
  const observer = new MutationObserver(() => {
    if (panel.isConnected) return;
    observer.disconnect();
    media.removeEventListener("change", change);
    if (settings) actions?.append(settings);
  });
  observer.observe(document.body, { childList: true, subtree: true });
  const placeSelection = (start: HTMLButtonElement, menus: HTMLElement) => {
    selection = start;
    menus.before(start);
  };
  const placeList = (controls: ListFilters) => {
    const place = filterLayout(controls, layout.group);
    arrangeFilters = () => {
      place(media.matches, layout.inbox(), selection);
    };
    return arrangeFilters;
  };
  return { placeSelection, placeList };
}

/** Build the shelves and progress filters for one confirmed installed reader.
 * @param panel - Selected reader whose removal retires the responsive navigation.
 * @param actions - Original toolbar containing the installed Settings link.
 * @returns Controls, their current predicates and a callback for repainting the list.
 */
export function folioControls(panel: HTMLElement, actions: Element | null) {
  let shelf: keyof typeof shelves | undefined = "inbox";
  let mode = "inbox";
  let filter: keyof typeof filters = "all";
  let change = () => {};
  let picker: Picker;
  let notes: ReturnType<typeof notesShelf> | undefined;
  const selectShelf = (next: keyof typeof shelves) => {
    if (next !== shelf && picker.tags) picker.tags.select.value = "all";
    shelf = next;
    if (next !== "notes") {
      mode = next === "folders" || next === "favorites" ? "all" : next;
      filter = "all";
    }
    repaint();
    change();
    revealShelf(next === "folders" ? picker : undefined);
  };
  const { elements, buttons, paint } = shelfElements(selectShelf, (next) => {
    filter = next;
    repaint();
    change();
  });
  const repaint = () => {
    paint(shelf, filter);
    if (shelf === "notes") void notes?.show();
    else notes?.hide();
  };
  const layout = { ...elements, actions, inbox: () => shelf === "inbox" };
  const placement = responsiveShelves(panel, layout, buttons);
  repaint();
  return {
    ...elements,
    paintTotals: shelfTotals(buttons, elements.trash),
    ...placement,
    get mode() {
      return mode;
    },
    get scope() {
      return resultScope(shelf, filter);
    },
    unfiltered: () => filter === "all" && libraryShelves.has(shelf ?? mode),
    setLifecycle(value: string) {
      if (picker.tags) picker.tags.select.value = "all";
      mode = value;
      shelf = lifecycleShelves.get(value);
      repaint();
    },
    browsingFolders: () => shelf === "folders",
    bind(update: () => void, library: Picker, privateShelf: typeof notes) {
      notes = privateShelf;
      picker = library;
      change = update;
    },
    includes(state?: FolioPreferences) {
      if (shelf === "favorites" && !state?.favorite) return false;
      return matchesProgress(filter, state);
    },
  };
}
