import { Schema } from "effect";
import { LatestValueWriter } from "@shared/lib/LatestValueWriter";
import { command, setProperty, type MpvObservedPropertyEvent } from "./libmpv-api";

const SHADER_OPTIONS_PROPERTY = "glsl-shader-opts";

export const AMBIENT_BORDER_OBSERVED_PROPERTIES = [
  ["video-params/aspect", "double", "none"],
  ["video-params/rotate", "int64", "none"],
  ["video-zoom", "double"],
] as const;

export type AmbientBorderGeometry = {
  aspect: number | null;
  rotation: number;
  zoom: number;
};

export const INITIAL_AMBIENT_BORDER_GEOMETRY: AmbientBorderGeometry = {
  aspect: null,
  rotation: 0,
  zoom: 0,
};

const isMpvNumber = Schema.is(Schema.Finite);

export function updateAmbientBorderGeometry(
  geometry: AmbientBorderGeometry,
  { name, data }: MpvObservedPropertyEvent,
): AmbientBorderGeometry {
  const value = isMpvNumber(data) ? data : null;
  switch (name) {
    case "video-params/aspect":
      return { ...geometry, aspect: value };
    case "video-params/rotate":
      return { ...geometry, rotation: value ?? 0 };
    case "video-zoom":
      return { ...geometry, zoom: value ?? 0 };
    default:
      return geometry;
  }
}

function getPictureAspect({ aspect, rotation }: AmbientBorderGeometry): number {
  if (aspect === null || aspect <= 0) {
    return 0; // The shader falls back to the source size.
  }
  // mpv reports the aspect before rotation.
  return rotation % 180 === 0 ? aspect : 1 / aspect;
}

/** keepaspect=no makes mpv ignore display aspect and zoom, so the shader applies them instead. */
export function formatAmbientBorderOptions(geometry: AmbientBorderGeometry): string {
  return `ambient_picture_aspect=${getPictureAspect(geometry)},ambient_zoom=${geometry.zoom}`;
}

function changeShaderList(operation: "pre" | "remove", shaderPath: string): Promise<void> {
  return command("change-list", ["glsl-shaders", operation, shaderPath]);
}

/**
 * The shader goes first so later OUTPUT hooks, such as the upscale sharpener, see the final picture.
 * It is installed before keepaspect is lifted: without keepaspect=no it finds no borders to fill and
 * leaves the frame as is, whereas keepaspect=no without the shader would show a stretched video.
 */
async function installAmbientBorder(shaderPath: string, options: string): Promise<void> {
  await setProperty(SHADER_OPTIONS_PROPERTY, options);
  await changeShaderList("pre", shaderPath);
  try {
    await setProperty("keepaspect", false);
  } catch (error) {
    await changeShaderList("remove", shaderPath).catch(() => undefined);
    throw error;
  }
}

async function uninstallAmbientBorder(shaderPath: string): Promise<void> {
  await setProperty("keepaspect", true);
  await changeShaderList("remove", shaderPath);
}

/** Keeps the shader, keepaspect and the shader options of one mpv instance in line with `sync`. */
export class AmbientBorder {
  private attached = false;
  private shaderPath: string | null = null;
  private wanted = false;
  private geometry = INITIAL_AMBIENT_BORDER_GEOMETRY;
  private appliedOptions: string | null = null;
  private readonly writer = new LatestValueWriter<void>(() => this.apply());

  attach(shaderPath: string | null): void {
    this.attached = true;
    this.shaderPath = shaderPath;
    this.appliedOptions = null;
  }

  detach(): void {
    this.attached = false;
    this.shaderPath = null;
    this.wanted = false;
    this.geometry = INITIAL_AMBIENT_BORDER_GEOMETRY;
    this.appliedOptions = null;
  }

  sync(wanted: boolean): Promise<void> {
    this.wanted = wanted;
    return this.writer.write(undefined);
  }

  /** Returns whether the event was a geometry change, which needs no further handling. */
  observe(event: MpvObservedPropertyEvent): boolean {
    const geometry = updateAmbientBorderGeometry(this.geometry, event);
    if (geometry === this.geometry) {
      return false;
    }

    this.geometry = geometry;
    void this.writer.write(undefined).catch(() => undefined);
    return true;
  }

  whenIdle(): Promise<void> {
    return this.writer.whenIdle();
  }

  private async apply(): Promise<void> {
    if (!this.attached) {
      return;
    }

    if (!this.wanted) {
      if (this.appliedOptions !== null && this.shaderPath) {
        await uninstallAmbientBorder(this.shaderPath);
        this.appliedOptions = null;
      }
      return;
    }

    if (!this.shaderPath) {
      throw new Error("Ambient border shader is unavailable");
    }

    const options = formatAmbientBorderOptions(this.geometry);
    if (this.appliedOptions === null) {
      await installAmbientBorder(this.shaderPath, options);
    } else if (this.appliedOptions !== options) {
      await setProperty(SHADER_OPTIONS_PROPERTY, options);
    }
    this.appliedOptions = options;
  }
}
