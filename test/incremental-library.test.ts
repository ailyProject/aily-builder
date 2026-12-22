import assert from 'node:assert/strict';
import fs from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';
import test from 'node:test';
import { NinjaCompilationPipeline } from '../src/NinjaCompilationPipeline';
import { dependencyInputIdentity, LIBRARY_HEADER_INPUTS_SCHEME } from '../src/LibraryIndexCache';
import { Logger } from '../src/utils/Logger';
import type { Dependency } from '../src/DependencyAnalyzer';

test('small libraries invalidate Ninja outputs and object keys even with preserved source times', async t => {
  const root = await fs.mkdtemp(path.join(os.tmpdir(), 'aily-incremental-library-'));
  const build = path.join(root, 'build');
  const library = path.join(root, 'AilyProbe');
  const source = path.join(library, 'AilyProbe.cpp');
  const header = path.join(library, 'AilyProbe.h');
  const fragment = path.join(library, 'impl.inc');
  const inline = path.join(library, 'impl.inl');
  const original = { BUILD_PATH: process.env.BUILD_PATH, SKETCH_NAME: process.env.SKETCH_NAME,
    AILY_BUILDER_VERIFIED_LOCAL_ARCHIVE_CACHE: process.env.AILY_BUILDER_VERIFIED_LOCAL_ARCHIVE_CACHE };
  t.after(async () => {
    for (const [key, value] of Object.entries(original)) {
      if (value === undefined) delete process.env[key];
      else process.env[key] = value;
    }
    await fs.rm(root, { recursive: true, force: true });
  });
  process.env.BUILD_PATH = build;
  process.env.SKETCH_NAME = 'sketch';
  process.env.AILY_BUILDER_VERIFIED_LOCAL_ARCHIVE_CACHE = '1';
  await fs.mkdir(library);
  const replace = async (file: string, text: string, year = 2020) => {
    await fs.writeFile(file, text);
    const time = new Date(Date.UTC(year, 0, 1));
    await fs.utimes(file, time, time);
  };
  await replace(source, 'void ailyProbe731() {}');
  await replace(header, '#define REV 731');
  await replace(fragment, 'int value = 1;');
  await replace(inline, 'int local = 1;');
  const dependency: Dependency = { type: 'library', name: 'AilyProbe', path: library, includes: [source] };
  const pipeline = new NinjaCompilationPipeline(new Logger()) as any;
  pipeline.dependencies = [dependency];
  pipeline.compileConfig = { args: {} };
  const prepare = async () => {
    dependency.headerInputsScheme = LIBRARY_HEADER_INPUTS_SCHEME;
    dependency.headerInputs = [[inline, dependencyInputIdentity(inline)!]];
    const verified = await pipeline.archiveCloudCacheManager.prepareVerifiedBuild(pipeline.dependencies, pipeline.compileConfig);
    assert.equal(verified, undefined);
    await pipeline.refreshCacheContextFingerprint(verified?.fingerprint);
    const invalidated = await pipeline.invalidateLocalOutputsForChangedContext();
    const key = pipeline.getCacheKeyArgs('-c %SOURCE_FILE_PATH%', 'library', source);
    return { invalidated, key };
  };
  const outputs = ['library/AilyProbe/AilyProbe.cpp.o', 'AilyProbe.a', 'sketch/sketch.cpp.o', 'sketch.elf'];
  const seed = async () => {
    for (const relative of outputs) {
      const file = path.join(build, relative);
      await fs.mkdir(path.dirname(file), { recursive: true });
      await fs.writeFile(file, 'previous');
    }
  };
  const first = await prepare();
  await seed();
  const other = path.join(build, 'custom.a');
  await fs.writeFile(other, 'unmanaged');
  assert.deepEqual(await prepare(), { invalidated: false, key: first.key });

  let previous = first;
  for (const edit of [
    () => replace(source, 'void ailyProbe947() {}'),
    () => replace(header, '#define REV 947', 2019),
    () => replace(fragment, 'int value = 2;'),
    () => replace(inline, 'int local = 2;'),
    () => { dependency.includes = []; }, // The same files now form a header-only library.
    () => replace(header, '#define REV 731'),
  ]) {
    await edit();
    const current = await prepare();
    assert.equal(current.invalidated, true);
    assert.notDeepEqual(current.key, previous.key);
    for (const relative of outputs) await assert.rejects(fs.stat(path.join(build, relative)), { code: 'ENOENT' });
    assert.equal(await fs.readFile(other, 'utf8'), 'unmanaged');
    await seed();
    assert.deepEqual(await prepare(), { invalidated: false, key: current.key });
    for (const relative of outputs) assert.equal(await fs.readFile(path.join(build, relative), 'utf8'), 'previous');
    previous = current;
  }
});
