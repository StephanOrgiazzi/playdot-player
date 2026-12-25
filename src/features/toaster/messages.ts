import type { MediaTrack } from "@features/player/model/playerState";
import type { ToastState, TrackKind } from "./types";

function createToast(message: string): ToastState {
  return {
    message,
    visible: true,
  };
}

function formatPercent(value: number): string {
  return `${Math.max(1, Math.round(value))}%`;
}

function getTrackCounter(
  tracks: Array<{ id: number }>,
  selectedTrack: { id: number } | undefined,
): string | null {
  const total = tracks.length;

  if (total === 0 || !selectedTrack) {
    return null;
  }

  const selectedIndex = tracks.findIndex((track) => track.id === selectedTrack.id) + 1;
  return `${Math.max(1, selectedIndex)}/${total}`;
}

function getTrackLabel(
  track: { title: string; lang?: string; external: boolean } | undefined,
  fallback: string,
): string {
  if (!track) {
    return fallback;
  }

  const primary = track.title.trim();
  const language = track.lang?.trim();

  if (language && primary.localeCompare(language, undefined, { sensitivity: "accent" }) !== 0) {
    return `${primary} (${language})${track.external ? " · External" : ""}`;
  }

  return `${primary}${track.external ? " · External" : ""}`;
}

export function createFsrToast(enabled: boolean): ToastState {
  return createToast(enabled ? "Upscale ON" : "Upscale OFF");
}

export function createAmbientBorderToast(enabled: boolean): ToastState {
  return createToast(enabled ? "Ambient Borders ON" : "Ambient Borders OFF");
}

export function createStereoDownmixToast(enabled: boolean): ToastState {
  return createToast(enabled ? "Stereo Downmix ON" : "Stereo Downmix OFF");
}

export function createAudioNormalizerToast(enabled: boolean): ToastState {
  return createToast(enabled ? "Audio Normalizer ON" : "Audio Normalizer OFF");
}

export function createSvpToast(enabled: boolean): ToastState {
  return createToast(enabled ? "SVP ON" : "SVP OFF");
}

export function createVolumeToast(volume: number): ToastState {
  return createToast(`Volume ${Math.round(volume)}%`);
}

export function createMuteToast(muted: boolean): ToastState {
  return createToast(muted ? "Muted" : "Unmuted");
}

export function createPlaybackSpeedToast(speed: number): ToastState {
  const value = parseFloat(speed.toFixed(2));
  return createToast(`Speed ${value}`);
}

export function createZoomToast(direction: "in" | "out", zoom: number): ToastState {
  const zoomPercent = formatPercent(100 * 2 ** zoom);
  return createToast(`Zoom ${direction === "in" ? "In" : "Out"} (${zoomPercent})`);
}

export function createSubtitleScaleToast(
  direction: "increase" | "decrease",
  scale: number,
): ToastState {
  const scalePercent = formatPercent(scale * 100);
  const prefix = direction === "increase" ? "Increase Subtitle Size" : "Decrease Subtitle Size";
  return createToast(`${prefix} (${scalePercent})`);
}

export function createGammaToast(gamma: number): ToastState {
  const normalizedGamma = Math.round(gamma);
  return createToast(`Gamma ${normalizedGamma}`);
}

export function createTrackToast(
  kind: TrackKind,
  tracks: MediaTrack[],
  selectedTrack: MediaTrack | undefined,
): ToastState {
  if (kind === "audio") {
    const counter = getTrackCounter(tracks, selectedTrack);
    return createToast(
      `Audio: ${getTrackLabel(selectedTrack, "No audio")}${counter ? ` ${counter}` : ""}`,
    );
  }

  const counter = getTrackCounter(tracks, selectedTrack);
  return createToast(
    `Subtitles: ${getTrackLabel(selectedTrack, "Off")}${counter ? ` ${counter}` : ""}`,
  );
}

export function createRoundedCornersToast(radiusPercent: number): ToastState {
  return createToast(
    radiusPercent === 0 ? "Rounded corners off" : `Rounded corners ${radiusPercent}%`,
  );
}
