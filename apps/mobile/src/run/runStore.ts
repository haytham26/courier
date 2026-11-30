/**
 * The run store: the one fact the phone answers with.
 *
 * The audit's A1 finds 2.2 names it exactly - "read `GET /runs/{run_id}` and
 * `GET /shifts/{shift_id}/stops` through one run store, one fact, not three
 * caches". This module is that store. It:
 *
 *   1. **seeds the day when nothing is on the phone** (`POST /demo/runs`);
 *   2. **reads the run and its stops** through the app's one HTTP boundary;
 *   3. **caches what it read** in op-sqlite, so the phone answers the same way
 *      offline (the cache) and online (a refresh);
 *   4. **records every delivery mark** into the local event log, so the outbox
 *      can send it later - this store's write path is the only one;
 *   5. **asks the outbox to send it now**, because a delivery the phone holds
 *      and does not send is the audit's A1 in miniature. The flush is the
 *      construction site's own (`apiSyncTransport` over the session's client),
 *      and the answers it brings back are the courier's (`src/sync/syncAnswers`).
 *
 * **The seed reason.** The backend keeps three days apart - `e2e` (the CI
 * job's), `demo` (a founder's phone), `dev` (a developer's local run) - and
 * the store asks for the one this build is: the CI E2E APK is the only build
 * with `EXPO_PUBLIC_E2E=1` (the flag the design lab, the compatibility screen
 * and the mock auth reader are gated by), so it seeds `e2e`; every other
 * build, local development included, seeds `dev`. `demo` is deliberately not
 * chosen by a build flag: it is the founder's demo phone, wired when that
 * build exists, so no development phone can overwrite the day a demo shows.
 *
 * **Why the marks are two facts and not one.** A mark is written into the
 * event log (the delivery the server must learn) and into the run cache (the
 * mark the courier sees). The log is append-only and server-bound: it has no
 * way to say "that delivery did not happen" - ADR-014's correction is a new
 * event with a new id, and the contract has no kind for a taken-back mark -
 * while the mark the courier sees can be taken back. The undo therefore takes
 * the mark off the run and the event back out of the log while the server has
 * not stored it; a stored delivery cannot be unsent by the phone, by design.
 *
 * **Why a driver swap starts clean.** The run cache holds the day and the
 * marks on close, so the next courier on one phone never sees another
 * courier's day. The event log is untouched by a close: the deliveries the
 * courier made are the record, and losing them is the one outcome that is
 * worse than sending them later.
 */
import { errorMessage } from '@/lib/errors';
import type { EventLog } from '@/sync/eventLog';
import { newEventId } from '@/sync/eventId';

import { e2eDay } from './dayForThisBuild';

import type {
  ApiFailure,
  DeliveredMark,
  MarkStore,
  RouteOrderEntry,
  RunApi,
  RunCache,
  RunLoad,
  RunSnapshot,
  SeedReason,
} from './types';

export interface RunStoreDeps {
  /** The app's one HTTP boundary to the API. */
  client: RunApi;
  /** What the phone keeps of the day. */
  cache: RunCache;
  /** The event log the courier's deliveries are recorded in. */
  events: EventLog;
  /** The reason this build seeds the day with. */
  reason: SeedReason;
  /**
   * Sends what the log holds, when the store has just recorded a delivery.
   *
   * The shift is the run's own, because the batch endpoint is the shift's: the
   * store knows it after it has read the day, and a mark cannot exist before
   * that. The flush is called after every mark, and it must not throw - a
   * delivery that cannot send now stays in the log, which is the one outcome
   * the design must never lose.
   */
  flush?: (shiftId: string) => Promise<void>;
  /** The connections the construction site holds, released when the run ends. */
  release?: () => Promise<void>;
  /** The clock, for the moment of a delivery. The phone's, by default. */
  clock?: () => number;
}

/** The reason this build seeds the day with: the CI E2E job's, or a developer's. */
export function seedReasonForBuild(e2eFlag: string | undefined): SeedReason {
  return e2eFlag === '1' ? 'e2e' : 'dev';
}

export class RunStore implements MarkStore {
  private readonly cache: RunCache;

  private readonly events: EventLog;

  private readonly client: RunApi;

  private readonly reason: SeedReason;

  private readonly release: (() => Promise<void>) | undefined;

  /** The seams this store takes its answers through, kept for the write path. */
  private readonly deps: RunStoreDeps;

  private readonly clock: () => number;

  constructor(deps: RunStoreDeps) {
    this.deps = deps;
    this.client = deps.client;
    this.cache = deps.cache;
    this.events = deps.events;
    this.reason = deps.reason;
    this.release = deps.release;
    this.clock = deps.clock ?? (() => Date.now());
  }

  /**
   * The day the courier works: the cache answers first, so the phone has an
   * answer before the network does, and the network is only asked for what
   * the phone does not have (the first launch, when it seeds).
   *
   * The E2E build has no server to ask, so it answers with the mock run's own
   * day once the network has said it cannot answer - the flows drive the real
   * screens, and a screen with no stops is a flow with nothing to walk. Every
   * other build answers with the failure it got: a courier on a dead stretch
   * of Canterbury is told there is no day yet, not shown yesterday's.
   */
  async load(): Promise<RunLoad> {
    // BUG-172: the WHOLE load goes through reported(), the cache read
    // included - a handle closed under the session throws there too, and the
    // wrapper turns it into a named failure instead of a rejection.
    return this.reported(
      (async () => {
        const cached = await this.cache.read();
        if (cached !== null) {
          return { status: 'ok' as const, source: 'cache' as const, snapshot: cached };
        }
        // The E2E build has no server to ask, so it answers with its own day
        // straight away instead of spending a network timeout discovering that.
        // The order matters on the device: the flows walk the screen the moment it
        // opens, and a day that arrives after a tap is a day the flow never saw
        // (the api-35 leg of run 41172592416 lost `today-go` that way).
        if (this.reason === 'e2e') {
          const day = e2eDay();
          await this.cache.write(day);
          return { status: 'ok' as const, source: 'cache' as const, snapshot: day };
        }
        return this.readThrough(cached);
      })(),
    );
  }

  /** The day the courier works, fresh: the network is always asked. */
  async refresh(): Promise<RunLoad> {
    return this.reported(
      (async () => this.readThrough(await this.cache.read()))(),
    );
  }

  /**
   * Names a failed load on the console, so the emulator's logcat says WHY the
   * screens show no day. Run 41433310746's a1 failure left the device log
   * silent: the today screen rendered 0/0 with no `today-go`, and nothing on
   * the phone or in the job said whether the seed was refused (unauthorized),
   * unreachable (offline) or refused by the server - the CI dump has to be
   * able to read it from the device's own log.
   *
   * BUG-172: this also answers a load that THREW, never a rejection. Run
   * 41491440450's a1 run had the API answer the seed and both reads (200s in
   * the stack logs) and the screen still got no day with no log line: the
   * cache write threw after the auth-keyed remount had closed the shared
   * op-sqlite handle under the new session, and neither this wrapper nor the
   * screen's effect caught the rejection. load()/refresh() therefore never
   * reject - a throw is named here and answered as a failure.
   */
  private reported(load: Promise<RunLoad>): Promise<RunLoad> {
    return load.then(
      (answer) => {
        if (answer.status !== 'ok') {
          const detail = 'message' in answer ? ` - ${answer.message}` : '';
          console.warn(`run: the day did not load (${answer.status}${detail})`);
        }
        return answer;
      },
      (error: unknown) => {
        const message = errorMessage(error);
        console.warn(
          `run: the day did not load (server - the phone could not keep the day: ${message})`,
        );
        return { status: 'server', message: `the phone could not keep the day: ${message}`, snapshot: null };
      },
    );
  }

  /**
   * Records the delivery the courier just made: the event the outbox will
   * send, and the mark the run carries. The same stop marked twice keeps one
   * of each, so a reflex press is not two deliveries.
   */
  async markDelivered(stop: { id: string; sequence: number }): Promise<void> {
    const already = await this.cache.markOf(stop.id);
    if (already !== null) {
      return;
    }
    const at = this.clock();
    // BUG-176: a contract-valid uuid - the API parses the id as one and
    // refuses the whole batch with a 422 otherwise (run 41541777473).
    const eventId = newEventId();
    await this.events.record({
      id: eventId,
      stopId: stop.id,
      kind: 'delivered',
      occurredAt: new Date(at).toISOString(),
    });
    await this.cache.markDelivered({ stopId: stop.id, sequence: stop.sequence, at, eventId });

    // The delivery is in the log, so the outbox is asked to send it now. This
    // is what makes a courier's mark leave the phone rather than sitting in a
    // log nobody flushes (the audit's A1: the app does not sync). The batch
    // endpoint is the shift's, so the shift is the run's own - the one the
    // phone has already read, because a mark cannot exist before the day does.
    // A failure to send leaves the event in the log: the delivery is recorded
    // and the phone carries it, which is the one outcome the design must never
    // lose, so this call is not allowed to throw the mark away.
    const flush = this.deps.flush;
    if (flush) {
      const shift = await this.shiftId();
      if (shift !== null) {
        await flush(shift);
      }
    }
  }

  /** Takes the stop back: the mark leaves the run, and the event leaves with it. */
  async undoDelivered(stopId: string): Promise<void> {
    const mark = await this.cache.markOf(stopId);
    if (mark === null) {
      return;
    }
    await this.cache.undoDelivered(stopId);
    await this.events.forget(mark.eventId);
  }

  /** The marks this run carries, in delivery order. */
  async deliveredMarks(): Promise<DeliveredMark[]> {
    return this.cache.deliveredMarks();
  }

  /**
   * Records a delivery that failed, with the reason the courier chose (queue
   * 4b, ADR-023).
   *
   * The event carries the reason so the outbox sends it and the office can ask
   * why - the server's own rule refuses a `failed` event with no reason, and a
   * refusal there takes the whole batch with it, so the phone refuses it here
   * first and names why. A stop the run already holds delivered stays
   * delivered: a delivery the courier made is a delivery the office will hear
   * about, and the failed write does not take its place.
   */
  async markFailed(
    stop: { id: string; sequence: number },
    outcome: { reason: string; utterance?: string },
  ): Promise<void> {
    const reason = outcome.reason.trim();
    if (reason.length === 0) {
      throw new Error(`a failed delivery carries its reason, and stop ${stop.id} has none`);
    }
    const already = await this.cache.markOf(stop.id);
    if (already !== null) {
      return;
    }
    const at = this.clock();
    // BUG-176: a contract-valid uuid - the API parses the id as one and
    // refuses the whole batch with a 422 otherwise (run 41541777473).
    const eventId = newEventId();
    await this.events.record({
      id: eventId,
      stopId: stop.id,
      kind: 'failed',
      reason,
      occurredAt: new Date(at).toISOString(),
      ...(outcome.utterance === undefined ? {} : { utterance: outcome.utterance }),
    });
    await this.cache.markDelivered({ stopId: stop.id, sequence: stop.sequence, at, eventId, outcome: 'failed' });

    // The delivery is in the log, so the outbox is asked to send it now - the
    // same reason a mark is: a failed delivery the phone holds and does not
    // send is the audit's A1 in miniature (the office never learns the
    // parcel came back).
    const flush = this.deps.flush;
    if (flush) {
      const shift = await this.shiftId();
      if (shift !== null) {
        await flush(shift);
      }
    }
  }

  /**
   * Applies the order the server's solver worked out to the day the phone
   * holds (queue 4.2), and answers whether the phone now carries it.
   *
   * The server stores the re-planned ROUTE, not the stops' own `seq`, so a
   * later `getRun`/`getStops` answers the very order the phone already had:
   * the reopt's answer is the only place a new order exists, and this store is
   * the only write path the day has (A1). Applying it is therefore the phone's
   * own act on its own copy - the stops the courier already delivered are still
   * delivered, and nothing is added or dropped.
   *
   * An order that does not cover the day's own stops exactly is refused: a
   * half order would silently take a stop off a courier's day, which is the
   * one outcome the design must never produce.
   */
  async applyRouteOrder(order: readonly RouteOrderEntry[]): Promise<boolean> {
    const cached = await this.cache.read();
    if (cached === null) {
      console.warn('run: the solver\u2019s order could not be applied - there is no day on the phone');
      return false;
    }
    const place = new Map(order.map((entry) => [entry.stopId, entry.sequence]));
    if (place.size !== order.length || order.length !== cached.stops.length) {
      console.warn('run: the solver\u2019s order was refused - it does not cover this run\u2019s own stops');
      return false;
    }
    if (cached.stops.some((stop) => !place.has(stop.id))) {
      console.warn('run: the solver\u2019s order was refused - it names a stop this run does not have');
      return false;
    }
    // The order and the sequence are one fact: a pin numbered in the order the
    // courier now drives. A gap or a zero from a server quirk would make the
    // day contradict its own list, so the places are the answer's own.
    const reordered = cached.stops
      .map((stop) => ({ stop, place: place.get(stop.id) ?? 0 }))
      .sort((left, right) => left.place - right.place)
      .map((entry, index) => ({ ...entry.stop, seq: index + 1 }));
    await this.cache.write({ run: cached.run, stops: reordered });
    return true;
  }

  /**
   * The shift this run belongs to, or null before the day has been read.
   *
   * The batch endpoint is the shift's own, so the outbox needs it to send: the
   * store reads it from the day it already holds rather than from the network,
   * because a courier's mark exists because the day does.
   */
  async shiftId(): Promise<string | null> {
    const cached = await this.cache.read();
    return cached?.run.shift_id ?? null;
  }

  /**
   * The run is over: the day leaves the phone so the next courier starts
   * clean, and the connections the construction site held are released.
   */
  async close(): Promise<void> {
    await this.cache.clear();
    await this.cache.close();
    if (this.release !== undefined) {
      await this.release();
    }
  }

  /** Reads the day through the network, and caches what it read. */
  private async readThrough(cached: RunSnapshot | null): Promise<RunLoad> {
    let runId = cached?.run.id;
    let shiftId = cached?.run.shift_id;
    if (runId === undefined || shiftId === undefined) {
      const seeded = await this.client.seedDemoRun(this.reason);
      if (seeded.status !== 'ok') {
        return answerFailure(seeded, cached);
      }
      runId = seeded.data.run_id;
      shiftId = seeded.data.shift_id;
    }

    const run = await this.client.getRun(runId);
    if (run.status !== 'ok') {
      return answerFailure(run, cached);
    }
    const stops = await this.client.getStops(shiftId);
    if (stops.status !== 'ok') {
      return answerFailure(stops, cached);
    }

    const snapshot: RunSnapshot = { run: run.data, stops: stops.data };
    await this.cache.write(snapshot);
    return { status: 'ok', source: 'network', snapshot };
  }
}

/** What the store answers a failure with: the failure, and whatever day it holds. */
function answerFailure(failure: ApiFailure, snapshot: RunSnapshot | null): RunLoad {
  if (failure.status === 'unauthorized') {
    return { status: 'unauthorized', snapshot };
  }
  if (failure.status === 'offline') {
    return { status: 'offline', snapshot };
  }
  return { status: 'server', message: failure.message, snapshot };
}
