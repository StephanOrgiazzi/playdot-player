import { afterEach, beforeEach, expect, test } from "bun:test";
import { clearMocks, mockIPC, mockWindows } from "@tauri-apps/api/mocks";
import { createMpvThumbnailConfig } from "../src/integrations/mpv/config";
import { MpvThumbnailer } from "../src/integrations/mpv/MpvThumbnailer";
import { ThumbnailCache } from "../src/integrations/mpv/ThumbnailCache";

const LOCAL_SOURCE = "C:\\media\\movie.mkv";
const NETWORK_SOURCE = "https://example.com/movie.mkv";
const image = () => new Uint8Array([1, 2, 3]).buffer;

let previousWindow: PropertyDescriptor | undefined;
let thumbnailer: MpvThumbnailer;

beforeEach(() => {
  previousWindow = Object.getOwnPropertyDescriptor(globalThis, "window");
  Object.defineProperty(globalThis, "window", { configurable: true, value: {} });
  mockWindows("main");
  thumbnailer = new MpvThumbnailer();
});

afterEach(async () => {
  await thumbnailer.stop();
  clearMocks();
  if (previousWindow) {
    Object.defineProperty(globalThis, "window", previousWindow);
  } else {
    Reflect.deleteProperty(globalThis, "window");
  }
});

function setupNative(
  source: string,
  options: { seeking?: boolean; primaries?: string | null; frameDelayMs?: number },
) {
  const { seeking = false, primaries = "bt.709", frameDelayMs = 0 } = options;
  let frameReadyAt = 0;
  const calls: string[] = [];
  mockIPC((command, payload) => {
    const name = payload && "name" in payload ? String(payload.name) : "";
    calls.push(name ? `${command}:${name}` : command);
    if (command === "create_thumbnail_target") {
      return { rawPath: "frame.bgra", width: 240, height: 135 };
    }
    if (command === "take_thumbnail_frame") {
      return Date.now() < frameReadyAt ? new ArrayBuffer(0) : image();
    }
    if (name === "loadfile" || name === "seek") {
      frameReadyAt = Date.now() + frameDelayMs;
    }
    if (name === "path") return source;
    if (name === "video-params/primaries") return primaries;
    if (name === "seeking") return seeking;
    return null;
  });
  return {
    count: (call: string) => calls.filter((entry) => entry === call).length,
  };
}

const SEEK = "plugin:libmpv|command:seek";
const INIT = "plugin:libmpv|init";

async function hover(seconds: number): Promise<void> {
  thumbnailer.request(seconds);
  await Bun.sleep(220);
}

test("shows an already rendered position without seeking again", async () => {
  const native = setupNative(LOCAL_SOURCE, {});
  const urls: string[] = [];
  thumbnailer.subscribe((url) => {
    urls.push(url);
  });
  thumbnailer.setSource(LOCAL_SOURCE);
  await hover(10);
  const rendered = urls.at(-1);
  expect(rendered).toStartWith("blob:");
  thumbnailer.clear();
  const seeks = native.count(SEEK);
  await hover(10.05);
  expect(urls.at(-1)).toBe(rendered);
  expect(native.count(SEEK)).toBe(seeks);
});

test("renders a position again when its frame may belong to an earlier seek", async () => {
  const native = setupNative(LOCAL_SOURCE, { seeking: true });
  thumbnailer.setSource(LOCAL_SOURCE);
  await hover(10);
  const seeks = native.count(SEEK);
  await hover(10);
  expect(native.count(SEEK)).toBe(seeks + 1);
});

test("forgets the frames of the previous source", async () => {
  const native = setupNative(LOCAL_SOURCE, {});
  thumbnailer.setSource(LOCAL_SOURCE);
  await hover(10);
  thumbnailer.setSource("C:\\media\\other.mkv");
  await hover(10);
  expect(native.count(INIT)).toBe(2);
});

test("prewarms local sources once and reuses the worker on hover", async () => {
  const native = setupNative(LOCAL_SOURCE, {});
  thumbnailer.setSource(LOCAL_SOURCE);
  thumbnailer.prewarm();
  await Bun.sleep(60);
  expect(native.count(INIT)).toBe(1);
  await hover(10);
  expect(native.count(INIT)).toBe(1);
});

test("does not prewarm network sources or sources with unknown colours", async () => {
  const network = setupNative(NETWORK_SOURCE, {});
  thumbnailer.setSource(NETWORK_SOURCE);
  thumbnailer.prewarm();
  await Bun.sleep(60);
  expect(network.count(INIT)).toBe(0);

  const unknown = setupNative(LOCAL_SOURCE, { primaries: null });
  thumbnailer.setSource(LOCAL_SOURCE);
  thumbnailer.prewarm();
  await Bun.sleep(60);
  expect(unknown.count(INIT)).toBe(0);
});

test("waits for slow network frames and seeks once the pointer settles", async () => {
  const native = setupNative(NETWORK_SOURCE, { frameDelayMs: 900 });
  const urls: string[] = [];
  thumbnailer.subscribe((url) => {
    urls.push(url);
  });
  thumbnailer.setSource(NETWORK_SOURCE);
  thumbnailer.request(10);
  thumbnailer.request(20);
  await hover(30);
  await Bun.sleep(950);
  expect(urls.at(-1)).toStartWith("blob:");
  expect(native.count(INIT)).toBe(1);
  expect(native.count(SEEK)).toBe(0);

  thumbnailer.request(40);
  await hover(50);
  await Bun.sleep(950);
  expect(native.count(SEEK)).toBe(1);
  await hover(50);
  expect(native.count(SEEK)).toBe(1);
});

test("keeps the frame of a network seek the pointer left", async () => {
  const native = setupNative(NETWORK_SOURCE, { frameDelayMs: 300 });
  thumbnailer.setSource(NETWORK_SOURCE);
  await hover(10);
  thumbnailer.clear();
  await Bun.sleep(250);
  const urls: string[] = [];
  thumbnailer.subscribe((url) => {
    urls.push(url);
  });
  await hover(10);
  expect(urls.at(-1)).toStartWith("blob:");
  expect(native.count(SEEK)).toBe(0);
});

test("evicts the least recently used thumbnail", () => {
  const cache = new ThumbnailCache();
  for (let second = 0; second < 200; second += 1) {
    cache.store(second, image(), true);
  }
  cache.get(0);
  cache.store(200, image(), true);
  expect(cache.get(0)).not.toBeNull();
  expect(cache.get(1)).toBeNull();
  cache.clear();
  expect(cache.get(0)).toBeNull();
});

test("downscales HDR frames before tone-mapping them", () => {
  const target = { rawPath: "frame.bgra", width: 240, height: 135 };
  const filter = String(
    createMpvThumbnailConfig(target, { seconds: 0, exact: false }, true).initialOptions?.vf,
  );
  expect(filter).toContain(":out_color_matrix=bt2020nc,");
  expect(filter.indexOf("scale=w=240")).toBeLessThan(filter.indexOf("tonemap="));
});
