import { afterEach, beforeEach, describe, expect, test } from "bun:test";
import { clearMocks, mockIPC, mockWindows } from "@tauri-apps/api/mocks";
import {
  AmbientBorder,
  formatAmbientBorderOptions,
  INITIAL_AMBIENT_BORDER_GEOMETRY,
  updateAmbientBorderGeometry,
} from "../src/integrations/mpv/ambientBorder";
import { AUDIO_NORMALIZER_FILTER } from "../src/integrations/mpv/config";
import { MpvPlayer } from "../src/integrations/mpv/MpvPlayer";

const SHADER_PATH = "C:\\app\\_up_\\shaders\\ambient-border.glsl";

let previousWindow: PropertyDescriptor | undefined;
let mockedIpc: Parameters<typeof mockIPC>[0];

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
  let failKeepAspect = false;

  mockedIpc = (command, payload) => {
    if (command === "resolve_ambient_border_shader") {
      return SHADER_PATH;
    }
    if (command === "plugin:libmpv|set_property" && payload && "name" in payload) {
      if (payload.name === "keepaspect" && failKeepAspect) {
        throw new Error("keepaspect rejected");
      }
      if (["keepaspect", "glsl-shader-opts"].includes(String(payload.name))) {
        operations.push(`${String(payload.name)}=${String(payload.value)}`);
      }
    }
    if (
      command === "plugin:libmpv|command" &&
      payload &&
      "name" in payload &&
      payload.name === "change-list" &&
      "args" in payload &&
      Array.isArray(payload.args)
    ) {
      operations.push(`shaders ${payload.args.slice(1).join(" ")}`);
    }
    return null;
  };
  mockIPC(mockedIpc);

  return {
    operations,
    player: new MpvPlayer(),
    rejectKeepAspect: (): void => {
      failKeepAspect = true;
    },
  };
}

describe("ambient border options", () => {
  test("describe the displayed shape of the picture", () => {
    expect(formatAmbientBorderOptions({ aspect: 2.39, rotation: 0, zoom: -0.5 })).toBe(
      "ambient_picture_aspect=2.39,ambient_zoom=-0.5",
    );
  });

  test("swap the aspect of a sideways picture", () => {
    expect(formatAmbientBorderOptions({ aspect: 2, rotation: 90, zoom: 0 })).toBe(
      "ambient_picture_aspect=0.5,ambient_zoom=0",
    );
  });

  test("leave the aspect to the shader until mpv reports one", () => {
    expect(formatAmbientBorderOptions(INITIAL_AMBIENT_BORDER_GEOMETRY)).toBe(
      "ambient_picture_aspect=0,ambient_zoom=0",
    );
  });

  test("forget the aspect when the video goes away", () => {
    const loaded = updateAmbientBorderGeometry(INITIAL_AMBIENT_BORDER_GEOMETRY, {
      name: "video-params/aspect",
      data: 1.5,
    });
    expect(loaded.aspect).toBe(1.5);
    expect(
      updateAmbientBorderGeometry(loaded, { name: "video-params/aspect", data: undefined }).aspect,
    ).toBeNull();
  });

  test("ignore unrelated properties", () => {
    expect(
      updateAmbientBorderGeometry(INITIAL_AMBIENT_BORDER_GEOMETRY, { name: "pause", data: true }),
    ).toBe(INITIAL_AMBIENT_BORDER_GEOMETRY);
  });
});

describe("ambient border toggle", () => {
  const ENABLE_SEQUENCE = [
    "glsl-shader-opts=ambient_picture_aspect=0,ambient_zoom=0",
    `shaders pre ${SHADER_PATH}`,
    "keepaspect=false",
  ];

  test("installs the shader before lifting keepaspect and restores keepaspect first", async () => {
    const { player, operations } = setupPlayer();
    await player.start();

    await player.setAmbientBorderEnabled(true);
    expect(operations).toEqual(ENABLE_SEQUENCE);

    operations.length = 0;
    await player.setAmbientBorderEnabled(false);
    expect(operations).toEqual(["keepaspect=true", `shaders remove ${SHADER_PATH}`]);
  });

  test("applies a saved preference when the player starts", async () => {
    const { player, operations } = setupPlayer();
    await player.setAmbientBorderEnabled(true);
    expect(operations).toEqual([]);

    await player.start();
    expect(operations).toEqual(ENABLE_SEQUENCE);
    expect(player.getSnapshot().ambientBorderEnabled).toBe(true);
  });

  test("keeps saved enhancements in effect from the first mpv start", async () => {
    let initialOptions: unknown;
    const { player } = setupPlayer();
    const respond = mockedIpc;
    mockIPC((command, payload) => {
      if (command === "plugin:libmpv|init" && payload && "mpvConfig" in payload) {
        initialOptions = payload.mpvConfig;
      }
      return respond(command, payload);
    });
    await player.setAudioNormalizerEnabled(true);
    await player.setAmbientBorderEnabled(true);

    await player.start();

    expect(initialOptions).toMatchObject({ initialOptions: { af: AUDIO_NORMALIZER_FILTER } });
    expect(player.getSnapshot().audioNormalizerEnabled).toBe(true);
    expect(player.getSnapshot().ambientBorderEnabled).toBe(true);
  });

  test("never lifts keepaspect without a shader on disk", async () => {
    const { operations } = setupPlayer();
    const ambientBorder = new AmbientBorder();
    ambientBorder.attach(null);

    await expect(ambientBorder.sync(true)).rejects.toThrow("unavailable");
    expect(operations).toEqual([]);
  });

  test("follows geometry changes without reinstalling the shader", async () => {
    const { operations } = setupPlayer();
    const ambientBorder = new AmbientBorder();
    ambientBorder.attach(SHADER_PATH);
    await ambientBorder.sync(true);
    operations.length = 0;

    expect(ambientBorder.observe({ name: "video-zoom", data: 1 })).toBe(true);
    await ambientBorder.whenIdle();
    expect(operations).toEqual(["glsl-shader-opts=ambient_picture_aspect=0,ambient_zoom=1"]);
  });

  test("removes the shader again when keepaspect cannot be lifted", async () => {
    const { player, operations, rejectKeepAspect } = setupPlayer();
    await player.start();
    rejectKeepAspect();

    await expect(player.setAmbientBorderEnabled(true)).rejects.toThrow("keepaspect rejected");
    expect(operations.at(-1)).toBe(`shaders remove ${SHADER_PATH}`);
    expect(player.getSnapshot().ambientBorderEnabled).toBe(false);
  });
});
