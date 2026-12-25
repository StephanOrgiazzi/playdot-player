const MAX_THUMBNAILS = 200;
const TIME_STEP_SECONDS = 0.25;

type CachedThumbnail = {
  readonly url: string;
  /** False for keyframe previews, which a precise frame should still replace. */
  readonly isFinal: boolean;
};

/** Least-recently-used thumbnails of a single source, owning their object URLs. */
export class ThumbnailCache {
  private readonly entries = new Map<number, CachedThumbnail>();

  get(seconds: number): CachedThumbnail | null {
    const key = getTimeKey(seconds);
    const entry = this.entries.get(key);
    if (!entry) {
      return null;
    }

    this.entries.delete(key);
    this.entries.set(key, entry);
    return entry;
  }

  /** Returns the URL to display, which is the existing one when it is more precise. */
  store(seconds: number, image: ArrayBuffer, isFinal: boolean): string {
    const existing = this.get(seconds);
    if (existing?.isFinal && !isFinal) {
      return existing.url;
    }

    const key = getTimeKey(seconds);
    this.remove(key);
    const url = URL.createObjectURL(new Blob([image], { type: "image/bmp" }));
    this.entries.set(key, { url, isFinal });

    const [oldestKey] = this.entries.keys();
    if (this.entries.size > MAX_THUMBNAILS && oldestKey !== undefined) {
      this.remove(oldestKey);
    }
    return url;
  }

  clear(): void {
    for (const { url } of this.entries.values()) {
      URL.revokeObjectURL(url);
    }
    this.entries.clear();
  }

  private remove(key: number): void {
    const entry = this.entries.get(key);
    if (entry) {
      URL.revokeObjectURL(entry.url);
      this.entries.delete(key);
    }
  }
}

function getTimeKey(seconds: number): number {
  return Math.round(seconds / TIME_STEP_SECONDS);
}
