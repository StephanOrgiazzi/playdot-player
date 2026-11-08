import { afterEach, beforeEach, describe, expect, test } from "bun:test";
import { clearMocks, mockIPC, mockWindows } from "@tauri-apps/api/mocks";
import { Effect } from "effect";
import { enableFsrShaders } from "../src/integrations/mpv/fsr";

const SHADER_PATHS = ["C:\\app\\shaders\\FSR.glsl", "C:\\app\\shaders\\adaptive-luma-ultra.glsl"];

let previousWindow: PropertyDescriptor | undefined;

beforeEach(() => {
  previousWindow = Object.getOwnPropertyDescriptor(globalThis, "window");
  Object.defineProperty(globalThis, "window", {
    configurable: true,
    value: { crypto: globalThis.crypto },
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

function recordShaderOperations(rejectedPath?: string): string[] {
  const operations: string[] = [];
  mockIPC((command, payload) => {
    if (
      command === "plugin:libmpv|command" &&
      payload &&
      "args" in payload &&
      Array.isArray(payload.args)
    ) {
      const [, operation, shaderPath] = payload.args.map(String);
      if (shaderPath === rejectedPath && operation === "append") {
        throw new Error("mpv rejected the shader");
      }
      operations.push(`${operation} ${shaderPath}`);
    }
    return null;
  });
  return operations;
}

describe("enableFsrShaders", () => {
  test("appends the resolved shaders in order", async () => {
    const operations = recordShaderOperations();

    const applied = await Effect.runPromise(enableFsrShaders(SHADER_PATHS));

    expect(applied).toEqual(SHADER_PATHS);
    expect(operations).toEqual(SHADER_PATHS.map((shaderPath) => `append ${shaderPath}`));
  });

  // mpv accepts missing files, so an install without its shaders must fail here rather than
  // reporting Upscale as on.
  test("fails without touching mpv when the install has no shaders", async () => {
    const operations = recordShaderOperations();

    await expect(Effect.runPromise(enableFsrShaders([]))).rejects.toThrow(
      "FSR shader resource is unavailable",
    );
    expect(operations).toEqual([]);
  });

  test("rolls back the shaders it already appended when mpv rejects one", async () => {
    const operations = recordShaderOperations(SHADER_PATHS[1]);

    await expect(Effect.runPromise(enableFsrShaders(SHADER_PATHS))).rejects.toThrow(
      "mpv rejected the shader",
    );
    expect(operations).toEqual([`append ${SHADER_PATHS[0]}`, `remove ${SHADER_PATHS[0]}`]);
  });
});
