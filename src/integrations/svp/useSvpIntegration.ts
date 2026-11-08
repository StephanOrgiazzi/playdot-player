import { invoke } from "@tauri-apps/api/core";
import { useCallback } from "react";
import { Effect, Schema } from "effect";
import { createSvpToast } from "@features/toaster/messages";
import type { ToastState } from "@features/toaster/types";
import type { MpvPlayer } from "@integrations/mpv/MpvPlayer";
import { getPersistedBoolean, persistBoolean } from "@shared/lib/persistedBoolean";
import { useObservedExclusiveTask } from "@shared/lib/useExclusiveTask";

type SvpIntegrationState = {
  available: boolean;
  enabled: boolean;
};

type UseSvpIntegrationOptions = {
  player: MpvPlayer;
  setError: (value: string) => void;
  setToast: (value: ToastState) => void;
};

type UseSvpIntegrationResult = {
  isSwitchingSvp: boolean;
  preparePlayerStart: () => Promise<void>;
  toggleSvp: () => Promise<void>;
};

const SVP_PREFERENCE_STORAGE_KEY = "playdot-player.player.svp-enabled";

class SvpToggleError extends Schema.TaggedError<SvpToggleError>()("Svp.ToggleError", {
  cause: Schema.Defect(),
}) {
  override get message(): string {
    return this.cause instanceof Error && this.cause.message
      ? this.cause.message
      : "Failed to toggle SVP";
  }
}

const applySvpToggle = Effect.fn("Svp.toggle")(
  (
    requestedEnabled: boolean,
    applyPreference: (enabled: boolean) => Promise<SvpIntegrationState>,
  ): Effect.Effect<SvpIntegrationState, SvpToggleError> =>
    Effect.tryPromise({
      try: () => applyPreference(requestedEnabled),
      catch: (cause) => new SvpToggleError({ cause }),
    }),
);

async function resolveSvpIntegration(requestedEnabled: boolean): Promise<SvpIntegrationState> {
  try {
    return await invoke<SvpIntegrationState>("resolve_svp_integration", {
      requestedEnabled,
    });
  } catch {
    return { available: false, enabled: false };
  }
}

export function useSvpIntegration({
  player,
  setError,
  setToast,
}: UseSvpIntegrationOptions): UseSvpIntegrationResult {
  const { isRunning: isSwitchingSvp, exclusive } = useObservedExclusiveTask();

  const applySvpPreference = useCallback(
    async (requestedEnabled: boolean): Promise<SvpIntegrationState> => {
      const resolved = await resolveSvpIntegration(requestedEnabled);
      player.setSvpAvailable(resolved.available);
      await player.setSvpEnabled(resolved.enabled);
      return resolved;
    },
    [player],
  );

  const preparePlayerStart = useCallback(async (): Promise<void> => {
    await applySvpPreference(getPersistedBoolean(SVP_PREFERENCE_STORAGE_KEY));
  }, [applySvpPreference]);

  const toggleSvp = useCallback(
    (): Promise<void> =>
      Effect.runPromise(
        exclusive(
          Effect.suspend(() => {
            const nextPreferenceEnabled = !getPersistedBoolean(SVP_PREFERENCE_STORAGE_KEY);
            return applySvpToggle(nextPreferenceEnabled, applySvpPreference).pipe(
              Effect.tap((resolved) =>
                Effect.sync(() => {
                  setError("");
                  persistBoolean(SVP_PREFERENCE_STORAGE_KEY, nextPreferenceEnabled);
                  setToast(createSvpToast(resolved.enabled));
                }),
              ),
              Effect.catch((error) =>
                Effect.sync(() => setError(error.message)).pipe(
                  Effect.andThen(Effect.logError("Failed to toggle SVP", error.cause)),
                ),
              ),
            );
          }),
        ),
      ),
    [applySvpPreference, exclusive, setError, setToast],
  );

  return {
    isSwitchingSvp,
    preparePlayerStart,
    toggleSvp,
  };
}
