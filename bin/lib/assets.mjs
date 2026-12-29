import fs from "node:fs";
import path from "node:path";
import * as agyProvider from "./asset-providers/agy.mjs";
import { formatExtensions } from "./image-size.mjs";

export const DEFAULT_PROVIDER = "agy";

export const BUILTIN_PROVIDERS = Object.freeze({
  [agyProvider.name]: agyProvider,
});

function resolveProvider(requested, config, providers) {
  const name = requested || config?.assets?.provider || DEFAULT_PROVIDER;
  const adapter = providers[name];
  if (!adapter) {
    const known = Object.keys(providers).sort().join(", ");
    throw new Error(`unknown asset provider "${name}" (available: ${known || "none"})`);
  }
  return adapter;
}

function assertSupported(adapter, { aspectRatio, references, size, transparent }) {
  const { name, capabilities } = adapter;
  if (aspectRatio && !capabilities.aspectRatios.includes(aspectRatio)) {
    throw new Error(
      `provider "${name}" does not support aspect ratio "${aspectRatio}" (supported: ${capabilities.aspectRatios.join(", ")})`,
    );
  }
  if (references.length > 0 && !capabilities.referenceImages) {
    throw new Error(`provider "${name}" does not support reference images`);
  }
  if (size && !capabilities.outputSize) {
    throw new Error(`provider "${name}" does not support explicit output size ("${size}")`);
  }
  if (transparent && !capabilities.transparency) {
    throw new Error(`provider "${name}" does not support transparency`);
  }
}

// refuses before generating: nothing is converted, and an existing file is only replaced on request
function assertDestination(adapter, outputPath, overwrite) {
  const formats = adapter.capabilities.outputFormats;
  const extensions = formats.flatMap(formatExtensions);
  if (!extensions.includes(path.extname(outputPath).toLowerCase())) {
    throw new Error(
      `provider "${adapter.name}" writes ${formats.join(", ")}: --output "${outputPath}" must end in ${extensions.join(" or ")}`,
    );
  }
  if (!overwrite && fs.lstatSync(path.resolve(outputPath), { throwIfNoEntry: false })) {
    throw new Error(`"${outputPath}" already exists: pass --overwrite to replace it, or choose another path`);
  }
}

export function listProviders({ config = {}, providers = BUILTIN_PROVIDERS } = {}) {
  const active = config?.assets?.provider || DEFAULT_PROVIDER;
  return Object.values(providers).map((adapter) => ({
    name: adapter.name,
    default: adapter.name === active,
    capabilities: adapter.capabilities,
  }));
}

export function generateAsset(request, { config = {}, providers = BUILTIN_PROVIDERS, deps = {} } = {}) {
  const prompt = String(request?.prompt || "").trim();
  if (!prompt) throw new Error("generate requires --prompt <text>");
  const outputPath = String(request?.outputPath || "").trim();
  if (!outputPath) throw new Error("generate requires --output <path>");

  const references = Array.isArray(request?.references) ? request.references : [];
  const aspectRatio = request?.aspectRatio || null;
  const size = request?.size || null;
  const transparent = Boolean(request?.transparent);

  const adapter = resolveProvider(request?.provider, config, providers);
  assertSupported(adapter, { aspectRatio, references, size, transparent });
  const overwrite = Boolean(request?.overwrite);
  assertDestination(adapter, outputPath, overwrite);

  const providerConfig = config?.assets?.providers?.[adapter.name] || {};
  return adapter.generate({
    prompt,
    aspectRatio,
    references,
    size,
    transparent,
    outputPath,
    overwrite,
    config: providerConfig,
    deps,
  });
}
