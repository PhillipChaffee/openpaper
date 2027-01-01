export type NoteAction =
  | { op: "show" }
  | { op: "save"; revision: number; note: string }
  | { op: "remove"; revision: number };

export type NoteReply =
  | { ok: true; revision: number; note: string | null }
  | { ok: false; reason: "stale" | "size" | "invalid" | "unavailable" };

/** Mutations use the last reviewed revision and check current before committing. */
export type NoteAccess = (
  action: NoteAction,
  current: () => boolean,
) => Promise<NoteReply>;

/** Locate the controls owned by the saved-copy document.
 * @param doc - Reader containing the static note dialog.
 * @returns Typed controls belonging to this page.
 */
function elements(doc: Document) {
  const get = (name: string) => doc.getElementById("saved-note" + name);
  const button = (name: string) => get(name) as HTMLButtonElement;
  return {
    entry: button(""),
    dialog: get("-dialog") as HTMLDialogElement,
    draft: get("-draft") as HTMLTextAreaElement,
    latest: get("-latest") as HTMLTextAreaElement,
    comparison: get("-comparison") as HTMLElement,
    status: get("-status") as HTMLElement,
    save: button("-save"),
    cancel: button("-cancel"),
    remove: button("-remove"),
    keep: button("-keep"),
    confirm: button("-confirm"),
    review: button("-review"),
  };
}

type Controls = ReturnType<typeof elements>;

class PassageEditor {
  private readonly listeners = new AbortController();
  private fallbackView: Window | null = null;
  private frame: number | null = null;
  private generation = 0;
  private busy = false;
  private revision: number | null = null;
  private hasNote = false;
  private confirming = false;
  private conflict = false;

  private readonly ui: Controls;
  private readonly access: NoteAccess;
  private readonly samePage: () => boolean;

  constructor(ui: Controls, access: NoteAccess, samePage: () => boolean) {
    this.ui = ui;
    this.access = access;
    this.samePage = samePage;
  }

  bind(view: Window | null) {
    const { ui } = this;
    const options = { signal: this.listeners.signal };
    this.bindButtons(options);
    ui.draft.addEventListener(
      "input",
      () => {
        ui.cancel.textContent = "Cancel";
        if (!this.conflict && ui.comparison.hidden) ui.status.textContent = "";
      },
      options,
    );
    ui.dialog.addEventListener(
      "cancel",
      (e) => {
        e.preventDefault();
        this.close();
      },
      options,
    );
    ui.dialog.addEventListener(
      "close",
      () => {
        if (!ui.dialog.open) this.reset();
      },
      options,
    );
    for (const event of ["pagehide", "hashchange", "popstate"])
      view?.addEventListener(event, this.cleanup, options);
    if (view?.navigation) {
      view.navigation.addEventListener(
        "currententrychange",
        () => {
          if (!this.samePage()) this.cleanup();
        },
        options,
      );
    } else this.fallbackView = view;
    this.reset();
    ui.entry.hidden = false;
  }

  private bindButtons(options: AddEventListenerOptions) {
    const { ui } = this;
    const click = (button: HTMLButtonElement, listener: () => void) => {
      button.addEventListener("click", listener, options);
    };
    click(ui.entry, () => {
      this.open();
    });
    click(ui.cancel, () => {
      this.close();
    });
    click(ui.review, () => void this.request({ op: "show" }));
    click(ui.save, () => {
      this.write("save");
    });
    click(ui.remove, () => {
      this.confirmRemoval(true);
    });
    click(ui.keep, () => {
      this.confirmRemoval(false);
    });
    click(ui.confirm, () => {
      this.write("remove");
    });
  }

  readonly cleanup = () => {
    if (this.listeners.signal.aborted) return;
    this.listeners.abort();
    this.ui.entry.hidden = true;
    this.close();
  };

  private live() {
    if (!this.samePage()) this.cleanup();
    return !this.listeners.signal.aborted;
  }

  private open() {
    if (!this.live() || this.ui.dialog.open) return;
    this.reset();
    this.ui.dialog.showModal();
    this.guardNextPaint();
    void this.request({ op: "show" });
  }

  private readonly guardNextPaint = () => {
    this.frame = null;
    if (this.fallbackView && this.ui.dialog.open && this.live())
      this.frame = this.fallbackView.requestAnimationFrame(this.guardNextPaint);
  };

  private close() {
    const { dialog, entry } = this.ui;
    this.reset();
    if (dialog.open) dialog.close();
    if (!entry.hidden) entry.focus({ preventScroll: true });
  }

  private reset() {
    if (this.frame !== null) {
      this.fallbackView?.cancelAnimationFrame(this.frame);
      this.frame = null;
    }
    this.generation++;
    this.busy = false;
    this.revision = null;
    this.hasNote = false;
    this.confirming = false;
    this.conflict = false;
    this.ui.draft.value = "";
    this.clearComparison();
    this.ui.status.textContent = "";
    this.ui.cancel.textContent = "Cancel";
    this.render();
  }

  private clearComparison() {
    this.ui.latest.value = "";
    this.ui.comparison.hidden = true;
  }

  private render() {
    const { ui } = this;
    const needRead = this.revision === null;
    ui.draft.readOnly =
      this.busy || this.confirming || (needRead && !this.conflict);
    ui.save.disabled = this.busy || needRead;
    ui.save.hidden = this.confirming;
    ui.cancel.hidden = this.confirming;
    ui.remove.hidden = !this.hasNote || this.confirming || needRead;
    ui.remove.disabled = this.busy;
    ui.review.hidden = !needRead || this.busy;
    ui.review.textContent = this.conflict
      ? "Review latest note"
      : "Retry opening note";
    ui.confirm.hidden = !this.confirming;
    ui.keep.hidden = !this.confirming;
  }

  private confirmRemoval(confirming: boolean) {
    if (
      !this.live() ||
      !this.ui.dialog.open ||
      this.busy ||
      !this.hasNote ||
      this.revision === null
    )
      return;
    this.confirming = confirming;
    this.ui.status.textContent = confirming
      ? "Permanently remove this passage note?"
      : "";
    this.render();
    (confirming ? this.ui.keep : this.ui.remove).focus();
  }

  private write(op: "save" | "remove") {
    if (this.revision === null || (op === "remove") !== this.confirming) return;
    const revision = this.revision;
    void this.request(
      op === "save"
        ? { op, revision, note: this.ui.draft.value }
        : { op, revision },
    );
  }

  private async request(action: NoteAction) {
    const { ui } = this;
    if (!this.live() || !ui.dialog.open || this.busy) return;
    const generation = ++this.generation;
    const current = () =>
      this.live() && generation === this.generation && ui.dialog.open;
    this.busy = true;
    this.confirming = false;
    this.render();
    const messages = {
      show: "Opening note…",
      save: "Saving note…",
      remove: "Removing note…",
    };
    ui.status.textContent = messages[action.op];
    let reply: NoteReply;
    try {
      reply = await this.access(action, current);
    } catch {
      reply = { ok: false, reason: "unavailable" };
    }
    if (!current()) return;
    this.busy = false;
    if (reply.ok) this.success(action.op, reply);
    else this.failure(action.op, reply.reason);
    this.render();
  }

  private success(
    op: NoteAction["op"],
    reply: Extract<NoteReply, { ok: true }>,
  ) {
    const { ui } = this;
    this.revision = reply.revision;
    this.hasNote = reply.note !== null;
    if (this.conflict && op === "show") {
      ui.latest.value = reply.note ?? "";
      ui.comparison.hidden = !this.hasNote;
      ui.status.textContent = this.hasNote
        ? "Compare both notes. Save note replaces the saved version with your draft."
        : "The saved note was removed. Save note to keep your draft.";
      this.conflict = false;
      ui.draft.focus();
      return;
    }
    this.clearComparison();
    ui.draft.value = reply.note ?? "";
    if (op === "show") ui.status.textContent = "";
    else {
      ui.status.textContent =
        op === "save" ? "Note saved on this device." : "Note removed.";
      ui.cancel.textContent = "Done";
      ui.cancel.focus();
    }
  }

  private failure(
    op: NoteAction["op"],
    reason: Extract<NoteReply, { ok: false }>["reason"],
  ) {
    const { ui } = this;
    if (reason === "stale") {
      this.revision = null;
      this.conflict ||= op !== "show";
      this.clearComparison();
    }
    const messages = {
      stale: this.conflict
        ? "This note changed. Review the latest note before saving your draft."
        : "The note changed while opening. Try again.",
      size: "This note is too long. Shorten it and try again.",
      invalid: "This note could not be accepted. Edit it and try again.",
      unavailable: "Local storage is unavailable. Try again.",
    };
    ui.status.textContent = messages[reason];
    this.render();
    (this.revision === null ? ui.review : ui.draft).focus();
  }
}

/** Enable on-demand editing for the currently verified saved passage.
 * @param doc - Extension document displaying the passage.
 * @param access - Local, revision-checked storage access or null for an unavailable passage.
 * @returns An idempotent teardown that clears private text and invalidates pending work.
 */
export function mountPassageNote(
  doc: Document,
  access: NoteAccess | null,
): () => void {
  const ui = elements(doc);
  if (!Object.values(ui).every(Boolean)) return () => {};
  if (!access || typeof ui.dialog.showModal !== "function") {
    ui.entry.hidden = true;
    return () => {};
  }
  const address = doc.URL;
  const editor = new PassageEditor(ui, access, () => doc.URL === address);
  editor.bind(doc.defaultView);
  return editor.cleanup;
}
