import { Effect } from "effect";
import { command, destroy, getProperty, init, observeProperties, setProperty } from "./libmpv-api";
import { AmbientBorder } from "./ambientBorder";
import { isLikelyAudioSource, isMp3Source, readAudioArtworkUrl } from "./audioArtwork";
import { OBSERVED_PROPERTIES, clampMpvVolume } from "./constants";
import {
  AUDIO_NORMALIZER_FILTER,
  createMpvConfig,
  getMpvResourcePaths,
  getStereoDownmixMpvOptions,
} from "./config";
import { disableFsrShaders, enableFsrShaders } from "./fsr";
import { MpvThumbnailer } from "./MpvThumbnailer";
import * as playbackControl from "./playbackControl";
import { applyObservedProperty } from "./stateUpdates";
import { getNextAudioTrackSelection, getNextSubtitleTrackSelection } from "./tracks";
import { setVideoViewportHidden } from "./videoViewport";
import { syncSvpMpvFilter } from "@integrations/svp/mpv";
import { LatestValueWriter } from "@shared/lib/LatestValueWriter";
import {
  DEFAULT_PLAYBACK_SPEED,
  EMPTY_PLAYER_STATE,
  type MediaTrack,
  type PlayerState,
} from "@features/player/model/playerState";
type PlayerListener = (state: PlayerState) => void;
type LoadRequest = { path: string; generation: number; startSeconds: number | null };
type PropertyWrite = { value: number; previousValue: number };
type VolumeWrite = PropertyWrite & { previousMute: boolean };
const MIN_PLAYBACK_SPEED = 0.01;

export class MpvPlayer {
  private state: PlayerState = { ...EMPTY_PLAYER_STATE };
  private readonly thumbnailer = new MpvThumbnailer();

  private readonly listeners = new Set<PlayerListener>();
  private emitFrameId: number | null = null;
  private unlisten: (() => void) | null = null;
  private upscaleShaderPaths: readonly string[] = [];
  private appliedUpscaleShaderPaths: string[] = [];
  private readonly ambientBorder = new AmbientBorder();
  private mediaGeneration = 0;
  private started = false;

  private readonly loadWriter = new LatestValueWriter<LoadRequest>((request) =>
    this.loadCurrentFile(request),
  );
  private readonly volumeWriter = new LatestValueWriter<VolumeWrite>((write) =>
    this.applyVolume(write),
  );
  private readonly playbackSpeedWriter = new LatestValueWriter<PropertyWrite>((write) =>
    this.applyPlaybackSpeed(write),
  );
  private readonly absoluteSeekWriter = new LatestValueWriter<number>((seconds) =>
    command("seek", [seconds, "absolute+exact"]),
  );
  private readonly fsrWriter = new LatestValueWriter<boolean>((enabled) => this.applyFsr(enabled));
  private readonly svpFilterWriter = new LatestValueWriter<void>(() => this.applySvpFilter());

  private update(patch: Partial<PlayerState>): void {
    this.state = { ...this.state, ...patch };
    this.emit();
  }

  private clearPendingEmit(): void {
    if (this.emitFrameId === null) {
      return;
    }

    window.cancelAnimationFrame(this.emitFrameId);
    this.emitFrameId = null;
  }

  private emit(): void {
    if (this.emitFrameId !== null) {
      return;
    }

    this.emitFrameId = window.requestAnimationFrame(() => {
      this.emitFrameId = null;

      for (const listener of this.listeners) {
        listener(this.state);
      }
    });
  }

  private emitImmediately(): void {
    this.clearPendingEmit();
    for (const listener of this.listeners) {
      listener(this.state);
    }
  }

  private async setPlayerFlag(name: "pause" | "mute", value: boolean): Promise<void> {
    const nextValue = await playbackControl.setMpvFlag(name, value);
    const stateKey = name === "pause" ? "paused" : "mute";
    if (this.state[stateKey] === nextValue) {
      return;
    }

    this.state = { ...this.state, [stateKey]: nextValue };
    this.emit();
  }

  subscribe(listener: PlayerListener): () => void {
    this.listeners.add(listener);
    listener(this.state);
    return (): void => {
      this.listeners.delete(listener);
    };
  }

  getSnapshot(): PlayerState {
    return this.state;
  }

  subscribeThumbnail = (listener: (url: string) => void): (() => void) =>
    this.thumbnailer.subscribe(listener);

  requestThumbnail = this.thumbnailer.request.bind(this.thumbnailer);

  clearThumbnail = this.thumbnailer.clear.bind(this.thumbnailer);

  async start(): Promise<void> {
    await this.initialize();
  }

  async stop(): Promise<void> {
    const shouldDestroy = this.started || this.unlisten !== null;
    this.mediaGeneration += 1;

    await Promise.all([
      this.loadWriter.whenIdle(),
      this.volumeWriter.whenIdle(),
      this.playbackSpeedWriter.whenIdle(),
      this.absoluteSeekWriter.whenIdle(),
      this.fsrWriter.whenIdle(),
      this.ambientBorder.whenIdle(),
      this.svpFilterWriter.whenIdle(),
    ]);

    this.clearPendingEmit();
    this.unlisten?.();
    this.unlisten = null;
    this.upscaleShaderPaths = [];
    this.appliedUpscaleShaderPaths = [];
    this.ambientBorder.detach();
    this.started = false;
    await Promise.all([readAudioArtworkUrl(null).catch(() => ""), setVideoViewportHidden(false)]);
    const {
      ambientBorderEnabled,
      audioNormalizerEnabled,
      stereoDownmixEnabled,
      svpAvailable,
      svpEnabled,
    } = this.state;
    this.state = {
      ...EMPTY_PLAYER_STATE,
      ambientBorderEnabled,
      audioNormalizerEnabled,
      stereoDownmixEnabled,
      svpAvailable,
      svpEnabled,
    };
    this.emitImmediately();

    if (!shouldDestroy) {
      return;
    }

    await Promise.all([destroy().catch(() => undefined), this.thumbnailer.stop()]);
  }

  async setSvpEnabled(enabled: boolean): Promise<void> {
    await this.setEnhancement("svpEnabled", enabled, () => this.svpFilterWriter.write(undefined));
  }

  setSvpAvailable(available: boolean): void {
    if (this.state.svpAvailable !== available) {
      this.update({ svpAvailable: available });
    }
  }

  async setStereoDownmixEnabled(enabled: boolean): Promise<void> {
    await this.setEnhancement("stereoDownmixEnabled", enabled, () =>
      this.applyStereoDownmixSettings(enabled),
    );
  }

  async setAudioNormalizerEnabled(enabled: boolean): Promise<void> {
    await this.setEnhancement("audioNormalizerEnabled", enabled, () => this.syncAudioNormalizer());
  }

  // The saved preference stays as is: only the filter is withheld while an MP3 is loaded.
  private syncAudioNormalizer(): Promise<void> {
    const isActive = this.state.audioNormalizerEnabled && !this.state.isMp3Source;
    return setProperty("af", isActive ? AUDIO_NORMALIZER_FILTER : "");
  }

  async setAmbientBorderEnabled(enabled: boolean): Promise<void> {
    await this.setEnhancement("ambientBorderEnabled", enabled, () => this.syncAmbientBorder());
  }

  // Audio artwork hides the video with margins, which keepaspect=no would make mpv ignore.
  private syncAmbientBorder(): Promise<void> {
    return this.ambientBorder.sync(
      this.state.ambientBorderEnabled && !this.state.isAudioArtworkActive,
    );
  }

  private async setEnhancement(
    key: "ambientBorderEnabled" | "stereoDownmixEnabled" | "audioNormalizerEnabled" | "svpEnabled",
    enabled: boolean,
    apply: () => Promise<void>,
  ): Promise<void> {
    const previous = this.state[key];
    if (previous === enabled) {
      return;
    }

    this.update({ [key]: enabled });
    if (!this.started) {
      return;
    }

    try {
      await apply();
    } catch (error) {
      if (this.state[key] === enabled) {
        this.update({ [key]: previous });
      }
      throw error;
    }
  }

  async setFsrEnabled(enabled: boolean): Promise<void> {
    await this.fsrWriter.write(enabled);
  }

  private async applyFsr(enabled: boolean): Promise<void> {
    const applied = this.appliedUpscaleShaderPaths.length > 0;
    if (!this.started || applied === enabled) {
      return;
    }

    if (enabled) {
      this.appliedUpscaleShaderPaths = await Effect.runPromise(
        enableFsrShaders(this.upscaleShaderPaths),
      );
    } else {
      await Effect.runPromise(disableFsrShaders(this.appliedUpscaleShaderPaths));
      this.appliedUpscaleShaderPaths = [];
    }
    this.update({ fsrEnabled: enabled });
  }

  loadFile(path: string, startSeconds: number | null = null): Promise<void> {
    const generation = ++this.mediaGeneration;
    return this.loadWriter.write({ path, generation, startSeconds });
  }

  private async loadCurrentFile({ path, generation, startSeconds }: LoadRequest): Promise<void> {
    if (!this.isCurrentGeneration(generation)) {
      return;
    }

    const isAudioSource = isLikelyAudioSource(path);
    const audioArtworkUrl = await readAudioArtworkUrl(isAudioSource ? path : null).catch(() => "");
    if (!this.isCurrentGeneration(generation)) {
      return;
    }

    this.thumbnailer.setSource(isAudioSource ? null : path);
    this.prepareAudioArtworkLoad(audioArtworkUrl);
    const isMp3 = isMp3Source(path);
    if (isMp3 !== this.state.isMp3Source) {
      this.update({ isMp3Source: isMp3 });
      await this.syncAudioNormalizer();
    }
    await Promise.all([
      setVideoViewportHidden(audioArtworkUrl.length > 0),
      this.syncAmbientBorder().catch(() => undefined),
    ]);
    if (!this.isCurrentGeneration(generation)) {
      return;
    }

    await this.loadMpvFile(path, generation, startSeconds);
  }

  async togglePlayPause(): Promise<void> {
    const generation = this.mediaGeneration;
    const [confirmedPaused, restart] = await Promise.all([
      playbackControl.readMpvFlag("pause"),
      playbackControl.readMpvPlaybackRestart(),
    ]);
    if (!this.isCurrentGeneration(generation)) return;
    if (restart) return this.loadFile(restart.path, restart.startSeconds);

    const nextPause = playbackControl.getNextPauseForTransportToggle(this.state, confirmedPaused);
    await this.setPlayerFlag("pause", nextPause);
  }

  async seekAbsolute(seconds: number): Promise<void> {
    await this.absoluteSeekWriter.write(Math.max(0, seconds));
  }

  async seekRelative(seconds: number): Promise<void> {
    await command("seek", [seconds, "relative"]);
  }

  private async initialize(): Promise<void> {
    if (this.started || this.unlisten) {
      await destroy().catch(() => undefined);
    }

    const resourcePaths = await getMpvResourcePaths();
    const config = await createMpvConfig(resourcePaths, {
      audioNormalizerEnabled: this.state.audioNormalizerEnabled,
      stereoDownmixEnabled: this.state.stereoDownmixEnabled,
      svpAvailable: this.state.svpAvailable,
    });
    await init(config);
    this.upscaleShaderPaths = resourcePaths.upscaleShaderPaths;
    this.appliedUpscaleShaderPaths = [];
    this.ambientBorder.attach(resourcePaths.ambientBorderShaderPath);
    this.started = true;

    this.state = { ...this.state, initialized: true };
    this.emit();

    this.unlisten = await observeProperties(OBSERVED_PROPERTIES, (event) => {
      if (event.name === "vf") {
        void this.svpFilterWriter.write(undefined).catch(() => undefined);
        return;
      }
      if (this.thumbnailer.observe(event) || this.ambientBorder.observe(event)) {
        return;
      }
      if (
        ((event.name === "volume" || event.name === "mute") && !this.volumeWriter.isIdle()) ||
        (event.name === "speed" && !this.playbackSpeedWriter.isIdle())
      ) {
        return;
      }

      const nextState = applyObservedProperty(this.state, event);
      if (nextState === this.state) {
        return;
      }

      this.state = nextState;
      this.emit();
    });

    await this.syncAmbientBorder().catch(() => {
      this.update({ ambientBorderEnabled: false });
    });
  }

  private async applySvpFilter(): Promise<void> {
    if (!this.state.svpAvailable || !this.started) {
      return;
    }

    await syncSvpMpvFilter(this.state.svpEnabled);
  }

  private prepareAudioArtworkLoad(audioArtworkUrl: string): void {
    const isAudioArtworkActive = audioArtworkUrl.length > 0;
    const nextState = {
      ...this.state,
      isAudioArtworkActive,
      audioArtworkUrl,
    };

    if (
      nextState.isAudioArtworkActive === this.state.isAudioArtworkActive &&
      nextState.audioArtworkUrl === this.state.audioArtworkUrl
    ) {
      return;
    }

    this.state = nextState;
    this.emitImmediately();
  }

  setVolume(volume: number): Promise<void> {
    const previousVolume = this.state.volume;
    const previousMute = this.state.mute;
    const nextVolume = clampMpvVolume(volume);
    const nextMute = nextVolume > 0 ? false : this.state.mute;

    if (nextVolume !== this.state.volume || nextMute !== this.state.mute) {
      this.state = {
        ...this.state,
        volume: nextVolume,
        mute: nextMute,
      };
      this.emit();
    }

    return this.volumeWriter.write({
      value: nextVolume,
      previousValue: previousVolume,
      previousMute,
    });
  }

  private async applyVolume({ value, previousValue, previousMute }: VolumeWrite): Promise<void> {
    try {
      if (value > 0) {
        await setProperty("mute", false);
      }
      await setProperty("volume", value);
      if (
        !this.volumeWriter.isSuperseded() &&
        (this.state.volume !== value || (value > 0 && this.state.mute))
      ) {
        const nextState = { ...this.state, volume: value };
        if (value > 0) nextState.mute = false;
        this.state = nextState;
        this.emit();
      }
    } catch (error) {
      if (!this.volumeWriter.isSuperseded()) {
        const [volume, mute] = await Promise.all([
          getProperty("volume", "double").catch(() => null),
          playbackControl.readMpvFlag("mute"),
        ]);
        this.state = {
          ...this.state,
          volume: volume ?? previousValue,
          mute: mute ?? previousMute,
        };
        this.emit();
      }
      throw error;
    }
  }

  async toggleMute(): Promise<void> {
    await this.setPlayerFlag("mute", !this.state.mute);
  }

  async adjustPlaybackSpeed(multiplier: number): Promise<number> {
    const currentSpeed = this.state.playbackSpeed || DEFAULT_PLAYBACK_SPEED;
    const nextSpeed = Math.max(MIN_PLAYBACK_SPEED, Number((currentSpeed * multiplier).toFixed(3)));

    if (nextSpeed !== this.state.playbackSpeed) {
      this.state = { ...this.state, playbackSpeed: nextSpeed };
      this.emit();
    }

    await this.playbackSpeedWriter.write({
      value: nextSpeed,
      previousValue: currentSpeed,
    });
    return nextSpeed;
  }

  private async applyPlaybackSpeed({ value, previousValue }: PropertyWrite): Promise<void> {
    try {
      await setProperty("speed", value);
      if (!this.playbackSpeedWriter.isSuperseded() && this.state.playbackSpeed !== value) {
        this.state = { ...this.state, playbackSpeed: value };
        this.emit();
      }
    } catch (error) {
      if (!this.playbackSpeedWriter.isSuperseded()) {
        const confirmedSpeed = await getProperty("speed", "double").catch(() => null);
        const reconciledSpeed = confirmedSpeed ?? previousValue;
        if (reconciledSpeed !== this.state.playbackSpeed) {
          this.state = { ...this.state, playbackSpeed: reconciledSpeed };
          this.emit();
        }
      }
      throw error;
    }
  }

  async adjustVideoZoom(delta: number): Promise<void> {
    await command("add", ["video-zoom", delta]);
  }

  async adjustSubtitleScale(delta: number): Promise<void> {
    await command("add", ["sub-scale", delta]);
  }

  async adjustGamma(delta: number): Promise<void> {
    await command("add", ["gamma", delta]);
  }

  async setAudioTrack(id: number | "no"): Promise<void> {
    await this.setTrackSelection("audio", id);
  }

  async setSubtitleTrack(id: number | "no"): Promise<void> {
    await this.setTrackSelection("sub", id);
  }

  async cycleAudioTrack(): Promise<void> {
    const nextTrackId = getNextAudioTrackSelection(this.state);
    if (nextTrackId !== null) {
      await this.setAudioTrack(nextTrackId);
    }
  }

  async cycleSubtitleTrack(): Promise<void> {
    const nextSelection = getNextSubtitleTrackSelection(this.state);
    if (nextSelection !== null) {
      await this.setSubtitleTrack(nextSelection);
    }
  }

  private async applyStereoDownmixSettings(enabled: boolean): Promise<void> {
    const nextOptions = Object.entries(getStereoDownmixMpvOptions(enabled));
    const previousOptions = getStereoDownmixMpvOptions(!enabled);
    const applied: string[] = [];

    try {
      for (const [name, value] of nextOptions) {
        await setProperty(name, value);
        applied.push(name);
      }
    } catch (error) {
      await Promise.allSettled(
        applied.reverse().map((name) => setProperty(name, previousOptions[name] ?? "")),
      );
      throw error;
    }
  }

  private async setTrackSelection(
    type: Extract<MediaTrack["type"], "audio" | "sub">,
    selection: number | "no",
  ): Promise<void> {
    const stateKey = type === "audio" ? "selectedAudioTrackId" : "selectedSubtitleTrackId";
    const property = type === "audio" ? "aid" : "sid";
    const previousSelection = this.state[stateKey];
    const nextSelection = selection === "no" ? null : selection;

    if (previousSelection !== nextSelection) {
      this.state = { ...this.state, [stateKey]: nextSelection };
      this.emit();
    }

    try {
      await command("set", [property, String(selection)]);
    } catch (error) {
      if (this.state[stateKey] === nextSelection) {
        this.state = { ...this.state, [stateKey]: previousSelection };
        this.emit();
      }
      throw error;
    }
  }

  private isCurrentGeneration(generation: number): boolean {
    return generation === this.mediaGeneration;
  }

  private async loadMpvFile(
    path: string,
    generation: number,
    startSeconds: number | null,
  ): Promise<void> {
    await playbackControl.loadMpvSource(path, startSeconds);
    if (!this.isCurrentGeneration(generation)) {
      return;
    }
    if (startSeconds === null) {
      await playbackControl.resetMpvPerMediaDefaults();
    }
    if (!this.isCurrentGeneration(generation)) {
      return;
    }
    await this.setPlayerFlag("pause", false);
  }
}
