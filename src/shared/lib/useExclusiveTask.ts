import { useCallback, useRef, useState } from "react";
import { Effect } from "effect";

export type ExclusiveTask = <E, R>(task: Effect.Effect<void, E, R>) => Effect.Effect<void, E, R>;

const ignoreRunningChange = (): void => undefined;

function useExclusive(onRunningChange: (running: boolean) => void): ExclusiveTask {
  const runningRef = useRef(false);

  return useCallback(
    <E, R>(task: Effect.Effect<void, E, R>): Effect.Effect<void, E, R> =>
      Effect.suspend(() =>
        runningRef.current
          ? Effect.void
          : Effect.acquireUseRelease(
              Effect.sync(() => {
                runningRef.current = true;
                onRunningChange(true);
              }),
              () => task,
              () =>
                Effect.sync(() => {
                  runningRef.current = false;
                  onRunningChange(false);
                }),
            ),
      ),
    [onRunningChange],
  );
}

export function useExclusiveTask(): ExclusiveTask {
  return useExclusive(ignoreRunningChange);
}

export function useObservedExclusiveTask() {
  const [isRunning, setIsRunning] = useState(false);
  const exclusive = useExclusive(setIsRunning);
  return { isRunning, exclusive };
}
