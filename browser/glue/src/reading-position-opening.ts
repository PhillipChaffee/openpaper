import { indexKey } from "./reading-position-store-records";
import type { positionJournal } from "./reading-position-journal";
import type { readingPositionStore } from "./reading-position-store";
import type { PositionRef } from "./reading-position-transport";

type Store = ReturnType<typeof readingPositionStore>;
type Journal = ReturnType<typeof positionJournal>;
type Reader = { current: () => number; offer: (offset: number | null) => void };
type View = {
  enrolled: (token: string) => boolean;
  changed: () => void;
  moving: () => void;
  failed: () => void;
};
type Enrollment = {
  token: string;
  revision: number;
  ready: boolean;
  deferred?: number;
  moves: number;
};

export class PositionOpening {
  private enrollment: Enrollment | undefined;
  private open = true;
  private readonly reader: Reader;
  private readonly store: Store;
  private readonly journal: Journal;
  private readonly view: View;
  readonly ref: PositionRef;

  constructor(
    source: {
      ref: PositionRef;
      reader: Reader;
      store: Store;
      journal: Journal;
    },
    view: View,
  ) {
    this.ref = source.ref;
    this.reader = source.reader;
    this.store = source.store;
    this.journal = source.journal;
    this.view = view;
  }

  private enrolled(scope: Enrollment) {
    return this.enrollment === scope && this.view.enrolled(scope.token);
  }

  private active(scope: Enrollment) {
    return this.open && this.enrolled(scope);
  }

  private canOffer(scope: Enrollment) {
    return this.active(scope) && scope.moves === 0;
  }

  private check(scope: Enrollment) {
    if (!this.enrolled(scope))
      throw Error("Reading position enrollment changed.");
  }

  withdraw() {
    this.reader.offer(null);
  }

  reset() {
    this.enrollment = undefined;
    this.withdraw();
  }

  close() {
    this.open = false;
    this.withdraw();
  }

  async activate(token: string, deferred?: number) {
    if (this.enrollment?.token === token) return;
    const scope: Enrollment = { token, revision: 0, ready: false, moves: 0 };
    this.enrollment = scope;
    if (deferred !== undefined) this.move(deferred);
    try {
      await this.prepare(scope);
    } catch {
      if (this.enrolled(scope)) this.view.failed();
    }
  }

  private async prepare(scope: Enrollment) {
    const snapshot = await this.store.view(this.ref);
    if (!this.enrolled(scope) || snapshot.token !== scope.token) return;
    scope.revision = snapshot.revision;
    scope.ready = true;
    const recovery = this.open
      ? this.journal.recover({
          token: scope.token,
          ref: this.ref,
          current: this.reader.current,
          guard: () => {
            if (!this.active(scope)) throw Error("Article closed.");
          },
        })
      : Promise.resolve(false);
    const deferred = scope.deferred;
    delete scope.deferred;
    if (deferred !== undefined) this.record(scope, deferred);
    if (await recovery) this.view.changed();
  }

  move(offset: number) {
    const scope = this.enrollment;
    if (!this.open || !scope || !this.enrolled(scope)) return;
    ++scope.moves;
    this.withdraw();
    this.view.moving();
    if (scope.ready) this.record(scope, offset);
    else scope.deferred = offset;
  }

  private record(scope: Enrollment, offset: number) {
    const moves = scope.moves;
    void this.journal
      .record({
        token: scope.token,
        ref: this.ref,
        offset,
        revision: scope.revision,
        guard: () => {
          this.check(scope);
        },
      })
      .then((accepted) => {
        if (accepted) this.view.changed();
      })
      .catch(() => {
        if (this.enrolled(scope) && scope.moves === moves) this.view.failed();
      });
  }

  async refresh(token: string, offer: boolean) {
    const scope = this.enrollment;
    if (!scope || scope.token !== token || !this.active(scope)) return;
    const snapshot = await this.store.view(this.ref);
    if (!this.active(scope) || snapshot.token !== token) return;
    scope.revision = snapshot.revision;
    if (!offer || !this.canOffer(scope)) return;
    const [first] = await this.store.pending(token, 1, this.ref);
    if (!this.active(scope)) return;
    const offset = this.reader.current();
    if (!this.canOffer(scope)) return;
    const waiting = first && indexKey(first) === indexKey(this.ref);
    this.reader.offer(
      waiting || snapshot.offset === offset ? null : snapshot.offset,
    );
  }
}
