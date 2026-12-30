import type { Binding } from "./confirmed";
import { positionDelivery, positionStatus } from "./reading-position-delivery";
import { positionJournal } from "./reading-position-journal";
import { PositionOpening } from "./reading-position-opening";
import type { PositionReader } from "./reading-position-prompt";
import { readingPositionStore } from "./reading-position-store";
import { replicaConsent } from "./replica-consent";
import { replicaEvents } from "./replica-events";
import { replicaRevocations } from "./replica-revocations";
import { csrfFor, type SessionIdentity } from "./session";

export type Controls = {
  checkbox: HTMLInputElement;
  status: HTMLOutputElement;
};
export type Selection = {
  binding: Binding;
  identity: SessionIdentity;
  current: () => boolean;
  verified: boolean;
};

export class Positions implements PositionReader {
  private readonly lifetime = new AbortController();
  private readonly controls: Controls;
  private readonly selection: Selection;
  private readonly grant;
  private readonly store;
  private readonly journal;
  private readonly events;
  private readonly revocations;
  private readonly consent;
  private readonly delivery;
  private readonly preparations = new Set<Promise<void>>();
  private token: string | null = null;
  private opening: PositionOpening | undefined;
  private revision = 0;
  private disabledHere = false;
  private consentFailed = false;
  private networkAllowed: boolean;
  private awaitingEnrollment = true;
  private readonly earlyMoves = new Map<PositionOpening, number>();

  constructor(db: IDBDatabase, controls: Controls, selection: Selection) {
    this.controls = controls;
    this.selection = selection;
    this.grant = csrfFor(selection.identity);
    this.networkAllowed = selection.verified;
    this.store = readingPositionStore(db, selection.binding);
    this.journal = positionJournal(selection.binding, this.store);
    this.events = replicaEvents(selection.binding, "reading-positions", {
      online: () => {
        this.networkAllowed = true;
        this.sync();
      },
      offline: () => {
        this.delivery.abort();
        this.sync();
      },
      enrollmentChanged: () => {
        this.delivery.abort();
        this.opening?.withdraw();
        void this.read();
      },
      changed: () => {
        this.opening?.withdraw();
        const token = this.availableToken();
        if (token)
          void this.opening?.refresh(token, false).catch(() => {
            this.status(positionStatus.failed);
          });
      },
    });
    this.revocations = replicaRevocations(
      selection.binding,
      "reading-positions",
      {
        revoke: this.store.revoke,
        notify: () => {
          this.events.notify(true);
        },
      },
    );
    this.delivery = positionDelivery(db, selection, {
      token: () => this.availableToken(),
      opening: () => this.opening,
      ready: () => this.settled(),
      online: () => this.networkAllowed && navigator.onLine,
      status: (message) => {
        this.status(message);
      },
      changed: () => {
        this.events.notify();
      },
    });
    this.consent = this.createConsent();
  }

  private current() {
    if (
      this.lifetime.signal.aborted ||
      !this.controls.checkbox.isConnected ||
      !this.selection.current()
    )
      return false;
    try {
      return !!this.grant && csrfFor(this.selection.identity) === this.grant;
    } catch {
      return false;
    }
  }

  private availableToken() {
    return this.current() &&
      this.token &&
      this.revocations.marked(this.token) === false
      ? this.token
      : null;
  }

  private status(message: string) {
    if (this.current()) this.controls.status.value = message;
  }

  private async settled() {
    await Promise.all(this.preparations);
    await this.journal.settled();
    const token = this.availableToken();
    if (token) await this.opening?.activate(token);
    await this.journal.settled();
  }

  start() {
    if (!this.current()) return;
    this.controls.checkbox.onchange = () => {
      this.consent.change(this.controls.checkbox.checked, this.token);
    };
    this.events.start(this.lifetime.signal);
    void this.read();
  }

  stop() {
    this.lifetime.abort();
    this.delivery.abort();
    this.opening?.close();
    this.controls.checkbox.onchange = null;
  }

  sync() {
    this.delivery.sync();
  }

  private activate(opening: PositionOpening, token: string, early?: number) {
    const preparing = opening.activate(token, early);
    this.preparations.add(preparing);
    const remove = () => this.preparations.delete(preparing);
    void preparing.then(remove, remove);
  }

  connect(...[ref, reader]: Parameters<PositionReader["connect"]>) {
    this.delivery.abort();
    this.opening?.close();
    const opening = new PositionOpening(
      { ref, reader, store: this.store, journal: this.journal },
      {
        enrolled: (token) => this.availableToken() === token,
        changed: () => {
          this.events.notify();
        },
        moving: () => {
          this.delivery.move();
        },
        failed: () => {
          this.status(positionStatus.failed);
        },
      },
    );
    this.opening = opening;
    const token = this.availableToken();
    if (token) {
      this.activate(opening, token);
      this.sync();
    }
    return {
      move: (offset: number) => {
        if (this.opening !== opening || !this.current()) return;
        if (this.awaitingEnrollment) this.earlyMoves.set(opening, offset);
        else opening.move(offset);
      },
      stop: () => {
        if (this.opening !== opening) return;
        opening.close();
        this.opening = undefined;
        this.delivery.abort();
        this.sync();
      },
    };
  }

  private adopt(token: string | null) {
    if (this.token !== token) {
      this.delivery.abort();
      this.opening?.reset();
      this.token = token;
    }
    this.controls.checkbox.checked = !!token;
  }

  private async read() {
    if (!this.current() || this.consent.pending() || this.disabledHere) return;
    const revision = ++this.revision;
    try {
      const { token } = await this.store.view();
      if (
        !this.current() ||
        revision !== this.revision ||
        this.consent.pending()
      )
        return;
      const marked = token && this.revocations.marked(token);
      const previous = this.token;
      this.adopt(marked === false ? token : null);
      this.consent.adopted();
      this.controls.checkbox.disabled = false;
      if (token && marked) {
        this.status(positionStatus.off);
        void this.revocations.retire(token).catch(() => {
          this.status(positionStatus.disableFailed);
        });
      } else this.present(previous, token);
    } catch {
      if (this.current() && revision === this.revision) {
        this.controls.checkbox.disabled = false;
        this.status(positionStatus.unavailable);
      }
    } finally {
      if (revision === this.revision) {
        this.awaitingEnrollment = false;
        this.earlyMoves.clear();
      }
    }
  }

  private present(previous: string | null, stored: string | null) {
    const token = this.availableToken();
    if (token) {
      for (const [opening, early] of this.earlyMoves)
        this.activate(opening, token, early);
      if (this.opening && !this.earlyMoves.has(this.opening))
        this.activate(this.opening, token);
      this.sync();
    } else
      this.status(
        stored
          ? positionStatus.unavailable
          : previous
            ? positionStatus.off
            : positionStatus.local,
      );
  }

  private createConsent() {
    return replicaConsent(
      async ({ token, current, selected }) => {
        const previous = (await this.store.view()).token;
        if (previous && this.revocations.marked(previous) === true)
          await this.revocations.retire(previous);
        await this.store.enable(
          () => {
            if (!current()) throw Error("Reading position consent changed.");
          },
          token,
          selected,
        );
        this.events.notify(true);
      },
      this.revocations.retire,
      {
        current: () => this.current(),
        begin: (wanted) => {
          ++this.revision;
          this.awaitingEnrollment = wanted;
          this.earlyMoves.clear();
          this.disabledHere = false;
          this.consentFailed = false;
          this.adopt(null);
          this.controls.checkbox.checked = wanted;
          this.status(
            wanted ? "Enabling reading position sync…" : positionStatus.off,
          );
        },
        failed: (wanted) => {
          this.disabledHere = !wanted;
          this.consentFailed = true;
          this.awaitingEnrollment = false;
          this.earlyMoves.clear();
          this.controls.checkbox.checked = false;
          this.status(
            wanted ? positionStatus.unavailable : positionStatus.disableFailed,
          );
        },
        complete: async (wanted) => {
          if (wanted && !this.consentFailed) await this.read();
        },
      },
    );
  }
}
