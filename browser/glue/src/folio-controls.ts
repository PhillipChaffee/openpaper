import { label } from "./reading-controls";
import { completedPercent, type FolioPreferences } from "./folio-preferences";

const shelves = {
  inbox: "Reading list",
  folders: "Folders",
  favorites: "Favorites",
  archive: "Archive",
  trash: "Trash",
};
const filters = { all: "All saves", unread: "Unread", progress: "In progress" };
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
    buttons: buttons.map((item) => item.button),
    paint(selected: K) {
      for (const { button, key } of buttons)
        button.setAttribute(pressed, String(key === selected));
    },
  };
}

/** Create the responsive navigation and accessible filter group.
 * @returns Persistent shelf controls for one selected library.
 */
function shelfElements() {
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
  trash.className = "folio-trash-shortcut";
  return { nav, group, trash };
}

/** Build the shelves and progress filters for one confirmed installed reader.
 * @returns Controls, their current predicates and a callback for repainting the list.
 */
export function folioControls() {
  const elements = shelfElements();
  const { nav, group, trash } = elements;
  let shelf: keyof typeof shelves = "inbox";
  let mode = "inbox";
  let filter: keyof typeof filters = "all";
  let change = () => {};
  const selectShelf = (next: keyof typeof shelves) => {
    shelf = next;
    mode = next === "folders" || next === "favorites" ? "all" : next;
    filter = "all";
    repaint();
    change();
  };
  const navigation = choices(shelves, "data-shelf", selectShelf);
  const tabs = choices(filters, "data-filter", (next) => {
    filter = next;
    repaint();
    change();
  });
  const repaint = () => {
    navigation.paint(shelf);
    tabs.paint(filter);
    trash.hidden = shelf !== "archive" && shelf !== "trash";
    trash.setAttribute(pressed, String(shelf === "trash"));
  };
  trash.onclick = () => {
    selectShelf("trash");
  };
  nav.append(...navigation.buttons);
  group.append(...tabs.buttons);
  repaint();
  return {
    ...elements,
    get mode() {
      return mode;
    },
    get scope() {
      if (filter !== "all") return filters[filter];
      return shelf === "favorites" ? shelves.favorites : undefined;
    },
    setLifecycle(value: string) {
      mode = value;
      shelf = value === "archive" || value === "trash" ? value : "inbox";
      repaint();
    },
    bind(update: () => void) {
      change = update;
    },
    includes(state?: FolioPreferences) {
      if (shelf === "favorites" && !state?.favorite) return false;
      if (filter === "unread") return state?.progress === undefined;
      if (filter === "progress")
        return (
          state?.progress !== undefined && state.progress < completedPercent
        );
      return true;
    },
  };
}
