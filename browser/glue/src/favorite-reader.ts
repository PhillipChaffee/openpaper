import { favoriteStore, type FavoriteRef } from "./favorite-store";
import { favoriteDelivery, favoriteStatus } from "./favorite-delivery";
import { favoriteEvents } from "./favorite-events";
import { favoriteRevocations } from "./favorite-revocations";
import { favoriteConsent } from "./favorite-consent";
import { favoriteIntents } from "./favorite-intents";
import { favoriteChoiceQueue, type Choice } from "./favorite-choice-queue";
import {
  refOf,
  rowKey,
  type FavoriteRow,
  type Controls,
  type Selection,
} from "./favorite-local";
import { favoriteCountReadiness } from "./folio-shelf-totals-readiness";
import { csrfFor } from "./session";

export class Favorites {
  private readonly lifetime = new AbortController();
  private readonly store;
  private readonly grant;
  private readonly events;
  private readonly intents;
  private readonly revocations;
  private rows: FavoriteRow[] = [];
  private readonly updateCountReadiness = favoriteCountReadiness();
  private repaint = () => {};
  private token: string | null = null;
  private revision = 0;
  private readonly consent;
  private readonly choices;
  private optimistic = new Map<string, Choice>();
  private disabledHere = false;
  private presented = false;
  private initialPassPending = true;
  private ready = false;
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
    const refresh = () => {
      void this.read();
    };
    this.choices = this.createChoices(refresh);
    this.delivery = favoriteDelivery(db, selection, {
      verified: selection.verified,
      current: () => this.current(),
      token: () => this.availableToken(),
      status: (message) => {
        this.status(message);
      },
      pendingMessage: () => favoriteStatus.pendingFor(this.selection.verified),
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
        if (!this.current()) return;
        this.updateCountReadiness(this.rows, this.disabledHere);
        this.repaint();
        refresh();
      },
      changed: refresh,
    });
    this.revocations = favoriteRevocations(
      selection.binding,
      this.store,
      () => {
        this.events.notify(true);
      },
    );
    this.consent = this.createConsent();
  }

  private createChoices(
    refresh: () => void,
  ): ReturnType<typeof favoriteChoiceQueue> {
    return favoriteChoiceQueue(this.store, this.intents, {
      current: () => this.current(),
      token: () => this.availableToken(),
      intent: () => this.consent.intent(),
      consent: () =>
        this.controls.checkbox.disabled
          ? this.initialRead
          : this.consent.settled(),
      optimistic: this.optimistic,
      pending: () => {
        if (this.controls.checkbox.checked) {
          ++this.revision;
          this.status(favoriteStatus.pendingFor(this.selection.verified));
        }
      },
      committed: (recovered) => {
        ++this.revision;
        this.events.notify();
        // Capture the frozen assignment before delivery can acknowledge it.
        const token = this.token;
        void this.read().then(() => {
          if (!recovered && token === this.token) this.sync();
        });
      },
      failed: () => {
        this.status(favoriteStatus.localFailure);
        refresh();
      },
      superseded: refresh,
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

  private availableToken() {
    return this.token && this.revocations.marked(this.token) === false
      ? this.token
      : null;
  }

  private status(message: string) {
    if (!this.current()) return;
    this.controls.status.value = favoriteStatus.withLocalFailure(
      message,
      this.optimistic.values(),
    );
  }

  start() {
    if (!this.current()) return;
    this.controls.checkbox.onchange = () => {
      this.consent.change(this.controls.checkbox.checked, this.token);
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

  private paint(values?: (boolean | null)[], countKnown?: boolean) {
    const known = values !== undefined || this.disabledHere || countKnown;
    this.updateCountReadiness(this.rows, known);
    for (const [index, row] of this.rows.entries()) {
      const choice = this.optimistic.get(rowKey(refOf(row.summary)));
      row.favoriteChanged?.(
        choice?.value ?? values?.[index] ?? null,
        !!this.token,
        this.ready,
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
    if (!this.current() || this.consent.pending() || this.disabledHere) return;
    const revision = ++this.revision;
    const rows = this.rows;
    try {
      const view = await this.revocations.view(
        rows.map(({ summary }) => refOf(summary)),
      );
      if (
        !this.current() ||
        revision !== this.revision ||
        rows !== this.rows ||
        this.consent.pending()
      )
        return;
      const previous = this.token;
      this.adopt(view.token);
      this.choices.observe(view.authority);
      this.consent.adopted();
      this.controls.checkbox.disabled = false;
      const available = this.availableToken();
      const firstPresentation = this.hydrate(available, view.receipts);
      if (this.presented) this.ready = true;
      this.paint(view.values);
      this.initialReady();
      if (view.token && !available) this.status(favoriteStatus.unavailable);
      else if (initial || previous !== view.token) {
        this.status(
          view.token
            ? favoriteStatus.pendingFor(this.selection.verified)
            : previous
              ? favoriteStatus.turnedOff
              : favoriteStatus.localOnly,
        );
      }
      if (firstPresentation)
        void this.choices.settled().then(() => {
          this.sync();
        });
    } catch {
      if (!this.current() || revision !== this.revision) return;
      this.ready = true;
      this.paint(undefined, false);
      this.status(favoriteStatus.unavailable);
      this.initialReady();
    }
  }

  private hydrate(token: string | null, receipts: (string | null)[]) {
    if (!this.presented || !this.initialPassPending) return false;
    this.initialPassPending = false;
    this.ready = true;
    if (token) this.choices.recover(token, this.rows, receipts);
    return true;
  }

  private createConsent(): ReturnType<typeof favoriteConsent> {
    return favoriteConsent(
      {
        db: this.db,
        binding: this.selection.binding,
        store: this.store,
        revocations: this.revocations,
      },
      {
        current: () => this.current(),
        rows: () => this.rows,
        begin: (wanted) => {
          this.disabledHere = false;
          ++this.revision;
          this.delivery.abort();
          this.token = null;
          this.ready = !wanted;
          this.optimistic.clear();
          this.paint(undefined, !wanted);
          this.status(
            wanted ? "Enabling favorites sync…" : favoriteStatus.turnedOff,
          );
        },
        failed: (wanted) => {
          this.controls.checkbox.checked = false;
          this.disabledHere = !wanted;
          this.ready = true;
          this.paint(undefined, false);
          this.status(
            wanted ? favoriteStatus.unavailable : favoriteStatus.disableFailure,
          );
        },
        complete: async (wanted) => {
          await this.read();
          if (wanted && this.token) this.sync();
        },
        notify: () => {
          this.events.notify(true);
        },
      },
    );
  }

  choose(ref: FavoriteRef, value: boolean) {
    const { checked, disabled } = this.controls.checkbox;
    if (!this.current() || (!checked && !disabled)) return;
    this.choices.choose(ref, value);
  }

  sync() {
    this.delivery.sync();
  }
}
