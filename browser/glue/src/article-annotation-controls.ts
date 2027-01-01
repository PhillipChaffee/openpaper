import { label } from "./reading-controls";

/** Explicit action within the currently selected article and browser. */
export type AnnotationCommand =
  | { op: "enable" | "pause" | "sync" }
  | { op: "resolve"; key: string; choice: "local" | "remote" };

/** Two saved versions. Null is a removal; an empty string is a bare highlight.
 * The opaque key binds a choice to the exact reviewed versions.
 */
export type AnnotationConflict = {
  key: string;
  quote: string;
  local: string | null;
  remote: string | null;
};

/** Scoped consent and checked delivery state supplied by the article controller. */
export type AnnotationView = {
  mode: "starting" | "off" | "paused" | "on" | "failed";
  status: keyof typeof statusLabel;
  conflicts: readonly AnnotationConflict[];
};

const modeLabel: Record<AnnotationView["mode"], string> = {
  starting: "Checking",
  off: "Off",
  paused: "Paused",
  on: "On",
  failed: "Unavailable",
};
const statusLabel = {
  idle: "",
  working: "Checking note sync…",
  offline:
    "You’re offline. Saved changes stay on this browser until sync can continue.",
  pending: "Saved changes are waiting to sync.",
  uncertain:
    "No changes to send. Future syncs will check for a late copy of a removed highlight.",
  synced: "Notes are up to date.",
  unavailable: "Note sync is unavailable right now.",
  retry: "Note sync was interrupted. Try syncing again.",
  "rate-limited":
    "The server is limiting requests. Your changes are saved in this browser. Wait a minute, then select Sync now.",
  full: "The library’s note sync limit has been reached.",
  "sign-in":
    "Unsent changes stay in this saved copy under Settings → Saved account and library. Copy your notes or choose Export notes, then reload. Sign in again to start a separate copy. To sync there, download the article and choose Enable note sync.",
  stale:
    "These versions have changed. Sync again to review the latest changes.",
};
const consent =
  "Enabling shares existing and future saved highlights, notes and removals for this article with this library’s server. Drafts stay local. Each browser needs to opt in separately.";
const pauseNotice =
  "Pausing leaves existing copies in both places. Changes made while paused, including removals, sync on resume.";

/** Prevent delivery while the current state cannot contact the service or accept more.
 * @param status - Checked delivery state.
 * @returns Whether immediate delivery is unavailable.
 */
function blocked(status: AnnotationView["status"]) {
  return (
    status === "working" ||
    status === "offline" ||
    status === "unavailable" ||
    status === "full" ||
    status === "sign-in"
  );
}

type Action = {
  label: string;
  command: AnnotationCommand;
  disabled?: boolean;
};
/** Offer explicit consent or delivery controls for the current mode.
 * @param state - Current enrollment and delivery state.
 * @returns Actions in reading order.
 */
function mainActions(state: AnnotationView): Action[] {
  switch (state.mode) {
    case "off":
    case "paused":
      return [
        {
          label: state.mode === "off" ? "Enable note sync" : "Resume note sync",
          command: { op: "enable" },
          disabled: state.status === "working",
        },
      ];
    case "on":
      return [
        { label: "Pause note sync", command: { op: "pause" } },
        {
          label: "Sync now",
          command: { op: "sync" },
          disabled: blocked(state.status),
        },
      ];
    default:
      return [];
  }
}

/** Bind both possible decisions to the reviewed conflict.
 * @param state - Checked delivery availability.
 * @param conflict - Exact versions under review.
 * @returns Equally explicit local and server choices.
 */
function choices(
  state: AnnotationView,
  conflict: AnnotationConflict,
): Action[] {
  const disabled = blocked(state.status) || state.status === "stale";
  return [
    {
      label: "Keep this browser’s version",
      command: { op: "resolve", key: conflict.key, choice: "local" },
      disabled,
    },
    {
      label: "Keep the server’s version",
      command: { op: "resolve", key: conflict.key, choice: "remote" },
      disabled,
    },
  ];
}

/** Keep focus only across equivalent actions, including the version of a choice.
 * @param left - Previous rendered command.
 * @param right - Candidate replacement.
 * @returns Whether both target the same operation.
 */
function sameCommand(left: AnnotationCommand, right: AnnotationCommand) {
  if (left.op === "resolve")
    return (
      right.op === "resolve" &&
      left.key === right.key &&
      left.choice === right.choice
    );
  return left.op === right.op;
}

/** Preserve selectable text when the exact displayed versions still agree.
 * @param left - Last rendered values.
 * @param right - New checked conflict.
 * @returns Whether private text can be retained in place.
 */
function sameConflict(
  left: AnnotationConflict | undefined,
  right: AnnotationConflict | undefined,
) {
  if (!left || !right) return left === right;
  return (
    left.key === right.key &&
    left.quote === right.quote &&
    left.local === right.local &&
    left.remote === right.remote
  );
}

/** Name the version kind separately from any literal note text.
 * @param note - Saved text, empty highlight or removal.
 * @returns The visible kind, including an indication of whitespace-only text.
 */
function versionKind(note: string | null) {
  if (note === null) return "Removal";
  if (note === "") return "Bare highlight";
  return note.trim() ? "Saved note" : "Saved note (whitespace only)";
}

/** Render the source and kind before any exact saved value.
 * @param source - Human-readable version origin.
 * @param note - Saved text, empty highlight or removal.
 * @returns Visible origin and kind, followed by selectable text for a saved note.
 */
function version(source: string, note: string | null) {
  const heading = label("p", source + " · " + versionKind(note));
  heading.className = "article-annotation-source";
  if (note === null || note === "") return [heading];
  const value = label("p", note, "auto");
  value.className = "article-highlight-note";
  return [heading, value];
}

/** Present both versions before presenting any choice.
 * @param conflict - Exact reviewed quote and versions.
 * @returns Literal comparison and replacement warning.
 */
function conflictText(conflict: AnnotationConflict) {
  return [
    label("p", "Review changes"),
    label("blockquote", conflict.quote, "auto"),
    ...version("This browser", conflict.local),
    ...version("Library server", conflict.remote),
    label(
      "p",
      "Keeping one version replaces the other version, including any removal.",
    ),
  ];
}

type BoundAction = { command: AnnotationCommand; button: HTMLButtonElement };
type Dispatch = (action: AnnotationCommand) => void;

class AnnotationControls {
  readonly panel = document.createElement("details");
  private readonly summary = label("summary", "Note sync · Checking");
  private readonly status = label("p", "");
  private readonly main = document.createElement("div");
  private readonly review = document.createElement("div");
  private readonly versions = document.createElement("div");
  private readonly decisions = document.createElement("div");
  private conflict: AnnotationConflict | undefined;
  private actions: BoundAction[] = [];
  private retired = false;
  private readonly active: () => boolean;
  private readonly dispatch: Dispatch;

  constructor(active: () => boolean, dispatch: Dispatch) {
    this.active = active;
    this.dispatch = dispatch;
    this.panel.className = "article-annotation-controls";
    this.status.setAttribute("role", "status");
    this.status.className = "article-highlights-status";
    this.main.className = this.decisions.className =
      "article-highlight-actions";
    this.review.hidden = true;
    this.review.className = "article-annotation-review";
    this.review.append(this.versions, this.decisions);
    this.panel.append(
      this.summary,
      label("p", consent),
      label("p", pauseNotice),
      this.status,
      this.main,
      this.review,
    );
  }

  private mayDispatch(bound: BoundAction) {
    return (
      !this.retired &&
      this.active() &&
      this.actions.includes(bound) &&
      bound.button.isConnected &&
      this.panel.contains(bound.button) &&
      !bound.button.disabled &&
      !bound.button.closest("details:not([open])")
    );
  }

  private bind(action: Action) {
    const button = label("button", action.label);
    button.type = "button";
    button.disabled = !!action.disabled;
    const bound = { button, command: action.command };
    this.actions.push(bound);
    button.addEventListener("click", () => {
      if (this.mayDispatch(bound)) this.dispatch(bound.command);
    });
    return button;
  }

  private renderConflict(state: AnnotationView) {
    const conflict = state.mode === "on" ? state.conflicts[0] : undefined;
    this.review.hidden = !conflict;
    if (!sameConflict(this.conflict, conflict))
      this.versions.replaceChildren(
        ...(conflict ? conflictText(conflict) : []),
      );
    this.conflict = conflict ? { ...conflict } : undefined;
    this.decisions.replaceChildren(
      ...(conflict
        ? choices(state, conflict).map((action) => this.bind(action))
        : []),
    );
  }

  private restoreFocus(previous: BoundAction | undefined) {
    if (!previous || !this.panel.open) return;
    const current = this.actions.find(({ command }) =>
      sameCommand(command, previous.command),
    );
    if (
      current &&
      current.button.textContent === previous.button.textContent &&
      !current.button.disabled &&
      !current.button.closest("details:not([open])")
    )
      current.button.focus({ preventScroll: true });
  }

  render(state: AnnotationView) {
    if (this.retired) return;
    if (!this.active()) {
      this.stop();
      return;
    }
    const focused = this.actions.find(
      ({ button }) => button === document.activeElement,
    );
    this.actions = [];
    this.summary.textContent =
      "Note sync · " +
      (state.mode === "on" && state.conflicts.length
        ? "Review changes"
        : modeLabel[state.mode]);
    const message =
      statusLabel[state.status] ||
      (state.mode === "starting"
        ? statusLabel.working
        : state.mode === "failed"
          ? statusLabel.unavailable
          : "");
    if (this.status.textContent !== message) this.status.textContent = message;
    this.main.replaceChildren(
      ...mainActions(state).map((action) => this.bind(action)),
    );
    const unchangedConflict = sameConflict(
      this.conflict,
      state.mode === "on" ? state.conflicts[0] : undefined,
    );
    this.renderConflict(state);
    if (focused?.command.op !== "resolve" || unchangedConflict)
      this.restoreFocus(focused);
  }

  stop() {
    this.retired = true;
    this.actions = [];
    this.conflict = undefined;
    this.versions.replaceChildren();
    this.decisions.replaceChildren();
    this.main.replaceChildren();
    this.panel.replaceChildren();
    this.panel.open = false;
  }
}

/** Mount an independent, initially closed disclosure. Rendering never enrolls.
 * @param active - Checks that the browser and downloaded article are still selected.
 * @param dispatch - Handles an explicit current action and synchronously rerenders.
 * @returns Disclosure for the highlights panel, state renderer and retirement callback.
 */
export function articleAnnotationControls(
  active: () => boolean,
  dispatch: (action: AnnotationCommand) => void,
) {
  const controls = new AnnotationControls(active, dispatch);
  return {
    panel: controls.panel,
    render: (state: AnnotationView) => {
      controls.render(state);
    },
    stop: () => {
      controls.stop();
    },
  };
}
