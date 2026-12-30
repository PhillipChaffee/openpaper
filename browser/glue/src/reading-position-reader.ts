import { positionDelivery, positionStatus } from "./reading-position-delivery";
import { positionJournal } from "./reading-position-journal";
import {
  PositionOpening,
  preparePositionSnapshot,
  type PreparedPosition,
} from "./reading-position-opening";
import type { PositionReader } from "./reading-position-prompt";
import { readingPositionStore } from "./reading-position-store";
import { indexKey } from "./reading-position-store-records";
import type { PositionRef } from "./reading-position-transport";
import { replicaConsent } from "./replica-consent";
import { replicaEvents } from "./replica-events";
import { replicaRevocations } from "./replica-revocations";
import { positionCurrent, type Selection } from "./reading-position-selection";

export type Controls = {
  checkbox: HTMLInputElement;
  status: HTMLOutputElement;
};

export class Positions implements PositionReader {
  private readonly lifetime = new AbortController();
  private readonly controls: Controls;
  private readonly current;
  private readonly store;
  private readonly journal;
  private readonly events;
  private readonly revocations;
  private readonly consent;
  private readonly delivery;
  private token: string | null = null;
  private enrollmentVersion: string | null | undefined;
  private opening: PositionOpening | undefined;
  private revision = 0;
  private disabledHere = false;
  private consentFailed = false;
  private networkAllowed: boolean;
  private hydration = Promise.resolve();

  constructor(db: IDBDatabase, controls: Controls, selection: Selection) {
    this.controls = controls;
    this.current = positionCurrent(
      selection,
      controls.checkbox,
      this.lifetime.signal,
    );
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
        this.opening?.flush();
        this.delivery.abort();
        if (!this.availableToken()) this.opening?.withdraw();
        this.hydration = this.read();
      },
      changed: () => {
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
      waiting: () => this.waiting(),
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

  private availableToken() {
    return this.current() &&
      this.token &&
      this.enrollmentVersion !== undefined &&
      this.events.enrollmentVersion() === this.enrollmentVersion &&
      this.revocations.marked(this.token) === false
      ? this.token
      : null;
  }

  private status(message: string) {
    if (this.current()) this.controls.status.value = message;
  }

  private async settled() {
    await this.journal.settled();
    const token = this.availableToken();
    if (token) await this.opening?.activate(token);
    await this.journal.settled();
  }

  private async waiting() {
    await this.settled();
    return (await this.store.view()).waiting;
  }

  start() {
    if (!this.current()) return;
    this.controls.checkbox.onchange = () => {
      this.opening?.flush();
      this.consent.change(this.controls.checkbox.checked, this.token);
    };
    this.events.start(this.lifetime.signal);
    this.hydration = this.read();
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

  private activate(opening: PositionOpening, token: string, revision?: number) {
    void opening.activate(token, revision).catch(() => {});
  }

  async prepare(ref: PositionRef): Promise<PositionReader["connect"]> {
    await this.hydration;
    const prepared = await preparePositionSnapshot(ref, {
      store: this.store,
      journal: this.journal,
      token: () => this.availableToken(),
      failed: () => {
        this.status(positionStatus.unavailable);
      },
    });
    return (actual, reader) => this.connectPrepared(actual, reader, prepared);
  }

  connect(...[ref, reader]: Parameters<PositionReader["connect"]>) {
    return this.connectPrepared(ref, reader);
  }

  private connectPrepared(
    ref: PositionRef,
    reader: Parameters<PositionReader["connect"]>[1],
    prepared?: PreparedPosition,
  ) {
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
      const revision =
        prepared?.token === token && indexKey(prepared.ref) === indexKey(ref)
          ? prepared.revision
          : undefined;
      this.activate(opening, token, revision);
      this.sync();
    }
    return opening.subscription(
      () => this.opening === opening,
      () => {
        this.opening = undefined;
        this.delivery.abort();
        this.delivery.sync(opening.ref);
      },
    );
  }

  private adopt(token: string | null) {
    if (this.token !== token) {
      this.opening?.flush();
      this.delivery.abort();
      this.opening?.reset();
      this.token = token;
    }
    this.controls.checkbox.checked = !!token;
  }

  private async read(retry = true) {
    if (!this.current() || this.consent.pending() || this.disabledHere) return;
    const revision = ++this.revision;
    const version = this.events.enrollmentVersion();
    try {
      const { token } = await this.store.view();
      if (
        !this.current() ||
        revision !== this.revision ||
        this.consent.pending()
      )
        return;
      if (this.events.enrollmentVersion() !== version) {
        if (retry) await this.read(false);
        return;
      }
      const marked = token && this.revocations.marked(token);
      const previous = this.token;
      this.opening?.flush();
      this.adopt(marked === false ? token : null);
      this.enrollmentVersion = version;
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
    }
  }

  private present(previous: string | null, stored: string | null) {
    const token = this.availableToken();
    if (token) {
      if (this.opening) this.activate(this.opening, token);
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
