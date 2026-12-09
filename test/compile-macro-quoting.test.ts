import assert from 'node:assert/strict';
import test from 'node:test';
import { CompileConfigManager } from '../src/CompileConfigManager';
import { localizeWindowsLinkPaths } from '../src/NinjaGenerator';
import { escapeQuotedDefines } from '../src/utils/escapeQuotes';

test('Ninja compile arguments normalize Arduino string macros once', () => {
  // UNO R4 wraps PROJECT_NAME in double quotes, while Nano ESP32 uses single quotes.
  const recipe = [
    '"C:/Arduino Tools/g++.exe" -c',
    '"-DPROJECT_NAME="C:/Coder weather via HTTP/.build/main""',
    '-DboardName="ESP32 Dev Module"',
    `'-DUSB_PRODUCT="Nano ESP32"' '-DUSB_DEBUG=1'`,
    `-DSIZE=(4) "-IC:/Arduino SDK/include" "@C:/Arduino SDK/includes.rsp"`,
  ].join(' ');
  const config = new CompileConfigManager(null).parseCompileConfig({
    platform: { 'recipe.cpp.o.pattern': recipe },
  });

  assert.equal(config.args.cpp, [
    '-c',
    String.raw`"-DPROJECT_NAME=\"C:/Coder weather via HTTP/.build/main\""`,
    String.raw`"-DboardName=\"ESP32 Dev Module\""`,
    String.raw`"-DUSB_PRODUCT=\"Nano ESP32\"" -DUSB_DEBUG=1`,
    `"-DSIZE=(4)" "-IC:/Arduino SDK/include" "@C:/Arduino SDK/includes.rsp"`,
  ].join(' '));
});

test('string macros keep C escapes and already escaped arguments', () => {
  const args = String.raw`-DQUOTED="two \"words\"" "-DREADY=\"already quoted\""`;
  const expected = String.raw`"-DQUOTED=\"two \\\"words\\\"\"" "-DREADY=\"already quoted\""`;

  assert.equal(escapeQuotedDefines(args), expected);
  assert.equal(escapeQuotedDefines(expected), expected);
});

test('the Windows Ninja link recipe uses relative paths for its map and own core archive', () => {
  const buildPath = 'C:/aily-tests/小车 OLED 屏/.build';
  const archive = buildPath.replaceAll('/', '\\') + '/core.a';
  const flags = `"-Wl,--Map=${buildPath}/sketch.map" "-L${buildPath}/lib" "${archive}" "C:/vendor/core.a" "-Wl,--Map=C:/reports/other.map"`;
  assert.equal(localizeWindowsLinkPaths(flags, buildPath, 'win32'),
    `"-Wl,--Map=sketch.map" "-L${buildPath}/lib" core.a "C:/vendor/core.a" "-Wl,--Map=C:/reports/other.map"`);
  assert.equal(localizeWindowsLinkPaths(flags, buildPath, 'darwin'), flags);
  assert.equal(localizeWindowsLinkPaths('"-Wl,--Map={build.path}/{build.project_name}.map"', buildPath, 'win32'),
    '"-Wl,--Map={build.project_name}.map"');
});
