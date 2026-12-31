import { registerHooks } from 'node:module';
import path from 'node:path';
import { fileURLToPath, pathToFileURL } from 'node:url';

const __dirname = path.dirname(fileURLToPath(import.meta.url));
const mockUrl = pathToFileURL(path.join(__dirname, 'mock-sdk.mjs')).href;
const sdkSpecifiers = new Set(['sdk', 'sdk/kv', 'sdk/cache', 'sdk/api', 'sdk/fetch', 'sdk/tasks', 'sdk/db']);

registerHooks({
  resolve(specifier, context, nextResolve) {
    if (sdkSpecifiers.has(specifier)) {
      return { url: mockUrl, shortCircuit: true };
    }
    return nextResolve(specifier, context);
  },
});
