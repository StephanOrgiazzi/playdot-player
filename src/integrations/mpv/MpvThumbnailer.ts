import { invoke } from "@tauri-apps/api/core";
import { Deferred, Effect, Fiber, Option, Queue, Schedule, Schema } from "effect";
import { createMpvThumbnailConfig, getMpvLoadOptionsForSource, isMpvNetworkSource } from "./config";
import { command, destroy, getProperty, init, type MpvObservedPropertyEvent } from "./libmpv-api";
import { ThumbnailCache } from "./ThumbnailCache";

// tauri-plugin-libmpv keys native mpv handles by windowLabel.
const THUMBNAIL_WINDOW_LABEL = "thumbnail-worker";
const COLOR_PRIMARIES_PROPERTY = "video-params/primaries";
const EXACT_SEEK_DELAY_MS = 120;
// Every network seek opens a connection, so wait for the pointer to settle.
const NETWORK_SEEK_DELAY_MS = 80;
const FRAME_POLL_INTERVAL_MS = 18;
const LOCAL_FRAME_TIMEOUT_MS = 720;
const NETWORK_FRAME_TIMEOUT_MS = 6000;

const framePollSchedule = (source: string) => {
  const timeout = isMpvNetworkSource(source) ? NETWORK_FRAME_TIMEOUT_MS : LOCAL_FRAME_TIMEOUT_MS;
  return Schedule.spaced(FRAME_POLL_INTERVAL_MS).pipe(
    Schedule.upTo({ times: Math.floor(timeout / FRAME_POLL_INTERVAL_MS) - 1 }),
  );
};

const ThumbnailTarget = Schema.Struct({
  rawPath: Schema.String,
  width: Schema.Finite,
  height: Schema.Finite,
});

interface ThumbnailTarget extends Schema.Schema.Type<typeof ThumbnailTarget> {}

type ThumbnailSeek = {
  seconds: number;
  exact: boolean;
};

type PendingSeek = ThumbnailSeek & { requestId: number };

type WorkerState =
  | { readonly status: "stopped" }
  | {
      readonly status: "starting";
      readonly source: string;
      readonly target: ThumbnailTarget;
      readonly mpvInitialized: boolean;
    }
  | { readonly status: "ready"; readonly source: string; readonly target: ThumbnailTarget };

type HoverState =
  | { readonly status: "inactive" }
  | { readonly status: "active"; readonly id: number; readonly pending: PendingSeek | null };

type ThumbnailListener = (url: string) => void;

type Wakeup = Deferred.Deferred<void> | undefined;

type ReconcileStep =
  | { readonly kind: "shutdown" }
  | { readonly kind: "prewarm"; readonly source: string }
  | { readonly kind: "render"; readonly seek: PendingSeek };

class ThumbnailError extends Schema.TaggedError<ThumbnailError>()("MpvThumbnailer.Error", {
  operation: Schema.String,
  cause: Schema.Defect(),
}) {
  override get message(): string {
    return this.cause instanceof Error && this.cause.message
      ? this.cause.message
      : `Thumbnail ${this.operation} failed`;
  }
}

const attempt = Effect.fn("MpvThumbnailer.attempt")(
  <A>(operation: string, task: () => Promise<A>): Effect.Effect<A, ThumbnailError> =>
    Effect.tryPromise({
      try: task,
      catch: (cause) => new ThumbnailError({ operation, cause }),
    }),
);

const reportError = (error: ThumbnailError): Effect.Effect<void> =>
  Effect.logError(`Thumbnail ${error.operation} failed`, error.cause);

const ignoreFailure = <A>(effect: Effect.Effect<A, ThumbnailError>): Effect.Effect<void> =>
  effect.pipe(
    Effect.matchEffect({
      onFailure: reportError,
      onSuccess: () => Effect.void,
    }),
  );

// The main player has already probed the source; reuse its colour primaries so the worker
// knows whether it needs HDR tone-mapping before it decodes anything. Null means the main
// player cannot vouch for this source yet.
const readIsHdrSource = (source: string): Effect.Effect<boolean | null> =>
  Effect.all([
    attempt("source path read", () => getProperty("path", "string")),
    attempt("colour primaries read", () => getProperty(COLOR_PRIMARIES_PROPERTY, "string")),
  ]).pipe(
    Effect.map(([path, primaries]) =>
      path === source && primaries !== null ? primaries === "bt.2020" : null,
    ),
    Effect.catch((error) => reportError(error).pipe(Effect.as(null))),
  );

// A frame still being decoded for an earlier seek can land after the next one was requested.
const readIsSeekSettled = (): Effect.Effect<boolean> =>
  attempt("seek state read", () => getProperty("seeking", "flag", THUMBNAIL_WINDOW_LABEL)).pipe(
    Effect.map((seeking) => seeking === false),
    Effect.catch((error) => reportError(error).pipe(Effect.as(false))),
  );

const decodeThumbnailTarget = Schema.decodeUnknownEffect(ThumbnailTarget);
const decodeFrame = Schema.decodeUnknownEffect(Schema.instanceOf(ArrayBuffer));

export class MpvThumbnailer {
  private source: string | null = null;
  private worker: WorkerState = { status: "stopped" };
  private hover: HoverState = { status: "inactive" };
  private readonly listeners = new Set<ThumbnailListener>();
  private currentUrl = "";
  private nextRequestId = 0;
  private prewarmRequested = false;
  private readonly cache = new ThumbnailCache();
  private delayedSeekFiber: Fiber.Fiber<void> | null = null;
  private readonly wakeups = Effect.runSync(Queue.unbounded<Wakeup>());

  constructor() {
    Effect.runFork(this.reconcileWorker());
  }

  subscribe(listener: ThumbnailListener): () => void {
    this.listeners.add(listener);
    listener(this.currentUrl);
    return () => {
      this.listeners.delete(listener);
    };
  }

  setSource(source: string | null): void {
    if (source === this.source) {
      return;
    }

    this.source = source;
    this.prewarmRequested = false;
    this.clear();
    this.cache.clear();
    this.reconcile();
  }

  observe(event: MpvObservedPropertyEvent): boolean {
    if (event.name !== COLOR_PRIMARIES_PROPERTY) {
      return false;
    }

    if (event.data) {
      this.prewarm();
    }
    return true;
  }

  /** Starts the worker before the first hover. Network sources stay lazy: it opens a connection. */
  prewarm(): void {
    if (!this.source || isMpvNetworkSource(this.source)) {
      return;
    }

    this.prewarmRequested = true;
    this.reconcile();
  }

  request(seconds: number): void {
    if (!this.source || !Number.isFinite(seconds)) {
      return;
    }

    const normalizedSeconds = Math.max(0, seconds);
    const id = ++this.nextRequestId;
    const cached = this.cache.get(normalizedSeconds);
    const keyframeSeek = { seconds: normalizedSeconds, exact: false, requestId: id };
    this.interruptDelayedSeek();
    this.hover = { status: "active", id, pending: null };
    if (cached) {
      this.emit(cached.url);
    }
    if (cached?.isFinal) {
      return;
    }
    // Exact frames need the data since the previous keyframe, too much to download per hover.
    if (isMpvNetworkSource(this.source)) {
      this.scheduleSeek(keyframeSeek, NETWORK_SEEK_DELAY_MS);
      return;
    }

    if (!cached) {
      this.hover = { status: "active", id, pending: keyframeSeek };
      this.reconcile();
    }
    this.scheduleSeek({ ...keyframeSeek, exact: true }, EXACT_SEEK_DELAY_MS);
  }

  clear(): void {
    this.hover = { status: "inactive" };
    this.interruptDelayedSeek();
    this.emit("");
  }

  async stop(): Promise<void> {
    this.setSource(null);
    const reconciled = Deferred.makeUnsafe<void>();
    Queue.offerUnsafe(this.wakeups, reconciled);
    await Effect.runPromise(Deferred.await(reconciled));
  }

  private emit(url: string): void {
    if (url === this.currentUrl) {
      return;
    }

    this.currentUrl = url;
    for (const listener of this.listeners) {
      listener(url);
    }
  }

  private isCurrentRequest(requestId: number): boolean {
    return this.hover.status === "active" && this.hover.id === requestId;
  }

  private scheduleSeek(seek: PendingSeek, delayMs: number): void {
    const fiber = Effect.runFork(
      Effect.sync(() => {
        if (this.delayedSeekFiber === fiber) {
          this.delayedSeekFiber = null;
        }
        if (this.hover.status !== "active" || this.hover.id !== seek.requestId) {
          return;
        }
        this.hover = {
          ...this.hover,
          pending: seek,
        };
        this.reconcile();
      }).pipe(Effect.delay(delayMs)),
    );
    this.delayedSeekFiber = fiber;
  }

  private interruptDelayedSeek(): void {
    if (this.delayedSeekFiber) {
      Effect.runFork(Fiber.interrupt(this.delayedSeekFiber));
      this.delayedSeekFiber = null;
    }
  }

  private workerNeedsShutdown(): boolean {
    return (
      this.worker.status === "starting" ||
      (this.worker.status === "ready" && this.worker.source !== this.source)
    );
  }

  private takePendingSeek(): PendingSeek | null {
    if (this.hover.status !== "active" || !this.hover.pending || !this.source) {
      return null;
    }

    const pending = this.hover.pending;
    this.hover = { ...this.hover, pending: null };
    return pending;
  }

  private reconcile(): void {
    Queue.offerUnsafe(this.wakeups, undefined);
  }

  private nextReconcileStep(): ReconcileStep | null {
    if (this.workerNeedsShutdown()) {
      return { kind: "shutdown" };
    }

    const seek = this.takePendingSeek();
    if (seek) {
      return { kind: "render", seek };
    }

    const shouldPrewarm = this.prewarmRequested && this.worker.status === "stopped";
    this.prewarmRequested = false;
    return shouldPrewarm && this.source ? { kind: "prewarm", source: this.source } : null;
  }

  private reconcileWorker(): Effect.Effect<never> {
    return Effect.forever(
      Queue.takeAll(this.wakeups).pipe(
        Effect.flatMap((wakeups) =>
          this.reconcileLoop().pipe(
            Effect.catchCause((cause) => Effect.logError("Thumbnail reconciliation failed", cause)),
            Effect.andThen(
              Effect.forEach(
                wakeups,
                (reconciled) =>
                  reconciled ? Deferred.succeed(reconciled, undefined) : Effect.void,
                { discard: true },
              ),
            ),
          ),
        ),
      ),
    );
  }

  private readonly reconcileLoop = Effect.fn("MpvThumbnailer.reconcile")(() =>
    Effect.gen({ self: this }, function* () {
      let step = this.nextReconcileStep();
      while (step) {
        if (step.kind === "shutdown") {
          yield* this.shutdownWorker();
        } else if (step.kind === "prewarm") {
          yield* ignoreFailure(this.prewarmWorker(step.source));
        } else {
          const { seek } = step;
          const url = yield* this.renderFrame(seek).pipe(
            Effect.catch((error) => reportError(error).pipe(Effect.as(null))),
          );
          if (url && this.isCurrentRequest(seek.requestId)) {
            this.emit(url);
          }
        }
        step = this.nextReconcileStep();
      }
    }),
  );

  // Without known colours the worker would have to guess HDR for the whole file, so skip it.
  private readonly prewarmWorker = Effect.fn("MpvThumbnailer.prewarmWorker")(
    (source: string): Effect.Effect<void, ThumbnailError> =>
      Effect.gen({ self: this }, function* () {
        const isHdrSource = yield* readIsHdrSource(source);
        if (isHdrSource === null || source !== this.source) {
          return;
        }

        const seek: ThumbnailSeek = { seconds: 0, exact: false };
        const target = yield* this.startWorker(source, seek, isHdrSource);
        yield* this.awaitFrame(source, target, seek, true);
      }),
  );

  private readonly renderFrame = Effect.fn("MpvThumbnailer.renderFrame")(
    (pending: PendingSeek): Effect.Effect<string | null, ThumbnailError> =>
      Effect.gen({ self: this }, function* () {
        const source = this.source;
        if (!source) {
          return null;
        }

        let target: ThumbnailTarget;
        let isSettled = true;
        if (this.worker.status === "ready") {
          target = this.worker.target;
          isSettled = yield* readIsSeekSettled();
          yield* attempt("frame discard", () =>
            invoke("discard_thumbnail_frame", { rawPath: target.rawPath }),
          );
          yield* attempt("seek", () =>
            command(
              "seek",
              [pending.seconds, pending.exact ? "absolute+exact" : "absolute+keyframes"],
              THUMBNAIL_WINDOW_LABEL,
            ),
          );
        } else {
          // Tone-map when unsure: a wasted pass beats a washed-out frame.
          const isHdrSource = (yield* readIsHdrSource(source)) ?? true;
          target = yield* this.startWorker(source, pending, isHdrSource);
        }

        return yield* this.awaitFrame(source, target, pending, isSettled);
      }),
  );

  private isWorkerCurrent(): boolean {
    return this.worker.status === "ready" && this.worker.source === this.source;
  }

  private readonly awaitFrame = Effect.fn("MpvThumbnailer.awaitFrame")(
    (
      source: string,
      target: ThumbnailTarget,
      seek: ThumbnailSeek,
      isSettled: boolean,
    ): Effect.Effect<string | null, ThumbnailError> =>
      Effect.gen({ self: this }, function* () {
        const pollFrame = Effect.gen({ self: this }, function* () {
          // Keep waiting when the pointer leaves: the frame is cached for the next hover.
          if (!this.isWorkerCurrent()) {
            return Option.some<string | null>(null);
          }

          const framePayload = yield* attempt("frame read", () =>
            invoke<ArrayBuffer>("take_thumbnail_frame", { rawPath: target.rawPath }),
          );
          const frame = yield* decodeFrame(framePayload).pipe(
            Effect.mapError(
              (cause) => new ThumbnailError({ operation: "frame response decoding", cause }),
            ),
          );
          if (frame.byteLength === 0) {
            return Option.none<string | null>();
          }

          // The source can change during the read; its cache has then already been cleared.
          return Option.some(
            this.isWorkerCurrent()
              ? this.cache.store(
                  seek.seconds,
                  frame,
                  isSettled && (seek.exact || isMpvNetworkSource(source)),
                )
              : null,
          );
        });

        const result = yield* pollFrame.pipe(
          Effect.repeat({
            schedule: framePollSchedule(source),
            until: Option.isSome,
          }),
          Effect.delay(FRAME_POLL_INTERVAL_MS),
        );
        return Option.getOrNull(result);
      }),
  );

  private readonly startWorker = Effect.fn("MpvThumbnailer.startWorker")(
    (
      source: string,
      initialSeek: ThumbnailSeek,
      isHdrSource: boolean,
    ): Effect.Effect<ThumbnailTarget, ThumbnailError> =>
      Effect.gen({ self: this }, function* () {
        const targetPayload = yield* attempt("target creation", () =>
          invoke<ThumbnailTarget>("create_thumbnail_target"),
        );
        const target = yield* decodeThumbnailTarget(targetPayload).pipe(
          Effect.mapError(
            (cause) => new ThumbnailError({ operation: "target response decoding", cause }),
          ),
        );
        this.worker = { status: "starting", source, target, mpvInitialized: false };

        const config = createMpvThumbnailConfig(target, initialSeek, isHdrSource);
        yield* attempt("worker initialization", () => init(config, THUMBNAIL_WINDOW_LABEL));
        this.worker = { status: "starting", source, target, mpvInitialized: true };

        const loadOptions = getMpvLoadOptionsForSource(source, "thumbnail");
        yield* attempt("media loading", () =>
          command(
            "loadfile",
            loadOptions ? [source, "replace", -1, loadOptions] : [source],
            THUMBNAIL_WINDOW_LABEL,
          ),
        );
        this.worker = { status: "ready", source, target };
        return target;
      }),
  );

  private readonly shutdownWorker = Effect.fn("MpvThumbnailer.shutdownWorker")(() =>
    Effect.gen({ self: this }, function* () {
      const worker = this.worker;
      this.worker = { status: "stopped" };
      if (worker.status === "stopped") {
        return;
      }

      if (worker.status === "ready" || worker.mpvInitialized) {
        yield* ignoreFailure(attempt("worker shutdown", () => destroy(THUMBNAIL_WINDOW_LABEL)));
      }
      yield* ignoreFailure(
        attempt("target removal", () =>
          invoke("remove_thumbnail_target", { rawPath: worker.target.rawPath }),
        ),
      );
    }),
  );
}
