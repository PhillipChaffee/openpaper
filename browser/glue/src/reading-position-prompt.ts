import { label } from "./reading-controls";
import type { PositionConnector } from "./reading-position";
import type { PositionRef } from "./reading-position-transport";

/** The selected library may subscribe to exact deliberate movement and offer its verified bookmark. */
export type PositionReader = {
  prepare?: (ref: PositionRef) => Promise<PositionReader["connect"]>;
  connect(
    ref: PositionRef,
    reader: {
      current: () => number;
      bookmark?: () => number | undefined;
      offer: (offset: number | null) => void;
    },
  ): {
    move: (offset: number) => void;
    stop: () => void;
    enrolled?: () => boolean;
  };
};
type PromptHost = { append: (...children: HTMLElement[]) => void };

/** Mount native keyboard controls beside the current article readouts.
 * @param host - The panel retained throughout this opening.
 * @returns The initially hidden prompt and its two actions.
 */
function promptControls(host: PromptHost) {
  const prompt = label("div", "");
  prompt.className = "article-position-prompt";
  prompt.setAttribute("role", "group");
  prompt.setAttribute("aria-label", "Saved reading position");
  prompt.hidden = true;
  const resume = label("button", "Resume from other device");
  const stay = label("button", "Stay here");
  resume.type = stay.type = "button";
  prompt.append(resume, stay);
  const announcement = label("span", "");
  announcement.className = "article-position-announcement";
  announcement.setAttribute("role", "status");
  announcement.setAttribute("aria-live", "polite");
  announcement.setAttribute("aria-atomic", "true");
  host.append(prompt, announcement);
  return { prompt, resume, stay, announcement };
}

/** Guard the actions for one exact opening and invalidate superseded offers.
 * @param host - Panel containing the active article.
 * @param source - Scalar navigation scoped to the immutable body.
 * @returns Callbacks for verified offers and deliberate local choices.
 */
function resumeChoice(
  host: PromptHost,
  source: Parameters<PositionConnector>[0],
) {
  const { prompt, resume, stay, announcement } = promptControls(host);
  let decided = false;
  let target: { offset: number } | undefined;
  const hide = () => {
    target = undefined;
    prompt.hidden = true;
    announcement.textContent = "";
    resume.onclick = stay.onclick = null;
  };
  const dismiss = () => {
    decided = true;
    hide();
  };
  const active = () => !decided && prompt.isConnected;
  const offer = (offset: number | null) => {
    if (!active()) return;
    if (
      offset === null ||
      !Number.isSafeInteger(offset) ||
      offset < 0 ||
      offset >= source.length
    ) {
      hide();
      return;
    }
    if (source.current() === offset || !active()) {
      hide();
      return;
    }
    const choice = { offset };
    target = choice;
    prompt.hidden = false;
    if (!announcement.textContent)
      announcement.textContent =
        "A saved reading position is available from another device.";
    const available = () => active() && target === choice;
    stay.onclick = () => {
      if (available()) dismiss();
    };
    resume.onclick = () => {
      if (!available()) return;
      dismiss();
      source.resume(choice.offset);
    };
  };
  return { offer, dismiss };
}

/** Offer a choice in the progress area for this opening alone.
 * @param host - Panel containing the article and its progress readouts.
 * @param identity - Verified item, generation and digest for the literal body.
 * @param reader - Optional subscriber from the selected library.
 * @returns Connector using the bound navigation's original scalar mapping.
 */
export function positionPrompt(
  host: PromptHost,
  identity: Omit<PositionRef, "length">,
  reader: PositionReader,
): PositionConnector {
  return (source) => {
    const { offer, dismiss } = resumeChoice(host, source);
    const subscription = reader.connect(
      { ...identity, length: source.length },
      {
        current: source.current,
        ...(source.bookmark && { bookmark: source.bookmark }),
        offer,
      },
    );
    let stopped = false;
    return {
      immediate: () => subscription.enrolled?.() ?? false,
      move: (offset) => {
        if (stopped) return;
        if (subscription.enrolled?.() ?? true) dismiss();
        subscription.move(offset);
      },
      stop: () => {
        if (stopped) return;
        stopped = true;
        dismiss();
        subscription.stop();
      },
    };
  };
}
