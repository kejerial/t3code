import * as NodeServices from "@effect/platform-node/NodeServices";
import * as NodeModule from "node:module";
import { fromYaml } from "@t3tools/shared/schemaYaml";
import * as Effect from "effect/Effect";
import * as FileSystem from "effect/FileSystem";
import * as Path from "effect/Path";
import * as Schema from "effect/Schema";

interface AfterPackContext {
  readonly appOutDir: string;
  readonly targets?: ReadonlyArray<{ readonly name: string }>;
  readonly packager: {
    readonly appInfo: {
      readonly productFilename: string;
      readonly updaterCacheDirName?: string;
    };
    readonly config?: {
      readonly publish?: unknown;
    };
  };
}

const prepareServerCompileCache: (context: AfterPackContext) => Promise<void> =
  NodeModule.createRequire(import.meta.url)("./prepare-server-compile-cache.cjs");

const encodeAppUpdateYaml = Schema.encodeEffect(
  fromYaml(Schema.Record(Schema.String, Schema.Unknown)),
);

// A fixed mtime keeps an unchanged loose asset's ZIP entry byte-identical across builds,
// so the Mac updater can reuse it instead of downloading it again.
// Seconds since the epoch, as `utimes` takes them.
const assetModifiedTime = Date.UTC(2000, 0, 1, 12) / 1000;

class UnpackedAssetsSymlinkError extends Schema.TaggedError<UnpackedAssetsSymlinkError>()(
  "UnpackedAssetsSymlinkError",
  { path: Schema.String },
) {
  override get message() {
    return `Unexpected symlink in unpacked client assets: ${this.path}`;
  }
}

class ServerCompileCacheError extends Schema.TaggedError<ServerCompileCacheError>()(
  "ServerCompileCacheError",
  { cause: Schema.Defect() },
) {
  override get message() {
    return "Preparing the server compile cache failed";
  }
}

// Matches electron-builder's PublishManager macOS check: `dir` builds omit dmg/zip targets.
const hasMacArchiveTarget = (context: AfterPackContext): boolean =>
  context.targets?.some((target) => target.name === "dmg" || target.name === "zip") ?? false;

// electron-builder skips writing app-update.yml for `dir` targets; emit it here before
// fuses/signing so local `dir` installs keep the same auto-update config as DMG/ZIP builds.
const ensureDirTargetAppUpdateConfig = Effect.fn("ensureDirTargetAppUpdateConfig")(function* (
  context: AfterPackContext,
) {
  const publish = context.packager.config?.publish;
  const firstPublish = Array.isArray(publish) ? publish[0] : publish;
  if (typeof firstPublish !== "object" || firstPublish === null || Array.isArray(firstPublish)) {
    return;
  }

  const fs = yield* FileSystem.FileSystem;
  const path = yield* Path.Path;
  const updateConfigPath = path.join(
    context.appOutDir,
    `${context.packager.appInfo.productFilename}.app`,
    "Contents/Resources/app-update.yml",
  );
  if (yield* fs.exists(updateConfigPath)) return;

  const updateConfig: Record<string, unknown> = {
    ...(firstPublish as Record<string, unknown>),
    ...(context.packager.appInfo.updaterCacheDirName
      ? { updaterCacheDirName: context.packager.appInfo.updaterCacheDirName }
      : {}),
  };
  const yamlContent = yield* encodeAppUpdateYaml(updateConfig);
  yield* fs.writeFileString(updateConfigPath, yamlContent);
});

const pinUnpackedAssetTimes = Effect.fn("pinUnpackedAssetTimes")(function* (
  context: AfterPackContext,
) {
  const fs = yield* FileSystem.FileSystem;
  const path = yield* Path.Path;
  const assets = path.join(
    context.appOutDir,
    `${context.packager.appInfo.productFilename}.app`,
    "Contents/Resources/app.asar.unpacked/apps/server/dist/client/assets",
  );
  const actual = yield* fs
    .realPath(assets)
    .pipe(Effect.catchReason("PlatformError", "NotFound", () => Effect.undefined));
  if (actual === undefined) return;
  const expected = path.join(
    yield* fs.realPath(context.appOutDir),
    path.relative(context.appOutDir, assets),
  );
  // Never follow a staged link out of the build tree.
  if (actual !== expected) return yield* new UnpackedAssetsSymlinkError({ path: assets });
  for (const entry of yield* fs.readDirectoryEntries(actual)) {
    // Directory entries report symlinks as their own type, so `utimes` only touches regular files.
    if (entry.type === "File") {
      yield* fs.utimes(path.join(actual, entry.name), assetModifiedTime, assetModifiedTime);
    }
  }
});

const afterPackEffect = Effect.fn("macosAfterPack")(function* (context: AfterPackContext) {
  if (hasMacArchiveTarget(context)) {
    yield* pinUnpackedAssetTimes(context);
  } else {
    yield* ensureDirTargetAppUpdateConfig(context);
  }
  yield* Effect.tryPromise({
    try: () => prepareServerCompileCache(context),
    catch: (cause) => new ServerCompileCacheError({ cause }),
  });
});

export default function afterPack(context: AfterPackContext): Promise<void> {
  return afterPackEffect(context).pipe(Effect.provide(NodeServices.layer), Effect.runPromise);
}
