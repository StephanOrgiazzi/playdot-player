import { invoke } from "@tauri-apps/api/core";
import { Effect } from "effect";
import { useCallback, useEffect, useState } from "react";
import { createRoundedCornersToast } from "@features/toaster/messages";
import type { ToastState } from "@features/toaster/types";

/** Corner radius levels cycled by Ctrl+E, as a percentage of the screen's shorter side. */
const ROUNDED_CORNER_LEVELS = [0, 5, 6, 7, 8] as const;
export type RoundedCornerPercent = (typeof ROUNDED_CORNER_LEVELS)[number];

const ROUNDED_CORNERS_STORAGE_KEY = "playdot-player.window.rounded-corners-percent";

function isRoundedCornerPercent(value: number): value is RoundedCornerPercent {
  return ROUNDED_CORNER_LEVELS.some((level) => level === value);
}

function readPersistedPercent(): RoundedCornerPercent {
  try {
    const value = Number(window.localStorage.getItem(ROUNDED_CORNERS_STORAGE_KEY) ?? 0);
    return isRoundedCornerPercent(value) ? value : 0;
  } catch {
    return 0;
  }
}

function persistPercent(value: RoundedCornerPercent): void {
  try {
    window.localStorage.setItem(ROUNDED_CORNERS_STORAGE_KEY, `${value}`);
  } catch {
    // Ignore storage failures and keep the app usable.
  }
}

function getNextPercent(current: RoundedCornerPercent): RoundedCornerPercent {
  const index = ROUNDED_CORNER_LEVELS.indexOf(current);
  return ROUNDED_CORNER_LEVELS[(index + 1) % ROUNDED_CORNER_LEVELS.length] ?? 0;
}

const applyRoundedCorners = Effect.fn("RoundedWindow.apply")((radiusPercent: number) =>
  Effect.tryPromise(() => invoke("set_rounded_window_corners", { radiusPercent })).pipe(
    Effect.catch((error) => Effect.logError("RoundedWindow.apply_failed", error)),
  ),
);

/** Hidden preference (Ctrl+E) that rounds the corners of the fullscreen picture. */
export function useRoundedWindow(setToast: (toast: ToastState) => void) {
  const [roundedCornerPercent, setRoundedCornerPercent] = useState(readPersistedPercent);

  useEffect(() => {
    Effect.runFork(applyRoundedCorners(roundedCornerPercent));
  }, [roundedCornerPercent]);

  const cycleRoundedCorners = useCallback((): void => {
    const next = getNextPercent(roundedCornerPercent);
    persistPercent(next);
    setRoundedCornerPercent(next);
    setToast(createRoundedCornersToast(next));
  }, [roundedCornerPercent, setToast]);

  return { roundedCornerPercent, cycleRoundedCorners };
}
