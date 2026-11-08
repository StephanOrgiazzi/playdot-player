import { Effect, Schema } from "effect";
import { command } from "./libmpv-api";

class FsrShaderError extends Schema.TaggedError<FsrShaderError>()("Fsr.ShaderError", {
  cause: Schema.Defect(),
}) {
  override get message(): string {
    return this.cause instanceof Error && this.cause.message
      ? this.cause.message
      : "Failed to apply FSR shaders";
  }
}

const changeShaderList = (operation: "append" | "remove", shaderPath: string) =>
  Effect.tryPromise({
    try: () => command("change-list", ["glsl-shaders", operation, shaderPath]),
    catch: (cause) => new FsrShaderError({ cause }),
  });

const removeShaders = (shaderPaths: readonly string[]) =>
  Effect.forEach(
    [...shaderPaths].reverse(),
    (shaderPath) => changeShaderList("remove", shaderPath),
    {
      discard: true,
    },
  );

const rollBackShaders = (shaderPaths: readonly string[]) =>
  Effect.forEach(
    [...shaderPaths].reverse(),
    (shaderPath) => changeShaderList("remove", shaderPath).pipe(Effect.ignore),
    { discard: true },
  );

const applyShaderBundle = Effect.fn("Fsr.applyShaderBundle")(function* (bundle: string[]) {
  const appliedShaderPaths: string[] = [];
  return yield* Effect.forEach(
    bundle,
    (shaderPath) =>
      changeShaderList("append", shaderPath).pipe(
        Effect.tap(() =>
          Effect.sync(() => {
            appliedShaderPaths.push(shaderPath);
          }),
        ),
      ),
    { discard: true },
  ).pipe(
    Effect.as(appliedShaderPaths),
    Effect.catch((error) =>
      rollBackShaders(appliedShaderPaths).pipe(Effect.andThen(Effect.fail(error))),
    ),
  );
});

export const enableFsrShaders = Effect.fn("Fsr.enableShaders")(function* (
  shaderBundles: string[][],
) {
  return yield* shaderBundles.reduce<Effect.Effect<string[], FsrShaderError>>(
    (previousAttempt, bundle) =>
      previousAttempt.pipe(Effect.catch(() => applyShaderBundle(bundle))),
    Effect.fail(new FsrShaderError({ cause: new Error("FSR shader resource is unavailable") })),
  );
});

export const disableFsrShaders = Effect.fn("Fsr.disableShaders")(function* (
  appliedShaderPaths: readonly string[],
) {
  yield* removeShaders(appliedShaderPaths);
});
