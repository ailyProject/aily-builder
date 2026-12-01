import { resolveArduinoSketchLibraries } from './ArduinoSketchDependencies';
import { collectArduinoSketchTabs, collectArduinoSketchSources } from './ArduinoSketchSources';
/**
 * DependencyAnalyzer resolves Arduino sketch, core, variant, and library
 * dependencies. Library internals are routed through LibraryIndexCache so
 * repeated preprocess runs avoid re-parsing every source file in large libs.
 */
import fs from 'fs-extra';
import * as path from 'path';
import { glob } from 'glob';
import { Logger } from './utils/Logger';
import { analyzeDirectiveTapeWithDefines, analyzeFile } from './utils/AnalyzeFile';
import {
  PreprocessorDirectiveFlags,
  PreprocessorDirectiveOpcode,
  PreprocessorDirectiveTape,
  scanPreprocessorDirectives
} from './utils/PreprocessorDirectiveScanner';
import type { MacroDefinition } from './utils/PreprocessorExpression';
import { LIBRARY_HEADER_INPUTS_SCHEME, LibraryIndexCache, LibraryIndexBuildResult, LibraryIndexResult, type LibraryHeaderInputs } from './LibraryIndexCache';
import {
  collectGeneratedSketchSources,
  GENERATED_SKETCH_DEPENDENCY_NAME,
  getGeneratedSketchSourceRoot
} from './GeneratedSketchSources';
import { collectSketchFiles, isPhysicalSketchPath, USER_SKETCH_DEPENDENCY_NAME } from './SketchSources';
import { getPathListDelimiter, toHostPathKey } from './utils/HostPlatform';
import { LIBRARY_INCLUDE_FILE_GLOB } from './utils/LibraryFilePatterns';
import { compilerIncludeDirectories, readCompilerHeaderSearch } from './CompilerHeaderSearch';
import { expandRecipeProperties } from './RecipeRunner';
import { removeCompilerPath } from './utils/ExtractCompilerArgs';
import type { CompilerHeaderSearch } from './CompilerHeaderSearch';
import type { IncludeDelimiter } from './utils/PreprocessorDirectiveExecutor';
import { LibrarySelection, libraryPathKey, uniqueDependencyNames, type LibrarySource } from './LibrarySelection';
import { discoverLibraryLayouts, type LibraryLayout } from './LibraryLayout';
import { FileObservationSnapshot, readFileObservation, type FileObservation } from './FileObservation';
import { DirectiveTapeSnapshot, PreprocessInputChangedError, isPreprocessInputChanged, type ObservedDirectiveTape } from './DirectiveTapeSnapshot';
import type { MacroSourceReference } from './MacroSourceOrigins';
import { SourceFragmentInventory } from './SourceFragmentInventory';

export type { MacroDefinition } from './utils/PreprocessorExpression';

interface HeaderSite {
  file: string;
  directory?: string;
  sourceDirectory?: string;
  observation?: FileObservation;
}

interface CompilerArguments {
  cpp?: string;
  c?: string;
}

interface HeaderLookup {
  checked: string[];
  match?: HeaderSite;
}

export interface PreprocessOptions {
  libraries?: string;
  board: any;
}

export interface Dependency {
  name: string;
  path: string;
  type?: 'library' | 'core' | 'sketch' | 'variant';
  includes?: string[];
  /** Existing analyzer lookup observations, including missing-header search state. */
  headerInputs?: LibraryHeaderInputs;
  headerInputsScheme?: typeof LIBRARY_HEADER_INPUTS_SCHEME;
  others?: string[]
}

export interface PreprocessResult {
  dependencies: Dependency[];
  files: string[];
  includes: string[];
  defines: string[];
}

export interface ConditionalInclude {
  include: string;
  condition: string;
  conditionType: 'ifdef' | 'ifndef' | 'if' | 'elif';
  isActive: boolean;
}

type DirectiveTapeProvider = (filePath: string, observation?: FileObservation) => PreprocessorDirectiveTape;

interface LibraryUnitAnalysis {
  includes: string[];
  macroChanges: Array<[string, MacroDefinition]>;
  macroOrigins: Map<MacroDefinition, MacroSourceReference>;
}

type LibraryPathObserver = (file: string, check: 'exists' | 'isFile', result: boolean, observation?: FileObservation) => FileObservation | void;

interface LibraryIndexWork {
  sourceHash: string;
  tapes: Map<string, ObservedDirectiveTape>;
  units: Map<string, LibraryUnitAnalysis>;
  externalHeaders: Map<string, string | undefined>;
  headerInputs: Map<string, string | null>;
  observedPaths: Map<string, boolean>;
  observedFiles: Map<string, boolean>;
  lookupChanged: boolean;
  sourceFiles?: string[];
}

function canReuseLibraryIndexWork(work: LibraryIndexWork): boolean {
  if (work.lookupChanged) return false;
  let observations: FileObservationSnapshot | undefined;
  const read = (file: string, repeated: boolean) => repeated
    ? (observations ??= new FileObservationSnapshot()).read(file) : readFileObservation(file);
  for (const [header, identity] of work.externalHeaders) {
    if (!identity) return false;
    const observation = read(header, work.observedPaths.has(header) || work.observedFiles.has(header));
    if (observation.state === 'unavailable' || observation.identity !== identity) return false;
  }
  for (const [file, exists] of work.observedPaths) {
    const observation = read(file, work.externalHeaders.has(file) || work.observedFiles.has(file));
    if (observation.state === 'unavailable' || observation.exists !== exists) return false;
  }
  for (const [file, isFile] of work.observedFiles) {
    const observation = read(file, work.externalHeaders.has(file) || work.observedPaths.has(file));
    if (observation.state === 'unavailable' || observation.isFile !== isFile) return false;
  }
  return true;
}

function stripMacroValueComment(value: string): string {
  let quote: string | null = null;
  let escaped = false;

  for (let i = 0; i < value.length; i++) {
    const char = value[i];
    const next = value[i + 1];

    if (escaped) {
      escaped = false;
      continue;
    }

    if (quote) {
      if (char === '\\') {
        escaped = true;
      } else if (char === quote) {
        quote = null;
      }
      continue;
    }

    if (char === '"' || char === "'") {
      quote = char;
      continue;
    }

    if (char === '/' && (next === '/' || next === '*')) {
      return value.slice(0, i);
    }
  }

  return value;
}

export function extractBuildMacrosFromSketchContent(content: string): string[] {
  const macros: string[] = [];
  const lines = content.split(/\r?\n/);
  let conditionalDepth = 0;

  for (const line of lines) {
    const trimmedLine = line.trim();
    if (!trimmedLine || trimmedLine.startsWith('//')) {
      continue;
    }

    if (/^\s*#\s*(?:if|ifdef|ifndef)\b/.test(line)) {
      conditionalDepth++;
      continue;
    }

    if (/^\s*#\s*endif\b/.test(line)) {
      if (conditionalDepth > 0) {
        conditionalDepth--;
      }
      continue;
    }

    if (/^\s*#\s*(?:else|elif)\b/.test(line)) {
      continue;
    }

    if (conditionalDepth > 0) {
      continue;
    }

    const match = line.match(/^\s*#\s*define\s+([A-Za-z_][A-Za-z0-9_]*)(.*)$/);
    if (!match) {
      continue;
    }

    const name = match[1];
    const rawValue = match[2] || '';

    if (rawValue.startsWith('(')) {
      continue;
    }

    const value = stripMacroValueComment(rawValue).trim();
    if (value.endsWith('\\')) {
      continue;
    }

    macros.push(value ? `${name}=${value}` : name);
  }

  return macros;
}

export class DependencyAnalyzer {
  private logger: Logger;
  private dependencyList: Map<string, Dependency>
  // private processedFiles: Set<string>;
  private macroDefinitions: Map<string, MacroDefinition>;
  private configuredMacros: Map<string, MacroDefinition>;
  private libraryMap: Map<string, Dependency>
  private librarySelection?: LibrarySelection;
  private selectedLibraryPaths: string[] = [];
  private libraryEntryPoints: Map<string, Set<string>>;
  private libraryIndexCache: LibraryIndexCache;
  private platformHeaderRoots: string[];
  private platformContextKey: string;
  private compilerSearch: Partial<Record<'c' | 'cpp', CompilerHeaderSearch>> = {};
  private compilerDependencyDirectories: string[] = [];
  private projectAndLibraryRoots: string[] = [];
  private headerExistence = new Map<string, boolean>();
  private headerLookups = new WeakMap<CompilerHeaderSearch, Map<string, HeaderLookup>>();

  /**
   * 构造函数，初始化预处理引擎
   * @param logger 日志记录器实例
   */
  constructor(logger: Logger) {
    this.logger = logger;
    // this.processedFiles = new Set<string>();
    this.dependencyList = new Map<string, Dependency>()
    this.macroDefinitions = new Map<string, MacroDefinition>();
    this.configuredMacros = new Map<string, MacroDefinition>();
    this.libraryMap = new Map<string, Dependency>();
    this.libraryEntryPoints = new Map<string, Set<string>>();
    this.libraryIndexCache = new LibraryIndexCache(logger);
    this.platformHeaderRoots = [];
    this.platformContextKey = '';
  }

  /**
 * 主预处理函数，分析Arduino项目的依赖关系
 * 包括分析sketch文件、核心SDK依赖、变体依赖和递归库依赖
 * @returns 返回包含所有依赖信息的配置对象
 */
  async preprocess(arduinoConfig, compilerArguments?: CompilerArguments): Promise<any> {
    this.logger.verbose('Starting dependency analysis...');
    // A DependencyAnalyzer instance can be reused by callers. Analysis state belongs to
    // one preprocess session and must never leak into the next project/configuration.
    this.dependencyList.clear();
    this.macroDefinitions.clear();
    for (const [name, macroDefinition] of this.configuredMacros) {
      this.macroDefinitions.set(name, { ...macroDefinition });
    }
    this.libraryMap.clear();
    this.selectedLibraryPaths = [];
    this.libraryEntryPoints.clear();
    const sketchPath = process.env['SKETCH_PATH'];

    // 获取核心SDK和库路径
    const coreSDKPath = process.env['SDK_CORE_PATH'];
    const variantPath = process.env['SDK_VARIANT_PATH'];
    const librariesPathEnv = process.env['LIBRARIES_PATH'];
    const coreLibrariesPath = process.env['SDK_CORE_LIBRARIES_PATH'];
    // 处理 librariesPath，支持多个路径（用分号或冒号分隔）
    const librariesPaths = librariesPathEnv
      ? librariesPathEnv.split(getPathListDelimiter()).filter(p => p.trim())
      : [];
    const projectLibraryPaths = (process.env['PROJECT_LIBRARY_PATHS'] || '')
      .split(getPathListDelimiter()).filter(directory => directory.trim());
    this.projectAndLibraryRoots = [
      process.env['SKETCH_DIR_PATH'] || (sketchPath && path.dirname(sketchPath)),
      coreLibrariesPath, ...librariesPaths, ...projectLibraryPaths,
      getGeneratedSketchSourceRoot()
    ].filter(Boolean).map(directory => path.resolve(directory));
    this.configurePlatformHeaderContext(arduinoConfig, compilerArguments, coreSDKPath, variantPath);

    this.logger.info(`- Sketch Path: ${sketchPath}`)
    this.logger.info(`- Core SDK Path: ${coreSDKPath}`);
    this.logger.info(`- Variant Path: ${variantPath}`);
    this.logger.info(`- Core Libraries Path: ${coreLibrariesPath}`);
    this.logger.info(`- Libraries Paths: ${librariesPaths.join(', ')}`);
    this.initializeDefaultMacros(arduinoConfig);

    // 1. 分析主sketch文件

    // 2. 添加核心SDK依赖
    let coreDependency, variantDependency;
    if (coreSDKPath) {
      coreDependency = await this.createDependency('core', coreSDKPath);
      if (coreDependency) {
        this.dependencyList.set(`${coreDependency.name}`, coreDependency);
      }
    }

    // 3. 添加变体路径依赖
    if (variantPath) {
      variantDependency = await this.createDependency('variant', variantPath);
      if (variantDependency) {
        this.dependencyList.set(`${variantDependency.name}`, variantDependency);
      }
      // 不要将变体文件合并到核心依赖中，保持变体文件独立
      // 变体文件应该作为独立的对象文件直接链接，而不是包含在预编译库中
    }

    // 4. 解析路径，解出libraryMap
    this.libraryMap = await this.parserLibraryPaths(
      [coreLibrariesPath, ...librariesPaths], projectLibraryPaths, arduinoConfig.fqbnParsed?.platform || ''
    );
    // this.logger.debug(JSON.stringify(Object.fromEntries(this.libraryMap)));

    // 4.5. 添加平台特定的必需库（如 STM32 SrcWrapper）
    await this.addPlatformSpecificLibraries(arduinoConfig);

    // Platform prebuild hooks may emit additional sketch translation units, for
    // example STM32's sketch/requiredLibraries.cpp. Persist them as a sketch
    // dependency so the compile phase consumes the exact files analyzed here.
    const generatedSketchSources = await collectGeneratedSketchSources();
    const sketchSources = sketchPath ? await collectArduinoSketchSources(sketchPath, { includeCppEntry: true }) : [];
    if (sketchSources.length) {
      this.dependencyList.set(USER_SKETCH_DEPENDENCY_NAME, {
        name: USER_SKETCH_DEPENDENCY_NAME, path: path.dirname(sketchPath!), type: 'sketch',
        includes: sketchSources, others: []
      });
    }
    const generatedSketchSourceRoot = getGeneratedSketchSourceRoot();
    if (generatedSketchSourceRoot && generatedSketchSources.length > 0) {
      this.dependencyList.set(GENERATED_SKETCH_DEPENDENCY_NAME, {
        name: GENERATED_SKETCH_DEPENDENCY_NAME,
        path: generatedSketchSourceRoot,
        type: 'sketch',
        includes: generatedSketchSources,
        others: []
      });
      this.logger.info(`- Generated Sketch Sources: ${generatedSketchSources.length}`);
    }

    // Analyze after the library map exists so __has_include queries the same
    // dependency search universe used by resolveDependencies().
    // Generated sources are separate translation units, so retain the platform
    // macro state from before the main sketch mutates its own analysis map.
    const generatedSourceMacros = new Map(this.macroDefinitions);
    const initialDependencies = [...this.dependencyList.values()];
    this.compilerDependencyDirectories.push(...initialDependencies.map(dependency => dependency.path));
    const sketchTabs = await collectArduinoSketchTabs(sketchPath!);
    if (path.extname(sketchPath!).toLowerCase() === '.ino' &&
      (sketchSources.length > 0 || sketchTabs.length > 1)) {
      const libraries = await resolveArduinoSketchLibraries(arduinoConfig.platform, sketchPath!, this.librarySelection,
        root => this.scanDirectoryRecursive(root, ['.cpp', '.cc', '.cxx', '.c', '.S', '.s']), generatedSketchSources,
        initialDependencies);
      for (const library of libraries) {
        if (arduinoConfig.platform['compiler.libraries.ldflags'] && process.env['BUILD_MCU']) {
          library.others = await glob('*.a', {
            cwd: path.join(library.path, process.env['BUILD_MCU']!), absolute: true, nodir: true,
          });
        }
        this.registerLibrary(library);
      }
      this.librarySelection?.assertLayoutCurrent();
      return uniqueDependencyNames(this.dependencyList.values());
    }
    // 5. 递归分析依赖，resolveA用于确定是否处理预编译库
    let resolveA = arduinoConfig.platform['compiler.libraries.ldflags'] ? true : false;
    for (const tab of sketchTabs) {
      const includes = await this.analyzeSketchUnit(tab, this.macroDefinitions);
      await this.resolveDependencies(includes, resolveA);
    }

    for (const generatedSource of [...sketchSources, ...generatedSketchSources]) {
      const translationUnitMacros = new Map(generatedSourceMacros);
      const includeFiles = await this.analyzeSketchUnit(generatedSource, translationUnitMacros);
      await this.resolveDependencies(includeFiles, resolveA, 0, 10, translationUnitMacros);
    }

    this.librarySelection?.assertLayoutCurrent();
    return uniqueDependencyNames(this.dependencyList.values());
  }

  /** Local headers execute in their translation unit, before library resolution. */
  private async analyzeSketchTranslationUnit(sourceFile: string, macros: Map<string, MacroDefinition>): Promise<string[]> {
    const root = path.dirname(path.resolve(process.env['SKETCH_PATH'] || sourceFile));
    const generatedRoot = getGeneratedSketchSourceRoot();
    const sourceRoot = generatedRoot && path.resolve(sourceFile).startsWith(`${generatedRoot}${path.sep}`) ? generatedRoot : root;
    const allowed = new Set((await collectSketchFiles(sourceRoot)).map(filename => path.resolve(filename)));
    allowed.add(path.resolve(sourceFile));
    const includes: string[] = [], active = new Set<string>(), once = new Set<string>();
    const localInclude = (include: string, file: string): string | undefined => {
      const candidates = [path.resolve(path.dirname(file), include), path.resolve(sourceRoot, include)];
      for (const candidate of candidates) {
        if (!fs.existsSync(candidate) || !fs.statSync(candidate).isFile()) continue;
        const relative = path.relative(sourceRoot, candidate);
        if (relative.startsWith(`..${path.sep}`) || relative === '..' || path.isAbsolute(relative)) {
          if (this.isPlatformHeaderPath(candidate)) return undefined;
          throw new Error('Local sketch include escapes its source root; use a declared library instead.');
        }
        if (!allowed.has(candidate)) throw new Error(`Local sketch include is outside the supported source/header input boundary: ${relative}`);
        if (!isPhysicalSketchPath(candidate, fs.realpathSync(candidate))) throw new Error(`Linked sketch include is not supported: ${relative}`);
        return candidate;
      }
      return undefined;
    };
    const analyze = (filename: string): void => {
      if (active.has(filename) || once.has(filename)) return;
      active.add(filename);
      try {
        analyzeDirectiveTapeWithDefines(scanPreprocessorDirectives(fs.readFileSync(filename)), macros, {
          onPragmaOnce: () => once.add(filename),
          hasInclude: include => !!localInclude(include, filename) || this.canResolveKnownInclude(include, filename),
          onInclude: include => {
            const local = localInclude(include, filename);
            if (local) analyze(local); else includes.push(include);
          }
        }, filename);
      } finally { active.delete(filename); }
    };
    analyze(path.resolve(sourceFile));
    return includes;
  }

  /**
   * 初始化默认的宏定义，如Arduino平台相关的宏
   */
  private initializeDefaultMacros(arduinoConfig): void {
    // Arduino平台默认宏
    this.setSessionMacro('ARDUINO', '100', true);

    // 从 arduinoConfig.platform['recipe.cpp.o.pattern'] 中提取宏定义
    this.logger.debug('[MACRO_DEBUG] Extracting macros from recipe.cpp.o.pattern...');
    const recipe = arduinoConfig.platform['recipe.cpp.o.pattern'];
    const macros = [
      ...extractMacroDefinitions(recipe),
      ...extractResponseFileMacroDefinitions(recipe)
    ];
    this.logger.debug(`[MACRO_DEBUG] Found ${macros.length} macros from recipe: ${macros.join(', ')}`);
    macros.forEach(macro => {
      let [key, value] = macro.split('=')
      this.setSessionMacro(key.trim(), value ? value.trim() : '1');
    })

    const platformPackage = arduinoConfig.fqbnParsed?.package;
    const buildMcu = arduinoConfig.platform['build.mcu'];
    // ESP32 compilation gets this from sdkconfig.h; dependency analysis needs it earlier.
    if (platformPackage === 'esp32' && typeof buildMcu === 'string' && buildMcu.startsWith('esp32')) {
      const targetMacro = `CONFIG_IDF_TARGET_${buildMcu.replace(/[^A-Za-z0-9]/g, '_').toUpperCase()}`;
      this.setSessionMacro(targetMacro, '1');
    }

    // 从 build.macros 中提取用户自定义宏定义
    if (arduinoConfig.platform['build.macros']) {
      this.logger.debug('[MACRO_DEBUG] Extracting macros from build.macros...');
      this.logger.debug(`[MACRO_DEBUG] build.macros content: ${arduinoConfig.platform['build.macros']}`);
      const extraFlagsMacros = extractMacroDefinitions(arduinoConfig.platform['build.macros']);
      this.logger.debug(`[MACRO_DEBUG] Found ${extraFlagsMacros.length} macros from build.macros: ${extraFlagsMacros.join(', ')}`);
      extraFlagsMacros.forEach(macro => {
        let [key, value] = macro.split('=')
        this.setSessionMacro(key.trim(), value ? value.trim() : '1');
      });
    }

    this.loadPlatformMacroHeaders(arduinoConfig);

    // 打印所有宏定义的详细信息
    this.logger.debug('[MACRO_DEBUG] All macro definitions:');
    this.macroDefinitions.forEach((macroDef, name) => {
      this.logger.debug(`[MACRO_DEBUG]   ${name} = ${macroDef.value} (defined: ${macroDef.isDefined})`);
    });

    this.logger.info(`Initialized default macros: ${this.macroDefinitions.size} definitions`);
  }

  private loadPlatformMacroHeaders(arduinoConfig): void {
    if (arduinoConfig.fqbnParsed?.package !== 'esp32') return;
    const compilerSdkPath = arduinoConfig.platform?.['compiler.sdk.path'];
    if (!compilerSdkPath) return;

    const platformHeaders = [
      arduinoConfig.platform?.['build.memory_type']
        ? path.join(
          compilerSdkPath,
          arduinoConfig.platform['build.memory_type'],
          'include',
          'sdkconfig.h'
        )
        : undefined,
      path.join(
        compilerSdkPath,
        'include',
        'esp_common',
        'include',
        'esp_idf_version.h'
      )
    ];

    for (const headerPath of platformHeaders) {
      if (!headerPath || !fs.existsSync(headerPath)) continue;
      analyzeDirectiveTapeWithDefines(
        scanPreprocessorDirectives(fs.readFileSync(headerPath)),
        this.macroDefinitions,
        { allowIndeterminate: true, throwOnError: false },
        headerPath
      );
    }
  }

  /**
   * Builds the platform include context from Arduino's resolved build paths.
   * No package, MCU, header name, or version macro is assumed here.
   */
  private configurePlatformHeaderContext(
    arduinoConfig,
    compilerArguments?: CompilerArguments,
    coreSDKPath?: string,
    variantPath?: string
  ): void {
    const cwd = path.resolve(process.env['BUILD_PATH'] || process.cwd());
    const platform = arduinoConfig.platform || {};
    const sketchDirectory = process.env['SKETCH_DIR_PATH'] ||
      (process.env['SKETCH_PATH'] && path.dirname(process.env['SKETCH_PATH']));
    this.compilerDependencyDirectories = [sketchDirectory, coreSDKPath, variantPath]
      .filter(Boolean).map(directory => path.resolve(directory));
    this.compilerSearch = {};
    this.resetHeaderLookups();
    for (const language of ['c', 'cpp'] as const) {
      const recipe = compilerArguments?.[language] ??
        removeCompilerPath(platform[`recipe.${language}.o.pattern`]);
      if (!recipe) continue;
      const args = expandRecipeProperties(recipe, {
        ...platform, 'build.path': cwd, includes: '%INCLUDE_PATHS%'
      });
      this.compilerSearch[language] = readCompilerHeaderSearch(args, cwd);
    }
    const candidates = [
      coreSDKPath,
      platform['build.core.path'],
      variantPath,
      platform['build.variant.path'],
      platform['build.system.path'],
      platform['compiler.sdk.path'],
      ...Object.values(this.compilerSearch).flatMap(search =>
        compilerIncludeDirectories({ ...search, sourceDirectory: false }, true, cwd, []))
    ];
    const roots = new Map<string, string>();
    for (const candidate of candidates) {
      if (!candidate || !fs.existsSync(candidate)) continue;
      const resolved = path.resolve(candidate);
      roots.set(this.normalizeAnalysisPath(resolved), resolved);
    }

    this.platformHeaderRoots = [...roots.values()];
    this.platformContextKey = JSON.stringify([
      arduinoConfig.fqbn || '',
      arduinoConfig.fqbnParsed?.package || '',
      arduinoConfig.fqbnParsed?.platform || '',
      arduinoConfig.fqbnParsed?.boardId || '',
      this.normalizeAnalysisPath(cwd),
      this.compilerDependencyDirectories.map(directory => this.normalizeAnalysisPath(directory)),
      this.projectAndLibraryRoots.map(directory => this.normalizeAnalysisPath(directory)),
      this.compilerSearch,
      ...this.platformHeaderRoots.map(root => this.normalizeAnalysisPath(root))
    ]);
  }

  /** 将文件路径转换为依赖分析使用的绝对、正斜杠、主机大小写比较键。 */
  private normalizeAnalysisPath(filePath: string): string {
    const normalized = path.resolve(filePath).replace(/\\/g, '/');
    return toHostPathKey(normalized);
  }

  private isPathWithinRoot(filePath: string, rootPath: string): boolean {
    const relative = path.relative(rootPath, filePath);
    return relative === ''
      || (!relative.startsWith(`..${path.sep}`) && relative !== '..' && !path.isAbsolute(relative));
  }

  private isPlatformHeaderPath(filePath: string): boolean {
    const resolved = path.resolve(filePath);
    return !this.projectAndLibraryRoots.some(root => this.isPathWithinRoot(resolved, root))
      && this.platformHeaderRoots.some(root => this.isPathWithinRoot(resolved, root));
  }

  private searchForSource(filePath: string): CompilerHeaderSearch | undefined {
    return this.compilerSearch[/\.c$/i.test(filePath) ? 'c' : 'cpp'];
  }

  private resetHeaderLookups(): void {
    this.headerExistence = new Map();
    this.headerLookups = new WeakMap();
  }

  private resolveCompilerHeader(
    site: HeaderSite,
    includePath: string,
    delimiter: IncludeDelimiter,
    includeNext: boolean,
    search: CompilerHeaderSearch,
    libraryPath?: string,
    observeLookup?: LibraryPathObserver
  ): HeaderSite | undefined {
    if (!includePath) return undefined;
    const quoted = delimiter === 'quote';
    const sourceDirectory = site.sourceDirectory || path.dirname(site.file);
    const origin = includeNext && (site.directory || sourceDirectory);
    let lookups = this.headerLookups.get(search);
    if (!lookups) {
      lookups = new Map();
      this.headerLookups.set(search, lookups);
    }
    const selectedPaths = this.selectedLibraryPaths || [];
    let observations: FileObservationSnapshot | undefined;
    const lookupKey = JSON.stringify([libraryPath, selectedPaths.length, includePath, quoted, quoted ? sourceDirectory : '', origin]);
    let lookup = lookups.get(lookupKey);
    if (!lookup) {
      lookup = { checked: [] };
      const dependencies = [...this.compilerDependencyDirectories, ...selectedPaths];
      if (libraryPath && !selectedPaths.includes(libraryPath)) dependencies.push(libraryPath);
      const directories = compilerIncludeDirectories(search, quoted, sourceDirectory, dependencies);
      const start = origin ? directories.findIndex(directory =>
        this.normalizeAnalysisPath(directory) === this.normalizeAnalysisPath(origin)) + 1 : 0;
      for (let index = start; index < directories.length; index++) {
        const directory = directories[index];
        const file = path.resolve(directory, includePath);
        const key = this.normalizeAnalysisPath(file);
        let found = this.headerExistence.get(key);
        if (found === undefined) {
          found = (observations ??= new FileObservationSnapshot()).read(file).isFile;
          this.headerExistence.set(key, found);
        }
        lookup.checked.push(file);
        if (found) {
          lookup.match = { file, directory };
          break;
        }
      }
      lookups.set(lookupKey, lookup);
    }
    let matchObservation = lookup.match && observations?.peek(lookup.match.file);
    if (observeLookup) for (const file of lookup.checked) {
      const current = observeLookup(file, 'isFile', file === lookup.match?.file, observations?.peek(file));
      if (file === lookup.match?.file && current) matchObservation = current;
    }
    // Cached search decisions do not carry an old identity into a fresh observer.
    return lookup.match ? { ...lookup.match, observation: matchObservation } : undefined;
  }

  private isOtherLibraryHeader(file: string, includePath: string, libraryPath?: string): boolean {
    const owner = this.librarySelection?.owner(file);
    if (owner) return !libraryPath || libraryPathKey(owner.path) !== libraryPathKey(libraryPath);
    const dependency = this.libraryMap.get(includePath);
    return !!dependency && dependency.path !== libraryPath && this.isPathWithinRoot(file, dependency.path);
  }

  private belongsToLibrary(file: string, libraryPath: string): boolean {
    const owner = this.librarySelection?.owner(file);
    return owner ? libraryPathKey(owner.path) === libraryPathKey(libraryPath) : this.isPathWithinRoot(file, libraryPath);
  }

  private lookupLibraryInclude(includePath: string): { library: Dependency; entry: string } | undefined {
    const absolute = path.isAbsolute(includePath);
    const library = absolute ? this.librarySelection?.owner(includePath)
      : this.librarySelection?.forHeader(includePath, this.selectedLibraryPaths) || this.libraryMap.get(includePath);
    if (library) {
      const entry = absolute ? path.relative(library.path, includePath).replace(/\\/g, '/') : includePath;
      return { library, entry };
    }
  }

  private registerLibrary(dependency: Dependency): void {
    const key = libraryPathKey(dependency.path);
    if (!this.dependencyList.has(key)) this.selectedLibraryPaths?.push(dependency.path);
    this.dependencyList.set(key, dependency);
  }

  private libraryHeaderResolver(
    site: HeaderSite,
    libraryPath: string,
    search: CompilerHeaderSearch | undefined,
    resolveLocal: (includePath: string, file: string) => string | undefined,
    observeLookup?: LibraryPathObserver
  ): (includePath: string, delimiter: IncludeDelimiter, includeNext: boolean) => HeaderSite | undefined {
    if (search) {
      return (includePath, delimiter, includeNext) =>
        this.resolveCompilerHeader(site, includePath, delimiter, includeNext, search, libraryPath, observeLookup);
    }
    return includePath => {
      const file = resolveLocal(includePath, site.file) || this.resolvePlatformHeader(includePath, site.file, observeLookup);
      return file ? { file } : undefined;
    };
  }

  private isKnownExternalInclude(includePath: string): boolean {
    return this.libraryMap.has(includePath) || this.libraryMap.has(path.basename(includePath)) || this.isSystemHeader(includePath);
  }

  private async analyzeSketchUnit(file: string, macros: Map<string, MacroDefinition>): Promise<string[]> {
    const search = this.searchForSource(file);
    if (!search) {
      const entry = process.env['SKETCH_PATH'];
      const sourceRoot = entry && path.dirname(path.resolve(entry));
      const relative = sourceRoot && path.relative(sourceRoot, file);
      if (relative && relative !== '..' && !relative.startsWith(`..${path.sep}`) && !path.isAbsolute(relative)) {
        return this.analyzeSketchTranslationUnit(file, macros);
      }
      return analyzeFile(file, macros, {
        hasInclude: includePath => this.canResolveKnownInclude(includePath, file)
      });
    }

    const includes = new Set<string>();
    const active = new Set<string>();
    const once = new Set<string>();
    const visit = (site: HeaderSite): void => {
      const key = this.normalizeAnalysisPath(site.file);
      if (active.has(key) || once.has(key)) return;
      active.add(key);
      try {
        const resolve = (includePath: string, delimiter: IncludeDelimiter, next: boolean) =>
          this.resolveCompilerHeader(site, includePath, delimiter, next, search);
        analyzeDirectiveTapeWithDefines(scanPreprocessorDirectives(fs.readFileSync(site.file)), macros, {
          allowIndeterminate: this.isPlatformHeaderPath(site.file),
          onPragmaOnce: () => once.add(key),
          hasInclude: (includePath, delimiter, next) =>
            !!resolve(includePath, delimiter, next) || this.isKnownExternalInclude(includePath),
          onInclude: (includePath, event) => {
            const target = resolve(includePath, event.delimiter, event.includeNext);
            if (target && !this.isOtherLibraryHeader(target.file, includePath)) {
              visit(target);
            } else if (target || !this.isPlatformHeaderPath(site.file)) {
              includes.add(target && this.librarySelection ? target.file : includePath);
            }
          }
        }, site.file);
      } finally {
        active.delete(key);
      }
    };
    // Ninja compiles the generated C++ file under BUILD_PATH; the original
    // sketch directory appears at the dependency include marker.
    const entry = process.env['SKETCH_PATH'];
    const sourceDirectory = entry && this.normalizeAnalysisPath(entry) === this.normalizeAnalysisPath(file)
      ? process.env['BUILD_PATH'] : undefined;
    visit({ file, sourceDirectory });
    return [...includes];
  }

  /** Resolve only headers that stay inside the active platform search roots. */
  private resolvePlatformHeader(includePath: string, includingFilePath: string, observeLookup?: LibraryPathObserver): string | undefined {
    if (!includePath || this.platformHeaderRoots.length === 0) return undefined;

    const candidates: string[] = [];
    if (this.isPlatformHeaderPath(includingFilePath)) {
      candidates.push(path.resolve(path.dirname(includingFilePath), includePath));
    }
    for (const root of this.platformHeaderRoots) {
      candidates.push(path.resolve(root, includePath));
    }

    const observations = new FileObservationSnapshot();
    for (const candidate of candidates) {
      if (!this.isPlatformHeaderPath(candidate)) continue;
      const observation = observations.read(candidate), found = observation.isFile;
      observeLookup?.(candidate, 'isFile', found, observation);
      if (found) return candidate;
    }
    return undefined;
  }

  /**
   * 设置宏定义
   * @param name 宏名称
   * @param value 宏值（可选）
   * @param isDefined 是否定义
   */
  public setMacro(name: string, value?: string, isDefined: boolean = true): void {
    const macroDefinition = { name, value, isDefined };
    this.configuredMacros.set(name, macroDefinition);
    this.macroDefinitions.set(name, macroDefinition);
  }

  private setSessionMacro(name: string, value?: string, isDefined: boolean = true): void {
    this.macroDefinitions.set(name, { name, value, isDefined });
  }

  /**
   * 从sketch文件中提取宏定义
   * 解析 #define 指令，提取宏名称和值
   * @param sketchPath sketch文件路径
   * @returns 返回宏定义字符串数组，格式如 ['MACRO_NAME=value', 'MACRO_NAME2=value2']
   */
  public async extractMacrosFromSketch(sketchPath: string): Promise<string[]> {
    const macros: string[] = [];
    
    try {
      if (!await fs.pathExists(sketchPath)) {
        this.logger.warn(`Sketch file not found: ${sketchPath}`);
        return macros;
      }

      const content = await fs.readFile(sketchPath, 'utf-8');
      macros.push(...extractBuildMacrosFromSketchContent(content));

      for (const macro of macros) {
        this.logger.debug(`Found macro in sketch: ${macro}`);
      }

      this.logger.info(`Extracted ${macros.length} macros from sketch: ${macros.join(', ') || 'none'}`);
      return macros;
    } catch (error) {
      this.logger.error(`Failed to extract macros from sketch: ${error instanceof Error ? error.message : error}`);
      return macros;
    }
  }

  /**
   * 检查宏是否已定义
   * @param name 宏名称
   * @returns 是否已定义
   */
  private isMacroDefined(name: string): boolean {
    const macro = this.macroDefinitions.get(name);
    const result = macro ? macro.isDefined : false;
    this.logger.debug(`isMacroDefined("${name}") -> ${result} (macro: ${JSON.stringify(macro)})`);
    return result;
  }

  /**
   * 评估条件编译表达式
   * @param condition 条件表达式，如 "defined(ESP32)" 或 "ESP32"
   * @returns 条件是否为真
   */
  private evaluateCondition(condition: string): boolean {
    // 移除空白字符
    const cleanCondition = condition.trim();

    this.logger.debug(`Evaluating condition: "${condition}" -> "${cleanCondition}"`);

    // 处理 ! 否定 - 这需要在其他处理之前
    if (cleanCondition.startsWith('!')) {
      const negatedCondition = cleanCondition.substring(1).trim();
      const result = !this.evaluateCondition(negatedCondition);
      this.logger.debug(`Negation result for "${condition}": ${result}`);
      return result;
    }

    // 处理 defined(MACRO) 形式
    const definedMatch = cleanCondition.match(/defined\s*\(\s*([A-Za-z_][A-Za-z0-9_]*)\s*\)/);
    if (definedMatch) {
      const macroName = definedMatch[1];
      const result = this.isMacroDefined(macroName);
      this.logger.debug(`defined(${macroName}) -> ${result}`);
      return result;
    }

    // 处理数值比较 (如 GCC_VERSION < 60300)
    const comparisonMatch = cleanCondition.match(/([A-Za-z_][A-Za-z0-9_]*)\s*([<>=!]+)\s*(\d+)/);
    if (comparisonMatch) {
      const macroName = comparisonMatch[1];
      const operator = comparisonMatch[2];
      const targetValue = parseInt(comparisonMatch[3]);

      const macro = this.macroDefinitions.get(macroName);

      // 如果宏未定义，在数值比较中视为0（这是C预处理器的标准行为）
      let macroValue = 0;
      if (macro && macro.value) {
        const parsedValue = parseInt(macro.value);
        macroValue = isNaN(parsedValue) ? 0 : parsedValue;
      }

      let result = false;
      switch (operator) {
        case '<':
          result = macroValue < targetValue;
          break;
        case '<=':
          result = macroValue <= targetValue;
          break;
        case '>':
          result = macroValue > targetValue;
          break;
        case '>=':
          result = macroValue >= targetValue;
          break;
        case '==':
          result = macroValue === targetValue;
          break;
        case '!=':
          result = macroValue !== targetValue;
          break;
      }

      this.logger.debug(`Comparison ${macroName}(${macroValue}) ${operator} ${targetValue} -> ${result}`);
      return result;
    }

    // 处理简单的宏名称
    if (/^[A-Za-z_][A-Za-z0-9_]*$/.test(cleanCondition)) {
      const result = this.isMacroDefined(cleanCondition);
      this.logger.debug(`Macro "${cleanCondition}" defined: ${result}`);
      return result;
    }

    // 处理逻辑运算符 && 和 ||
    if (cleanCondition.includes('&&')) {
      const parts = cleanCondition.split('&&').map(p => p.trim());
      const result = parts.every(part => this.evaluateCondition(part));
      this.logger.debug(`AND condition "${condition}" -> ${result}`);
      return result;
    }

    if (cleanCondition.includes('||')) {
      const parts = cleanCondition.split('||').map(p => p.trim());
      const result = parts.some(part => this.evaluateCondition(part));
      this.logger.debug(`OR condition "${condition}" -> ${result}`);
      return result;
    }

    // 默认返回false（未知条件）
    this.logger.debug(`Unknown condition format: ${condition} -> false`);
    return false;
  }

  /**
   * 递归解析依赖关系，查找并添加所有需要的库文件
   * @param includeFiles 当前文件包含的头文件列表
   * @param depth 当前递归深度，默认为0
   * @param maxDepth 最大递归深度，默认为10
   */
  private async resolveDependencies(includeFiles: string[], resolveA = false, depth: number = 0, maxDepth: number = 10, macroDefinitions = this.macroDefinitions, activeEntries = new Set<string>()): Promise<void> {
    // 检查递归深度限制
    if (depth >= maxDepth) {
      this.logger.debug(`Reached maximum recursion depth (${maxDepth}) while resolving dependencies`);
      return;
    }

    // Sibling includes have the same incoming macros. Nested walks have their
    // own state because their parent library can have changed those macros.
    const repeatedLibraries = new Set<Dependency>();
    const seenLibraries = new Set<Dependency>();
    for (const includeFile of includeFiles) {
      const library = this.lookupLibraryInclude(includeFile)?.library;
      if (library) {
        if (seenLibraries.has(library)) repeatedLibraries.add(library);
        seenLibraries.add(library);
      }
    }
    const sharedWork = new Map<Dependency, LibraryIndexWork>();

    for (const includeFile of includeFiles) {
      const match = this.lookupLibraryInclude(includeFile);
      if (!match && this.isSystemHeader(includeFile)) {
        this.logger.debug(`Skipping system header: ${includeFile}`);
        continue;
      }

      if (match) {
        const { library: libraryObject, entry } = match;
        this.logger.debug(`Found library for ${includeFile}: ${libraryObject.name}`);

        const libraryKey = this.normalizeAnalysisPath(libraryObject.path);
        const entryKey = this.normalizeAnalysisPath(path.resolve(libraryObject.path, entry));
        if (activeEntries.has(entryKey)) continue;
        const entries = this.libraryEntryPoints.get(libraryKey) || new Set<string>();
        entries.add(entry);
        this.libraryEntryPoints.set(libraryKey, entries);
        activeEntries.add(entryKey);
        try {
          this.registerLibrary(libraryObject);
          const work = repeatedLibraries.has(libraryObject) ? sharedWork : undefined;
          const libraryIndex = await this.applyLibraryIndex(libraryObject, macroDefinitions, [...entries], work);

          // Keep precompiled archives associated with the selected library.
          if (resolveA) {
            const aFiles = await glob('*.a', {
              cwd: path.join(libraryObject.path, process.env['BUILD_MCU']),
              absolute: true,
              nodir: true
            });
            if (aFiles.length > 0) libraryObject.others = aFiles;
          }

          await this.resolveDependencies(libraryIndex.includeFiles, resolveA, depth + 1, maxDepth, libraryIndex.macroDefinitions || macroDefinitions, activeEntries);
        } finally {
          activeEntries.delete(entryKey);
        }
      } else {
        this.logger.verbose(`Not found ${includeFile}`);
      }
    }
  }

  private normalizeLibraryEntries(library: Dependency, entries: string[]): string[] {
    return [...new Set(entries.map(entry =>
      toHostPathKey(path.relative(library.path, path.resolve(library.path, entry)).replace(/\\/g, '/'))
    ))].sort();
  }

  private libraryAnalysisContext(library: Dependency, entries: string[]): string {
    return JSON.stringify([
      this.platformContextKey, this.compilerDependencyDirectories, this.librarySelection?.fingerprint, this.selectedLibraryPaths,
      this.normalizeAnalysisPath(library.path), entries,
    ]);
  }

  private publishLibraryIndex(library: Dependency, index: LibraryIndexResult): void {
    library.includes = index.sourceFiles;
    library.headerInputs = index.headerInputs;
    library.headerInputsScheme = index.headerInputs === undefined ? undefined : LIBRARY_HEADER_INPUTS_SCHEME;
  }

  private async applyLibraryIndex(
    libraryObject: Dependency,
    macroDefinitions: Map<string, MacroDefinition>,
    entryPoints: string[] = [],
    sharedWork?: Map<Dependency, LibraryIndexWork>
  ): Promise<LibraryIndexResult> {
    const index = await this.readLibraryIndex(libraryObject, macroDefinitions, entryPoints, sharedWork);
    this.publishLibraryIndex(libraryObject, index);
    return index;
  }

  private async readLibraryIndex(
    libraryObject: Dependency,
    macroDefinitions: Map<string, MacroDefinition>,
    entryPoints: string[],
    sharedWork?: Map<Dependency, LibraryIndexWork>
  ): Promise<LibraryIndexResult> {
    const entries = this.normalizeLibraryEntries(libraryObject, entryPoints);
    for (let attempt = 1; attempt <= 2; attempt++) {
      try {
        const index = await this.libraryIndexCache.getOrCreate(
          libraryObject.name,
          libraryObject.path,
          macroDefinitions,
          sourceHash => {
            if (!sharedWork) return this.buildLibraryIndex(libraryObject, macroDefinitions, entries);
            let work = sharedWork.get(libraryObject);
            if (work?.sourceHash !== sourceHash || !canReuseLibraryIndexWork(work)) {
              if (work) this.resetHeaderLookups();
              work = {
                sourceHash, tapes: new Map(), units: new Map(), externalHeaders: new Map(),
                headerInputs: new Map(), observedPaths: new Map(), observedFiles: new Map(), lookupChanged: false
              };
              sharedWork.set(libraryObject, work);
            }
            return this.buildLibraryIndex(libraryObject, macroDefinitions, entries, work);
          },
          this.libraryAnalysisContext(libraryObject, entries),
          { requiredInputs: this.librarySelection?.inputObservations() }
        );
        return index;
      } catch (error) {
        if (!isPreprocessInputChanged(error)) throw error;
        error.attempts = attempt;
        sharedWork?.delete(libraryObject);
        this.resetHeaderLookups();
        if (attempt === 2) throw error;
        this.logger.debug(`[LIB_INDEX] retry ${libraryObject.name}: analysis inputs changed`);
      }
    }
    throw new Error('Unreachable library analysis retry state');
  }

  private async buildLibraryIndex(
    libraryObject: Dependency,
    macroDefinitions: Map<string, MacroDefinition>,
    entryPoints: string[] = [],
    work?: LibraryIndexWork
  ): Promise<LibraryIndexBuildResult> {
    const macroDefinitionsCopy = new Map(macroDefinitions);
    const snapshot = new DirectiveTapeSnapshot(work?.tapes);
    const headerInputs = work?.headerInputs ?? new Map<string, string | null>();
    // Negative lookups matter too: a newly created optional header can
    // change __has_include or take priority over an already-read header.
    const observeLookup: LibraryPathObserver = (file, check, found, currentObservation) => {
      if (work) {
        const observations = check === 'isFile' ? work.observedFiles : work.observedPaths;
        const previous = observations.get(file);
        if (previous === undefined) observations.set(file, found);
        else if (previous !== found) work.lookupChanged = true;
      }
      // Record only candidates this lookup actually checked. Build outputs in
      // the same directory must not change a missing-header observation.
      const observation = found ? snapshot.fileObservation(file, currentObservation) : currentObservation;
      if (observation) snapshot.observe(file, observation);
      if (work && observation && (observation.state === 'unavailable'
        || (check === 'exists' ? observation.exists : observation.isFile) !== found)) work.lookupChanged = true;
      headerInputs.set(file, found ? observation?.identity ?? null : null);
      return observation;
    };
    const getTape: DirectiveTapeProvider = (filePath: string, currentObservation) => {
      const captured = snapshot.read(filePath, currentObservation);
      // Bind proof to the bytes parsed, including own sources whose stat data
      // may otherwise have been sampled before this generation started.
      headerInputs.set(captured.file, captured.identity);
      if (!this.isPathWithinRoot(filePath, libraryObject.path)) work?.externalHeaders.set(captured.file, captured.identity);
      return captured.tape;
    };
    const sourceFiles = work?.sourceFiles ?? await this.computeLibrarySourceFiles(
      libraryObject,
      macroDefinitions,
      getTape,
      observeLookup,
      snapshot
    );
    if (work) work.sourceFiles = sourceFiles;
    const macroOrigins = new Map<string, MacroSourceReference>();
    const includeFiles = await this.analyzeLibraryIncludes(
      libraryObject.path,
      macroDefinitionsCopy,
      sourceFiles,
      getTape,
      entryPoints,
      work?.units,
      observeLookup,
      snapshot,
      macroOrigins
    );
    snapshot.verifyLoaded();

    return {
      sourceFiles,
      includeFiles,
      macroDefinitions: macroDefinitionsCopy,
      macroOrigins,
      headerInputs: [...headerInputs]
    };
  }

  private async analyzeLibraryIncludes(
    libraryPath: string,
    macroDefinitions: Map<string, MacroDefinition>,
    sourceFiles: string[],
    getTape: DirectiveTapeProvider,
    entryPoints: string[],
    analyzedUnits?: Map<string, LibraryUnitAnalysis>,
    observeLookup?: LibraryPathObserver,
    snapshot?: DirectiveTapeSnapshot,
    macroOrigins?: Map<string, MacroSourceReference>
  ): Promise<string[]> {
    let includeFilePaths: string[] = [];
    try {
      const libraryFiles = await glob(LIBRARY_INCLUDE_FILE_GLOB, {
        cwd: libraryPath,
        absolute: true,
        nodir: true,
        ignore: ['**/examples/**', '**/extras/**', '**/test/**', '**/tests/**', '**/docs/**']
      });
      const explicitEntries = entryPoints.map(entry => path.resolve(libraryPath, entry));
      for (const file of explicitEntries) {
        if (!this.belongsToLibrary(file, libraryPath)) continue;
        const observation = readFileObservation(file);
        observeLookup?.(file, 'isFile', observation.isFile, observation);
        if (observation.state === 'unavailable') throw new PreprocessInputChangedError(file, observation.errorCode || 'entry-unavailable');
        if (observation.isFile) libraryFiles.push(file);
      }
      includeFilePaths = [...new Set(libraryFiles)].filter(file => this.belongsToLibrary(file, libraryPath)).sort((a, b) => {
        const priorityDiff = this.getIncludeAnalysisPriority(a) - this.getIncludeAnalysisPriority(b);
        if (priorityDiff !== 0) {
          return priorityDiff;
        }

        return path.relative(libraryPath, a).localeCompare(path.relative(libraryPath, b));
      });
    } catch (error) {
      if (isPreprocessInputChanged(error)) throw error;
      this.logger.debug(`Failed to read header files in ${libraryPath}: ${error instanceof Error ? error.message : error}`);
    }

    if (includeFilePaths.length === 0) {
      return [];
    }

    const normalizeAbsolutePath = (filePath: string): string => this.normalizeAnalysisPath(filePath);
    const normalizeRelativePath = (filePath: string): string => {
      const normalized = filePath.replace(/\\/g, '/').replace(/^\.\//, '');
      return toHostPathKey(normalized);
    };

    const filesByAbsolutePath = new Map<string, string>();
    const filesByRelativePath = new Map<string, string>();

    for (const filePath of includeFilePaths) {
      filesByAbsolutePath.set(normalizeAbsolutePath(filePath), filePath);
      filesByRelativePath.set(normalizeRelativePath(path.relative(libraryPath, filePath)), filePath);
    }

    const resolveLocalInclude = (includePath: string, includingFilePath: string): string | undefined => {
      const relativeInclude = normalizeRelativePath(includePath);
      const candidates = [
        path.resolve(path.dirname(includingFilePath), includePath),
        path.resolve(libraryPath, includePath)
      ];

      if (path.basename(libraryPath).toLowerCase() === 'src' && relativeInclude.startsWith('src/')) {
        candidates.push(path.resolve(libraryPath, includePath.slice(4)));
      }

      for (const candidate of candidates) {
        const matchedFile = filesByAbsolutePath.get(normalizeAbsolutePath(candidate));
        if (matchedFile) {
          return matchedFile;
        }
        const observation = readFileObservation(candidate);
        observeLookup?.(candidate, 'isFile', observation.isFile, observation);
        if (observation.state === 'unavailable') throw new PreprocessInputChangedError(candidate, observation.errorCode || 'include-unavailable');
        if (observation.isFile) return candidate;
      }

      const relativeMatch = filesByRelativePath.get(relativeInclude);
      if (relativeMatch) {
        return relativeMatch;
      }

      return undefined;
    };

    const sourceRootPaths = new Set(sourceFiles.map(normalizeAbsolutePath));
    const publicRootPaths = new Set(entryPoints.map(entry => normalizeAbsolutePath(path.resolve(libraryPath, entry))));
    const rootFiles = includeFilePaths.filter(filePath => {
      if (publicRootPaths.has(normalizeAbsolutePath(filePath))) return true;
      const ext = path.extname(filePath).toLowerCase();
      if (ext === '.cpp' || ext === '.c') {
        return sourceRootPaths.has(normalizeAbsolutePath(filePath));
      }

      if (ext === '.h' || ext === '.hpp') {
        return publicRootPaths.has(normalizeAbsolutePath(filePath));
      }

      return false;
    });
    const initialMacroDefinitions = new Map(macroDefinitions);
    const mergedMacroDefinitions = new Map(macroDefinitions);
    // Each source/public header is an independent translation unit. Local includes share
    // that unit's macro state and are analyzed synchronously at their include location.
    const analyzeUnit = (rootFilePath: string): LibraryUnitAnalysis => {
      const translationUnitMacros = new Map(initialMacroDefinitions);
      const search = this.searchForSource(rootFilePath);
      const activeIncludeStack = new Set<string>();
      const onceFiles = new Set<string>();
      const externalIncludes = new Set<string>();
      const unitOrigins = new Map<MacroDefinition, MacroSourceReference>();

      const analyzeLocalFile = (site: HeaderSite): void => {
        const filePath = site.file;
        const normalizedFilePath = normalizeAbsolutePath(filePath);
        if (activeIncludeStack.has(normalizedFilePath) || onceFiles.has(normalizedFilePath)) {
          return;
        }

        activeIncludeStack.add(normalizedFilePath);
        try {
          const resolve = this.libraryHeaderResolver(site, libraryPath, search, resolveLocalInclude, observeLookup);
          analyzeDirectiveTapeWithDefines(getTape(filePath, site.observation), translationUnitMacros, {
            onMacroChange: (definition, event) => {
              const captured = snapshot?.reference(filePath);
              if (captured) unitOrigins.set(definition, {
                file: captured.file, identity: captured.identity, directiveIndex: event.directiveIndex,
                sourceOffset: event.location.offset, kind: event.kind
              });
            },
            onPragmaOnce: () => onceFiles.add(normalizedFilePath),
            allowIndeterminate: this.isPlatformHeaderPath(filePath),
            hasInclude: (includePath, delimiter, next) => !!resolve(includePath, delimiter, next)
              || (search ? this.isKnownExternalInclude(includePath) : this.canResolveKnownInclude(includePath, filePath, observeLookup)),
            onInclude: (includePath, event) => {
              const target = resolve(includePath, event.delimiter, event.includeNext);
              if (target && !this.isOtherLibraryHeader(target.file, includePath, libraryPath)) {
                analyzeLocalFile(target);
              } else if (target || !this.isPlatformHeaderPath(filePath)) {
                externalIncludes.add(target && this.librarySelection ? target.file : includePath);
              }
            }
          }, filePath);
        } finally {
          activeIncludeStack.delete(normalizedFilePath);
        }
      };

      if (snapshot) snapshot.withinSpan(() => analyzeLocalFile({ file: rootFilePath }));
      else analyzeLocalFile({ file: rootFilePath });
      const macroChanges: LibraryUnitAnalysis['macroChanges'] = [];
      for (const [name, macroDefinition] of translationUnitMacros) {
        if (initialMacroDefinitions.get(name) !== macroDefinition) macroChanges.push([name, macroDefinition]);
      }
      return { includes: [...externalIncludes], macroChanges, macroOrigins: unitOrigins };
    };

    const externalIncludes = new Set<string>();
    const selectedOrigins = new Map<MacroDefinition, MacroSourceReference>();
    let previousChanges: LibraryUnitAnalysis['macroChanges'] = [];
    for (const rootFilePath of rootFiles) {
      let unit = analyzedUnits?.get(rootFilePath);
      if (!unit) {
        unit = analyzeUnit(rootFilePath);
        analyzedUnits?.set(rootFilePath, unit);
      }
      // The executor represents #undef as a definition with isDefined=false.
      // Each independent unit therefore carries every base name. Replay those
      // base values and retain names introduced by earlier units.
      for (const [name] of previousChanges) {
        const initial = initialMacroDefinitions.get(name);
        if (initial) mergedMacroDefinitions.set(name, initial);
      }
      for (const [name, definition] of unit.macroChanges) mergedMacroDefinitions.set(name, definition);
      for (const [definition, reference] of unit.macroOrigins) selectedOrigins.set(definition, reference);
      for (const include of unit.includes) externalIncludes.add(include);
      previousChanges = unit.macroChanges;
    }

    macroDefinitions.clear();
    for (const [name, macroDefinition] of mergedMacroDefinitions) {
      macroDefinitions.set(name, macroDefinition);
      const reference = selectedOrigins.get(macroDefinition);
      if (reference) macroOrigins?.set(name, reference);
    }

    return [...externalIncludes];
  }

  private getIncludeAnalysisPriority(filePath: string): number {
    const ext = path.extname(filePath).toLowerCase();
    if (ext === '.h' || ext === '.hpp') {
      return 0;
    }
    if (ext === '.cpp' || ext === '.c') {
      return 1;
    }
    return 2;
  }

  private canResolveKnownInclude(includePath: string, includingFilePath?: string, observeLookup?: LibraryPathObserver): boolean {
    if (!includePath) return false;
    if (this.libraryMap.has(includePath) || this.libraryMap.has(path.basename(includePath))) {
      return true;
    }

    const roots = [
      includingFilePath ? path.dirname(includingFilePath) : undefined,
      ...this.platformHeaderRoots
    ].filter((root): root is string => !!root);
    const observations = new FileObservationSnapshot();
    for (const root of roots) {
      const candidate = path.resolve(root, includePath);
      const observation = observations.read(candidate), found = observation.exists;
      observeLookup?.(candidate, 'exists', found, observation);
      if (found) {
        return true;
      }
    }

    return this.isSystemHeader(includePath);
  }

  /**
   * 判断给定的头文件是否为系统头文件
   * 系统头文件包括C/C++标准库、ESP-IDF、AVR等平台特定头文件
   * @param include 头文件名
   * @returns 如果是系统头文件返回true，否则返回false
   */
  private isSystemHeader(include: string): boolean {
    const systemHeaders = [
      // Arduino核心文件
      'Arduino.h',
      // 标准C/C++头文件
      'math.h', 'string.h', 'stdio.h', 'stdlib.h', 'stdint.h', 'stdbool.h',
      'inttypes.h', 'stddef.h', 'limits.h', 'float.h', 'time.h', 'cstring',
      'memory', 'vector',

      // IDF特定头文件
      'sdkconfig.h', 'freertos/', 'esp_', 'driver/', 'soc/', 'hal/', 'rom/', 'bootloader_',
      'esp_system.h', 'esp_wifi.h', 'esp_event.h', 'esp_log.h', 'esp_err.h',
      'esp_bt.h', 'esp_gap_', 'esp_gatt_', 'esp_spp_', 'esp_a2dp_',
      'nvs_flash.h', 'nvs.h', 'spiffs.h', 'esp_vfs.h', 'esp_vfs_fat.h',
      'esp_http_client.h', 'esp_https_ota.h', 'esp_ota_ops.h',
      'esp_partition.h', 'esp_flash.h', 'esp_timer.h', 'esp_task_wdt.h',
      'lwip/', 'mbedtls/', 'protocomm/', 'wifi_provisioning/',

      // AVR特定头文件
      'avr/', 'util/', 'pgmspace.h',

      // 其他嵌入式系统头文件
      'arm_', 'cmsis_',
    ];

    // Arduino.h 通常不是系统头文件，需要从核心SDK中找到
    const arduinoHeaders = ['Arduino.h', 'Printable.h', 'Print.h', 'Stream.h', 'WString.h'];

    // 检查是否为标准系统头文件
    const isStandardSystem = systemHeaders.some(header => include.startsWith(header));

    // Arduino核心头文件不应该被跳过，需要从核心SDK中解析
    const isArduinoCore = arduinoHeaders.includes(include);

    return isStandardSystem && !isArduinoCore;
  }

  /**
   * 创建依赖项
   * 扫描指定路径下的所有源文件和头文件
   * @param type 依赖项类型，如 'core' 或 'variant'
   * @param path 核心SDK路径
   * @returns 返回核心SDK依赖项，如果创建失败则返回null
   */
  private async createDependency(type, dependencyPath: string): Promise<Dependency | null> {
    try {
      const name = type;
      const includeFiles: string[] = [];

      // 扫描核心SDK的源文件和头文件
      const extensions = ['.cpp', '.c', '.S', '.s'];

      // 直接扫描path
      if (await fs.pathExists(dependencyPath)) {
        const files = await this.scanDirectoryRecursive(dependencyPath, extensions);
        // 对于 core 类型，不进行按架构过滤 —— core 应包含 SDK 中的所有相关实现文件。
        // core/variant 扫描时跳过该架构过滤，保留扫描得到的所有相关实现文件（再对 core 做 variant.cpp 的单独移除以避免重复）。4
        // 如 DUE
        let filteredFiles: string[];
        this.logger.debug(`createDependency: scanned files for ${dependencyPath}: ${files.length}`);
        if (type === 'core' || type === 'variant') {
          this.logger.debug(`createDependency: skipping architecture filter for ${type}`);
          filteredFiles = files.slice();
        } else {
          filteredFiles = this.filterSourceFiles(files);
        }
        this.logger.debug(`createDependency: filtered files count=${filteredFiles.length} for type=${type}`);

        // 对于core类型的依赖，额外过滤掉variant.cpp文件（但保留variant_helper.cpp等其他文件）
        if (type === 'core') {
          filteredFiles = filteredFiles.filter(file => {
            const fileName = path.basename(file).toLowerCase();
            // 只过滤掉variant.cpp，但保留variant_helper.cpp等其他variant相关文件
            return fileName !== 'variant.cpp';
          });
        }

        includeFiles.push(...filteredFiles);
      }

      return {
        name,
        path: dependencyPath,
        type,
        includes: includeFiles
      };
    } catch (error) {
      this.logger.debug(`Failed to create dependency for ${path}: ${error instanceof Error ? error.message : error}`);
      return null;
    }
  }

  private async computeLibrarySourceFiles(
    libraryObject: Dependency,
    macroDefinitions: Map<string, MacroDefinition>,
    getTape: DirectiveTapeProvider,
    observeLookup?: LibraryPathObserver,
    snapshot?: DirectiveTapeSnapshot
  ): Promise<string[]> {
    const extensions = ['.cpp', '.c', '.S', '.s'];
    // 直接扫描传入的路径（可能是库根目录或src目录）
    const allFiles = (await this.scanDirectoryRecursive(libraryObject.path, extensions))
      .filter(file => this.belongsToLibrary(file, libraryObject.path));

    // 过滤掉被其他文件 #include 的代码片段文件
    const includedFiles = new Set<string>();
    const normalizeFileKey = (filePath: string): string => this.normalizeAnalysisPath(filePath);
    const fragmentInventory = new SourceFragmentInventory(allFiles, normalizeFileKey);

    // 第一遍：扫描所有 .cpp 和 .c 文件，找出哪些文件被 #include
    const resolveLocalInclude = (includePath: string, includingFilePath: string): string | undefined => {
      const candidates = [
        path.resolve(path.dirname(includingFilePath), includePath),
        path.resolve(libraryObject.path, includePath)
      ];
      if (path.basename(libraryObject.path).toLowerCase() === 'src'
        && includePath.replace(/\\/g, '/').startsWith('src/')) {
        candidates.push(path.resolve(libraryObject.path, includePath.slice(4)));
      }
      const observations = new FileObservationSnapshot();
      return candidates.find(candidate => {
        const observation = observations.read(candidate), found = observation.exists;
        observeLookup?.(candidate, 'exists', found, observation);
        return found;
      });
    };

    // Local headers execute synchronously so their macros can control a later
    // .c/.cpp fragment include in the same translation unit.
    for (const rootFile of allFiles) {
      if (!/\.(?:c|cpp)$/i.test(rootFile)) continue;
      const analyzeRoot = () => {
        const rootTape = getTape(rootFile);
        const search = this.searchForSource(rootFile);
        const resolveRoot = this.libraryHeaderResolver({ file: rootFile }, libraryObject.path,
          search, resolveLocalInclude, observeLookup);
        let fragmentDirectories: Partial<Record<IncludeDelimiter, string[]>> | undefined;

        // Preserve the historical duplicate-definition guard: a literal source
        // include marks that file as a fragment even when its controlling macro
        // comes from a compiler context the dependency executor cannot model.
        for (let index = 0; index < rootTape.opcodes.length; index++) {
          const opcode = rootTape.opcodes[index] as PreprocessorDirectiveOpcode;
          if (opcode !== PreprocessorDirectiveOpcode.Include
            && opcode !== PreprocessorDirectiveOpcode.IncludeNext
            && opcode !== PreprocessorDirectiveOpcode.Import) continue;
          const flags = rootTape.flags[index] as PreprocessorDirectiveFlags;
          if ((flags & PreprocessorDirectiveFlags.IncludeMacro) !== 0) continue;
          const includePath = rootTape.payloads[rootTape.payloadIndices[index]];
          if (!/\.(?:c|cpp)$/i.test(includePath || '')) continue;
          const delimiter = (flags & PreprocessorDirectiveFlags.IncludeAngled) !== 0 ? 'angle' : 'quote';
          if (search && !fragmentDirectories?.[delimiter]) {
            try {
              const selectedPaths = this.selectedLibraryPaths || [];
              const dependencies = [...(this.compilerDependencyDirectories || []), ...selectedPaths];
              if (!selectedPaths.includes(libraryObject.path)) dependencies.push(libraryObject.path);
              (fragmentDirectories ??= {})[delimiter] = compilerIncludeDirectories(search, delimiter === 'quote', path.dirname(rootFile), dependencies);
            } catch {
              // Unknown metadata cannot prove exclusion; retain the resolver's
              // normal cached-lookup or error behavior instead.
            }
          }
          // An excluded key cannot affect the later allFiles membership test.
          // Unknown search contexts retain the historical full prepass.
          if (!fragmentInventory.mayContribute(includePath, fragmentDirectories?.[delimiter])) continue;
          const target = resolveRoot(includePath, delimiter,
            opcode === PreprocessorDirectiveOpcode.IncludeNext);
          if (target && this.isPathWithinRoot(target.file, libraryObject.path)) {
            includedFiles.add(normalizeFileKey(target.file));
          }
        }

        const translationUnitMacros = new Map(macroDefinitions);
        const activeIncludeStack = new Set<string>();
        const onceFiles = new Set<string>();

        const analyzeLocalFile = (site: HeaderSite): void => {
          const filePath = site.file;
          const normalized = path.resolve(filePath);
          const key = toHostPathKey(normalized);
          if (activeIncludeStack.has(key) || onceFiles.has(key)) return;

          activeIncludeStack.add(key);
          try {
            const resolve = this.libraryHeaderResolver(site, libraryObject.path, search, resolveLocalInclude, observeLookup);
            analyzeDirectiveTapeWithDefines(getTape(filePath, site.observation), translationUnitMacros, {
              onPragmaOnce: () => onceFiles.add(key),
              allowIndeterminate: this.isPlatformHeaderPath(filePath),
              hasInclude: (includePath, delimiter, next) => !!resolve(includePath, delimiter, next)
                || (search ? this.isKnownExternalInclude(includePath) : this.canResolveKnownInclude(includePath, filePath, observeLookup)),
              onInclude: (includePath, event) => {
                const target = resolve(includePath, event.delimiter, event.includeNext);
                if (!target || this.isOtherLibraryHeader(target.file, includePath, libraryObject.path)) return;
                if (this.isPathWithinRoot(target.file, libraryObject.path) && /\.(?:c|cpp)$/i.test(target.file)) {
                  includedFiles.add(normalizeFileKey(target.file));
                }
                if (this.isPlatformHeaderPath(target.file)
                  || /\.(?:h|hpp|c|cpp|ipp|inc)$/i.test(target.file)) {
                  analyzeLocalFile(target);
                }
              }
            }, filePath);
          } finally {
            activeIncludeStack.delete(key);
          }
        };

        analyzeLocalFile({ file: rootFile });
      };
      if (snapshot) snapshot.withinSpan(analyzeRoot);
      else analyzeRoot();
    }

    // 第二遍：过滤代码片段
    const validFiles: string[] = [];
    for (const file of allFiles) {
      // 1. 被 #include 的文件
      if (includedFiles.has(normalizeFileKey(file))) {
        this.logger.debug(`[CODE_FRAGMENT] Skipping included file: ${path.relative(libraryObject.path, file)}`);
        continue;
      }

      // 2. 检查是否在代码片段子目录中（相对于库根目录的子目录）
      const relativePath = path.relative(libraryObject.path, file);
      const isInSubdirectory = relativePath.includes(path.sep) && !relativePath.startsWith('src' + path.sep);

      if (isInSubdirectory) {
        // 在子目录中（非 src 目录），可能是代码片段或纯数据文件

        // 1. 检查是否是纯数据文件（只包含数据定义，没有函数实现）
        // 纯数据文件特征：没有或极少 include，只有数据定义
        // 这类文件不需要单独编译，因为它们通常会被其他文件 include
        const isPureDataFile = await this.isPureDataFile(file);
        if (isPureDataFile) {
          this.logger.debug(`[CODE_FRAGMENT] Skipping pure data file in subdirectory: ${relativePath}`);
          continue;
        }

        // 2. 检查是否是真正的代码片段（被条件编译包裹且缺少完整实现）
        const isCodeFragment = await this.isCodeFragment(file);
        if (isCodeFragment) {
          this.logger.debug(`[CODE_FRAGMENT] Skipping code fragment file in subdirectory: ${relativePath}`);
          continue;
        }
      }

      validFiles.push(file);
    }

    return [...new Set(validFiles)].sort();
  }

  /**
   * 检查文件是否为纯数据文件（只包含数据定义，没有函数实现）
   * 纯数据文件特征：
   * 1. 没有 #include 语句（或极少）
   * 2. 只包含数据定义（const 数组、PROGMEM 等）
   * 3. 没有函数实现
   * @param filePath 文件路径
   * @returns 如果是纯数据文件返回true
   */
  private async isPureDataFile(filePath: string): Promise<boolean> {
    try {
      const content = await fs.readFile(filePath, 'utf-8');

      // 移除注释
      const cleanContent = content.replace(/\/\*[\s\S]*?\*\//g, '') // 移除块注释
        .replace(/\/\/.*/g, ''); // 移除行注释

      // 统计各种特征
      let includeCount = 0;
      let functionCount = 0;
      let dataDefinitionCount = 0;

      // 改进的函数检测：分析行模式
      const lines = cleanContent.split('\n');
      let inArrayInit = false;
      let braceBalance = 0;

      for (let i = 0; i < lines.length; i++) {
        const line = lines[i].trim();

        // 跳过空行
        if (!line) {
          continue;
        }

        // 统计 #include 语句
        if (line.startsWith('#include')) {
          includeCount++;
          continue;
        }

        // 跳过其他预处理指令
        if (line.startsWith('#')) {
          continue;
        }

        // 检测数据定义（PROGMEM, const 数组）
        if (line.includes('PROGMEM') || /\bconst\s+\w+.*\[/.test(line)) {
          // 排除函数指针和函数声明
          if (!/\(\s*\*/.test(line) && !/\)\s*;/.test(line)) {
            dataDefinitionCount++;
          }
        }

        // 检测数组初始化的开始
        if (/=\s*\{/.test(line) || /\[\s*\]\s*=\s*\{/.test(line)) {
          inArrayInit = true;
        }

        // 计算花括号平衡
        const openBraces = (line.match(/{/g) || []).length;
        const closeBraces = (line.match(/}/g) || []).length;

        // 检测函数定义：
        // 1. 行中包含 ) { 或 ) 后面几行出现 {
        // 2. 不在数组初始化中
        // 3. 花括号平衡为0（顶层）
        if (!inArrayInit && braceBalance === 0) {
          // 检查当前行或接下来的几行
          let checkLines = line;
          for (let j = 1; j <= 3 && (i + j) < lines.length; j++) {
            checkLines += ' ' + lines[i + j].trim();
          }

          // 匹配函数模式：类型 函数名(参数) { 
          // 或 static/inline 类型 函数名(参数) {
          if (/\w+\s+\w+\s*\([^)]*\)\s*\{/.test(checkLines) ||
            /\b(static|inline)\s+\w+\s+\w+\s*\([^)]*\)\s*\{/.test(checkLines)) {
            // 排除数组初始化（包含 = 在括号前）
            if (!/=\s*\{/.test(checkLines)) {
              functionCount++;
            }
          }
        }

        braceBalance += openBraces - closeBraces;

        // 数组初始化结束
        if (inArrayInit && braceBalance === 0 && closeBraces > 0) {
          inArrayInit = false;
        }
      }

      this.logger.debug(`[PURE_DATA_CHECK] ${path.basename(filePath)}: includes=${includeCount}, functions=${functionCount}, dataDefinitions=${dataDefinitionCount}`);

      // 判断标准：
      // 1. 没有任何 include（includeCount === 0）- 说明是纯数据片段，会被其他文件 include
      // 2. 函数数量为0
      // 3. 数据定义数量较多（>= 1）
      // 注意：如果有 include，说明它是独立编译单元，应该被编译（如 u8g2_fonts.c）
      const isPureData = includeCount === 0 && functionCount === 0 && dataDefinitionCount >= 1;

      if (isPureData) {
        this.logger.debug(`[PURE_DATA_CHECK] ${path.basename(filePath)} is pure data file (0 includes, 0 functions, ${dataDefinitionCount} data definitions)`);
      }

      return isPureData;
    } catch (error) {
      this.logger.debug(`Failed to check if file is pure data ${filePath}: ${error instanceof Error ? error.message : error}`);
      return false;
    }
  }

  /**
   * 检查文件是否为真正的代码片段
   * 真正的代码片段特征：
   * 1. 整个文件被条件编译包裹
   * 2. 且文件内容缺少完整的函数实现（只有声明或宏定义）
   * 3. 或者文件非常简短（少于50行有效代码）且没有复杂的实现
   * @param filePath 文件路径
   * @returns 如果是代码片段返回true
   */
  private async isCodeFragment(filePath: string): Promise<boolean> {
    try {
      const content = await fs.readFile(filePath, 'utf-8');
      const lines = content.split('\n').map(line => line.trim());

      // 统计有效代码行数（排除空行、注释、预处理指令）
      let effectiveLines = 0;
      let functionCount = 0;
      let hasComplexImplementation = false;
      let includesImplementation = false;

      for (const line of lines) {
        // A thin translation unit can contain its implementation in an included
        // fragment. No function body in the wrapper does not make it a fragment.
        if (/^#\s*include\s+["<][^">]+\.(?:c|cpp|ipp|inc)[">]/i.test(line)) {
          includesImplementation = true;
        }

        // 跳过空行、注释和预处理指令
        if (!line || line.startsWith('//') || line.startsWith('/*') ||
          line.startsWith('*') || line.startsWith('#')) {
          continue;
        }

        effectiveLines++;

        // 检测函数实现（包含函数体的函数）
        if (line.includes('{') && !line.includes('};')) {
          functionCount++;
        }

        // 检测复杂实现的标志
        if (line.includes('for') || line.includes('while') || line.includes('switch') ||
          (line.includes('if') && !line.startsWith('#'))) {
          hasComplexImplementation = true;
        }
      }

      if (includesImplementation) {
        this.logger.debug(`[CODE_FRAGMENT] File ${filePath} includes an implementation, keeping the wrapper`);
        return false;
      }

      // 如果有条件编译保护
      const hasTopLevelConditional = await this.hasTopLevelConditionalCompilation(filePath);

      if (hasTopLevelConditional) {
        // 有条件编译保护的情况下，进一步检查实现完整性

        // 如果有至少1个函数实现，就不是代码片段
        // 这些文件通常是平台特定的实现文件（如 exp_nimble_mem.c 提供内存分配函数）
        if (functionCount >= 1) {
          this.logger.debug(`[CODE_FRAGMENT] File ${filePath} has conditional compilation but contains function implementations (${functionCount} functions), keeping it`);
          return false;
        }

        // 如果有复杂实现逻辑，也不是代码片段
        if (hasComplexImplementation) {
          this.logger.debug(`[CODE_FRAGMENT] File ${filePath} has conditional compilation with complex implementation, keeping it`);
          return false;
        }

        // 没有函数实现且没有复杂逻辑，认为是代码片段
        this.logger.debug(`[CODE_FRAGMENT] File ${filePath} has conditional compilation with no function implementations (${effectiveLines} lines), treating as fragment`);
        return true;
      }

      // 没有条件编译保护的情况下，通常不是代码片段
      return false;
    } catch (error) {
      this.logger.debug(`Failed to check if code fragment ${filePath}: ${error instanceof Error ? error.message : error}`);
      return false;
    }
  }

  /**
   * 检查文件是否在顶层有条件编译保护，并且是代码片段而非完整编译单元
   * @param filePath 文件路径
   * @returns 如果是被条件编译包裹的代码片段返回true，如果是完整编译单元返回false
   */
  private async hasTopLevelConditionalCompilation(filePath: string): Promise<boolean> {
    try {
      const content = await fs.readFile(filePath, 'utf-8');
      const lines = content.split('\n').map(line => line.trim());

      let firstDirectiveLine = -1;
      let lastEndifLine = -1;

      for (let i = 0; i < lines.length; i++) {
        const line = lines[i];

        // 跳过空行和注释
        if (!line || line.startsWith('//')) continue;

        // 找到第一个条件编译指令
        if (firstDirectiveLine === -1 &&
          (line.startsWith('#if') || line.startsWith('#ifdef') || line.startsWith('#ifndef'))) {
          firstDirectiveLine = i;
        }

        // 找到最后一个 #endif
        if (line.startsWith('#endif')) {
          lastEndifLine = i;
        }
      }

      // 如果找到了条件编译指令，检查它们是否包裹了整个文件
      if (firstDirectiveLine !== -1 && lastEndifLine !== -1) {
        // 计算条件编译之外的有效代码行
        let codeBeforeFirst = 0;
        let codeAfterLast = 0;

        for (let i = 0; i < firstDirectiveLine; i++) {
          const line = lines[i];
          if (line && !line.startsWith('//') && !line.startsWith('/*') && !line.startsWith('*')) {
            codeBeforeFirst++;
          }
        }

        for (let i = lastEndifLine + 1; i < lines.length; i++) {
          const line = lines[i];
          if (line && !line.startsWith('//') && !line.startsWith('/*') && !line.startsWith('*')) {
            codeAfterLast++;
          }
        }

        // 如果条件编译之外有实质性代码，则不是代码片段
        if (codeBeforeFirst > 0 || codeAfterLast > 0) {
          return false;
        }

        // 整个文件被条件编译包裹，进一步分析内容
        // 检查是否包含完整的实现（类定义、命名空间、多个函数等）
        const hasCompleteImplementation = await this.hasCompleteImplementation(content);

        // 如果包含完整实现，则不是代码片段
        return !hasCompleteImplementation;
      }

      return false;
    } catch (error) {
      this.logger.debug(`Failed to check conditional compilation ${filePath}: ${error instanceof Error ? error.message : error}`);
      return false;
    }
  }

  /**
   * 检查文件是否包含完整的实现（而非简单的占位代码）
   * @param content 文件内容
   * @returns 如果包含完整实现返回true
   */
  private async hasCompleteImplementation(content: string): Promise<boolean> {
    // 移除注释
    const cleanContent = content.replace(/\/\*[\s\S]*?\*\//g, '') // 移除块注释
      .replace(/\/\/.*/g, ''); // 移除行注释

    // 统计函数实现（包括 C 风格和 C++ 成员函数）
    const cStyleFunctions = (cleanContent.match(/\n\s*\w+\s+\w+\s*\([^)]*\)\s*\{/g) || []).length;
    const cppMemberFunctions = (cleanContent.match(/\w+::\w+\s*\([^)]*\)\s*\{/g) || []).length;
    const totalFunctions = cStyleFunctions + cppMemberFunctions;

    // 检查完整实现的特征
    const indicators = {
      // 命名空间定义
      hasNamespace: /namespace\s+\w+\s*\{/.test(cleanContent),

      // 类定义（包括构造函数、析构函数）
      hasClassDefinition: /class\s+\w+/.test(cleanContent),
      hasConstructor: /::\w+\s*\(/.test(cleanContent) || /\w+::\w+\s*\(/.test(cleanContent),
      hasDestructor: /::~\w+\s*\(/.test(cleanContent),

      // 多个函数实现
      functionCount: totalFunctions,

      // 包含复杂逻辑（循环、条件语句、switch）
      hasLoops: /\b(for|while|do)\s*\(/.test(cleanContent),
      hasConditionals: /\bif\s*\(/.test(cleanContent),
      hasSwitchCase: /\bswitch\s*\(/.test(cleanContent),

      // 包含成员变量访问
      hasMemberAccess: /\w+_/.test(cleanContent) || /this->/.test(cleanContent) || /->\w+/.test(cleanContent),

      // 代码行数（排除空行和预处理指令）
      codeLines: cleanContent.split('\n').filter(line => {
        const trimmed = line.trim();
        return trimmed && !trimmed.startsWith('#') && trimmed !== '{' && trimmed !== '}' && trimmed !== '';
      }).length,

      // 计算控制流语句总数
      controlFlowCount: (cleanContent.match(/\b(for|while|do|if|switch)\s*\(/g) || []).length
    };

    this.logger.debug(`[IMPLEMENTATION] Functions: ${indicators.functionCount}, ControlFlow: ${indicators.controlFlowCount}, CodeLines: ${indicators.codeLines}`);

    // 判断标准（放宽条件以包含更多完整实现）：

    // 1. 有命名空间 + 类定义 → 完整实现
    if (indicators.hasNamespace && indicators.hasClassDefinition) {
      return true;
    }

    // 2. 有构造函数或析构函数 → 完整实现
    if (indicators.hasConstructor || indicators.hasDestructor) {
      return true;
    }

    // 3. 有5个或以上函数实现 → 完整实现
    if (indicators.functionCount >= 5) {
      return true;
    }

    // 4. 有3个或以上函数 + 复杂逻辑（控制流 >= 5） → 完整实现
    if (indicators.functionCount >= 3 && indicators.controlFlowCount >= 5) {
      return true;
    }

    // 5. 代码量大（> 100行有效代码）→ 完整实现
    if (indicators.codeLines > 100) {
      return true;
    }

    // 6. 有多个控制流语句（>= 10个）→ 完整实现
    if (indicators.controlFlowCount >= 10) {
      return true;
    }

    // 否则认为是简单的代码片段
    return false;
  }

  /**
   * 递归扫描目录以查找指定扩展名的文件
   * 自动排除examples和extras目录
   * @param dir 要扫描的目录
   * @param extensions 要查找的文件扩展名数组
   * @returns 返回找到的所有匹配文件的绝对路径列表
   */
  private async scanDirectoryRecursive(dir: string, extensions: string[]): Promise<string[]> {
    if (!await fs.pathExists(dir)) {
      return [];
    }

    try {
      // 创建glob模式来匹配指定扩展名的文件
      const patterns = extensions.map(ext => `**/*${ext}`);
      const globPattern = patterns.length === 1 ? patterns[0] : `**/*.{${extensions.map(ext => ext.slice(1)).join(',')}}`;

      // 使用glob搜索文件，排除examples和extras目录
      const files = await glob(globPattern, {
        cwd: dir,
        absolute: true,
        ignore: ['**/examples/**', '**/extras/**'],
        nodir: true
      });

      // 去重
      return [...new Set(files)];
    } catch (error) {
      this.logger.debug(`Failed to scan directory ${dir}: ${error instanceof Error ? error.message : error}`);
      return [];
    }
  }

  /**
   * 过滤源文件，只进行架构过滤，保留所有扩展名的文件
   * @param files 文件路径数组
   * @returns 过滤后的文件路径数组
   */
  private filterSourceFiles(files: string[]): string[] {
    // 只进行架构过滤，不进行扩展名优先级过滤
    return this.filterByArchitecture(files);
  }

  /**
   * 按架构过滤库文件，优先选择与目标架构匹配的文件
   */
  private filterByArchitecture(files: string[]): string[] {
    // 定义架构优先级，AVR架构优先
    const architecturePriority = ['avr', 'megaavr'];
    // 定义所有已知的架构目录（包括我们不支持的）
    const allArchitectures = ['avr', 'megaavr', 'xmc', 'samd', 'stm32f4', 'renesas', 'sam', 'nrf52', 'mbed'];

    // 将文件按架构分组
    const architectureGroups = new Map<string, string[]>();
    const generalFiles: string[] = [];

    for (const file of files) {
      const normalizedPath = file.replace(/\\/g, '/');
      let foundArchitecture = false;

      // 首先检查是否匹配我们支持的架构
      for (const arch of architecturePriority) {
        if (normalizedPath.includes(`/${arch}/`)) {
          if (!architectureGroups.has(arch)) {
            architectureGroups.set(arch, []);
          }
          architectureGroups.get(arch)!.push(file);
          foundArchitecture = true;
          break;
        }
      }

      if (!foundArchitecture) {
        // 检查是否是其他架构的文件（应该被排除）
        let isOtherArchitecture = false;
        for (const arch of allArchitectures) {
          if (normalizedPath.includes(`/${arch}/`)) {
            isOtherArchitecture = true;
            break;
          }
        }

        if (!isOtherArchitecture) {
          // 没有架构标识的文件（如根目录下的文件）
          generalFiles.push(file);
        }
      }
    }

    // 按优先级选择架构
    for (const arch of architecturePriority) {
      if (architectureGroups.has(arch)) {
        const archFiles = architectureGroups.get(arch)!;
        const result = [...archFiles, ...generalFiles];
        // 如果找到架构特定的文件，返回这些文件加上通用文件
        return result;
      }
    }

    // 如果没有找到任何架构特定的文件，返回通用文件
    return generalFiles;
  }

  async parserLibraryPaths(paths: (string | undefined)[], projectPaths: string[] = [], architecture = ''): Promise<Map<string, Dependency>> {
    const roots = new Map<string, { directory: string; source: LibrarySource }>();
    for (const [directory, source] of [
      [paths[0], 'platform'] as const,
      ...paths.slice(1).map(directory => [directory, 'additional'] as const),
      ...projectPaths.map(directory => [directory, 'project'] as const),
    ]) {
      if (!directory) continue;
      const key = libraryPathKey(directory);
      if (!roots.has(key) || source === 'project') roots.set(key, { directory, source });
    }
    const selection = new LibrarySelection(architecture.toLowerCase());
    const sources = new Map<string, { layout: LibraryLayout; source: LibrarySource }>();
    for (const { directory, source } of roots.values()) {
      const layouts = await discoverLibraryLayouts(directory, { onInputs: inputs => selection.observeLayoutInputs(inputs) });
      for (const layout of layouts) {
        const key = libraryPathKey(await fs.realpath(layout.sourceRoot));
        if (!sources.has(key) || source === 'project') sources.set(key, { layout, source });
      }
    }
    for (const { layout, source } of sources.values()) {
      const headers = await glob('*.{h,hpp}', { cwd: layout.sourceRoot, nodir: true });
      await selection.addLayout(layout, source, headers);
    }
    selection.resolve();
    this.librarySelection = selection;
    return selection.headers;
  }

  /**
   * 添加平台特定的必需库
   * 对于 STM32 平台，自动添加 SrcWrapper 库
   * @param arduinoConfig Arduino 配置对象
   */
  private async addPlatformSpecificLibraries(arduinoConfig: any): Promise<void> {
    const platformName = arduinoConfig.fqbnParsed?.package;

    // 检查是否为 STM32 平台
    if (platformName === 'STMicroelectronics') {
      this.logger.debug('Detected STM32 platform, adding SrcWrapper library...');

      // 检查 SrcWrapper 库是否已经在 libraryMap 中
      if (this.libraryMap && this.libraryMap.has('__LIB_SrcWrapper')) {
        const srcWrapperDep = this.libraryMap.get('__LIB_SrcWrapper');
        if (srcWrapperDep) {
          // 先解析库索引来扫描源文件
          await this.applyLibraryIndex(srcWrapperDep, this.macroDefinitions);
          // 将 SrcWrapper 库添加到依赖列表中
          this.registerLibrary(srcWrapperDep);
          this.logger.info('Added SrcWrapper library for STM32 platform');
        }
      } else {
        this.logger.warn('SrcWrapper library not found in library paths for STM32 platform');
        // 调试：打印所有可用的库
        if (this.libraryMap) {
          const libNames = Array.from(this.libraryMap.keys()).filter(key => key.startsWith('__LIB_'));
          this.logger.debug(`Available libraries: ${libNames.join(', ')}`);
        }
      }
    }
  }
}

function extractMacroDefinitions(text: string): string[] {
  if (!text || typeof text !== 'string') {
    return [];
  }

  // 使用正则表达式匹配 -D 后的宏定义
  // 匹配 -D 后跟非空白字符，直到遇到空格或引号结束
  const regex = /-D([^\s]+(?:"[^"]*")?[^\s]*)/g;
  const macros = [];
  let match;

  while ((match = regex.exec(text)) !== null) {
    // 去除可能的引号
    let macro = match[1];
    if (macro.startsWith('"') && macro.endsWith('"')) {
      macro = macro.slice(1, -1);
    }
    macros.push(macro);
  }

  return macros;
}

function extractResponseFileMacroDefinitions(command: string): string[] {
  if (!command || typeof command !== 'string') {
    return [];
  }

  const macros: string[] = [];
  const pending = extractResponseFilePaths(command).map(filePath => ({
    filePath,
    basePath: process.cwd()
  }));
  const visited = new Set<string>();

  while (pending.length > 0) {
    const current = pending.shift()!;
    const resolvedPath = path.isAbsolute(current.filePath)
      ? path.normalize(current.filePath)
      : path.resolve(current.basePath, current.filePath);
    const normalizedPath = toHostPathKey(resolvedPath);

    if (visited.has(normalizedPath) || !fs.pathExistsSync(resolvedPath)) {
      continue;
    }

    let stat;
    try {
      stat = fs.statSync(resolvedPath);
    } catch {
      continue;
    }
    if (!stat.isFile()) {
      continue;
    }

    visited.add(normalizedPath);
    const content = fs.readFileSync(resolvedPath, 'utf8');
    macros.push(...extractMacroDefinitions(content));

    for (const nestedPath of extractResponseFilePaths(content)) {
      pending.push({
        filePath: nestedPath,
        basePath: path.dirname(resolvedPath)
      });
    }
  }

  return macros;
}

function extractResponseFilePaths(text: string): string[] {
  const paths: string[] = [];
  const pattern = /"@([^"]+)"|(?:^|\s)@([^\s"]+)/g;
  let match: RegExpExecArray | null;

  while ((match = pattern.exec(text)) !== null) {
    paths.push(match[1] || match[2]);
  }

  return paths;
}
