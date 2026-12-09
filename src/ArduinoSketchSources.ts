import fs from 'fs-extra';
import path from 'path';
import { glob } from 'glob';
import { toHostPathKey } from './utils/HostPlatform';

export const PROJECT_SKETCH_DEPENDENCY_PREFIX = '__project_sketch_';
const SOURCE_EXTENSIONS = ['.c', '.cpp', '.cc', '.cxx', '.S', '.s'];
const EXCLUDED_PROJECT_DIRECTORIES = new Set([
  'libraries', 'node_modules', 'data', 'examples', 'extras', 'test', 'tests', 'docs',
]);

/** Arduino compiles the folder-named tab first, then other tabs alphabetically. */
export async function collectArduinoSketchTabs(entry: string): Promise<string[]> {
  if (path.extname(entry).toLowerCase() !== '.ino') return [entry];
  const root = path.dirname(entry);
  const names = (await fs.readdir(root, { withFileTypes: true }))
    .filter(item => item.isFile() && /\.(ino|pde)$/i.test(item.name))
    .map(item => item.name).sort();
  const primary = names.find(name => name.toLowerCase() === `${path.basename(root)}.ino`.toLowerCase())
    || path.basename(entry);
  return [primary, ...names.filter(name => name !== primary)].map(name => path.join(root, name));
}

export async function readArduinoSketch(entry: string): Promise<string> {
  const tabs = await collectArduinoSketchTabs(entry);
  const parts = await Promise.all(tabs.map(async filename =>
    `#line 1 ${JSON.stringify(filename.replace(/\\/g, '/'))}\n${await fs.readFile(filename, 'utf8')}\n`));
  return parts.join('\n');
}

/** Only root translation units and src/ recurse; data/, examples/ and caches do not. */
export async function collectArduinoSketchSources(entry: string): Promise<string[]> {
  if (path.extname(entry).toLowerCase() !== '.ino') return [];
  const root = path.dirname(entry);
  return (await glob(['*', 'src/**/*'], { cwd: root, absolute: true, nodir: true, follow: false }))
    .filter(filename => SOURCE_EXTENSIONS.includes(path.extname(filename)))
    .sort();
}

/** Explicit Coder roots contain authored translation units. The entry is built
 * separately, while libraries and generated files use their own collectors. */
export async function collectProjectSketchSources(entry: string, roots: readonly string[]): Promise<Map<string, string[]>> {
  const groups = new Map<string, string[]>();
  if (!roots.length || path.extname(entry).toLowerCase() === '.ino') return groups;

  const seen = new Set([toHostPathKey(await fs.realpath(entry))]);
  const seenRoots = new Set<string>();
  for (const directory of roots.map(root => path.resolve(root)).sort()) {
    const directoryStat = await fs.lstat(directory).catch(error => {
      if (error.code === 'ENOENT') return undefined;
      throw error;
    });
    if (!directoryStat?.isDirectory()) continue;
    const directoryKey = toHostPathKey(await fs.realpath(directory));
    if (seenRoots.has(directoryKey)) continue;
    seenRoots.add(directoryKey);
    const sources: string[] = [];
    const visit = async (folder: string): Promise<void> => {
      const entries = await fs.readdir(folder, { withFileTypes: true });
      for (const item of entries) {
        if (item.name.startsWith('.') || EXCLUDED_PROJECT_DIRECTORIES.has(item.name.toLowerCase())) continue;
        const filename = path.join(folder, item.name);
        if (item.isDirectory()) {
          await visit(filename);
        } else if (item.isFile() && SOURCE_EXTENSIONS.includes(path.extname(filename))) {
          const key = toHostPathKey(await fs.realpath(filename));
          if (seen.has(key)) continue;
          seen.add(key);
          sources.push(filename);
        }
      }
    };
    await visit(directory);
    groups.set(directory, sources.sort());
  }
  return groups;
}
