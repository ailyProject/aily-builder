import fs from 'fs-extra';
import path from 'path';
import { glob } from 'glob';
import { SKETCH_SOURCE_EXTENSIONS } from './SketchSources';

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

export async function readArduinoSketch(entry: string, logicalRoot?: string): Promise<string> {
  const tabs = await collectArduinoSketchTabs(entry);
  const parts = await Promise.all(tabs.map(async filename => {
    const location = logicalRoot ? path.posix.join(logicalRoot, path.basename(filename)) : filename.replace(/\\/g, '/');
    return `#line 1 ${JSON.stringify(location)}\n${await fs.readFile(filename, 'utf8')}\n`;
  }));
  return parts.join('\n');
}

/** Only root translation units and src/ recurse; data/, examples/ and caches do not. */
export async function collectArduinoSketchSources(entry: string, options: { includeCppEntry?: boolean } = {}): Promise<string[]> {
  if (!options.includeCppEntry && path.extname(entry).toLowerCase() !== '.ino') return [];
  const root = path.dirname(entry);
  const configuredBuild = process.env.BUILD_PATH ? path.resolve(process.env.BUILD_PATH) : undefined;
  const destination = configuredBuild && path.resolve(root) !== configuredBuild ? configuredBuild : undefined;
  return (await glob(['*', 'src/**/*'], { cwd: root, absolute: true, nodir: true, follow: false }))
    .filter(filename => filename !== entry && (!destination || !filename.startsWith(destination + path.sep))
      && SKETCH_SOURCE_EXTENSIONS.has(path.extname(filename)))
    .sort();
}
