import { useCallback, type Dispatch, type SetStateAction } from "react";
import { createAudioNormalizerToast } from "@features/toaster/messages";
import type { ToastState } from "@features/toaster/types";
import type { MpvPlayer } from "@integrations/mpv/MpvPlayer";
import { useExclusiveTask } from "@shared/lib/useExclusiveTask";
import { usePlayerState } from "./playerSession";
import { playerCommand, runPlayerCommand } from "./playerCommand";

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
  const exclusive = useExclusiveTask();

  const toggleAudioNormalizer = useCallback((): void => {
    if (!hasMedia) {
      return;
    }

    runPlayerCommand(
      exclusive(
        playerCommand("Failed to toggle audio normalizer", async () => {
          const enabled = !player.getSnapshot().audioNormalizerEnabled;
          await player.setAudioNormalizerEnabled(enabled);
          setError("");
          setToast(createAudioNormalizerToast(enabled));
        }),
      ),
      setError,
    );
  }, [exclusive, hasMedia, player, setError, setToast]);

  return {
    isAudioNormalizerEnabled,
    toggleAudioNormalizer,
  };
}
