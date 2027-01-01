import {
  articleAnnotationControls,
  type AnnotationCommand,
  type AnnotationView,
} from "./article-annotation-controls";
import type {
  AnnotationDelivery,
  AnnotationOutcome,
} from "./article-annotation-delivery";
import {
  annotationLifetime,
  sameCheckpoint,
  type AnnotationOpening,
} from "./article-annotation-lifetime";
import {
  AnnotationCheckpointChanged,
  type AnnotationCheckpoint,
} from "./article-annotation-store";
import { SessionRejected } from "./session";

type Request = {
  token?: string | null;
  reviewed?: AnnotationCheckpoint;
  decision?: AnnotationDelivery["decision"];
};
type Status = AnnotationView["status"];

const failed = { mode: "failed", status: "idle", conflicts: [] } as const;

class Connection {
  private readonly lifetime = new AbortController();
  private readonly opening: AnnotationOpening;
  private readonly scope;
  readonly controls = articleAnnotationControls(
    () => this.active(),
    this.dispatch.bind(this),
  );
  private started = false;
  private eligible: boolean;
  private rejected = false;
  private changing = false;
  private localWrites = 0;
  private revision = 0;
  private saved: AnnotationCheckpoint | undefined;
  private request: Request | undefined;
  private pass: AbortController | undefined;
  private result: AnnotationOutcome | undefined;
  private withdrawn: string | undefined;

  constructor(opening: AnnotationOpening) {
    this.opening = opening;
    this.eligible = opening.verified;
    const observe = this.observe.bind(this, true);
    this.scope = annotationLifetime(
      opening,
      {
        online: () => {
          if (!navigator.onLine || (this.pass && !this.pass.signal.aborted))
            return;
          this.eligible = true;
          this.schedule();
        },
        offline: () => {
          this.cancel();
          this.observe();
        },
        changed: observe,
        enrollmentChanged: observe,
      },
      () => this.active(),
    );
  }

  private active() {
    if (this.lifetime.signal.aborted) return false;
    if (
      this.controls.panel.isConnected &&
      this.opening.current() &&
      this.scope.current()
    )
      return true;
    this.stop();
    return false;
  }

  start() {
    if (this.started || !this.active()) return;
    this.started = true;
    this.scope.start(this.lifetime.signal);
    this.schedule();
  }

  private cancel() {
    this.request = undefined;
    this.pass?.abort();
  }

  stop() {
    this.lifetime.abort();
    this.cancel();
    this.controls.stop();
    this.saved = this.result = undefined;
  }

  changed() {
    if (!this.started || !this.active()) return;
    this.scope.notifications.notify();
    this.pass?.abort();
    ++this.localWrites;
    this.schedule();
  }

  private schedule() {
    if (this.eligible && navigator.onLine && !this.rejected)
      this.request = this.saved ? { token: this.saved.token } : {};
    this.observe();
  }

  private show(status: Status, conflicts: AnnotationView["conflicts"] = []) {
    const { token, journal } = this.saved ?? {};
    const mode = token ? "on" : journal ? "paused" : "off";
    this.controls.render({ mode, status, conflicts });
  }

  private failed() {
    this.cancel();
    this.saved = this.result = undefined;
    this.controls.render(failed);
  }

  private dispatch(command: AnnotationCommand) {
    const saved = this.saved;
    if (!saved) return;
    if (command.op === "pause" || command.op === "enable") {
      void this.consent(saved);
      return;
    }
    this.eligible = true;
    this.request = {
      token: saved.token,
      reviewed: saved,
      decision: command.op === "resolve" ? command : undefined,
    };
    this.observe();
  }

  private async consent(saved: AnnotationCheckpoint) {
    ++this.revision;
    this.changing = true;
    this.cancel();
    this.controls.render({ mode: "starting", status: "idle", conflicts: [] });
    try {
      if (saved.token) {
        this.withdrawn = saved.token;
        await this.scope.revocations.retire(saved.token);
      } else {
        const token = crypto.randomUUID();
        if (!(await this.scope.enable(saved.generation, token))) {
          if (this.active()) this.show("unavailable");
          return;
        }
        this.eligible = true;
        this.request = { token };
      }
    } catch (error) {
      this.request = undefined;
      if (!(error instanceof AnnotationCheckpointChanged)) {
        if (this.active()) this.failed();
        return;
      }
    } finally {
      this.changing = false;
    }
    this.observe();
  }

  private observe(siblingChanged = false) {
    if (!this.active() || this.changing) return;
    // Until the first checkpoint settles, there is no prior image to compare.
    if (siblingChanged && !this.saved) this.opening.refresh();
    const revision = ++this.revision;
    const token = this.saved?.token;
    if (token && this.scope.revocations.marked(token) !== false) this.cancel();
    if (this.saved) this.show("working");
    void this.scope.store
      .read()
      .then((saved) => {
        if (this.active() && revision === this.revision) this.present(saved);
      })
      .catch(() => {
        if (this.active() && revision === this.revision) this.failed();
      });
  }

  private present(saved: AnnotationCheckpoint) {
    const writes = this.localWrites;
    this.localWrites = 0;
    const previous = this.saved;
    this.saved = saved;
    if (previous && !sameCheckpoint(previous, saved)) {
      this.pass?.abort();
      // A generation gap can include a sibling edit whose notification is still queued.
      if (
        previous.image !== saved.image &&
        (!writes || saved.generation !== previous.generation + writes)
      )
        this.opening.refresh();
    }
    const { token } = saved;
    const request = this.request;
    if (!this.pass) this.request = undefined;
    if (!token) {
      this.result = undefined;
      this.show("idle");
      return;
    }
    const marked = this.scope.revocations.marked(token);
    if (
      marked !== false ||
      token === this.withdrawn ||
      this.scope.notifications.enrollmentVersion() === undefined
    ) {
      this.cancel();
      if (!previous && marked && token !== this.withdrawn)
        void this.consent(saved);
      else this.show("unavailable");
      return;
    }
    this.ready(saved, token, request);
  }

  private ready(
    saved: AnnotationCheckpoint,
    token: string,
    request: Request | undefined,
  ) {
    if (this.rejected) this.show("sign-in");
    else if (!navigator.onLine) this.show("offline");
    else if (this.pass) this.show("working");
    else if (request && this.eligible) {
      if (
        (request.token !== undefined && request.token !== token) ||
        (request.reviewed && !sameCheckpoint(request.reviewed, saved))
      )
        this.show("stale");
      else void this.send(saved, token, request.decision);
    } else if (this.result && sameCheckpoint(this.result.checkpoint, saved))
      this.show(this.result.status, this.result.conflicts);
    else this.show("idle");
  }

  private async send(
    checkpoint: AnnotationCheckpoint,
    token: string,
    decision: AnnotationDelivery["decision"],
  ) {
    const pass = new AbortController();
    this.pass = pass;
    this.show("working");
    const permitted = this.scope.permitted(token);
    const live = (): boolean =>
      this.pass === pass &&
      !pass.signal.aborted &&
      this.active() &&
      permitted();
    try {
      const result = await this.scope.deliver(
        {
          checkpoint,
          decision,
          committed: (next, imageChanged) => {
            if (!live() || next.token !== token) return;
            this.saved = next;
            this.scope.notifications.notify();
            if (imageChanged) this.opening.refresh();
          },
        },
        pass.signal,
        live,
      );
      if (!live()) return;
      this.result = result;
      this.rejected = result.status === "sign-in";
    } catch (error) {
      if (live()) {
        this.rejected = error instanceof SessionRejected;
        const status =
          error instanceof AnnotationCheckpointChanged ? "stale" : "retry";
        this.result = {
          checkpoint: this.saved ?? checkpoint,
          status,
          conflicts: [],
        };
      }
    } finally {
      this.pass = undefined;
      this.observe();
    }
  }
}

/** Attach explicit note sync to one reader opening. Start after mounting, notify
 * only committed local edits and stop before replacing the selected article.
 * @param opening - Verified article, reader guards, local repaint and delivery driver.
 * @returns An initially closed disclosure and its lifecycle hooks.
 */
export function articleAnnotationConnection(opening: AnnotationOpening) {
  try {
    const reader = new Connection(opening);
    return {
      panel: reader.controls.panel,
      start: reader.start.bind(reader),
      changed: reader.changed.bind(reader),
      stop: reader.stop.bind(reader),
    };
  } catch {
    const controls = articleAnnotationControls(opening.current, () => {});
    return {
      panel: controls.panel,
      start: controls.render.bind(null, failed),
      changed: () => {},
      stop: controls.stop,
    };
  }
}
