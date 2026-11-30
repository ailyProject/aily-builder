import assert from 'node:assert/strict';
import { mkdtemp, mkdir, rm, writeFile } from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';
import test from 'node:test';
import { mergeLegacyEsp32Flash } from '../src/Esp32LegacyFlash';

test('legacy flash map rejects extra, missing, ambiguous and out-of-range segments before invoking esptool', async () => {
  const root = await mkdtemp(path.join(os.tmpdir(), 'legacy flash '));
  try {
    const ota = path.join(root, 'sdk', 'tools', 'partitions', 'boot_app0.bin');
    const files = [
      { role: 'bootloader', path: 'boot.bin' }, { role: 'partitions', path: 'parts.bin' },
      { role: 'application', path: 'app.bin' }, { role: 'ota-data-initializer', path: 'aily-boot-app0.bin' },
    ];
    await mkdir(path.dirname(ota), { recursive: true });
    for (const file of [...files.map(file => path.join(root, file.path)), ota, path.join(root, 'voice.dat')]) {
      await writeFile(file, Buffer.alloc(8, 1));
    }
    const segments = [`0 "${path.join(root, 'boot.bin')}"`, `0x10 "${path.join(root, 'parts.bin')}"`,
      `0x20 "${ota}"`, `0x30 "${path.join(root, 'app.bin')}"`];
    const check = (args: string[]) => mergeLegacyEsp32Flash({
      'tools.esptool_py.upload.pattern_args': 'write_flash -z --flash_mode dio ' + args.join(' '),
    }, root, path.join(root, 'sdk'), files, 64);
    await assert.rejects(check(segments), /installed esptool/);
    await assert.rejects(check([...segments, `0x38 "${path.join(root, 'voice.dat')}"`]), /extra or duplicate/);
    await assert.rejects(check([...segments, segments[1]]), /extra or duplicate/);
    await assert.rejects(check(segments.slice(0, 3)), /Incomplete/);
    await assert.rejects(check(['bad-entry', ...segments]), /unsupported flash input/);
    await assert.rejects(check([segments[0], segments[1].replace('0x10','0x4'), ...segments.slice(2)]), /overlap/);
    await assert.rejects(check([...segments.slice(0, 3), segments[3].replace('0x30','0x40')]), /exceed/);
  } finally {
    await rm(root, { recursive: true, force: true });
  }
});
