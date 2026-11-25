import { useCallback, useRef, useState, type MouseEvent as ReactMouseEvent } from "react";
import { getCurrentWindow } from "@tauri-apps/api/window";
import { getCurrentWebview } from "@tauri-apps/api/webview";
import { Effect } from "effect";
import { AUTO_HIDE_DELAY_MS } from "@features/playerChrome/constants";
import type { TitlebarPointerDown } from "@features/playerChrome/types";
import { useBlurActiveControlWhenChromeHidden } from "@features/playerChrome/useBlurActiveControlWhenChromeHidden";
import { useAutoHiddenFlag } from "@features/playerChrome/useAutoHiddenFlag";
import { useTitlebarDrag } from "@features/playerChrome/useTitlebarDrag";
import { useRoundedWindow } from "@features/roundedWindow/useRoundedWindow";
import { useGlobalShortcuts } from "@features/shortcuts/useGlobalShortcuts";
import type { ToastState } from "@features/toaster/types";
import { useToastAutoHide } from "@features/toaster/useToastEffects";
import { useSvpIntegration } from "@integrations/svp/useSvpIntegration";
import { player, usePlayerState } from "./playerSession";
import { usePlayerActions } from "./usePlayerActions";
import {
  useMediaOpenActions,
  usePlayerEnhancementActions,
  usePlayerMediaState,
  useTrackActions,
} from "./usePlayerControllerHooks";
import { usePlayerLifecycle } from "./usePlayerLifecycle";
import type { PlayerScreenProps } from "../model/types";
import { playerCommand, runPlayerCommand } from "./playerCommand";

const appWindow = getCurrentWindow();
const appWebview = getCurrentWebview();
const readWindowState = Effect.fn("WindowState.read")(() =>
  Effect.tryPromise(() => appWindow.isFullscreen()),
);
const withPlayerFocusRestore = async <T>(task: () => Promise<T>): Promise<T> => {
  try {
    return await task();
  } finally {
    await Promise.allSettled([appWindow.setFocus(), appWebview.setFocus()]);
  }
};

function useControlDockHoverState() {
  const [isControlDockHovered, setIsControlDockHovered] = useState(false);
  const handleControlDockMouseEnter = useCallback((): void => {
    setIsControlDockHovered(true);
  }, []);
  const handleControlDockMouseLeave = useCallback((): void => {
    setIsControlDockHovered(false);
  }, []);

  return {
    isControlDockHovered,
    handleControlDockMouseEnter,
    handleControlDockMouseLeave,
  };
}

function useTitlebarInteractions({
  isFullscreen,
  pickAndOpenMediaFile,
}: {
  isFullscreen: boolean;
  pickAndOpenMediaFile: () => void;
}) {
  const titlebarPointerDownRef = useRef<TitlebarPointerDown | null>(null);
  const suppressTitlePillClickRef = useRef(false);

  useTitlebarDrag({
    appWindow,
    titlebarPointerDownRef,
    suppressTitlePillClickRef,
  });

  const handleTitlebarMouseDown = useCallback(
    (event: ReactMouseEvent<HTMLElement>): void => {
      if (event.button !== 0 || isFullscreen) {
        return;
      }

      const target = event.target;
      if (!(target instanceof HTMLElement) || target.closest(".window-controls")) {
        return;
      }

      titlebarPointerDownRef.current = {
        startedOnTitlePill: Boolean(target.closest(".title-pill")),
        x: event.clientX,
        y: event.clientY,
      };
    },
    [isFullscreen],
  );

  const handleTitlePillClick = useCallback((): void => {
    if (suppressTitlePillClickRef.current) {
      suppressTitlePillClickRef.current = false;
      return;
    }

    pickAndOpenMediaFile();
  }, [pickAndOpenMediaFile]);

  return {
    handleTitlebarMouseDown,
    handleTitlePillClick,
  };
}

function useWindowStateSync() {
  const [isFullscreen, setIsFullscreen] = useState(false);

  const syncWindowState = useCallback(
    () =>
      readWindowState().pipe(
        Effect.tap((isFullscreen) =>
          Effect.sync(() => {
            setIsFullscreen(isFullscreen);
          }),
        ),
        Effect.asVoid,
      ),
    [],
  );

  return {
    isFullscreen,
    syncWindowState,
  };
}

export function usePlayerController(): PlayerScreenProps {
  const [error, setError] = useState("");
  const [toast, setToast] = useState<ToastState | null>(null);
  const { isFullscreen, syncWindowState } = useWindowStateSync();
  const { roundedCornerPercent, cycleRoundedCorners } = useRoundedWindow(setToast);
  const { isControlDockHovered, handleControlDockMouseEnter, handleControlDockMouseLeave } =
    useControlDockHoverState();
  const {
    initialized,
    filename,
    hasMedia,
    hasVideo,
    audioTracks,
    subtitleTracks,
    selectedAudioTrack,
    selectedSubtitleTrack,
    audioSummary,
    subtitleSummary,
    isAudioArtworkActive,
    audioArtworkUrl,
  } = usePlayerMediaState();
  const isChromeHidden = useAutoHiddenFlag({
    enabled: hasMedia,
    paused: isControlDockHovered,
    delayMs: AUTO_HIDE_DELAY_MS,
  });
  const isSvpAvailable = usePlayerState("svpAvailable");
  const isSvpEnabled = usePlayerState("svpEnabled");
  const {
    isSwitchingSvp,
    preparePlayerStart,
    toggleSvp: toggleSvpTask,
  } = useSvpIntegration({ player, setError, setToast });
  const {
    isFsrEnabled,
    isAmbientBorderEnabled,
    isAudioNormalizerEnabled,
    isAudioNormalizerAvailable,
    isStereoDownmixEnabled,
    preparePlayerStart: preparePlayerEnhancementsStart,
    toggleFsr,
    toggleAmbientBorder,
    toggleAudioNormalizer,
    toggleStereoDownmix,
    adjustVolume,
    adjustGamma,
    increaseGamma,
    decreaseGamma,
  } = usePlayerEnhancementActions({
    player,
    hasMedia,
    filename,
    setError,
    setToast,
  });

  usePlayerLifecycle({
    player,
    appWindow,
    setError,
    syncWindowState,
    beforeStart: async () => {
      await preparePlayerStart();
      await preparePlayerEnhancementsStart();
    },
  });
  useToastAutoHide(toast, setToast);
  useBlurActiveControlWhenChromeHidden(isChromeHidden);

  const {
    pickAndOpenMediaFile: pickAndOpenMediaFileTask,
    openWebUrl,
    openPastedWebUrl: openPastedWebUrlTask,
  } = useMediaOpenActions({
    player,
    setError,
    withPlayerFocusRestore,
  });
  const {
    isCyclingAudio,
    isCyclingSubtitles,
    cycleAudioTrack,
    cycleSubtitleTrack,
    selectAudioTrack,
    selectSubtitleTrack,
  } = useTrackActions({
    player,
    hasMedia,
    selectedAudioTrack,
    selectedSubtitleTrack,
    audioTracks,
    subtitleTracks,
    setError,
    setToast,
  });
  const runCommand = useCallback((fallbackMessage: string, task: () => Promise<void>): void => {
    runPlayerCommand(playerCommand(fallbackMessage, task), setError);
  }, []);
  const pickAndOpenMediaFile = useCallback((): void => {
    runCommand("Failed to open media", pickAndOpenMediaFileTask);
  }, [pickAndOpenMediaFileTask, runCommand]);
  const openPastedWebUrl = useCallback(
    (clipboardText: string): void => {
      runCommand("Failed to open pasted web URL", () => openPastedWebUrlTask(clipboardText));
    },
    [openPastedWebUrlTask, runCommand],
  );
  const toggleSvp = useCallback((): void => {
    runCommand("Failed to toggle SVP", toggleSvpTask);
  }, [runCommand, toggleSvpTask]);
  const toggleFullscreen = useCallback((): void => {
    runCommand("Failed to toggle fullscreen", async () => {
      const next = !(await appWindow.isFullscreen());
      await appWindow.setFullscreen(next);
      await Effect.runPromise(syncWindowState());
    });
  }, [runCommand, syncWindowState]);
  const requestTimelineThumbnail = useCallback((value: number): void => {
    player.requestThumbnail(value);
  }, []);
  const clearTimelineThumbnail = useCallback((): void => {
    player.clearThumbnail();
  }, []);
  const subscribeTimelineThumbnail = useCallback((listener: (url: string) => void) => {
    return player.subscribeThumbnail(listener);
  }, []);
  const { handleTitlebarMouseDown, handleTitlePillClick } = useTitlebarInteractions({
    isFullscreen,
    pickAndOpenMediaFile,
  });
  const {
    handleVideoDoubleClick,
    togglePlayPause,
    seekBack,
    seekForward,
    slowDownPlayback,
    speedUpPlayback,
    toggleMute,
    zoomIn,
    zoomOut,
    increaseSubtitleScale,
    decreaseSubtitleScale,
    setTimelinePosition,
    setVolume,
    minimizeWindow,
    closeWindow,
  } = usePlayerActions({
    appWindow,
    player,
    hasMedia,
    isFullscreen,
    setToast,
    setError,
    toggleFullscreen,
  });

  useGlobalShortcuts({
    cycleAudioTrack,
    cycleSubtitleTrack,
    closeWindow,
    adjustVolume,
    adjustGamma,
    hasMedia,
    isFullscreen,
    openPastedWebUrl,
    seekBack,
    seekForward,
    slowDownPlayback,
    speedUpPlayback,
    zoomIn,
    zoomOut,
    increaseSubtitleScale,
    decreaseSubtitleScale,
    toggleFsr,
    toggleAudioNormalizer,
    toggleStereoDownmix,
    toggleFullscreen,
    toggleMute,
    togglePlayPause,
    cycleRoundedCorners,
  });

  return {
    initialized,
    filename,
    error,
    toast,
    isFullscreen,
    roundedCornerPercent,
    isFsrEnabled,
    isAmbientBorderEnabled,
    isAudioNormalizerEnabled,
    isAudioNormalizerAvailable,
    isStereoDownmixEnabled,
    isSvpAvailable,
    isSvpEnabled,
    isSwitchingSvp,
    isChromeHidden,
    isCyclingAudio,
    isCyclingSubtitles,
    hasMedia,
    hasVideo,
    audioTracks,
    subtitleTracks,
    audioSummary,
    subtitleSummary,
    isAudioArtworkActive,
    audioArtworkUrl,
    pickAndOpenMediaFile,
    openWebUrl,
    cycleAudioTrack,
    cycleSubtitleTrack,
    selectAudioTrack,
    selectSubtitleTrack,
    toggleFsr,
    toggleAmbientBorder,
    toggleAudioNormalizer,
    toggleStereoDownmix,
    toggleSvp,
    toggleFullscreen,
    handleTitlebarMouseDown,
    handleTitlePillClick,
    handleControlDockMouseEnter,
    handleControlDockMouseLeave,
    handleVideoDoubleClick,
    togglePlayPause,
    seekBack,
    seekForward,
    slowDownPlayback,
    speedUpPlayback,
    toggleMute,
    zoomIn,
    zoomOut,
    increaseGamma,
    decreaseGamma,
    increaseSubtitleScale,
    decreaseSubtitleScale,
    setTimelinePosition,
    requestTimelineThumbnail,
    clearTimelineThumbnail,
    subscribeTimelineThumbnail,
    setVolume,
    minimizeWindow,
    closeWindow,
  };
}
