import { invoke } from "@tauri-apps/api/core";
import { Effect } from "effect";
import { useCallback, useEffect, useState } from "react";
import { getPersistedBoolean, persistBoolean } from "@shared/lib/persistedBoolean";

const ROUNDED_WINDOW_STORAGE_KEY = "playdot-player.window.rounded-corners";

const applyRoundedWindowCorners = Effect.fn("RoundedWindow.apply")((enabled: boolean) =>
  Effect.tryPromise(() => invoke("set_rounded_window_corners", { enabled })).pipe(
    Effect.catch((error) => Effect.logError("RoundedWindow.apply_failed", error)),
  ),
);

/** Hidden preference (Ctrl+E) that clips the window to large rounded corners. */
export function useRoundedWindow() {
  const [isRoundedWindow, setIsRoundedWindow] = useState(() =>
    getPersistedBoolean(ROUNDED_WINDOW_STORAGE_KEY, false),
  );

  useEffect(() => {
    Effect.runFork(applyRoundedWindowCorners(isRoundedWindow));
  }, [isRoundedWindow]);

  const toggleRoundedWindow = useCallback((): void => {
    setIsRoundedWindow((current) => {
      const next = !current;
      persistBoolean(ROUNDED_WINDOW_STORAGE_KEY, next);
      return next;
    });
  }, []);

  return { isRoundedWindow, toggleRoundedWindow };
}
