import { afterEach, beforeEach, describe, expect, test } from "bun:test";
import { clearMocks, mockIPC, mockWindows } from "@tauri-apps/api/mocks";
import { isMp3Source } from "../src/integrations/mpv/audioArtwork";
import { AUDIO_NORMALIZER_FILTER } from "../src/integrations/mpv/config";
import { MpvPlayer } from "../src/integrations/mpv/MpvPlayer";

let previousWindow: PropertyDescriptor | undefined;

beforeEach(() => {
  previousWindow = Object.getOwnPropertyDescriptor(globalThis, "window");
  Object.defineProperty(globalThis, "window", {
    configurable: true,
    value: {
      crypto: globalThis.crypto,
      requestAnimationFrame: () => 1,
      cancelAnimationFrame: () => undefined,
    },
  });
  mockWindows("main");
});

afterEach(() => {
  clearMocks();
  if (previousWindow) {
    Object.defineProperty(globalThis, "window", previousWindow);
  } else {
    Reflect.deleteProperty(globalThis, "window");
  }
});

function setupPlayer() {
  const operations: string[] = [];
  mockIPC((command, payload) => {
    if (payload && "name" in payload) {
      if (command === "plugin:libmpv|set_property" && payload.name === "af" && "value" in payload) {
        operations.push(`af=${String(payload.value)}`);
      }
      if (command === "plugin:libmpv|command" && payload.name === "loadfile") {
        operations.push("loadfile");
      }
    }
    return null;
  });
  return { operations, player: new MpvPlayer() };
}

describe("MP3 detection", () => {
  test("recognizes local paths and web URLs by extension", () => {
    expect(isMp3Source("C:\\music\\song.mp3")).toBe(true);
    expect(isMp3Source("C:\\music\\SONG.MP3")).toBe(true);
    expect(isMp3Source("https://example.com/song.mp3?token=1")).toBe(true);
    expect(isMp3Source("C:\\music\\song.flac")).toBe(false);
    expect(isMp3Source("C:\\videos\\movie.mp3.mkv")).toBe(false);
  });
});

describe("audio normalizer on MP3 files", () => {
  test("drops a saved preference's filter before an MP3 starts playing", async () => {
    const { player, operations } = setupPlayer();
    await player.setAudioNormalizerEnabled(true);
    await player.start();

    await player.loadFile("C:\\music\\song.mp3");

    expect(operations).toEqual(["af=", "loadfile"]);
    expect(player.getSnapshot().audioNormalizerEnabled).toBe(true);
  });

  test("restores the filter before the next file that is not an MP3", async () => {
    const { player, operations } = setupPlayer();
    await player.setAudioNormalizerEnabled(true);
    await player.start();
    await player.loadFile("C:\\music\\song.mp3");
    operations.length = 0;

    await player.loadFile("C:\\videos\\movie.mkv");

    expect(operations).toEqual([`af=${AUDIO_NORMALIZER_FILTER}`, "loadfile"]);
  });

  test("never applies the filter while an MP3 is loaded", async () => {
    const { player, operations } = setupPlayer();
    await player.start();
    await player.loadFile("C:\\music\\song.mp3");
    operations.length = 0;

    await player.setAudioNormalizerEnabled(true);

    expect(operations).toEqual(["af="]);
  });
});
