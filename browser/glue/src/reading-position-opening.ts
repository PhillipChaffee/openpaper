import type { PositionReader } from "./reading-position-prompt";
import { indexKey } from "./reading-position-store-records";
import type { positionJournal } from "./reading-position-journal";
import type { readingPositionStore } from "./reading-position-store";
import type { PositionRef } from "./reading-position-transport";

type Store = ReturnType<typeof readingPositionStore>;
type Journal = ReturnType<typeof positionJournal>;
type Snapshot = Awaited<ReturnType<Store["view"]>>;
export type PreparedPosition = {
  ref: PositionRef;
  token: string;
  revision: number;
};
type Reader = Parameters<PositionReader["connect"]>[1];
type View = {
  enrolled: (token: string) => boolean;
  changed: () => void;
  moving: () => void;
  failed: () => void;
};
type Enrollment = {
  token: string;
  revision?: number;
  prepared: boolean;
  preparation?: Promise<void>;
  moves: number;
};
type Offer = { revision: number; offset: number };

/** Read the exact local enrollment, authority and recovery fence before exposing the text.
 * @param ref - Independently verified document and scalar length.
 * @param view - Local preparation operations for the selected library.
 * @param view.store - Durable position authority.
 * @param view.journal - Independent movement recovery journal.
 * @param view.token - Current and unrevoked enrollment.
 * @param view.failed - Visible local preparation failure.
 * @returns A captured checkpoint when consent and storage agree.
 */
export async function preparePositionSnapshot(
  ref: PositionRef,
  view: {
    store: Store;
    journal: Journal;
    token: () => string | null;
    failed: () => void;
  },
): Promise<PreparedPosition | undefined> {
  const token = view.token();
  if (!token) return undefined;
  try {
    const snapshot = await view.store.view(ref);
    if (snapshot.token !== token || view.token() !== token) return undefined;
    const ready = await view.journal.prepare({
      token,
      ref,
      guard: () => {
        if (view.token() !== token)
          throw Error("Reading position enrollment changed.");
      },
    });
    return ready ? { ref, token, revision: snapshot.revision } : undefined;
  } catch {
    view.failed();
    return undefined;
  }
}

export class PositionOpening {
  private enrollment: Enrollment | undefined;
  private open = true;
  private offerRevision = 0;
  private offered: Offer | undefined;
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

  canCapture() {
    const scope = this.enrollment;
    return !!scope && scope.revision !== undefined && this.active(scope);
  }

  flush() {
    if (this.open) this.reader.current();
  }

  private check(scope: Enrollment) {
    if (!this.enrolled(scope))
      throw Error("Reading position enrollment changed.");
  }

  withdraw() {
    ++this.offerRevision;
    this.offered = undefined;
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

  subscription(current: () => boolean, closed: () => void) {
    return {
      enrolled: () => current() && this.canCapture(),
      move: (offset: number) => {
        if (current()) this.move(offset);
      },
      stop: () => {
        if (!current()) return;
        this.close();
        closed();
      },
    };
  }

  activate(token: string, revision?: number) {
    if (this.enrollment?.token === token)
      return this.ensurePrepared(this.enrollment);
    const scope: Enrollment = {
      token,
      prepared: false,
      moves: 0,
    };
    this.enrollment = scope;
    if (revision !== undefined) this.enable(scope, revision);
    return this.ensurePrepared(scope);
  }

  private enable(scope: Enrollment, revision: number) {
    if (!this.active(scope)) return;
    this.flush();
    if (this.active(scope)) scope.revision = revision;
  }

  private ensurePrepared(scope: Enrollment) {
    if (scope.prepared) return Promise.resolve();
    scope.preparation ??= this.prepare(scope)
      .then(() => {
        scope.prepared = scope.revision !== undefined && this.active(scope);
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
    const { token } = scope;
    const guard = () => {
      if (!this.active(scope)) throw Error("Article closed.");
    };
    if (scope.revision === undefined) {
      const snapshot = await this.store.view(this.ref);
      if (!this.active(scope) || snapshot.token !== token) return;
      if (!(await this.journal.prepare({ token, ref: this.ref, guard })))
        return;
      this.enable(scope, snapshot.revision);
    }
    if (!this.active(scope)) return;
    if (
      await this.journal.recover({
        token,
        ref: this.ref,
        current: this.reader.bookmark ?? this.reader.current,
        guard,
      })
    )
      this.view.changed();
  }

  move(offset: number) {
    const scope = this.enrollment;
    if (!scope || !this.active(scope) || scope.revision === undefined) return;
    ++scope.moves;
    this.withdraw();
    this.record(scope, scope.revision, offset);
    this.view.moving();
  }

  private record(scope: Enrollment, revision: number, offset: number) {
    const moves = scope.moves;
    void this.journal
      .record({
        token: scope.token,
        ref: this.ref,
        offset,
        revision,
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

  async refresh(token: string, offer: boolean, guard?: () => void) {
    const scope = this.enrollment;
    if (!scope || scope.token !== token || !this.active(scope)) return;
    const offerRevision = this.offerRevision;
    const snapshot = await this.store.view(this.ref);
    if (!this.learn(scope, snapshot)) return;
    if ((!offer && !this.offered) || !this.canOffer(scope)) return;
    const [first] = await this.store.pending(token, 1, this.ref);
    const latest = await this.store.view(this.ref);
    if (!this.learn(scope, latest)) return;
    const offset = this.reader.current();
    if (!this.canOffer(scope) || this.offerRevision !== offerRevision) return;
    if (!this.consistent(scope, snapshot, latest)) return;
    const waiting = !!first && indexKey(first) === indexKey(this.ref);
    const target =
      waiting || snapshot.offset === offset ? null : snapshot.offset;
    guard?.();
    this.present(snapshot.revision, target, offer);
  }

  private learn(scope: Enrollment, snapshot: Snapshot) {
    if (!this.active(scope) || scope.revision === undefined) return false;
    if (snapshot.token !== scope.token) {
      this.withdraw();
      return false;
    }
    scope.revision = Math.max(scope.revision, snapshot.revision);
    return true;
  }

  private consistent(scope: Enrollment, snapshot: Snapshot, latest: Snapshot) {
    if (
      scope.revision === snapshot.revision &&
      latest.receipt === snapshot.receipt
    )
      return true;
    if (
      this.offered &&
      (latest.revision !== this.offered.revision ||
        latest.receipt !== snapshot.receipt)
    )
      this.withdraw();
    return false;
  }

  private present(revision: number, target: number | null, offer: boolean) {
    if (!offer) {
      if (
        this.offered &&
        (this.offered.revision !== revision || this.offered.offset !== target)
      )
        this.withdraw();
      return;
    }
    if (target === null) this.withdraw();
    else if (
      this.offered?.revision !== revision ||
      this.offered.offset !== target
    ) {
      this.offered = { revision, offset: target };
      this.reader.offer(target);
    }
  }
}
