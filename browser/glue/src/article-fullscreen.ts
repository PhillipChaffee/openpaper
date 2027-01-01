export type FullscreenArticle = {
  target: HTMLElement;
  active: () => boolean;
};

type Surface = {
  body: HTMLElement;
  panel: HTMLDetailsElement;
  summary: HTMLElement;
  fields: HTMLElement;
};

const enter = "Enter full screen";
const exit = "Exit full screen";

/** Offer native full screen for one verified Folio article and its controls.
 * @param article - Dedicated target and current library guard for this opening.
 * @param surface - Reading style disclosure and the existing plaintext viewport.
 * @param checkpoint - Reconcile the current scalar with any pending scroll or reflow.
 * @returns Retirement callback when the standard browser API is available.
 */
export function bindArticleFullscreen(
  article: FullscreenArticle | undefined,
  surface: Surface,
  checkpoint: () => void,
) {
  if (
    !article ||
    !document.fullscreenEnabled ||
    !("fullscreenElement" in document) ||
    typeof document.exitFullscreen !== "function" ||
    typeof article.target.requestFullscreen !== "function"
  )
    return undefined;
  const control = new ArticleFullscreen(article, surface, checkpoint);
  return control.stop;
}

class ArticleFullscreen {
  private readonly article: FullscreenArticle;
  private readonly surface: Surface;
  private readonly checkpoint: () => void;
  private readonly button = document.createElement("button");
  private readonly status = document.createElement("span");
  private retired = false;
  private unwinding = false;
  private owned = false;
  private focusOnEntry = false;
  private pending: "enter" | "exit" | undefined;

  constructor(
    article: FullscreenArticle,
    surface: Surface,
    checkpoint: () => void,
  ) {
    this.article = article;
    this.surface = surface;
    this.checkpoint = checkpoint;
    this.button.type = "button";
    this.button.textContent = enter;
    this.status.setAttribute("role", "status");
    this.status.className = "article-fullscreen-status";
    this.button.onclick = this.click;
    surface.fields.append(this.button, this.status);
    this.changed();
    document.addEventListener("fullscreenchange", this.changed);
  }

  private live() {
    return (
      !this.retired &&
      this.button.isConnected &&
      this.surface.body.isConnected &&
      this.article.target.isConnected &&
      this.article.active()
    );
  }

  private changed = () => {
    if (!this.live()) {
      this.unwind();
      return;
    }
    const current = document.fullscreenElement;
    const owns = current === this.article.target;
    this.button.textContent = owns ? exit : enter;
    this.button.disabled = !!current && !owns;
    if (owns === this.owned) return;
    this.owned = owns;
    this.checkpoint();
    if (owns && this.focusOnEntry) {
      this.focusOnEntry = false;
      this.surface.panel.open = false;
      this.surface.body.focus();
    } else if (!current) {
      this.surface.panel.open = false;
      this.surface.summary.focus();
    }
  };

  private click = async (event: MouseEvent) => {
    if (!event.isTrusted || !this.live() || this.pending) return;
    const current = document.fullscreenElement;
    if (current && current !== this.article.target) return;
    this.status.textContent = "";
    this.checkpoint();
    this.pending = current ? "exit" : "enter";
    this.focusOnEntry = !current;
    try {
      if (current) await document.exitFullscreen();
      else await this.article.target.requestFullscreen();
    } catch {
      this.focusOnEntry = false;
      if (this.live())
        this.status.textContent = current
          ? "Couldn’t exit full screen. Try again or press Escape."
          : "Couldn’t enter full screen. Try again.";
    } finally {
      this.pending = undefined;
      if (this.live()) this.changed();
      else this.unwind();
    }
  };

  private unwind() {
    if (
      document.fullscreenElement !== this.article.target ||
      this.pending === "exit" ||
      this.unwinding
    )
      return;
    this.unwinding = true;
    void document.exitFullscreen().catch(() => {});
  }

  stop = () => {
    this.retired = true;
    this.button.onclick = null;
    document.removeEventListener("fullscreenchange", this.changed);
    this.unwind();
  };
}
