import fs from 'fs-extra';
import path from 'path';

/** Arduino-ESP32 ships ESP-SR model data separately in its upload recipe.
 * The normal objcopy merged image only contains the boot chain and application. */
export async function stageEsp32SpeechModel(
  properties: Record<string, string>, buildRoot: string, partitionFile: string,
  mergedFile: string,
): Promise<{ offset: number; imagePath: string; modelPath: string } | undefined> {
  const flags = properties['upload.extra_flags'] ?? '';
  if (!/\bsrmodels\.bin\b/i.test(flags)) return undefined;
  const pair = /^(0x[\da-f]+|\d+)\s+(?:"([^"]+)"|(.+))$/i.exec(flags.trim());
  const reference = pair && (pair[2] || pair[3]).replace(/\\/g, '/');
  const modelPath = path.join(buildRoot, 'srmodels.bin');
  if (!pair || (reference !== '{build.path}/srmodels.bin' && reference !== modelPath.replace(/\\/g, '/'))) {
    throw new Error('ESP-SR model requires a single resolved upload offset and srmodels.bin.');
  }
  const offset = Number(pair[1]);
  const sdk = properties['compiler.sdk.path'];
  if (!sdk || !path.isAbsolute(sdk)) throw new Error('ESP-SR requires the selected compiler SDK.');
  const table = await fs.readFile(path.join(buildRoot, partitionFile));
  let modelSize = 0;
  const partitions: { begin: number; end: number }[] = [];
  for (let i = 0; i + 32 <= table.length && table.readUInt16LE(i) === 0x50aa; i += 32) {
    const begin = table.readUInt32LE(i + 4);
    const size = table.readUInt32LE(i + 8);
    partitions.push({ begin, end: begin + size });
    const name = table.toString('ascii', i + 12, i + 28).split('\0')[0];
    if (name === 'model') {
      if (modelSize || table[i + 2] !== 1 || begin !== offset || !size) {
        throw new Error('ESP-SR upload offset does not match a unique model data partition.');
      }
      modelSize = size;
    }
  }
  const source = path.join(sdk, 'esp_sr', 'srmodels.bin');
  const stat = await fs.stat(source);
  const image = await fs.readFile(path.join(buildRoot, mergedFile));
  if (!stat.isFile() || !stat.size || stat.size > modelSize || offset + modelSize > image.length
      || partitions.filter(p => p.begin < offset + modelSize && offset < p.end).length !== 1) {
    throw new Error('ESP-SR model does not fit its dedicated flash partition.');
  }
  const model = await fs.readFile(source);
  if (model.length !== stat.size) throw new Error('ESP-SR model changed during packaging.');
  const occupied = image.subarray(offset, offset + model.length);
  if (!occupied.every(byte => byte === 0xff) && !occupied.equals(model)) {
    throw new Error('ESP-SR model conflicts with the SDK merged image.');
  }
  model.copy(image, offset);
  const output = path.join(buildRoot, '.aily-flash');
  await fs.ensureDir(output);
  const temp = await fs.mkdtemp(path.join(output, 'staging-'));
  const imagePath = path.join(output, mergedFile);
  try {
    await fs.writeFile(path.join(temp, 'model'), model);
    await fs.writeFile(path.join(temp, 'image'), image);
    await fs.rename(path.join(temp, 'model'), modelPath);
    await fs.rename(path.join(temp, 'image'), imagePath);
  } finally {
    await fs.remove(temp);
  }
  return { offset, imagePath, modelPath };
}
