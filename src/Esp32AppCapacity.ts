import fs from 'fs-extra';
import path from 'path';
import { createHash } from 'crypto';
import { expandRecipeProperties, RecipeRunner, splitQuotedArguments } from './RecipeRunner';
import { resolveArduinoUploadCommand } from './ArduinoUploadCommand';
import { toHostPathKey } from './utils/HostPlatform';

export interface Esp32Partition {
  name: string;
  type: number;
  subtype: number;
  offset: number;
  size: number;
}

export interface Esp32AppCapacity {
  imageFile: string;
  partitionFile: string;
  imageBytes: number;
  maxBytes: number;
  target: Esp32Partition;
  targetMode: 'fixed' | 'ota';
  warnings: string[];
}

interface Esp32CapacityConfig {
  platform: Readonly<Record<string, string>>;
  board?: Readonly<Record<string, string>>;
  fqbnParsed?: { platform?: string };
}

/** Read the SDK's final table, not CSV syntax or menu size estimates. */
export function parseEsp32Partitions(bytes: Buffer): Esp32Partition[] {
  if (!bytes.length || bytes.length % 32 !== 0 || bytes.length > 0x1000) {
    throw new Error('Invalid ESP32 partition table length');
  }
  const partitions: Esp32Partition[] = [];
  for (let at = 0; at < bytes.length; at += 32) {
    const record = bytes.subarray(at, at + 32);
    const magic = record.readUInt16LE(0);
    if (magic === 0xffff || magic === 0xebeb) {
      if (magic === 0xebeb) {
        const expected = createHash('md5').update(bytes.subarray(0, at)).digest();
        if (!record.subarray(2, 16).every(value => value === 0xff)
          || !record.subarray(16).equals(expected)) {
          throw new Error('Invalid ESP32 partition table MD5');
        }
      }
      const padding = magic === 0xffff ? at : at + 32;
      if (!bytes.subarray(padding).every(value => value === 0xff) || !partitions.length) {
        throw new Error('Invalid ESP32 partition table terminator');
      }
      return partitions;
    }
    if (magic !== 0x50aa) throw new Error(`Invalid ESP32 partition record at byte ${at}`);
    const partition: Esp32Partition = {
      type: record[2], subtype: record[3], offset: record.readUInt32LE(4), size: record.readUInt32LE(8),
      name: record.subarray(12, 28).toString('utf8').replace(/\0.*/, '')
    };
    if (partition.type === 0 && (!partition.size || partition.offset + partition.size > 0x100000000)) {
      throw new Error(`Invalid ESP32 APP partition size: ${partition.name}`);
    }
    partitions.push(partition);
  }
  throw new Error('ESP32 partition table is missing its terminator');
}

/** Match the real upload destination; neither the largest nor smallest slot is necessarily it. */
export function selectEsp32AppPartition(partitions: Esp32Partition[], offset: number): Esp32Partition {
  const targets = partitions.filter(partition => partition.type === 0 && partition.offset === offset);
  if (targets.length !== 1) {
    throw new Error(`No unique ESP32 APP partition starts at upload offset 0x${offset.toString(16)}`);
  }
  return targets[0];
}

function samePath(left: string, right: string, cwd: string): boolean {
  const normalize = (file: string) => {
    const absolute = path.resolve(cwd, file);
    // Windows short-path junctions and original Unicode paths name the same output.
    let canonical = absolute;
    try { canonical = fs.realpathSync.native(absolute); } catch { /* missing output is diagnosed below */ }
    return canonical.replace(/\\/g, '/');
  };
  return process.platform === 'win32'
    ? normalize(left).toLowerCase() === normalize(right).toLowerCase()
    : normalize(left) === normalize(right);
}

function uploadOffset(command: string, imageFile: string, buildPath: string): number | undefined {
  const args = splitQuotedArguments(command);
  const offsets = new Set<number>();
  let hasImage = false;
  for (let index = 1; index < args.length; index++) {
    if (!args[index].toLowerCase().endsWith('.bin') || !samePath(args[index], imageFile, buildPath)) continue;
    hasImage = true;
    if (/^(?:0x[0-9a-f]+|\d+)$/i.test(args[index - 1])) {
      offsets.add(Number(args[index - 1]));
    }
  }
  if (!hasImage || offsets.size > 1) {
    throw new Error('Cannot identify one ESP32 APP upload offset from the selected upload recipe');
  }
  return [...offsets][0];
}

function isEsp32Target(config: Esp32CapacityConfig): boolean {
  const platform = config?.platform || {};
  return String(platform['build.arch'] || '').toUpperCase() === 'ESP32'
    || /^esp32(?:[a-z0-9]+)?$/i.test(String(platform['build.mcu'] || ''))
    || config?.fqbnParsed?.platform === 'esp32';
}

const partitionRecipe = 'recipe.objcopy.partitions.bin.pattern';

function resolvePartitionBinary(platform: Readonly<Record<string, string>>, buildPath: string): string {
  const pattern = platform[partitionRecipe];
  const args = pattern ? splitQuotedArguments(expandRecipeProperties(pattern, platform)) : [];
  return path.resolve(buildPath, args.length ? args[args.length - 1] : `${platform['build.project_name'] || 'sketch'}.partitions.bin`);
}

function flashBytes(platform: Readonly<Record<string, string>>): number {
  const match = /^(\d+)\s*(m(?:ib|b)?|k(?:ib|b)?|b)?$/i.exec((platform['build.flash_size'] || '').trim());
  if (!match) return 0;
  const unit = match[2]?.[0].toLowerCase();
  return Number(match[1]) * (unit === 'm' ? 1024 ** 2 : unit === 'k' ? 1024 : 1);
}

function assertPartitionsFitFlash(partitions: Esp32Partition[], platform: Readonly<Record<string, string>>): void {
  const capacity = flashBytes(platform);
  if (!capacity) return;
  const beyondFlash = partitions.find(partition => partition.offset + partition.size > capacity);
  if (beyondFlash) {
    const end = beyondFlash.offset + beyondFlash.size;
    throw new Error(`ESP32_PARTITION_FLASH_CAPACITY: ESP32 partition "${beyondFlash.name}" ends at 0x${end.toString(16)}, beyond the configured flash size (${platform['build.flash_size']}, 0x${capacity.toString(16)} bytes). Select a compatible partition scheme or flash size.`);
  }
}

/** Confirm the SDK-selected layout before dispatching compiler work. */
export async function validateEsp32PartitionLayout(config: Esp32CapacityConfig, buildPath: string): Promise<void> {
  const platform = config.platform || {};
  if (!isEsp32Target(config) || !flashBytes(platform) || !platform[partitionRecipe]
    || !await fs.pathExists(path.join(buildPath, 'partitions.csv'))) return;

  const binary = resolvePartitionBinary(platform, buildPath);
  // Preflight is safe only for a build-owned output. Other platform recipes
  // still have their final partition table validated before returning success.
  if (toHostPathKey(path.dirname(binary)) !== toHostPathKey(path.resolve(buildPath))) return;
  const existing = await fs.lstat(binary).catch((error: NodeJS.ErrnoException) => {
    if (error.code !== 'ENOENT') throw error;
    return undefined;
  });
  if (existing && (!existing.isFile() || existing.nlink !== 1)) return;

  const runner = new RecipeRunner(platform, { cwd: buildPath, env: process.env, windowsHide: true });
  try {
    await runner.runRecipe(partitionRecipe);
    assertPartitionsFitFlash(parseEsp32Partitions(await fs.readFile(binary)), platform);
  } catch (error) {
    await fs.unlink(binary).catch((unlinkError: NodeJS.ErrnoException) => {
      if (unlinkError.code !== 'ENOENT') throw unlinkError;
    });
    throw error;
  }
}

export async function readEsp32AppCapacity(
  arduinoConfig: Esp32CapacityConfig,
  buildPath: string,
  finalOutputPath?: string,
  uploadCommand?: string
): Promise<Esp32AppCapacity | undefined> {
  const platform = arduinoConfig?.platform || {};
  // No filesystem reads or partition assumptions for AVR/STM32/other platforms.
  if (!isEsp32Target(arduinoConfig)) return undefined;

  const name = platform['build.project_name'] || 'sketch';
  const partitionFile = resolvePartitionBinary(platform, buildPath);
  const imageFile = finalOutputPath?.toLowerCase().endsWith('.bin') && !/\.merged\.bin$/i.test(finalOutputPath)
    ? path.resolve(buildPath, finalOutputPath) : path.resolve(buildPath, `${name}.bin`);
  const command = uploadCommand || resolveArduinoUploadCommand({ board: arduinoConfig.board || {}, platform })?.command;
  if (!command) throw new Error('ESP32 APP capacity requires the selected upload recipe');
  const offset = uploadOffset(command, imageFile, buildPath);
  const partitions = parseEsp32Partitions(await fs.readFile(partitionFile));
  assertPartitionsFitFlash(partitions, platform);
  let target: Esp32Partition;
  const targetMode = offset === undefined ? 'ota' : 'fixed';
  if (offset !== undefined) {
    target = selectEsp32AppPartition(partitions, offset);
  } else {
    // DFU/ArduinoOTA pick the next OTA slot on the device, not a host address.
    // Require the image to fit every candidate OTA slot, excluding recovery/test APPs.
    const tool = String(arduinoConfig.board?.['upload.tool.default'] || arduinoConfig.board?.['upload.tool'] || '').split(':').pop();
    const runtimeOta = ['dfu-util', 'esp_ota'].includes(tool)
      || splitQuotedArguments(command).some(arg => /(?:^|[/\\])(?:dfu-util|espota)(?:\.exe|\.py)?$/i.test(arg));
    const slots = partitions.filter(partition => partition.type === 0 && partition.subtype >= 0x10 && partition.subtype <= 0x1f);
    if (!runtimeOta || !slots.length) throw new Error('Cannot identify an ESP32 APP upload offset or runtime OTA slots');
    target = slots.reduce((smallest, slot) => slot.size < smallest.size ? slot : smallest);
  }
  const image = await fs.stat(imageFile);
  if (!image.isFile() || !image.size) throw new Error(`Missing or empty ESP32 APP image: ${imageFile}`);

  // Other slots may intentionally hold a different factory/test image. Do not
  // reject this upload on their behalf; warn about unusable future OTA slots.
  const smallerOta = partitions.filter(partition => partition.type === 0
    && partition.subtype >= 0x10 && partition.subtype <= 0x1f
    && partition.offset !== target.offset && partition.size < image.size);
  const warnings = smallerOta.length ? [
    `This image does not fit OTA partition(s) ${smallerOta.map(partition => `${partition.name} (${partition.size} bytes)`).join(', ')}; subsequent OTA slot rotation is not guaranteed.`
  ] : [];
  return { imageFile, partitionFile, imageBytes: image.size, maxBytes: target.size, target, targetMode, warnings };
}
