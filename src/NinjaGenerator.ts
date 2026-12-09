import fs from 'fs-extra';
import path from 'path';
import { Logger } from './utils/Logger';
import { Dependency } from './DependencyAnalyzer';
import { CompileConfigManager, quoteNinjaToolExecutable } from './CompileConfigManager';
import { ArchiveCacheHit, getArchiveDependencyKey } from './ArchiveCloudCacheManager';
import { commandHasIncludePath, dedupeCompileIncludePaths } from './utils/CompileIncludePaths';
import { archiveObjectSources, withoutUserHeaderDepfileOption } from './VerifiedArchiveInputs';
import { type WindowsGccDepfile, wrapWindowsGccDepfileCommand } from './WindowsGccDepfile';

export function localizeWindowsLinkPaths(flags: string, buildPath: string, platform = process.platform): string {
  if (platform !== 'win32' || !flags) return flags;

  // Ninja runs in the build directory. Older Windows linkers can fail to open
  // the same map through an absolute Unicode path.
  const mapFlags = flags.replace(/(^|\s)("-Wl,--Map=([^"\r\n]+)"|-Wl,--Map=([^\s"]+))(?=\s|$)/g,
    (argument, leading: string, flag: string, quoted: string | undefined, unquoted: string | undefined) => {
      const output = quoted ?? unquoted!;
      const mapPath = output.replace(/^\{build\.path\}(?=[\\/])/, buildPath);
      if (!path.win32.isAbsolute(mapPath)) return argument;
      const relative = path.win32.relative(buildPath, mapPath);
      if (!/^[^\\/,:]+\.map$/i.test(relative)) return argument;
      const local = `-Wl,--Map=${relative}`;
      return leading + (flag.startsWith('"') ? `"${local}"` : local);
    });

  // The generated core archive is also a Ninja target in this directory.
  // Keep external archives and linker search paths unchanged.
  return mapFlags.replace(/(^|\s)(?:"([^"\r\n]+[\\/]core\.a)"|([^"\s]+[\\/]core\.a))(?=\s|$)/gi,
    (argument, leading: string, quoted: string | undefined, unquoted: string | undefined) => {
      const archive = quoted ?? unquoted!;
      return path.win32.isAbsolute(archive) && path.win32.relative(buildPath, archive).toLowerCase() === 'core.a'
        ? leading + 'core.a' : argument;
    });
}

export interface NinjaRule {
  name: string;
  command: string;
  description?: string;
  depfile?: string;
  deps?: string;
  msvc_deps_prefix?: string;
  restat?: boolean;
}

export interface NinjaBuild {
  outputs: string[];
  rule: string;
  inputs?: string[];
  implicit?: string[];
  orderOnly?: string[];
  variables?: { [key: string]: string };
}

export interface NinjaFile {
  rules: NinjaRule[];
  builds: NinjaBuild[];
  variables: { [key: string]: string };
  pools?: { [name: string]: number };
}

export interface NinjaOptions {
  dependencies: Dependency[];
  compileConfig: any;
  buildPath: string;
  jobs: number;
  archiveCacheHits?: Map<string, ArchiveCacheHit>;
  verifiedArchiveReceipts?: boolean;
  verifiedArchivePathMapFlags?: string[];
  windowsGccDepfile?: WindowsGccDepfile;
}

export class NinjaGenerator {
  private logger: Logger;
  private dependencies: Dependency[];
  private compileConfig: any;
  private buildPath: string;
  private ninjaFile: NinjaFile;
  private objectFiles: string[] = [];
  private prelinkInputs: string[] = [];
  private sketchStageInputs: string[] = [];
  private libraryStageInputs: string[] = [];
  private coreStageInputs: string[] = [];
  private archiveCacheHits: Map<string, ArchiveCacheHit> = new Map();
  private verifiedArchiveReceipts = false;
  private verifiedArchivePathMapFlags: string[] = [];
  private windowsGccDepfile?: WindowsGccDepfile;
  private readonly arduinoCoreBuildFlag = '-DARDUINO_CORE_BUILD';
  static readonly SKETCH_TARGET = '__aily_sketch_ready';
  static readonly LIBRARIES_TARGET = '__aily_libraries_ready';
  static readonly CORE_TARGET = '__aily_core_ready';
  static readonly PRELINK_TARGET = '__aily_prelink_ready';
  private compileConfigManager: CompileConfigManager; // 新增：编译配置管理器

  constructor(logger: Logger) {
    this.logger = logger;
    this.compileConfigManager = new CompileConfigManager(logger); // 初始化编译配置管理器
    this.ninjaFile = {
      rules: [],
      builds: [],
      variables: {},
      pools: {}
    };
  }

  async generateNinjaFile(options: NinjaOptions): Promise<string> {
    try {
      this.dependencies = options.dependencies;
      this.compileConfig = options.compileConfig;
      this.buildPath = options.buildPath;
      this.archiveCacheHits = options.archiveCacheHits || new Map();
      this.verifiedArchiveReceipts = options.verifiedArchiveReceipts === true;
      this.verifiedArchivePathMapFlags = options.verifiedArchivePathMapFlags || [];
      this.windowsGccDepfile = options.windowsGccDepfile;
      this.objectFiles = [];
      this.prelinkInputs = [];
      this.sketchStageInputs = [];
      this.libraryStageInputs = [];
      this.coreStageInputs = [];
      this.ninjaFile = {
        rules: [],
        builds: [],
        variables: {},
        pools: {}
      };

      // console.log(this.compileConfig);
      if (!this.hasCoreArchiveCacheHit()) {
        await this.invalidateArduinoCoreBuildObjectsIfNeeded();
      }

      // 设置ninja pool限制并发数
      this.ninjaFile.pools = {
        sketch_pool: 1,  // sketch 专用池，单线程优先编译
        compile_pool: options.jobs
      };

      // 设置全局变量
      this.setupGlobalVariables();

      // 生成编译规则
      this.generateRules();

      // 生成构建目标
      await this.generateBuilds();

      // 生成链接目标
      this.generateLinkTargets();

      // 写入ninja文件
      const ninjaFilePath = path.join(this.buildPath, 'build.ninja');
      await this.writeNinjaFile(ninjaFilePath);

      return ninjaFilePath;

    } catch (error) {
      console.log(`生成Ninja文件失败: ${error.message}`);
      return null;
    }
  }

  private setupGlobalVariables(): void {
    const command = (executable: string) => executable && path.isAbsolute(executable)
      ? quoteNinjaToolExecutable(executable)
      : executable;
    // 设置编译器路径变量
    this.ninjaFile.variables = {
      cpp_compiler: command(this.compileConfig.compiler.cpp),
      c_compiler: command(this.compileConfig.compiler.c),
      ar: command(this.compileConfig.compiler.ar),
      ld: command(this.compileConfig.compiler.ld),
      objcopy: this.compileConfig.compiler.objcopy,
      build_path: this.buildPath.replace(/\\/g, '/'),
      sketch_name: process.env['SKETCH_NAME'] || 'sketch',
      sketch_dir_path: (process.env['SKETCH_DIR_PATH'] || '').replace(/\\/g, '/')
    };

    // This is a real generated graph input, committed by the existing raw
    // ninja-plan hashes. The portable build-record schema remains unchanged.
    if (this.compileConfig.sketchInputsDigest !== undefined) {
      if (!/^[a-f0-9]{64}$/.test(this.compileConfig.sketchInputsDigest)) throw new Error('Invalid sketch input digest.');
      this.ninjaFile.variables.aily_sketch_inputs_digest = this.compileConfig.sketchInputsDigest;
    }

    // 添加 RP2040 平台变量（从 Arduino 配置中获取）
    if (this.compileConfig.arduino && this.compileConfig.arduino.platform) {
      const platform = this.compileConfig.arduino.platform;
      
      // 添加编译器标志
      if (platform['compiler.c.elf.flags']) {
        let flags = localizeWindowsLinkPaths(platform['compiler.c.elf.flags'], this.buildPath);
        // 使用 CompileConfigManager 正确处理单引号括起来的宏定义
        flags = this.compileConfigManager.escapeCompilerArgs(flags);
        this.ninjaFile.variables.compiler_c_elf_flags = flags;
      }
      if (platform['compiler.c.elf.extra_flags']) {
        this.ninjaFile.variables.compiler_c_elf_extra_flags = platform['compiler.c.elf.extra_flags'];
      }
      if (platform['compiler.ldflags']) {
        this.ninjaFile.variables.compiler_ldflags = platform['compiler.ldflags'];
      }
      if (platform['compiler.libraries.ldflags']) {
        let ldflags = platform['compiler.libraries.ldflags'];
        // 移除 %LD_FLAGS% 占位符
        ldflags = ldflags.replace(/%LD_FLAGS%/g, '');
        this.ninjaFile.variables.compiler_libraries_ldflags = ldflags;
      }
      
      // 添加平台路径
      if (platform['runtime.platform.path']) {
        this.ninjaFile.variables.runtime_platform_path = platform['runtime.platform.path'].replace(/\\/g, '/');
      }
      
      // 添加芯片和库配置
      if (platform['build.chip']) {
        this.ninjaFile.variables.build_chip = platform['build.chip'];
      }
      if (platform['build.libpico']) {
        this.ninjaFile.variables.build_libpico = platform['build.libpico'];
      }
      if (platform['build.libpicow']) {
        this.ninjaFile.variables.build_libpicow = platform['build.libpicow'];
      }
      if (platform['compiler.libbearssl']) {
        this.ninjaFile.variables.compiler_libbearssl = platform['compiler.libbearssl'];
      }
      if (platform['build.flags.libstdcpp']) {
        this.ninjaFile.variables.build_flags_libstdcpp = platform['build.flags.libstdcpp'];
      }
    }

    // 添加编译器路径到PATH
    if (process.env['COMPILER_PATH']) {
      this.ninjaFile.variables.compiler_path = process.env['COMPILER_PATH'].replace(/\\/g, '/');
    }

    // 为依赖路径创建变量
    this.dependencies.forEach(dep => {
      const varName = `${dep.name.replace(/[^a-zA-Z0-9]/g, '_')}_path`;
      this.ninjaFile.variables[varName] = dep.path.replace(/\\/g, '/');
    });
  }

  private generateRules(): void {
    const cppArgs = this.compileConfig.args.cpp;
    const cArgs = this.compileConfig.args.c;
    const assemblerArgs = this.ensureAssemblerTargetFlags(this.compileConfig.args.s);
    const coreCppArgs = this.withArduinoCoreBuildFlag(cppArgs);
    const coreCArgs = this.withArduinoCoreBuildFlag(cArgs);
    const coreAssemblerArgs = this.withArduinoCoreBuildFlag(assemblerArgs);
    // C++编译规则
    this.ninjaFile.rules.push({
      name: 'cpp_compile',
      command: this.withNinjaDepfile(this.formatCommand(cppArgs, {
        compiler: '$cpp_compiler',
        input: '$in',
        output: '$out'
      }), 'cpp'),
      description: 'Compiling C++ $in',
      deps: 'gcc',
      depfile: '$out.d'
    });

    // C编译规则
    this.ninjaFile.rules.push({
      name: 'c_compile',
      command: this.withNinjaDepfile(this.formatCommand(cArgs, {
        compiler: '$c_compiler',
        input: '$in',
        output: '$out'
      }), 'c'),
      description: 'Compiling C $in',
      deps: 'gcc',
      depfile: '$out.d'
    });

    // Core and variant sources need a separate rule for platform core hooks.
    this.ninjaFile.rules.push({
      name: 'core_cpp_compile',
      command: this.withNinjaDepfile(this.formatCommand(coreCppArgs, {
        compiler: '$cpp_compiler',
        input: '$in',
        output: '$out'
      }), 'cpp'),
      description: 'Compiling core C++ $in',
      deps: 'gcc',
      depfile: '$out.d'
    });

    this.ninjaFile.rules.push({
      name: 'core_c_compile',
      command: this.withNinjaDepfile(this.formatCommand(coreCArgs, {
        compiler: '$c_compiler',
        input: '$in',
        output: '$out'
      }), 'c'),
      description: 'Compiling core C $in',
      deps: 'gcc',
      depfile: '$out.d'
    });

    this.ninjaFile.rules.push({
      name: 's_compile',
      command: this.withNinjaDepfile(this.formatCommand(assemblerArgs, {
        compiler: '$c_compiler',
        input: '$in',
        output: '$out'
      }), 'c'),
      description: 'Assembling $in',
      deps: 'gcc',
      depfile: '$out.d'
    });

    // Assembly compile rule
    this.ninjaFile.rules.push({
      name: 'core_s_compile',
      command: this.withNinjaDepfile(this.formatCommand(coreAssemblerArgs, {
        compiler: '$c_compiler',
        input: '$in',
        output: '$out'
      }), 'c'),
      description: 'Assembling core $in',
      deps: 'gcc',
      depfile: '$out.d'
    });

    // Archive rule
    this.ninjaFile.rules.push({
      name: 'archive',
      command: '$ar rcs $out $in',
      description: 'Archiving $out'
    });

    // 链接规则
    this.ninjaFile.rules.push({
      name: 'link',
      command: this.formatCommand(localizeWindowsLinkPaths(this.compileConfig.args.ld, this.buildPath), {
        compiler: '$ld',
        inputs: '$in',
        output: '$out',
        ldflags: '$ldflags'
      }),
      description: 'Linking $out'
    });

    // objcopy规则
    if (this.compileConfig.args.hex) {
      this.ninjaFile.rules.push({
        name: 'objcopy_hex',
        command: this.formatCommand(this.compileConfig.args.hex, {
          compiler: '$objcopy',
          input: '$in',
          output: '$out'
        }),
        description: 'Generating HEX $out'
      });
    }

    if (this.compileConfig.args.eep) {
      this.ninjaFile.rules.push({
        name: 'objcopy_eep',
        command: this.formatCommand(this.compileConfig.args.eep, {
          compiler: '$objcopy',
          input: '$in',
          output: '$out'
        }),
        description: 'Generating EEP $out'
      });
    }

    if (this.compileConfig.compiler.bin) {
      this.ninjaFile.rules.push({
        name: 'generate_bin',
        command: this.formatCommand(this.compileConfig.args.bin, {
          compiler: this.compileConfig.compiler.bin,
          input: '$in',
          output: '$out'
        }),
        description: 'Generating BIN $out'
      });
    }
  }

  private async generateBuilds(): Promise<void> {
    const archiveGroups = new Map<string, { objects: string[]; needsRebuild: boolean }>();
    const processedFiles = new Set<string>(); // 避免重复处理同一个文件
    let sketchObjectFile: string | null = null;

    // 1. 优先生成sketch编译目标 - 确保用户代码最先编译
    const sketchBuild = await this.createCompileBuild(
      process.env['SKETCH_PATH']!,
      'sketch',
      'sketch'
    );
    if (sketchBuild) {
      // 为sketch构建添加最高优先级，确保最先执行
      sketchBuild.variables = {
        ...sketchBuild.variables,
        pool: 'sketch_pool'  // 使用专用的sketch池确保优先编译
      };
      // 将sketch构建插入到builds数组的最前面
      this.ninjaFile.builds.unshift(sketchBuild);
      sketchObjectFile = sketchBuild.outputs[0];
      this.objectFiles.push(sketchObjectFile);
      this.prelinkInputs.push(sketchObjectFile);
      this.sketchStageInputs.push(sketchObjectFile);
    } else {
      // 即使跳过编译，也要将对象文件添加到列表中（用于链接）
      const sketchFileName = path.basename(process.env['SKETCH_PATH']!);
      const objectFile = path.join('sketch', `${sketchFileName}.o`);
      sketchObjectFile = objectFile;
      this.objectFiles.push(objectFile);
      this.prelinkInputs.push(objectFile);
      this.sketchStageInputs.push(objectFile);
    }

    // 2. 创建 phony 目标，让其他所有编译任务依赖于 sketch 编译完成
    if (sketchObjectFile) {
      this.ninjaFile.builds.push({
        outputs: ['sketch_first'],
        rule: 'phony',
        inputs: [sketchObjectFile]
      });
    }

    // 2. 生成依赖库和core的编译目标
    for (const dependency of this.dependencies) {
      // 调试：打印每个依赖的 include 数量，帮助定位 variant 是否被扫描到
      this.logger.debug(`generateBuilds: dependency='${dependency.name}' type='${dependency.type}' includes=${(dependency.includes || []).length}`);
      if (dependency.type === 'variant') {
        this.logger.debug(`generateBuilds: variant files = ${(dependency.includes || []).map(f => f.replace(/\\/g, '/')).join(', ')}`);
      }

      const archiveHit = this.getArchiveCacheHit(dependency);
      if (archiveHit) {
        // Restored and newly built libraries occupy the same link positions.
        archiveGroups.set(dependency.name, { objects: [], needsRebuild: false });
        this.logger.debug(`generateBuilds: archive cache hit '${dependency.name}', using ${archiveHit.archiveName}`);
        continue;
      }

      const groupObjects: string[] = [];
      let groupNeedsRebuild = false;

      for (const file of dependency.includes) {
        // 避免重复处理同一个文件
        if (processedFiles.has(file)) {
          continue;
        }
        processedFiles.add(file);

        const build = await this.createCompileBuild(file, dependency.type, dependency.name);
        if (build) {
          groupNeedsRebuild = true;
          // 让所有非 sketch 的编译任务依赖于 sketch_first
          if (sketchObjectFile) {
            build.orderOnly = ['sketch_first'];
          }
          this.ninjaFile.builds.push(build);
          groupObjects.push(build.outputs[0]);
        } else {
          // 即使跳过编译，也要将对象文件添加到归档组中
          const objectFile = this.calculateObjectFilePath(file, dependency.type, dependency.name);
          groupObjects.push(objectFile);
        }
      }

      if (dependency.type !== 'sketch' && groupObjects.length > 0) {
        // 变体文件应该作为独立的对象文件直接链接，而不是归并到归档文件中
        if (dependency.type === 'variant') {
          // console.log(`[DEBUG] Processing variant dependency: ${dependency.name}, objects:`, groupObjects);
          // 将变体对象文件直接添加到最终链接的对象文件列表中
          this.objectFiles.push(...groupObjects);
          this.prelinkInputs.push(...groupObjects);
          this.coreStageInputs.push(...groupObjects);
        } else {
          // console.log(`[DEBUG] Processing ${dependency.type} dependency: ${dependency.name}, objects count: ${groupObjects.length}`);
          // 其他类型（core、library）创建归档文件
          archiveGroups.set(dependency.name, { objects: groupObjects, needsRebuild: groupNeedsRebuild });
        }
      } else if (dependency.type === 'sketch' && groupObjects.length > 0) {
        // Sources emitted by platform prebuild hooks are sketch translation
        // units. Link their objects directly, just like the primary sketch.
        this.objectFiles.push(...groupObjects);
        this.prelinkInputs.push(...groupObjects);
        this.sketchStageInputs.push(...groupObjects);
      }
    }

    // 3. 生成归档目标
    for (const [dependencyName, archiveGroup] of archiveGroups) {
      const dependency = this.dependencies.find(d => d.name === dependencyName);
      if (!dependency) continue;
      const objects = archiveGroup.objects;

      let archivePath: string;
      if (dependency.type === 'core' || dependencyName === 'core') {
        archivePath = 'core.a';
      } else {
        archivePath = `${dependencyName}.a`;
        this.objectFiles.push(archivePath);
      }
      this.prelinkInputs.push(archivePath);
      if (dependency.type === 'core' || dependencyName === 'core') {
        this.coreStageInputs.push(archivePath);
      } else {
        this.libraryStageInputs.push(archivePath);
      }

      // 检查归档文件是否需要重新生成
      const needsRebuild = archiveGroup.needsRebuild;

      if (needsRebuild) {
        const archiveBuild: NinjaBuild = {
          outputs: [archivePath],
          rule: 'archive',
          inputs: objects
        };

        this.ninjaFile.builds.push(archiveBuild);
      }
    }

    this.addPhaseTargets();
  }

  private addPhaseTargets(): void {
    this.ninjaFile.builds.push({
      outputs: [NinjaGenerator.SKETCH_TARGET],
      rule: 'phony',
      inputs: Array.from(new Set(this.sketchStageInputs))
    });
    this.ninjaFile.builds.push({
      outputs: [NinjaGenerator.LIBRARIES_TARGET],
      rule: 'phony',
      inputs: Array.from(new Set(this.libraryStageInputs)),
      orderOnly: [NinjaGenerator.SKETCH_TARGET]
    });
    this.ninjaFile.builds.push({
      outputs: [NinjaGenerator.CORE_TARGET],
      rule: 'phony',
      inputs: Array.from(new Set(this.coreStageInputs)),
      orderOnly: [NinjaGenerator.LIBRARIES_TARGET]
    });
    this.ninjaFile.builds.push({
      outputs: [NinjaGenerator.PRELINK_TARGET],
      rule: 'phony',
      inputs: Array.from(new Set(this.prelinkInputs)),
      orderOnly: [NinjaGenerator.CORE_TARGET]
    });
  }

  private calculateObjectFilePath(
    sourceFile: string,
    type: 'sketch' | 'library' | 'core' | 'variant',
    dependencyName: string
  ): string {
    const fileName = path.basename(sourceFile);

    if (type === 'library') {
      // 使用完整的相对路径作为前缀，避免同名文件冲突
      const dep = this.dependencies.find(d => d.name === dependencyName);
      if (dep) {
        // 计算源文件相对于库根目录的路径
        const relativePath = path.relative(dep.path, sourceFile);
        // 将路径分隔符替换为下划线，生成唯一的文件名
        const prefixedFileName = relativePath.replace(/[\\/]/g, '_');
        return path.join(type, dependencyName, `${prefixedFileName}.o`);
      } else {
        return path.join(type, dependencyName, `${fileName}.o`);
      }
    } else if (type === 'variant') {
      // 变体文件编译到 core 目录下，与 Arduino CLI 行为一致
      return path.join('core', `${fileName}.o`);
    } else if (type === 'sketch') {
      const dependency = this.dependencies.find(dep => {
        return dep.type === 'sketch'
          && dep.name === dependencyName
          && this.isPathWithin(dep.path, sourceFile);
      });
      if (dependency) {
        const relativePath = path.relative(dependency.path, sourceFile);
        return path.join('sketch', dependencyName, `${relativePath}.o`);
      }
      return path.join('sketch', `${fileName}.o`);
    } else {
      return path.join(type, `${fileName}.o`);
    }
  }

  getArchiveObjectFiles(dependency: Dependency): string[] {
    if (dependency.type !== 'library' && dependency.type !== 'core') return [];
    const type = dependency.type;
    return archiveObjectSources(dependency).map(source =>
      this.calculateObjectFilePath(source, type, dependency.name).replace(/\\/g, '/')
    );
  }

  private async createCompileBuild(
    sourceFile: string,
    type: 'sketch' | 'library' | 'core' | 'variant',
    dependencyName: string
  ): Promise<NinjaBuild | null> {
    const ext = path.extname(sourceFile);
    const fileName = path.basename(sourceFile);

    const objectFile = this.calculateObjectFilePath(sourceFile, type, dependencyName);
    let rule: string;

    // 确定编译规则
    const isCoreBuildSource = type === 'core' || type === 'variant';
    switch (ext) {
      case '.ino':
      case '.cc':
      case '.cpp':
      case '.cxx':
        rule = isCoreBuildSource ? 'core_cpp_compile' : 'cpp_compile';
        break;
      case '.c':
        rule = isCoreBuildSource ? 'core_c_compile' : 'c_compile';
        break;
      case '.s':
      case '.S':
        rule = isCoreBuildSource ? 'core_s_compile' : 's_compile';
        break;
      default:
        throw new Error(`Unsupported file extension: ${ext}`);
    }

    // 将源文件路径转换为相对于build目录的路径或使用变量
    const dep = this.dependencies.find(d => this.isPathWithin(d.path, sourceFile));
    let sourcePathForNinja: string;
    if (dep) {
      const varName = `${dep.name.replace(/[^a-zA-Z0-9]/g, '_')}_path`;
      const relativePath = path.relative(dep.path, sourceFile).replace(/\\/g, '/');
      sourcePathForNinja = `$${varName}/${relativePath}`;
    } else {
      sourcePathForNinja = path.relative(this.buildPath, sourceFile).replace(/\\/g, '/');
    }

    return {
      outputs: [objectFile],
      rule,
      inputs: [sourcePathForNinja],
      variables: {
        pool: 'compile_pool'
      }
    };
  }

  private isPathWithin(parentPath: string, candidatePath: string): boolean {
    if (!parentPath || !candidatePath) {
      return false;
    }

    const relativePath = path.relative(path.resolve(parentPath), path.resolve(candidatePath));
    return relativePath === ''
      || (relativePath !== '..'
        && !relativePath.startsWith(`..${path.sep}`)
        && !path.isAbsolute(relativePath));
  }

  private generateLinkTargets(): void {
    const sketchName = process.env['SKETCH_NAME'] || 'sketch';
    const elfFile = `${sketchName}.elf`;
    const hexFile = `${sketchName}.hex`;
    const eepFile = `${sketchName}.eep`;
    const binFile = `${sketchName}.bin`;

    // 准备预编译库标志
    const precompiledLibFlags: string[] = [];
    this.dependencies.forEach(dep => {
      if (dep.type === 'library' && dep.others.length > 0) {
        dep.others.forEach(libPath => {
          const libDir = path.dirname(libPath);
          const libName = path.basename(libPath, '.a').replace(/^lib/, '');
          precompiledLibFlags.push(`-L"${libDir}" -l${libName}`);
        });
      }
    });

    // 链接目标
    // 将对象文件添加到 inputs，core.a作为隐式依赖
    const linkInputs = [...this.objectFiles];
    
    const linkBuild: NinjaBuild = {
      outputs: [elfFile],
      rule: 'link',
      inputs: linkInputs,
      implicit: ['core.a'], // core.a作为隐式依赖，确保在链接前被构建
      variables: precompiledLibFlags.length > 0 ? {
        ldflags: precompiledLibFlags.join(' ')
      } : undefined
    };

    this.ninjaFile.builds.push(linkBuild);

    // 生成hex和eep文件（AVR）
    if (this.compileConfig.args.eep) {
      this.ninjaFile.builds.push({
        outputs: [eepFile],
        rule: 'objcopy_eep',
        inputs: [elfFile]
      });
    }
    if (this.compileConfig.args.hex) {
      this.ninjaFile.builds.push({
        outputs: [hexFile],
        rule: 'objcopy_hex',
        inputs: [elfFile]
      });
    }

    // 生成bin文件（ESP32）
    if (this.compileConfig.compiler.bin) {
      this.ninjaFile.builds.push({
        outputs: [binFile],
        rule: 'generate_bin',
        inputs: [elfFile]
      });
    }
  }

  private withNinjaDepfile(command: string, language: 'c' | 'cpp'): string {
    let result = command;
    if (this.verifiedArchiveReceipts) {
      // GCC passes -MMD after -MD when both are present, regardless of argv order.
      result = withoutUserHeaderDepfileOption(result) + ' -MD';
      for (const flag of this.verifiedArchivePathMapFlags) result += ' "' + flag + '"';
    } else if (!/(?:^|\s)-M(?:MD|D)(?=\s|$)/.test(result)) {
      result += ' -MMD';
    }
    if (!/(?:^|\s)-MF(?:\s|$)/.test(result)) {
      // Arduino recipes commonly enable -MMD but let GCC choose `foo.cpp.d`,
      // while the historical Ninja rule expected `foo.cpp.o.d`. Make the
      // compiler and Ninja agree explicitly so header dependencies and true
      // incremental builds are both reliable.
      result += ' -MF "$out.d"';
    }
    if (this.windowsGccDepfile?.[language]) {
      return wrapWindowsGccDepfileCommand(result, this.windowsGccDepfile.encoding);
    }
    return result;
  }

  private ensureAssemblerTargetFlags(argsTemplate: string): string {
    if (!argsTemplate) {
      return argsTemplate;
    }

    const platform = this.compileConfig?.arduino?.platform || {};
    const candidateSources = [
      platform['compiler.S.flags'],
      platform['compiler.c.flags'],
      platform['compiler.cpp.flags'],
      platform['compiler.ldflags'],
      platform['build.extra_flags']
    ].filter(Boolean).join(' ');

    const targetFlags = this.extractAssemblerTargetFlags(candidateSources);
    let result = argsTemplate;

    for (const flag of targetFlags) {
      if (!this.hasCompilerFlag(result, flag)) {
        result = `${flag} ${result}`;
      }
    }

    return result;
  }

  private extractAssemblerTargetFlags(source: string): string[] {
    const flags: string[] = [];
    const patterns = [
      /(?:^|\s)(-mcpu=[^\s"']+)/,
      /(?:^|\s)(-march=[^\s"']+)/,
      /(?:^|\s)(-mthumb)(?=\s|$)/,
      /(?:^|\s)(-mfloat-abi=[^\s"']+)/,
      /(?:^|\s)(-mfpu=[^\s"']+)/
    ];

    for (const pattern of patterns) {
      const match = source.match(pattern);
      if (match && !flags.includes(match[1])) {
        flags.push(match[1]);
      }
    }

    return flags;
  }

  private hasCompilerFlag(args: string, flag: string): boolean {
    const escapedFlag = flag.replace(/[.*+?^${}()|[\]\\]/g, '\\$&');
    return new RegExp(`(?:^|\\s)${escapedFlag}(?=\\s|$)`).test(args);
  }

  private withArduinoCoreBuildFlag(argsTemplate: string): string {
    if (!this.platformUsesArduinoCoreBuildHook() || !argsTemplate || argsTemplate.includes(this.arduinoCoreBuildFlag)) {
      return argsTemplate;
    }

    return this.insertCompileFlagBeforeSource(argsTemplate, this.arduinoCoreBuildFlag);
  }

  private platformUsesArduinoCoreBuildHook(): boolean {
    const platform = this.compileConfig?.arduino?.platform || {};
    return Object.entries(platform).some(([key, value]) => {
      return key.startsWith('recipe.hooks.core.prebuild.')
        && key.includes('pattern')
        && typeof value === 'string'
        && value.includes('ARDUINO_CORE_BUILD');
    });
  }

  private insertCompileFlagBeforeSource(argsTemplate: string, flag: string): string {
    const quotedSourcePlaceholder = '"%SOURCE_FILE_PATH%"';
    if (argsTemplate.includes(quotedSourcePlaceholder)) {
      return argsTemplate.replace(quotedSourcePlaceholder, `${flag} ${quotedSourcePlaceholder}`);
    }

    const sourcePlaceholder = '%SOURCE_FILE_PATH%';
    if (argsTemplate.includes(sourcePlaceholder)) {
      return argsTemplate.replace(sourcePlaceholder, `${flag} ${sourcePlaceholder}`);
    }

    return `${argsTemplate} ${flag}`;
  }

  private async invalidateArduinoCoreBuildObjectsIfNeeded(): Promise<void> {
    if (!this.platformUsesArduinoCoreBuildHook() || !this.buildPath) {
      return;
    }

    const markerPath = path.join(this.buildPath, '.arduino-core-build-flag-v1');
    const markerValue = 'ARDUINO_CORE_BUILD=v1';

    try {
      if (await fs.pathExists(markerPath)) {
        const existing = await fs.readFile(markerPath, 'utf8');
        if (existing === markerValue) {
          return;
        }
      }

      await fs.remove(path.join(this.buildPath, 'core'));
      await fs.remove(path.join(this.buildPath, 'core.a'));
      await fs.outputFile(markerPath, markerValue);
    } catch (error) {
      this.logger.debug(`Failed to invalidate core build objects: ${error instanceof Error ? error.message : error}`);
    }
  }

  private formatCommand(argsTemplate: string, replacements: { [key: string]: string }): string {
    // console.log(argsTemplate);
    // console.log(replacements);

    let command = argsTemplate;

    // 替换{}样式的变量（用于RP2040等平台）
    // 替换 {build.path}
    command = command.replace(/\{build\.path\}/g, '$build_path');
    // 替换 {object_files}
    command = command.replace(/\{object_files\}/g, '$in');
    // 替换 {build.project_name}
    command = command.replace(/\{build\.project_name\}/g, '$sketch_name');
    // 替换 {archive_file}
    command = command.replace(/\{build\.path\}\/\{archive_file\}/g, '$build_path/core.a');
    command = command.replace(/\{archive_file\}/g, 'core.a');
    // 替换其他常见的{}变量
    command = command.replace(/\{compiler\.c\.elf\.flags\}/g, '$compiler_c_elf_flags');
    command = command.replace(/\{compiler\.c\.elf\.extra_flags\}/g, '$compiler_c_elf_extra_flags');
    command = command.replace(/\{compiler\.ldflags\}/g, '$compiler_ldflags');
    command = command.replace(/\{compiler\.libraries\.ldflags\}/g, '$compiler_libraries_ldflags');
    command = command.replace(/\{runtime\.platform\.path\}/g, '$runtime_platform_path');
    command = command.replace(/\{build\.chip\}/g, '$build_chip');
    command = command.replace(/\{build\.libpico\}/g, '$build_libpico');
    command = command.replace(/\{build\.libpicow\}/g, '$build_libpicow');
    command = command.replace(/\{compiler\.libbearssl\}/g, '$compiler_libbearssl');
    command = command.replace(/\{build\.flags\.libstdcpp\}/g, '$build_flags_libstdcpp');

    // 替换include路径
    if (command.includes('%INCLUDE_PATHS%')) {
      const sketchDirPath = process.env['SKETCH_DIR_PATH'];
      const includeEntries: Array<{ path: string; argument: string }> = [];

      // Some platforms inject build.source.path themselves (for example
      // ESP32), while others rely entirely on {includes} (for example SAMD).
      if (sketchDirPath && !commandHasIncludePath(command, sketchDirPath)) {
        includeEntries.push({
          path: sketchDirPath,
          argument: '"-I$sketch_dir_path"'
        });
      }

      for (const dep of this.dependencies) {
        if (!dep.path || commandHasIncludePath(command, dep.path)) {
          continue;
        }

        const varName = `${dep.name.replace(/[^a-zA-Z0-9]/g, '_')}_path`;
        includeEntries.push({
          path: dep.path,
          argument: `"-I$${varName}"`
        });
      }

      const includeArgs = dedupeCompileIncludePaths(includeEntries)
        .map(entry => entry.argument)
        .join(' ');
      command = command.replace(/%INCLUDE_PATHS%/g, includeArgs);
    }

    // 替换输入输出文件
    command = command.replace(/"%SOURCE_FILE_PATH%"/g, replacements.input || '"$in"');
    command = command.replace(/"%OBJECT_FILE_PATH%"/g, replacements.output || '"$out"');

    // 处理链接时的对象文件路径
    if (command.includes('%OBJECT_FILE_PATHS%')) {
      const objectPattern = replacements.inputs || '$in';
      command = command.replace(/%OBJECT_FILE_PATHS%/g, `-Wl,--whole-archive ${objectPattern} -Wl,--no-whole-archive`);
    }

    // 处理预编译库
    if (command.includes('%LD_FLAGS%')) {
      command = command.replace(/%LD_FLAGS%/g, replacements.ldflags || '');
    }

    // 替换固定路径模式（用于objcopy）
    const sketchName = process.env['SKETCH_NAME'] || 'sketch';
    command = command.replace(new RegExp(`"[^"]*/${sketchName}\\.elf"`, 'g'), `${sketchName}.elf`);
    command = command.replace(new RegExp(`"[^"]*/${sketchName}\\.hex"`, 'g'), `${sketchName}.hex`);
    command = command.replace(new RegExp(`"[^"]*/${sketchName}\\.eep"`, 'g'), `${sketchName}.eep`);
    command = command.replace(new RegExp(`"[^"]*/${sketchName}\\.bin"`, 'g'), `${sketchName}.bin`);

    // 保留可执行文件路径中的空格，只整理 recipe 参数。
    command = command.replace(/\s+/g, ' ').trim();
    return replacements.compiler ? `${replacements.compiler} ${command}`.trimEnd() : command;
  }

  private async writeNinjaFile(filePath: string): Promise<void> {
    const content: string[] = [];

    // 写入变量
    content.push('# Global variables');
    for (const [key, value] of Object.entries(this.ninjaFile.variables)) {
      content.push(`${key} = ${value}`);
    }
    content.push('');

    // 写入池
    if (this.ninjaFile.pools) {
      content.push('# Pools');
      for (const [name, depth] of Object.entries(this.ninjaFile.pools)) {
        content.push(`pool ${name}`);
        content.push(`  depth = ${depth}`);
      }
      content.push('');
    }

    // 写入规则
    content.push('# Rules');
    for (const rule of this.ninjaFile.rules) {
      content.push(`rule ${rule.name}`);
      content.push(`  command = ${rule.command}`);
      if (rule.description) {
        content.push(`  description = ${rule.description}`);
      }
      if (rule.depfile) {
        content.push(`  depfile = ${rule.depfile}`);
      }
      if (rule.deps) {
        content.push(`  deps = ${rule.deps}`);
      }
      if (rule.restat) {
        content.push(`  restat = true`);
      }
      content.push('');
    }

    // 写入构建目标
    content.push('# Build targets');
    for (const build of this.ninjaFile.builds) {
      const inputs = build.inputs || [];
      const implicit = (build.implicit || []).map(i => `| ${i}`);
      const orderOnly = (build.orderOnly || []).map(o => `|| ${o}`);

      // 将所有路径转换为Unix风格（ninja要求）
      const outputs = build.outputs.map(o => o.replace(/\\/g, '/'));
      const unixInputs = inputs.map(i => i.replace(/\\/g, '/'));
      const unixImplicit = implicit.map(i => i.replace(/\\/g, '/'));
      const unixOrderOnly = orderOnly.map(o => o.replace(/\\/g, '/'));

      const allInputs = [...unixInputs, ...unixImplicit, ...unixOrderOnly];

      // 使用 $和 变量来避免长路径问题
      const inputsStr = allInputs.join(' ');

      if (inputsStr.length > 200) {
        // 使用续行符
        content.push(`build ${outputs.join(' ')}: ${build.rule} $`);
        content.push(`    ${inputsStr}`);
      } else {
        content.push(`build ${outputs.join(' ')}: ${build.rule} ${inputsStr}`);
      }

      if (build.variables) {
        for (const [key, value] of Object.entries(build.variables)) {
          content.push(`  ${key} = ${value}`);
        }
      }
      content.push('');
    }

    // 写入默认目标
    const sketchName = process.env['SKETCH_NAME'] || 'sketch';
    let defaultTargets: string[] = [];
    if (this.compileConfig.args.hex) {
      defaultTargets.push(`${sketchName}.hex`);
    }
    if (this.compileConfig.args.eep) {
      defaultTargets.push(`${sketchName}.eep`);
    }
    if (this.compileConfig.compiler.bin) {
      defaultTargets.push(`${sketchName}.bin`);
    } else {
      defaultTargets.push(`${sketchName}.elf`);
    }
    content.push(`default ${defaultTargets.join(' ')}`);
    content.push(''); // 确保文件末尾有换行符

    await fs.writeFile(filePath, content.join('\n'));
    this.logger.verbose(`Generated ninja file: ${filePath}`);
  }

  getObjectFiles(): string[] {
    return this.objectFiles;
  }

  private getArchiveCacheHit(dependency: Dependency): ArchiveCacheHit | undefined {
    if (dependency.type !== 'core' && dependency.type !== 'library') {
      return undefined;
    }
    return this.archiveCacheHits.get(getArchiveDependencyKey(dependency.type, dependency.name));
  }

  private hasCoreArchiveCacheHit(): boolean {
    for (const hit of this.archiveCacheHits.values()) {
      if (hit.dependencyType === 'core') {
        return true;
      }
    }
    return false;
  }
}
