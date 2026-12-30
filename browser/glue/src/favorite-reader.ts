import type { Binding } from "./confirmed";
import { favoriteStore, type FavoriteRef } from "./favorite-store";
import { favoriteDelivery } from "./favorite-delivery";
import { favoriteEvents } from "./favorite-events";
import { favoriteIntents } from "./favorite-intents";
import { favoriteChoiceQueue, type Choice } from "./favorite-choice-queue";
import {
  refOf,
  rowKey,
  starredFavorites,
  type FavoriteRow,
} from "./favorite-local";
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

const localOnly = "Favorites stay on this device.";
const turnedOff = `${localOnly} Previously accepted server copies remain.`;
const unavailable =
  "Favorites sync is unavailable. Try again in Library settings.";
const localFailure =
  "Favorite kept on this device. Could not save the sync choice.";
const disableFailure =
  "Favorites sync stopped here. Could not save the change for other tabs.";
const pending =
  "Favorites pending. Reconnect or download articles to continue.";
const cachedPending = "Favorites pending. Reload online to sync this device.";

export class Favorites {
  private readonly lifetime = new AbortController();
  private readonly store;
  private readonly grant;
  private readonly events;
  private readonly intents;
  private rows: FavoriteRow[] = [];
  private repaint = () => {};
  private token: string | null = null;
  private revision = 0;
  private intent = 0;
  private transitions = 0;
  private consent = Promise.resolve();
  private readonly choices;
  private optimistic = new Map<string, Choice>();
  private disabledHere = false;
  private presented = false;
  private initialPassPending = true;
  private initialReady = () => {};
  private initialRead = new Promise<void>((resolve) => {
    this.initialReady = resolve;
  });
  private readonly db: IDBDatabase;
  private readonly controls: Controls;
  private readonly selection: Selection;
  private readonly delivery;

  constructor(db: IDBDatabase, controls: Controls, selection: Selection) {
    this.db = db;
    this.controls = controls;
    this.selection = selection;
    this.store = favoriteStore(db, selection.binding);
    this.intents = favoriteIntents(selection.binding);
    this.choices = favoriteChoiceQueue(this.store, this.intents, {
      current: () => this.current(),
      token: () => this.token,
      intent: () => this.intent,
      consent: () =>
        this.controls.checkbox.disabled ? this.initialRead : this.consent,
      optimistic: this.optimistic,
      pending: () => {
        if (this.controls.checkbox.checked) {
          ++this.revision;
          this.status(this.pendingMessage());
        }
      },
      committed: (recovered) => {
        ++this.revision;
        this.events.notify();
        if (!recovered) this.sync();
      },
      failed: () => {
        this.status(localFailure);
        void this.read();
      },
    });
    this.delivery = favoriteDelivery(db, selection, {
      verified: selection.verified,
      current: () => this.current(),
      token: () => this.token,
      status: (message) => {
        this.status(message);
      },
      pendingMessage: () => this.pendingMessage(),
      refresh: async () => {
        this.events.notify();
        await this.read();
      },
    });
    this.grant = csrfFor(selection.identity);
    this.events = favoriteEvents(selection.binding, {
      online: () => {
        this.sync();
      },
      offline: () => {
        this.delivery.abort();
        this.sync();
      },
      enrollmentChanged: () => {
        this.delivery.abort();
        void this.read();
      },
      changed: () => {
        void this.read();
      },
    });
  }

  current() {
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

  private check() {
    if (!this.current()) throw Error("Library selection changed.");
  }

  private status(message: string) {
    if (!this.current()) return;
    this.controls.status.value = [...this.optimistic.values()].some(
      ({ failed }) => failed,
    )
      ? localFailure
      : message;
  }

  start() {
    if (!this.current()) return;
    this.controls.checkbox.onchange = () => {
      this.changeConsent();
    };
    this.events.start(this.lifetime.signal);
    void this.read(true);
  }

  stop() {
    this.lifetime.abort();
    this.delivery.abort();
    this.initialReady();
    this.controls.checkbox.onchange = null;
  }

  present(rows: FavoriteRow[], repaint: () => void) {
    if (!this.current()) return;
    this.presented = true;
    this.rows = rows;
    this.repaint = repaint;
    this.paint();
    void this.read(this.controls.checkbox.disabled);
  }

  private paint(values: (boolean | null)[] = []) {
    for (const [index, row] of this.rows.entries()) {
      const choice = this.optimistic.get(rowKey(refOf(row.summary)));
      row.favoriteChanged?.(
        choice?.value ?? values[index] ?? null,
        !!this.token,
      );
    }
    this.repaint();
  }

  private adopt(token: string | null) {
    if (this.token !== token) {
      this.delivery.abort();
      if (this.token) this.optimistic.clear();
      this.token = token;
    }
    this.controls.checkbox.checked = !!token;
  }

  private async read(initial = false) {
    if (!this.current() || this.transitions || this.disabledHere) return;
    const revision = ++this.revision;
    const rows = this.rows;
    try {
      const view = await this.store.view(
        rows.map(({ summary }) => refOf(summary)),
      );
      if (
        !this.current() ||
        revision !== this.revision ||
        rows !== this.rows ||
        this.transitions
      )
        return;
      const previous = this.token;
      this.adopt(view.token);
      this.controls.checkbox.disabled = false;
      const firstPresentation = this.hydrate(view.token, view.values);
      this.paint(view.values);
      this.initialReady();
      if (initial || previous !== view.token) {
        this.status(
          view.token ? this.pendingMessage() : previous ? turnedOff : localOnly,
        );
      }
      if (firstPresentation)
        void this.choices.settled().then(() => {
          this.sync();
        });
    } catch {
      if (!this.current() || revision !== this.revision) return;
      this.status(unavailable);
      this.initialReady();
    }
  }

  private hydrate(token: string | null, values: (boolean | null)[]) {
    if (!this.presented || !this.initialPassPending) return false;
    this.initialPassPending = false;
    if (token) this.choices.recover(token, this.rows, values);
    return true;
  }

  private changeConsent() {
    if (!this.current()) return;
    const wanted = this.controls.checkbox.checked;
    this.disabledHere = false;
    const intent = ++this.intent;
    ++this.revision;
    ++this.transitions;
    this.delivery.abort();
    this.token = null;
    this.optimistic.clear();
    this.paint();
    this.status(wanted ? "Enabling favorites sync…" : turnedOff);
    this.consent = this.consent.then(async () => {
      try {
        await this.transition(wanted, intent);
      } catch {
        if (this.current() && intent === this.intent) {
          this.controls.checkbox.checked = false;
          this.disabledHere = !wanted;
          this.status(wanted ? unavailable : disableFailure);
        }
      } finally {
        --this.transitions;
      }
      if (this.current() && intent === this.intent) {
        await this.read();
        if (wanted && this.token) this.sync();
      }
    });
  }

  private async transition(wanted: boolean, intent: number) {
    this.check();
    if (!wanted) {
      const { token } = await this.store.view([]);
      this.check();
      if (token)
        await this.store.disable(token, () => {
          this.check();
        });
      this.events.notify(true);
      return;
    }
    if (intent !== this.intent) return;
    const starred = await starredFavorites(
      this.db,
      this.selection.binding,
      this.rows,
    );
    const guard = () => {
      this.check();
      if (intent !== this.intent) throw Error("Favorites choice changed.");
    };
    guard();
    await this.store.enable(starred, guard);
    this.events.notify(true);
  }

  choose(ref: FavoriteRef, value: boolean) {
    const { checked, disabled } = this.controls.checkbox;
    if (!this.current() || (!checked && !disabled)) return;
    const saved = this.token
      ? this.intents.save(this.token, ref, value)
      : undefined;
    this.choices.enqueue(ref, { value, failed: false, saved });
  }

  private pendingMessage() {
    return this.selection.verified ? pending : cachedPending;
  }

  sync() {
    this.delivery.sync();
  }
}
