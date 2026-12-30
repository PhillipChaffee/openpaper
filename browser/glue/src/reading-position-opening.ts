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
  prepared: boolean;
  preparation?: Promise<void>;
  deferred?: number;
  moves: number;
};

export class PositionOpening {
  private enrollment: Enrollment | undefined;
  private open = true;
  private offerRevision = 0;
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
    ++this.offerRevision;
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

  activate(token: string, deferred?: number) {
    if (this.enrollment?.token === token)
      return this.ensurePrepared(this.enrollment);
    const scope: Enrollment = {
      token,
      revision: 0,
      ready: false,
      prepared: false,
      moves: 0,
    };
    this.enrollment = scope;
    if (deferred !== undefined) {
      scope.moves = 1;
      scope.deferred = deferred;
      this.view.moving();
    }
    return this.ensurePrepared(scope);
  }

  private ensurePrepared(scope: Enrollment) {
    if (scope.prepared) return Promise.resolve();
    scope.preparation ??= this.prepare(scope)
      .then(() => {
        scope.prepared = true;
      })
      .catch((error: unknown) => {
        if (!this.enrolled(scope)) return;
        this.view.failed();
        throw error;
      })
      .finally(() => {
        delete scope.preparation;
      });
    return scope.preparation;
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
        else if (this.enrolled(scope) && scope.moves === moves)
          this.view.failed();
      })
      .catch(() => {
        if (this.enrolled(scope) && scope.moves === moves) {
          scope.prepared = false;
          this.view.failed();
        }
      });
  }

  async refresh(token: string, offer: boolean) {
    const scope = this.enrollment;
    if (!scope || scope.token !== token || !this.active(scope)) return;
    const offerRevision = this.offerRevision;
    const snapshot = await this.store.view(this.ref);
    if (!this.active(scope) || snapshot.token !== token) return;
    scope.revision = Math.max(scope.revision, snapshot.revision);
    if (!offer || !this.canOffer(scope)) return;
    const [first] = await this.store.pending(token, 1, this.ref);
    const latest = await this.store.view(this.ref);
    if (!this.active(scope)) return;
    scope.revision = Math.max(scope.revision, latest.revision);
    const offset = this.reader.current();
    if (
      !this.canOffer(scope) ||
      this.offerRevision !== offerRevision ||
      scope.revision !== snapshot.revision ||
      latest.receipt !== snapshot.receipt ||
      latest.token !== token
    )
      return;
    const waiting = first && indexKey(first) === indexKey(this.ref);
    this.reader.offer(
      waiting || snapshot.offset === offset ? null : snapshot.offset,
    );
  }
}
