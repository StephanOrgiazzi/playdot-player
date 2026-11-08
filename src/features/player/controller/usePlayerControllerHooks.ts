import {
  useCallback,
  useEffect,
  useMemo,
  useRef,
  useState,
  type Dispatch,
  type SetStateAction,
} from "react";
import { createMediaOpenActions } from "@features/mediaOpen/actions";
import {
  createAmbientBorderToast,
  createFsrToast,
  createGammaToast,
  createStereoDownmixToast,
  createVolumeToast,
} from "@features/toaster/messages";
import type { ToastState, TrackKind } from "@features/toaster/types";
import { usePendingTrackToast } from "@features/toaster/useToastEffects";
import {
  clampUiVolume,
  getMpvVolumeFromUiVolume,
  getUiVolumeFromMpvVolume,
} from "@integrations/mpv/constants";
import type { MpvPlayer } from "@integrations/mpv/MpvPlayer";
import { getPersistedBoolean, persistBoolean } from "@shared/lib/persistedBoolean";
import {
  type ExclusiveTask,
  useExclusiveTask,
  useObservedExclusiveTask,
} from "@shared/lib/useExclusiveTask";
import { getPlayerTrackDerivedState } from "../model/playerDerived";
import { hasMedia as hasLoadedMedia } from "../model/playerSelectors";
import { usePlayerState } from "./playerSession";
import { useAudioNormalizer } from "./useAudioNormalizer";
import { playerCommand, runPlayerCommand } from "./playerCommand";

const FSR_PREFERENCE_STORAGE_KEY = "playdot-player.player.fsr-enabled";
const AMBIENT_BORDER_PREFERENCE_STORAGE_KEY = "playdot-player.player.ambient-border-enabled";
const STEREO_DOWNMIX_PREFERENCE_STORAGE_KEY = "playdot-player.player.stereo-downmix-enabled";
const GAMMA_STEP = 1;

type SetError = (value: string) => void;
type SetToast = Dispatch<SetStateAction<ToastState | null>>;

async function applyVolumeAction({
  player,
  hasMedia,
  delta,
  setToast,
}: {
  player: MpvPlayer;
  hasMedia: boolean;
  delta: number;
  setToast: SetToast;
}): Promise<void> {
  if (!hasMedia) {
    return;
  }

  const nextDisplayVolume = clampUiVolume(
    getUiVolumeFromMpvVolume(player.getSnapshot().volume) + delta,
  );
  await player.setVolume(getMpvVolumeFromUiVolume(nextDisplayVolume));
  setToast(createVolumeToast(nextDisplayVolume));
}

function useTrackCycleAction({
  cycleTrack,
  errorMessage,
  exclusive,
  kind,
  setError,
  setPendingTrackToast,
}: {
  cycleTrack: () => Promise<void>;
  errorMessage: string;
  kind: TrackKind;
  exclusive: ExclusiveTask;
  setError: SetError;
  setPendingTrackToast: (value: TrackKind) => void;
}): () => void {
  return useCallback((): void => {
    runPlayerCommand(
      exclusive(
        playerCommand(errorMessage, async () => {
          await cycleTrack();
          setError("");
          setPendingTrackToast(kind);
        }),
      ),
      setError,
    );
  }, [cycleTrack, errorMessage, exclusive, kind, setError, setPendingTrackToast]);
}

function useSavedFsrPreferenceSync({
  player,
  hasMedia,
  filename,
  fsrPreferenceEnabled,
  isFsrEnabled,
  exclusive,
  setError,
}: {
  player: MpvPlayer;
  hasMedia: boolean;
  filename: string;
  fsrPreferenceEnabled: boolean;
  isFsrEnabled: boolean;
  exclusive: ExclusiveTask;
  setError: SetError;
}): void {
  const lastFsrSyncKeyRef = useRef<string | null>(null);

  useEffect(() => {
    const fsrSyncKey = hasMedia ? `${filename}:${fsrPreferenceEnabled}` : null;
    if (!fsrSyncKey) {
      lastFsrSyncKeyRef.current = null;
      return;
    }
    if (lastFsrSyncKeyRef.current === fsrSyncKey || isFsrEnabled === fsrPreferenceEnabled) {
      return;
    }
    lastFsrSyncKeyRef.current = fsrSyncKey;
    runPlayerCommand(
      exclusive(
        playerCommand("Failed to apply saved FSR setting", () =>
          player.setFsrEnabled(fsrPreferenceEnabled),
        ),
      ),
      setError,
    );
  }, [exclusive, filename, fsrPreferenceEnabled, hasMedia, isFsrEnabled, player, setError]);
}

export function usePlayerMediaState() {
  const initialized = usePlayerState("initialized");
  const filename = usePlayerState("filename");
  const selectedAudioTrackId = usePlayerState("selectedAudioTrackId");
  const selectedSubtitleTrackId = usePlayerState("selectedSubtitleTrackId");
  const isAudioArtworkActive = usePlayerState("isAudioArtworkActive");
  const audioArtworkUrl = usePlayerState("audioArtworkUrl");
  const tracks = usePlayerState("tracks");
  const derivedState = useMemo(
    () =>
      getPlayerTrackDerivedState({
        selectedAudioTrackId,
        selectedSubtitleTrackId,
        tracks,
      }),
    [selectedAudioTrackId, selectedSubtitleTrackId, tracks],
  );

  return {
    initialized,
    filename,
    hasMedia: hasLoadedMedia({ filename }),
    hasVideo: tracks.some((track) => track.type === "video" && !track.albumart),
    audioTracks: derivedState.audioTracks,
    subtitleTracks: derivedState.subtitleTracks,
    selectedAudioTrack: derivedState.selectedAudioTrack,
    selectedSubtitleTrack: derivedState.selectedSubtitleTrack,
    audioSummary: derivedState.audioSummary,
    subtitleSummary: derivedState.subtitleSummary,
    isAudioArtworkActive,
    audioArtworkUrl,
  };
}

export function useMediaOpenActions({
  player,
  setError,
  withPlayerFocusRestore,
}: {
  player: MpvPlayer;
  setError: SetError;
  withPlayerFocusRestore: <T>(task: () => Promise<T>) => Promise<T>;
}): ReturnType<typeof createMediaOpenActions> {
  const isOpeningPastedWebUrlRef = useRef(false);

  return useMemo(
    () =>
      createMediaOpenActions({
        player,
        setError,
        withPlayerFocusRestore,
        isOpeningPastedWebUrlRef,
      }),
    [player, setError, withPlayerFocusRestore],
  );
}

export function useTrackActions({
  player,
  hasMedia,
  selectedAudioTrack,
  selectedSubtitleTrack,
  audioTracks,
  subtitleTracks,
  setError,
  setToast,
}: {
  player: MpvPlayer;
  hasMedia: boolean;
  selectedAudioTrack: ReturnType<typeof getPlayerTrackDerivedState>["selectedAudioTrack"];
  selectedSubtitleTrack: ReturnType<typeof getPlayerTrackDerivedState>["selectedSubtitleTrack"];
  audioTracks: ReturnType<typeof getPlayerTrackDerivedState>["audioTracks"];
  subtitleTracks: ReturnType<typeof getPlayerTrackDerivedState>["subtitleTracks"];
  setError: SetError;
  setToast: SetToast;
}) {
  const audioSwitch = useObservedExclusiveTask();
  const subtitleSwitch = useObservedExclusiveTask();
  const [pendingTrackToast, setPendingTrackToast] = useState<TrackKind | null>(null);

  usePendingTrackToast({
    pendingTrackToast,
    audioTracks,
    subtitleTracks,
    selectedAudioTrack,
    selectedSubtitleTrack,
    setToast,
    setPendingTrackToast,
  });

  const cycleAudioTrack = useTrackCycleAction({
    cycleTrack: () => player.cycleAudioTrack(),
    errorMessage: "Failed to change audio track",
    kind: "audio",
    exclusive: audioSwitch.exclusive,
    setError,
    setPendingTrackToast,
  });
  const cycleSubtitleTrack = useTrackCycleAction({
    cycleTrack: () => player.cycleSubtitleTrack(),
    errorMessage: "Failed to change subtitle track",
    kind: "subtitles",
    exclusive: subtitleSwitch.exclusive,
    setError,
    setPendingTrackToast,
  });
  const exclusiveAudioSwitch = audioSwitch.exclusive;
  const exclusiveSubtitleSwitch = subtitleSwitch.exclusive;
  const selectAudioTrack = useCallback(
    (id: number | "no"): void => {
      if (!hasMedia || id === "no" || selectedAudioTrack?.id === id) {
        return;
      }

      runPlayerCommand(
        exclusiveAudioSwitch(
          playerCommand("Failed to change audio track", async () => {
            await player.setAudioTrack(id);
            setError("");
            setPendingTrackToast("audio");
          }),
        ),
        setError,
      );
    },
    [hasMedia, player, exclusiveAudioSwitch, selectedAudioTrack?.id, setError],
  );
  const selectSubtitleTrack = useCallback(
    (id: number | "no"): void => {
      if (!hasMedia) {
        return;
      }
      if (id === "no" && !selectedSubtitleTrack) {
        return;
      }
      if (id !== "no" && selectedSubtitleTrack?.id === id) {
        return;
      }

      runPlayerCommand(
        exclusiveSubtitleSwitch(
          playerCommand("Failed to change subtitle track", async () => {
            await player.setSubtitleTrack(id);
            setError("");
            setPendingTrackToast("subtitles");
          }),
        ),
        setError,
      );
    },
    [hasMedia, player, exclusiveSubtitleSwitch, selectedSubtitleTrack, setError],
  );

  return {
    isCyclingAudio: audioSwitch.isRunning,
    isCyclingSubtitles: subtitleSwitch.isRunning,
    cycleAudioTrack,
    cycleSubtitleTrack,
    selectAudioTrack,
    selectSubtitleTrack,
  };
}

export function usePlayerEnhancementActions({
  player,
  hasMedia,
  filename,
  setError,
  setToast,
}: {
  player: MpvPlayer;
  hasMedia: boolean;
  filename: string;
  setError: SetError;
  setToast: SetToast;
}) {
  const {
    isAudioNormalizerEnabled,
    isAudioNormalizerAvailable,
    restoreAudioNormalizer,
    toggleAudioNormalizer,
  } = useAudioNormalizer({
    player,
    hasMedia,
    setError,
    setToast,
  });
  const isFsrEnabled = usePlayerState("fsrEnabled");
  const isAmbientBorderEnabled = usePlayerState("ambientBorderEnabled");
  const isStereoDownmixEnabled = usePlayerState("stereoDownmixEnabled");
  const [fsrPreferenceEnabled, setFsrPreferenceEnabled] = useState<boolean>(() =>
    getPersistedBoolean(FSR_PREFERENCE_STORAGE_KEY),
  );
  const exclusiveFsrSwitch = useExclusiveTask();
  const exclusiveAmbientBorderSwitch = useExclusiveTask();
  const exclusiveStereoDownmixSwitch = useExclusiveTask();
  const gammaLevelRef = useRef(0);
  const preparePlayerStart = useCallback(async (): Promise<void> => {
    await Promise.all([
      player.setStereoDownmixEnabled(
        getPersistedBoolean(STEREO_DOWNMIX_PREFERENCE_STORAGE_KEY, false),
      ),
      player.setAmbientBorderEnabled(
        getPersistedBoolean(AMBIENT_BORDER_PREFERENCE_STORAGE_KEY, false),
      ),
      restoreAudioNormalizer(),
    ]);
  }, [player, restoreAudioNormalizer]);
  const toggleFsr = useCallback((): void => {
    if (!hasMedia) {
      return;
    }
    runPlayerCommand(
      exclusiveFsrSwitch(
        playerCommand("Failed to toggle FSR", async () => {
          await player.setFsrEnabled(!player.getSnapshot().fsrEnabled);
          const enabled = player.getSnapshot().fsrEnabled;
          setError("");
          setToast(createFsrToast(enabled));
          setFsrPreferenceEnabled(enabled);
          persistBoolean(FSR_PREFERENCE_STORAGE_KEY, enabled);
        }),
      ),
      setError,
    );
  }, [hasMedia, player, exclusiveFsrSwitch, setError, setToast]);
  const toggleAmbientBorder = useCallback((): void => {
    if (!hasMedia) {
      return;
    }

    runPlayerCommand(
      exclusiveAmbientBorderSwitch(
        playerCommand("Failed to toggle ambient borders", async () => {
          const enabled = !player.getSnapshot().ambientBorderEnabled;
          await player.setAmbientBorderEnabled(enabled);
          setError("");
          persistBoolean(AMBIENT_BORDER_PREFERENCE_STORAGE_KEY, enabled);
          setToast(createAmbientBorderToast(enabled));
        }),
      ),
      setError,
    );
  }, [hasMedia, player, exclusiveAmbientBorderSwitch, setError, setToast]);
  const adjustVolume = useCallback(
    (delta: number): void => {
      runPlayerCommand(
        playerCommand("Failed to adjust volume", () =>
          applyVolumeAction({ player, hasMedia, delta, setToast }),
        ),
        setError,
      );
    },
    [hasMedia, player, setError, setToast],
  );
  const toggleStereoDownmix = useCallback((): void => {
    if (!hasMedia) {
      return;
    }

    runPlayerCommand(
      exclusiveStereoDownmixSwitch(
        playerCommand("Failed to toggle stereo downmix", async () => {
          const enabled = !player.getSnapshot().stereoDownmixEnabled;
          await player.setStereoDownmixEnabled(enabled);
          setError("");
          persistBoolean(STEREO_DOWNMIX_PREFERENCE_STORAGE_KEY, enabled);
          setToast(createStereoDownmixToast(enabled));
        }),
      ),
      setError,
    );
  }, [hasMedia, player, exclusiveStereoDownmixSwitch, setError, setToast]);
  const adjustGamma = useCallback(
    (delta: number): void => {
      if (!hasMedia || delta === 0) {
        return;
      }

      runPlayerCommand(
        playerCommand("Failed to adjust gamma", async () => {
          await player.adjustGamma(delta);
          gammaLevelRef.current += delta;
          setToast(createGammaToast(gammaLevelRef.current));
        }),
        setError,
      );
    },
    [hasMedia, player, setError, setToast],
  );
  const increaseGamma = useCallback((): void => {
    adjustGamma(GAMMA_STEP);
  }, [adjustGamma]);
  const decreaseGamma = useCallback((): void => {
    adjustGamma(-GAMMA_STEP);
  }, [adjustGamma]);

  useEffect(() => {
    gammaLevelRef.current = 0;
  }, [filename, hasMedia]);
  useSavedFsrPreferenceSync({
    player,
    hasMedia,
    filename,
    fsrPreferenceEnabled,
    isFsrEnabled,
    exclusive: exclusiveFsrSwitch,
    setError,
  });

  return {
    isFsrEnabled,
    isAmbientBorderEnabled,
    isAudioNormalizerEnabled,
    isAudioNormalizerAvailable,
    isStereoDownmixEnabled,
    preparePlayerStart,
    toggleFsr,
    toggleAmbientBorder,
    toggleAudioNormalizer,
    toggleStereoDownmix,
    adjustVolume,
    adjustGamma,
    increaseGamma,
    decreaseGamma,
  };
}
