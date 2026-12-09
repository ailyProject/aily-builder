const test=require('node:test');
const assert=require('node:assert/strict');
const fs=require('node:fs'); const path=require('node:path'); const os=require('node:os');
const {collectArduinoSketchTabs,readArduinoSketch,collectArduinoSketchSources,collectProjectSketchSources}=require('../dist/src/ArduinoSketchSources');
const {parseCompilerDependencies}=require('../dist/src/ArduinoSketchDependencies');
test('multi-tab sketches merge primary first, preserve diagnostics and compile only Arduino source locations',async t=>{
 const parent=fs.mkdtempSync(path.join(os.tmpdir(),'arduino-sources-'));t.after(()=>fs.rmSync(parent,{recursive:true,force:true}));
 const root=path.join(parent,'Tabs');fs.mkdirSync(root);
 for(const [name,content] of Object.entries({'Tabs.ino':'void setup(){helper();}\nvoid loop(){}','A.ino':'void helper(){}','Z.ino':'int z;','extra.cpp':'int extra;','src/deep/core.cpp':'int core;','src/deep/c_api.c':'int c_api;','data/ignore.cpp':'#error wrong','examples/ignore.cpp':'#error wrong','.build/ignore.cpp':'#error wrong'})){
  fs.mkdirSync(path.dirname(path.join(root,name)),{recursive:true});fs.writeFileSync(path.join(root,name),content);
 }
 const entry=path.join(root,'A.ino');
 assert.deepEqual((await collectArduinoSketchTabs(entry)).map(file=>path.basename(file)),['Tabs.ino','A.ino','Z.ino']);
 const code=await readArduinoSketch(entry);assert.ok(code.indexOf('void setup')<code.indexOf('void helper'));assert.match(code,/#line 1 .*A\.ino/);
 assert.deepEqual((await collectArduinoSketchSources(entry)).map(file=>path.relative(root,file).split(path.sep).join('/')),['extra.cpp','src/deep/c_api.c','src/deep/core.cpp']);
 assert.deepEqual(await collectArduinoSketchSources(path.join(root,'extra.cpp')),[]);
});
test('explicit project roots collect each Coder translation unit once and omit reserved trees', async t => {
 const workspace = fs.mkdtempSync(path.join(os.tmpdir(), 'coder-sketch-sources-'));
 t.after(() => fs.rmSync(workspace, { recursive: true, force: true }));
 for (const name of ['src/main.cpp', 'src/command_parser.cpp', 'src/parser/token.cpp', 'src/helpers.c',
   'src/parser_token.cpp', 'drivers/port.S', 'src/tests/fake.cpp', 'src/node_modules/extra.cpp',
   'src/libraries/dup.cpp', 'src/.build/stale.cpp', 'examples/demo.cpp', 'src/command_parser.h']) {
  const file = path.join(workspace, name);
  fs.mkdirSync(path.dirname(file), { recursive: true });
  fs.writeFileSync(file, '');
 }
 const entry = path.join(workspace, 'src/main.cpp');
 const sourceRoots = ['drivers', 'src/parser', 'src', 'missing', 'src'].map(root => path.join(workspace, root));
 const collect = async () => [...(await collectProjectSketchSources(entry, sourceRoots)).values()].flat()
   .map(file => path.relative(workspace, file).split(path.sep).join('/'));
 assert.deepEqual(await collect(), ['drivers/port.S', 'src/command_parser.cpp', 'src/helpers.c',
   'src/parser/token.cpp', 'src/parser_token.cpp']);
 fs.unlinkSync(path.join(workspace, 'src/command_parser.cpp'));
 assert.deepEqual(await collect(), ['drivers/port.S', 'src/helpers.c', 'src/parser/token.cpp', 'src/parser_token.cpp']);
 assert.equal((await collectProjectSketchSources(entry, [])).size, 0);
 assert.equal((await collectProjectSketchSources(path.join(workspace, 'Sketch.ino'), sourceRoots)).size, 0);
});
test('GCC dependencies preserve escaped spaces, line continuation and Windows drive paths',()=>{
 assert.deepEqual(parseCompilerDependencies('aily-deps: /tmp/a\\ b.cpp \\\n C:/src/header.h missing.h\n'),['/tmp/a b.cpp','C:/src/header.h','missing.h']);
});
