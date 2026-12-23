import { statSync } from "node:fs";
import { registerHooks } from "node:module";
import path from "node:path";
import { fileURLToPath, pathToFileURL } from "node:url";

const EXPLICIT_EXT_RE = /\.(?:[cm]?js|[cm]?ts|tsx|jsx|json)$/i;
const CANDIDATE_SUFFIXES = [".ts", ".tsx", "/index.ts", "/index.tsx"];

function isExistingFile(filePath) {
  try {
    return statSync(filePath).isFile();
  } catch {
    return false;
  }
}

registerHooks({
  resolve(specifier, context, nextResolve) {
    if (
      (specifier.startsWith("./") || specifier.startsWith("../")) &&
      context.parentURL?.startsWith("file:") &&
      !EXPLICIT_EXT_RE.test(specifier)
    ) {
      const parentDir = path.dirname(fileURLToPath(context.parentURL));
      for (const suffix of CANDIDATE_SUFFIXES) {
        const candidate = path.resolve(parentDir, `${specifier}${suffix}`);
        if (isExistingFile(candidate)) {
          return nextResolve(pathToFileURL(candidate).href, context);
        }
      }
    }
    return nextResolve(specifier, context);
  },
});
