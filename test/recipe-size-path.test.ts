import assert from 'node:assert/strict';
import test from 'node:test';
import { RecipeRunner } from '../src/RecipeRunner';

const size = 'recipe.size.pattern';
const buildPath = 'C:\\实现按键切换 OLED 动画\\.build';
const tool = 'C:/ESP Tools/xtensa-esp-elf-size.exe';

test('ESP32 size receives a native ELF path on Windows after recipe expansion', () => {
  const runner = new RecipeRunner({
    'compiler.path': 'C:/ESP Tools/',
    'compiler.size.cmd': 'xtensa-esp-elf-size.exe',
    'build.path': buildPath,
    'build.project_name': 'sketch',
    [size]: '"{compiler.path}{compiler.size.cmd}" -A "{build.path}/{build.project_name}.elf"'
  });
  const prepared = runner.prepareRecipe(size);
  const elf = buildPath + (process.platform === 'win32' ? '\\' : '/') + 'sketch.elf';
  assert.equal(prepared.expandedCommand, '"' + tool + '" -A "' + buildPath + '/sketch.elf"');
  assert.deepEqual(prepared.args, ['-A', elf]);
  assert.deepEqual(prepared.argv, [tool, '-A', elf]);
});

test('numbered size recipes handle absolute drive and UNC inputs without rewriting flags or relative paths', () => {
  const key = 'recipe.size.1.pattern';
  const inputs = ['D:/测试/a.ELF', '//server/share/测试/b.elf'];
  const other = ['-A', '--input=D:/测试/a.elf', 'relative/c.elf', 'D:/测试/a.bin'];
  const runner = new RecipeRunner({ [key]: ['avr-size', ...other, ...inputs].join(' ') });
  const expected = process.platform === 'win32' ? ['D:\\测试\\a.ELF', '\\\\server\\share\\测试\\b.elf'] : inputs;
  assert.deepEqual(runner.prepareRecipe(key).args, [...other, ...expected]);
});

test('other recipes and size wrappers preserve their original arguments', () => {
  for (const [key, executable] of [
    ['recipe.hooks.prebuild.1.pattern', tool],
    [size, 'cmd.exe'],
    [size, 'custom-size.cmd'],
    [size, 'python.exe']
  ]) {
    const elf = buildPath + '/sketch.elf';
    const runner = new RecipeRunner({ [key]: '"' + executable + '" "' + elf + '"' });
    assert.deepEqual(runner.prepareRecipe(key).argv, [executable, elf]);
  }
});
