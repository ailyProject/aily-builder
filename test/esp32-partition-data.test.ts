import test from 'node:test';
import assert from 'node:assert/strict';
import { mkdtemp, mkdir, writeFile, readFile, rm } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import path from 'node:path';
import { stageEsp32SpeechModel } from '../src/Esp32PartitionData';

test('stages the selected SDK model at its physical upload offset, preserving the base image', async () => {
  const root = await mkdtemp(path.join(tmpdir(), 'aily-speech model-'));
  try {
    const model = Buffer.from([4, 0, 0, 0, 118]);
    await mkdir(path.join(root, 'esp_sr'));
    await writeFile(path.join(root, 'esp_sr', 'srmodels.bin'), model);
    const table = Buffer.alloc(64, 0xff);
    table.writeUInt16LE(0x50aa);
    table[2] = 1;
    table.writeUInt32LE(256, 4);
    table.writeUInt32LE(128, 8);
    table.fill(0, 12, 28);
    table.write('model', 12);
    const base = Buffer.alloc(512, 0xff);
    await writeFile(path.join(root, 'table.bin'), table);
    await writeFile(path.join(root, 'main.merged.bin'), base);
    const stage = (extra: string) => stageEsp32SpeechModel({
      'upload.extra_flags': extra, 'compiler.sdk.path': root,
    }, root, 'table.bin', 'main.merged.bin');
    assert.equal(await stage(''), undefined);
    const staged = await stage(`0x100 "${path.join(root, 'srmodels.bin')}"`);
    assert.equal(staged!.offset, 256);
    assert.equal(staged!.imagePath, path.join(root, 'aily-flash', 'main.merged.bin'));
    assert.deepEqual(await readFile(staged!.modelPath), model);
    const expected = Buffer.from(base);
    model.copy(expected, 256);
    assert.deepEqual(await readFile(staged!.imagePath), expected);
    assert.deepEqual(await readFile(path.join(root, 'main.merged.bin')), base);
    await assert.rejects(stage('0x110 {build.path}/srmodels.bin'), /offset/);
    await assert.rejects(stage('0x100 ../../srmodels.bin'), /upload offset/);
    base[256] = 7;
    await writeFile(path.join(root, 'main.merged.bin'), base);
    await assert.rejects(stage('0x100 {build.path}/srmodels.bin'), /conflicts/);
    table.writeUInt32LE(4, 8);
    await writeFile(path.join(root, 'table.bin'), table);
    await assert.rejects(stage('0x100 {build.path}/srmodels.bin'), /does not fit/);
  } finally {
    await rm(root, {recursive:true, force:true});
  }
});
