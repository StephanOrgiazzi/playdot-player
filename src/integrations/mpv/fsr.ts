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

export const enableFsrShaders = Effect.fn("Fsr.enableShaders")(function* (
  shaderPaths: readonly string[],
) {
  if (shaderPaths.length === 0) {
    return yield* new FsrShaderError({ cause: new Error("FSR shader resource is unavailable") });
  }

  const appliedShaderPaths: string[] = [];
  return yield* Effect.forEach(
    shaderPaths,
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

export const disableFsrShaders = Effect.fn("Fsr.disableShaders")(function* (
  appliedShaderPaths: readonly string[],
) {
  yield* removeShaders(appliedShaderPaths);
});
