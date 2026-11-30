import { execFile } from 'child_process';
import { promises as fs } from 'fs';
import path from 'path';
import { promisify } from 'util';

const executeFile = promisify(execFile);
type SegmentRole = 'bootloader' | 'partition-table' | 'application' | 'ota-data-initializer';
type InputFile = { role: string; path: string };
const roles: Record<SegmentRole, string> = {
  bootloader: 'bootloader', 'partition-table': 'partitions', application: 'application',
  'ota-data-initializer': 'ota-data-initializer',
};

/** Older ESP32 Arduino platforms declare their flash map only in the USB upload recipe.
 * Use its exact files and offsets for offline merge, without opening a serial device.
 */
export async function mergeLegacyEsp32Flash(
  properties: Record<string, string>, buildRoot: string, sdkPath: string, files: readonly InputFile[],
  flashSizeBytes: number,
): Promise<Map<SegmentRole, number>> {
  const recipe = properties['tools.esptool_py.upload.pattern_args'] ?? '';
  const flashArgs = /(?:^|\s)write[_-]flash\s+([\s\S]+)$/iu.exec(recipe)?.[1];
  if (!flashArgs) throw new Error('Legacy ESP32 Artifact requires a resolved write-flash segment list.');
  // Consume options only before the first segment. Unrecognized inputs must never be dropped.
  const option = /^(?:-z|--compress|--erase[-_]all|--flash[-_](?:mode|freq|size)\s+[\w.-]+)(?:\s+|$)/iu;
  let rest = flashArgs.trim();
  while (option.test(rest)) rest = rest.replace(option, '').trimStart();
  const expected = new Map<string, SegmentRole>();
  for (const [role, fileRole] of Object.entries(roles)) {
    const candidates = files.filter(file => file.role === fileRole);
    if (candidates.length !== 1) throw new Error('Legacy ESP32 Artifact requires one ' + role + ' file.');
    const file = role === 'ota-data-initializer' ? path.join(sdkPath, 'tools', 'partitions', 'boot_app0.bin') : path.join(buildRoot, candidates[0].path);
    expected.set(await fs.realpath(file), role as SegmentRole);
  }
  const offsets = new Map<SegmentRole, number>();
  const args: string[] = [];
  const ranges: { start: number; end: number }[] = [];
  while (rest) {
    const match = /^(0x[\da-f]+|\d+)\s+"([^"]+)"(?:\s+|$)/iu.exec(rest);
    if (!match || !path.isAbsolute(match[2])) throw new Error('Legacy ESP32 Artifact contains an unsupported flash input: ' + rest);
    const role = expected.get(await fs.realpath(match[2]));
    if (!role || offsets.has(role)) throw new Error('Legacy ESP32 Artifact contains an extra or duplicate flash input: ' + match[2]);
    const offset = Number(match[1]);
    if (!Number.isSafeInteger(offset) || offset < 0) throw new Error('Invalid legacy flash offset.');
    const stat = await fs.stat(match[2]);
    const end = offset + stat.size;
    if (!stat.isFile() || stat.size === 0 || !Number.isSafeInteger(end) || end > flashSizeBytes
        || ranges.some(range => offset < range.end && end > range.start)) {
      throw new Error('Legacy ESP32 flash segments overlap or exceed flash capacity.');
    }
    ranges.push({ start: offset, end });
    offsets.set(role, offset);
    args.push(match[1], match[2]);
    rest = rest.slice(match[0].length).trim();
  }
  if (offsets.size !== expected.size) throw new Error('Incomplete legacy ESP32 Artifact flash map.');
  const toolRoot = properties['tools.esptool_py.path'];
  const toolName = properties['tools.esptool_py.cmd'];
  if (!toolRoot || !path.isAbsolute(toolRoot) || !toolName || path.basename(toolName) !== toolName) {
    throw new Error('Legacy ESP32 Artifact requires the installed esptool executable.');
  }
  const tool = path.join(toolRoot, toolName);
  const app = files.find(file => file.role === 'application')!;
  const temp = await fs.mkdtemp(path.join(buildRoot, '.esp32-merge-'));
  try {
    const image = path.join(temp, 'image.bin');
    const command = ['--chip', properties['build.mcu'], 'merge_bin', '-o', image, ...args];
    await executeFile(tool.endsWith('.py') ? 'python3' : tool, tool.endsWith('.py') ? [tool, ...command] : command);
    await fs.rename(image, path.join(buildRoot, app.path.replace(/\.bin$/i, '.merged.bin')));
  } finally {
    await fs.rm(temp, { recursive: true, force: true });
  }
  return offsets;
}
