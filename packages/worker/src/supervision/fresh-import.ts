/** Importing code that this process has imported before as it is now, so that a change to it needs no restart. */
import { createRequire, registerHooks } from "node:module";
import { sep } from "node:path";
import { pathToFileURL } from "node:url";

const MARK = "factorify-load=";
const MARKED = new RegExp(`[?&]${MARK}(\\d+)`);

/** The folder of each load, as the addresses of what is in it begin. */
const loads: Array<string> = [];

/** The folder of the load that a module belongs to, and its mark. */
const loadOf = (address: string | undefined) => {
  const number = address === undefined ? undefined : MARKED.exec(address)?.[1];
  const folder = number === undefined ? undefined : loads[Number(number)];
  return folder === undefined ? undefined : { mark: `${MARK}${number}`, folder };
};

/** A package is no part of the code. There must be one Effect and one SDK in a process. */
const isPackage = (place: string): boolean => place.includes("/node_modules/");

/** Whatever a marked module imports from its folder is marked too, and so is not taken from what was imported before. */
const passMarksOn = () =>
  registerHooks({
    resolve: (specifier, context, next) => {
      const load = loadOf(context.parentURL);
      const found = next(specifier, context);
      return load === undefined || !found.url.startsWith(load.folder) || isPackage(found.url) || MARKED.test(found.url)
        ? found
        : { ...found, url: `${found.url}${found.url.includes("?") ? "&" : "?"}${load.mark}` };
    },
  });

/** CommonJS modules, as those of a checkout that does not say `"type": "module"`, are kept by their files alone. */
const { cache } = createRequire(import.meta.url);
const forgetCommonJs = (folder: string) => {
  for (const file of Object.keys(cache)) if (file.startsWith(folder) && !isPackage(file)) delete cache[file];
};

/**
 * An address to import a file from once more, together with all it imports from this folder. What is running goes on
 * with the modules it has, which stay in memory.
 */
export const freshAddress = (file: string, folder: string): string => {
  if (loads.length === 0) passMarksOn();
  forgetCommonJs(`${folder}${sep}`);
  const number = loads.push(pathToFileURL(`${folder}${sep}`).href) - 1;
  return `${pathToFileURL(file).href}?${MARK}${number}`;
};
