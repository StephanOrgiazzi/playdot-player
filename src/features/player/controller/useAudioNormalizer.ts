import { useCallback, type Dispatch, type SetStateAction } from "react";
import { createAudioNormalizerToast } from "@features/toaster/messages";
import type { ToastState } from "@features/toaster/types";
import type { MpvPlayer } from "@integrations/mpv/MpvPlayer";
import { getPersistedBoolean, persistBoolean } from "@shared/lib/persistedBoolean";
import { useExclusiveTask } from "@shared/lib/useExclusiveTask";
import { usePlayerState } from "./playerSession";
import { playerCommand, runPlayerCommand } from "./playerCommand";

const AUDIO_NORMALIZER_PREFERENCE_STORAGE_KEY = "playdot-player.player.audio-normalizer-enabled";

export function useAudioNormalizer({
  player,
  hasMedia,
  setError,
  setToast,
}: {
  player: MpvPlayer;
  hasMedia: boolean;
  setError: (value: string) => void;
  setToast: Dispatch<SetStateAction<ToastState | null>>;
}) {
  const isAudioNormalizerEnabled = usePlayerState("audioNormalizerEnabled");
  const isAudioNormalizerAvailable = !usePlayerState("isMp3Source");
  const exclusive = useExclusiveTask();

  const restoreAudioNormalizer = useCallback(
    (): Promise<void> =>
      player.setAudioNormalizerEnabled(
        getPersistedBoolean(AUDIO_NORMALIZER_PREFERENCE_STORAGE_KEY, false),
      ),
    [player],
  );
  const toggleAudioNormalizer = useCallback((): void => {
    if (!hasMedia || !isAudioNormalizerAvailable) {
      return;
    }

    runPlayerCommand(
      exclusive(
        playerCommand("Failed to toggle audio normalizer", async () => {
          const enabled = !player.getSnapshot().audioNormalizerEnabled;
          await player.setAudioNormalizerEnabled(enabled);
          setError("");
          persistBoolean(AUDIO_NORMALIZER_PREFERENCE_STORAGE_KEY, enabled);
          setToast(createAudioNormalizerToast(enabled));
        }),
      ),
      setError,
    );
  }, [exclusive, hasMedia, isAudioNormalizerAvailable, player, setError, setToast]);

  return {
    isAudioNormalizerEnabled,
    isAudioNormalizerAvailable,
    restoreAudioNormalizer,
    toggleAudioNormalizer,
  };
}
