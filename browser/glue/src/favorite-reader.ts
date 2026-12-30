import type { Binding } from "./confirmed";
import { favoriteStore, type FavoriteRef } from "./favorite-store";
import { favoriteDelivery } from "./favorite-delivery";
import { favoriteEvents } from "./favorite-events";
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
type Choice = { value: boolean; failed: boolean };

export class Favorites {
  private readonly lifetime = new AbortController();
  private readonly store;
  private readonly grant;
  private readonly events;
  private rows: FavoriteRow[] = [];
  private repaint = () => {};
  private token: string | null = null;
  private revision = 0;
  private intent = 0;
  private transitions = 0;
  private consent = Promise.resolve();
  private writes = Promise.resolve();
  private optimistic = new Map<string, Choice>();
  private disabledHere = false;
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
      this.paint(view.values);
      this.initialReady();
      if (initial || previous !== view.token) {
        this.status(
          view.token ? this.pendingMessage() : previous ? turnedOff : localOnly,
        );
      }
      if (initial) this.sync();
    } catch {
      if (!this.current() || revision !== this.revision) return;
      this.status(unavailable);
      this.initialReady();
    }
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
    const key = rowKey(ref);
    const choice = { value, failed: false };
    const intent = this.intent;
    const token = this.token;
    const consent = disabled ? this.initialRead : this.consent;
    this.optimistic.set(key, choice);
    if (checked) {
      ++this.revision;
      this.status(this.pendingMessage());
    }
    this.writes = this.writes.then(async () => {
      await consent;
      if (
        !this.current() ||
        intent !== this.intent ||
        (token && this.token !== token)
      )
        return;
      if (!this.token) {
        if (this.optimistic.get(key) === choice) this.optimistic.delete(key);
        return;
      }
      const enrolled = this.token;
      const check = () => {
        this.check();
        if (this.token !== enrolled || intent !== this.intent)
          throw Error("Favorites enrollment changed.");
      };
      try {
        await this.store.choose(enrolled, ref, value, check);
        check();
        ++this.revision;
        if (this.optimistic.get(key) === choice) this.optimistic.delete(key);
        this.events.notify();
        this.sync();
      } catch {
        if (this.current() && this.optimistic.get(key) === choice) {
          choice.failed = true;
          this.status(localFailure);
          void this.read();
        }
      }
    });
  }

  private pendingMessage() {
    return this.selection.verified ? pending : cachedPending;
  }

  sync() {
    this.delivery.sync();
  }
}
