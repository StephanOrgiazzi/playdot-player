import { convertFileSrc, invoke } from "@tauri-apps/api/core";
import { Deferred, Effect, Fiber, Option, Queue, Schedule, Schema } from "effect";
import { createMpvThumbnailConfig, getMpvLoadOptionsForSource } from "./config";
import { command, destroy, getProperty, init } from "./libmpv-api";

// tauri-plugin-libmpv keys native mpv handles by windowLabel.
const THUMBNAIL_WINDOW_LABEL = "thumbnail-worker";
const EXACT_SEEK_DELAY_MS = 120;
const FRAME_POLL_INTERVAL_MS = 18;
const MAX_FRAME_POLLS = 40;
const framePollSchedule = Schedule.spaced(FRAME_POLL_INTERVAL_MS).pipe(
  Schedule.upTo({ times: MAX_FRAME_POLLS - 1 }),
);

const ThumbnailTarget = Schema.Struct({
  rawPath: Schema.String,
  imagePath: Schema.String,
  width: Schema.Finite,
  height: Schema.Finite,
});

interface ThumbnailTarget extends Schema.Schema.Type<typeof ThumbnailTarget> {}

type PendingSeek = {
  seconds: number;
  exact: boolean;
  requestId: number;
};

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
// knows whether it needs HDR tone-mapping before it decodes anything. When the main player
// cannot vouch for this source yet, tone-map to be safe: a wasted pass beats a washed-out frame.
const readIsHdrSource = (source: string): Effect.Effect<boolean> =>
  Effect.all([
    attempt("source path read", () => getProperty("path", "string")),
    attempt("colour primaries read", () => getProperty("video-params/primaries", "string")),
  ]).pipe(
    Effect.map(([path, primaries]) =>
      path === source && primaries !== null ? primaries === "bt.2020" : true,
    ),
    Effect.catch((error) => reportError(error).pipe(Effect.as(true))),
  );

const decodeThumbnailTarget = Schema.decodeUnknownEffect(ThumbnailTarget);
const decodeBoolean = Schema.decodeUnknownEffect(Schema.Boolean);

export class MpvThumbnailer {
  private source: string | null = null;
  private worker: WorkerState = { status: "stopped" };
  private hover: HoverState = { status: "inactive" };
  private readonly listeners = new Set<ThumbnailListener>();
  private currentUrl = "";
  private nextRequestId = 0;
  private frameSerial = 0;
  private exactSeekFiber: Fiber.Fiber<void> | null = null;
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
    this.clear();
    this.reconcile();
  }

  request(seconds: number): void {
    if (!this.source || !Number.isFinite(seconds)) {
      return;
    }

    const normalizedSeconds = Math.max(0, seconds);
    const id = ++this.nextRequestId;
    this.hover = {
      status: "active",
      id,
      pending: { seconds: normalizedSeconds, exact: false, requestId: id },
    };
    this.scheduleExactSeek(normalizedSeconds, id);
    this.reconcile();
  }

  clear(): void {
    this.hover = { status: "inactive" };
    this.interruptExactSeek();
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

  private scheduleExactSeek(seconds: number, requestId: number): void {
    this.interruptExactSeek();
    const fiber = Effect.runFork(
      Effect.sync(() => {
        if (this.exactSeekFiber === fiber) {
          this.exactSeekFiber = null;
        }
        if (this.hover.status !== "active" || this.hover.id !== requestId) {
          return;
        }
        this.hover = {
          ...this.hover,
          pending: { seconds, exact: true, requestId },
        };
        this.reconcile();
      }).pipe(Effect.delay(EXACT_SEEK_DELAY_MS)),
    );
    this.exactSeekFiber = fiber;
  }

  private interruptExactSeek(): void {
    if (this.exactSeekFiber) {
      Effect.runFork(Fiber.interrupt(this.exactSeekFiber));
      this.exactSeekFiber = null;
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
    return seek ? { kind: "render", seek } : null;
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

  private readonly renderFrame = Effect.fn("MpvThumbnailer.renderFrame")(
    (pending: PendingSeek): Effect.Effect<string | null, ThumbnailError> =>
      Effect.gen({ self: this }, function* () {
        const source = this.source;
        if (!source) {
          return null;
        }

        let target: ThumbnailTarget;
        if (this.worker.status === "ready") {
          target = this.worker.target;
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
          target = yield* this.startWorker(source, pending);
        }

        const isStillWanted = (): boolean =>
          this.hover.status === "active" &&
          this.worker.status === "ready" &&
          this.worker.source === this.source;

        const pollFrame = Effect.gen({ self: this }, function* () {
          if (!isStillWanted()) {
            return Option.some<string | null>(null);
          }

          const readyPayload = yield* attempt("frame promotion", () =>
            invoke<boolean>("promote_thumbnail_frame", {
              rawPath: target.rawPath,
              imagePath: target.imagePath,
            }),
          );
          const ready = yield* decodeBoolean(readyPayload).pipe(
            Effect.mapError(
              (cause) =>
                new ThumbnailError({ operation: "frame promotion response decoding", cause }),
            ),
          );
          if (ready) {
            this.frameSerial += 1;
            return Option.some<string | null>(
              `${convertFileSrc(target.imagePath)}?frame=${this.frameSerial}`,
            );
          }

          return Option.none<string | null>();
        });

        const result = yield* pollFrame.pipe(
          Effect.repeat({
            schedule: framePollSchedule,
            until: Option.isSome,
          }),
          Effect.delay(FRAME_POLL_INTERVAL_MS),
        );
        return Option.getOrNull(result);
      }),
  );

  private readonly startWorker = Effect.fn("MpvThumbnailer.startWorker")(
    (source: string, initialSeek: PendingSeek): Effect.Effect<ThumbnailTarget, ThumbnailError> =>
      Effect.gen({ self: this }, function* () {
        const targetPayload = yield* attempt("target creation", () =>
          invoke<ThumbnailTarget>("create_thumbnail_target"),
        );
        const target = yield* decodeThumbnailTarget(targetPayload).pipe(
          Effect.mapError(
            (cause) => new ThumbnailError({ operation: "target response decoding", cause }),
          ),
        );
        const isHdrSource = yield* readIsHdrSource(source);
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
          invoke("remove_thumbnail_target", {
            rawPath: worker.target.rawPath,
            imagePath: worker.target.imagePath,
          }),
        ),
      );
    }),
  );
}
