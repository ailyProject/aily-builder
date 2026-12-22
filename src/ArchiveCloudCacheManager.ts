/**
 * ArchiveCloudCacheManager restores and stores whole `.a` archives across
 * projects. It is intentionally separate from CacheManager, which caches
 * individual `.o` files with a different key and lifecycle.
 */
import fs from 'fs-extra';
import path from 'path';
import os from 'os';
import http from 'http';
import https from 'https';
import { spawnSync } from 'child_process';
import { createHash } from 'crypto';
import { glob } from 'glob';
import type { Dirent } from 'fs';
import { Logger } from './utils/Logger';
import { Dependency } from './DependencyAnalyzer';
import { collectPackageIdentitiesFromPaths, extractPackageIdentityFromPath } from './utils/PackageIdentity';
import { getAilyBuilderCacheDirectory } from './utils/CacheDirectory';
import { LIBRARY_FINGERPRINT_FILE_GLOBS } from './utils/LibraryFilePatterns';
import { captureVerifiedArchiveInputs, usesVerifiedLocalArchiveCache, VerifiedArchiveInputs, VerifiedInputMemo } from './VerifiedArchiveInputs';
import { DEPENDENCY_ANALYZER_VERSION, headerInputsCurrent, LIBRARY_HEADER_INPUTS_SCHEME } from './LibraryIndexCache';
import { fileStatIdentity } from './FileObservation';

const CACHE_SCHEMA = 'aily.archive-cache.v2';
const INPUT_SCHEMA = 'aily.archive-build-inputs.v2';
const FETCH_REQUEST_SCHEMA = 'aily.archive-fetch-request.v2';
const KEY_VERSION = 'archive-cloud-cache-v2';
const CACHE_LAYOUT_VERSION = 'v2';
const VERIFIED_LOCAL_LAYOUT = 'verified-local-v1';
export const ARCHIVE_CACHE_LAYOUTS = ['v1', CACHE_LAYOUT_VERSION, VERIFIED_LOCAL_LAYOUT] as const;
const DEFAULT_REMOTE_BASE_URL = 'https://cache.aily.pro/v2';
const DEFAULT_REMOTE_TIMEOUT_MS = 1500;
const LIBRARY_ARCHIVE_CACHE_MIN_COMPILE_FILES = 20;
const LIBRARY_ARCHIVE_CACHE_MIN_COMPILE_BYTES = 300 * 1024;

export type ArchiveDependencyType = 'core' | 'library';
export type ArchiveCacheSource = 'local' | 'remote';

export interface ArchiveCacheHit {
  dependencyName: string;
  dependencyType: ArchiveDependencyType;
  archiveName: string;
  buildArchivePath: string;
  cacheKey: string;
  source: ArchiveCacheSource;
  fetch?: ArchiveCacheFetchRequest;
}

export interface ArchiveCacheFetchRequest {
  schema: string;
  key: string;
  archiveName: string;
  dependencyName: string;
  dependencyType: ArchiveDependencyType;
  artifactUrl: string;
  artifactSha256: string;
  artifactSize: number;
  timeoutMs: number;
  cacheDir: string;
  cacheSchema: string;
  keyVersion: string;
  inputsJson: string;
  builderVersion: string;
}

export interface ArchiveCacheFetchResult {
  key: string;
  hit: ArchiveCacheHit;
  success: boolean;
  error?: string;
}

interface ArchiveTarget {
  dependency: Dependency;
  dependencyName: string;
  dependencyType: ArchiveDependencyType;
  archiveName: string;
}

interface ArchiveBuildInputs {
  schema: string;
  target: {
    kind: ArchiveDependencyType;
    name: string;
    archiveName: string;
  };
  builder: {
    keyVersion: string;
    dependencyAnalysis?: string;
  };
  board: Record<string, any>;
  toolchain: Record<string, any>;
  sdk: Record<string, any>;
  compile: Record<string, any>;
  sources: Record<string, any>;
}

interface ArchiveManifest {
  schema: string;
  keyAlgorithm: 'sha256';
  key: string;
  createdAt: string;
  origin: 'local-build' | 'cloud-download';
  target: {
    kind: ArchiveDependencyType;
    name: string;
    archiveName: string;
  };
  artifact: {
    file: string;
    sha256: string;
    size: number;
  };
  inputs: {
    file: 'inputs.json';
    sha256: string;
  };
  builder: {
    ailyBuilderVersion: string;
    keyVersion: string;
  };
}

export function getArchiveDependencyKey(type: string | undefined, name: string): string {
  return `${type || ''}:${name}`;
}

export class ArchiveCloudCacheManager {
  private logger: Logger;
  private cacheDir: string;
  private remoteDisabledForRun = false;
  private compilerVersionCache = new Map<string, string>();
  private commandBinarySignatureCache = new Map<string, Record<string, any>>();
  private fileHashCache = new Map<string, string>();
  private packageVersion?: string;
  private verifiedInputs?: VerifiedArchiveInputs;
  private verifiedArchiveMisses = false;
  private verifiedInputMemo: VerifiedInputMemo = new Map();
  private verifiedToolState?: string;

  constructor(logger: Logger) {
    this.logger = logger;
    this.cacheDir = this.getConfiguredCacheDir();
    fs.ensureDirSync(this.cacheDir);
  }

  isEnabled(): boolean {
    return this.readBooleanEnv('AILY_BUILDER_ARCHIVE_CLOUD_CACHE', true);
  }

  shouldGenerate(): boolean {
    return usesVerifiedLocalArchiveCache() || this.readBooleanEnv('AILY_BUILDER_GENERATE_ARCHIVE_CLOUD_CACHE', false);
  }

  needsVerifiedArchiveReceipts(): boolean {
    return !!this.verifiedInputs && this.verifiedArchiveMisses;
  }

  async verifyBuildInputs(dependencies: Dependency[], compileConfig: any): Promise<boolean> {
    const verified = this.verifiedInputs;
    if (!verified || !this.verifiedToolState ||
      await this.readVerifiedToolState(compileConfig) !== this.verifiedToolState) return false;
    const current = await this.captureVerifiedInputs(dependencies, compileConfig);
    return current?.fingerprint === verified.fingerprint &&
      await this.readVerifiedToolState(compileConfig) === this.verifiedToolState;
  }

  startRemoteFetches(archiveHits: Map<string, ArchiveCacheHit>): Map<string, Promise<ArchiveCacheFetchResult>> {
    const fetches = new Map<string, Promise<ArchiveCacheFetchResult>>();

    for (const [key, hit] of archiveHits) {
      if (hit.source !== 'remote' || !hit.fetch) {
        continue;
      }

      fetches.set(key, this.fetchRemoteArchive(hit));
    }

    if (fetches.size > 0) {
      this.logger.info(`[ARCHIVE_CLOUD_CACHE] scheduled remote downloads=${fetches.size}`);
    }

    return fetches;
  }

  async prepareVerifiedBuild(dependencies: Dependency[], compileConfig: any): Promise<VerifiedArchiveInputs | undefined> {
    this.verifiedInputMemo = new Map();
    this.verifiedToolState = undefined;
    // Verifying all native headers would cost more than building a small
    // project. Only pay for the envelope when a library archive is eligible.
    if (!this.isEnabled() || !(await this.collectTargets(dependencies)).some(target => target.dependencyType === 'library')) {
      return undefined;
    }
    this.verifiedToolState = await this.readVerifiedToolState(compileConfig);
    if (!this.verifiedToolState) return undefined;
    this.compilerVersionCache.clear();
    this.commandBinarySignatureCache.clear();
    this.fileHashCache.clear();
    return this.captureVerifiedInputs(dependencies, compileConfig);
  }

  private async readVerifiedToolState(compileConfig: any): Promise<string | undefined> {
    const { c, cpp, ar } = compileConfig?.compiler || {};
    const commands = [...new Set([c, cpp, ar].filter((value): value is string => typeof value === 'string' && !!value))];
    if (!commands.length) return undefined;
    try {
      return JSON.stringify(await Promise.all(commands.map(async command => {
        const resolved = await this.resolveCommandPath(command);
        if (!resolved) throw new Error(`Executable not found: ${command}`);
        const realFile = await fs.realpath(resolved);
        const stat = await fs.stat(realFile, { bigint: true });
        return [realFile, stat.dev, stat.ino, stat.size, stat.mtimeNs, stat.ctimeNs].map(String);
      })));
    } catch (error) {
      this.logger.debug(`[ARCHIVE_CLOUD_CACHE] verified-local tool identity unavailable: ${error}`);
      return undefined;
    }
  }

  async restoreArchives(
    dependencies: Dependency[],
    compileConfig: any,
    verifiedInputs?: VerifiedArchiveInputs
  ): Promise<Map<string, ArchiveCacheHit>> {
    const hits = new Map<string, ArchiveCacheHit>();
    this.verifiedInputs = undefined;
    this.verifiedArchiveMisses = false;
    if (!this.isEnabled()) {
      this.logger.debug('[ARCHIVE_CLOUD_CACHE] disabled');
      return hits;
    }
    if (usesVerifiedLocalArchiveCache()) {
      this.verifiedInputs = verifiedInputs;
      if (!verifiedInputs) return hits;
    }

    let localHits = 0;
    let remoteHits = 0;
    let misses = 0;

    const targets = await this.collectTargets(dependencies);
    for (const target of targets) {
      try {
        const inputs = await this.computeInputs(target, dependencies, compileConfig);
        const key = this.computeKey(inputs);
        const buildArchivePath = path.join(process.env['BUILD_PATH'] || '', target.archiveName);
        const hit = await this.restoreOne(target, inputs, key, buildArchivePath);

        if (hit) {
          hits.set(getArchiveDependencyKey(target.dependencyType, target.dependencyName), hit);
          if (hit.source === 'local') {
            localHits++;
          } else {
            remoteHits++;
          }
        } else {
          misses++;
        }
      } catch (error) {
        misses++;
        this.logger.debug(`[ARCHIVE_CLOUD_CACHE] restore skipped for ${target.archiveName}: ${error instanceof Error ? error.message : error}`);
      }
    }

    if (localHits || remoteHits) {
      this.logger.info(`[ARCHIVE_CLOUD_CACHE] local hits=${localHits} remote hits=${remoteHits} misses=${misses}`);
    } else {
      this.logger.debug(`[ARCHIVE_CLOUD_CACHE] local hits=0 remote hits=0 misses=${misses}`);
    }

    this.verifiedArchiveMisses = misses > 0;
    return hits;
  }

  async storeArchives(
    dependencies: Dependency[],
    compileConfig: any,
    archiveHits: Map<string, ArchiveCacheHit>,
    nativeDependencies?: ReadonlyMap<string, readonly string[]>,
    verifiedInputsUnchanged?: boolean
  ): Promise<void> {
    if (!this.isEnabled()) {
      return;
    }
    if (usesVerifiedLocalArchiveCache() && !this.verifiedInputs) return;

    if (!this.shouldGenerate()) {
      this.logger.info('[ARCHIVE_CLOUD_CACHE] generate=off stored archives=0');
      return;
    }

    let stored = 0;
    let skipped = 0;
    let totalSize = 0;
    const buildPath = process.env['BUILD_PATH'] || '';

    const allTargets = await this.collectTargets(dependencies);
    const targets = allTargets.filter(target =>
      !archiveHits.has(getArchiveDependencyKey(target.dependencyType, target.dependencyName))
    );
    skipped += allTargets.length - targets.length;
    const verified = this.verifiedInputs;
    if (usesVerifiedLocalArchiveCache() && targets.length > 0) {
      if (!verified || !nativeDependencies?.size) {
        this.logger.debug('[ARCHIVE_CLOUD_CACHE] verified-local store skipped: compiler dependency receipts unavailable');
        return;
      }
      if (!(verifiedInputsUnchanged ?? await this.verifyBuildInputs(dependencies, compileConfig))) {
        this.logger.debug('[ARCHIVE_CLOUD_CACHE] verified-local store skipped: build inputs changed');
        return;
      }
    }

    for (const target of targets) {
      const hitKey = getArchiveDependencyKey(target.dependencyType, target.dependencyName);
      const inputs = nativeDependencies?.get(hitKey);
      if (usesVerifiedLocalArchiveCache() && (!inputs?.length || !inputs.every(file => verified?.covers(file)))) {
        this.logger.debug(`[ARCHIVE_CLOUD_CACHE] verified-local store skipped for ${target.archiveName}: uncovered compiler input`);
        skipped++;
        continue;
      }

      const sourceArchivePath = path.join(buildPath, target.archiveName);
      if (!await fs.pathExists(sourceArchivePath)) {
        skipped++;
        continue;
      }

      try {
        const inputs = await this.computeInputs(target, dependencies, compileConfig);
        const storedSize = await this.storeOne(target, inputs, sourceArchivePath, 'local-build');
        if (storedSize > 0) {
          stored++;
          totalSize += storedSize;
        } else {
          skipped++;
        }
      } catch (error) {
        skipped++;
        this.logger.debug(`[ARCHIVE_CLOUD_CACHE] store skipped for ${target.archiveName}: ${error instanceof Error ? error.message : error}`);
      }
    }

    this.logger.info(`[ARCHIVE_CLOUD_CACHE] stored archives=${stored} skipped=${skipped} size=${this.formatFileSize(totalSize)}`);
  }

  computeKey(inputs: ArchiveBuildInputs): string {
    return this.sha256String(this.canonicalJson(inputs));
  }

  getEntryDir(key: string): string {
    const layout = usesVerifiedLocalArchiveCache() ? VERIFIED_LOCAL_LAYOUT : CACHE_LAYOUT_VERSION;
    return path.join(this.cacheDir, layout, key.substring(0, 2), key.substring(2, 4), key);
  }

  getCacheDir(): string {
    return this.cacheDir;
  }

  private async restoreOne(
    target: ArchiveTarget,
    inputs: ArchiveBuildInputs,
    key: string,
    buildArchivePath: string
  ): Promise<ArchiveCacheHit | null> {
    const localHit = await this.restoreLocal(target, key, buildArchivePath);
    if (localHit) {
      return localHit;
    }

    if (!this.shouldFetchRemote()) {
      this.logger.debug(`[ARCHIVE_CLOUD_CACHE] remote fetch disabled, local miss ${target.archiveName} ${key}`);
      return null;
    }

    if (this.remoteDisabledForRun) {
      this.logger.debug(`[ARCHIVE_CLOUD_CACHE] miss ${target.archiveName} ${key}`);
      return null;
    }

    return await this.restoreRemote(target, inputs, key, buildArchivePath);
  }

  private async restoreLocal(target: ArchiveTarget, key: string, buildArchivePath: string): Promise<ArchiveCacheHit | null> {
    const entryDir = this.getEntryDir(key);
    const manifestPath = path.join(entryDir, 'manifest.json');
    const archivePath = path.join(entryDir, target.archiveName);

    if (!await fs.pathExists(manifestPath) || !await fs.pathExists(archivePath)) {
      return null;
    }

    const artifact = await this.verifyLocalEntry(entryDir, key, target);
    if (!artifact) {
      this.logger.warn(`[ARCHIVE_CLOUD_CACHE] local verify failed ${target.archiveName} ${key}`);
      return null;
    }

    await this.touchEntryAccess(entryDir);
    // Replacing an identical link input changes its mtime and forces a relink.
    if (!await this.matchesMaterializedArchive(buildArchivePath, artifact)) {
      await this.copyArchive(archivePath, buildArchivePath);
    }
    this.logger.debug(`[ARCHIVE_CLOUD_CACHE] local hit ${target.archiveName} ${key}`);
    return {
      dependencyName: target.dependencyName,
      dependencyType: target.dependencyType,
      archiveName: target.archiveName,
      buildArchivePath,
      cacheKey: key,
      source: 'local'
    };
  }

  private async restoreRemote(
    target: ArchiveTarget,
    inputs: ArchiveBuildInputs,
    key: string,
    buildArchivePath: string
  ): Promise<ArchiveCacheHit | null> {
    const baseUrl = this.getRemoteBaseUrl();
    if (!baseUrl) {
      return null;
    }

    const manifestUrl = this.joinRemoteUrl(baseUrl, key, 'manifest.json');
    let manifestResponse: FetchResponse;
    try {
      manifestResponse = await this.fetchRemote(manifestUrl, DEFAULT_REMOTE_TIMEOUT_MS);
    } catch (error) {
      this.remoteDisabledForRun = true;
      this.logger.debug(`[ARCHIVE_CLOUD_CACHE] remote disabled for this run: ${error instanceof Error ? error.message : error}`);
      return null;
    }

    if (manifestResponse.statusCode === 404) {
      this.logger.debug(`[ARCHIVE_CLOUD_CACHE] remote miss ${target.archiveName} ${key}`);
      return null;
    }

    if (manifestResponse.statusCode !== 200) {
      this.remoteDisabledForRun = true;
      this.logger.debug(`[ARCHIVE_CLOUD_CACHE] remote status ${manifestResponse.statusCode}, disabled for this run`);
      return null;
    }

    let manifest: ArchiveManifest;
    try {
      manifest = JSON.parse(manifestResponse.body.toString('utf8'));
    } catch (error) {
      this.logger.warn(`[ARCHIVE_CLOUD_CACHE] invalid remote manifest ${target.archiveName} ${key}`);
      return null;
    }

    if (!this.isManifestUsable(manifest, key, target)) {
      this.logger.warn(`[ARCHIVE_CLOUD_CACHE] remote manifest mismatch ${target.archiveName} ${key}`);
      return null;
    }

    const artifactUrl = this.joinRemoteUrl(baseUrl, key, manifest.artifact.file);
    await fs.remove(buildArchivePath).catch(() => undefined);
    this.logger.debug(`[ARCHIVE_CLOUD_CACHE] remote hit scheduled ${target.archiveName} ${key}`);

    return {
      dependencyName: target.dependencyName,
      dependencyType: target.dependencyType,
      archiveName: target.archiveName,
      buildArchivePath,
      cacheKey: key,
      source: 'remote',
      fetch: {
        schema: FETCH_REQUEST_SCHEMA,
        key,
        archiveName: target.archiveName,
        dependencyName: target.dependencyName,
        dependencyType: target.dependencyType,
        artifactUrl,
        artifactSha256: manifest.artifact.sha256,
        artifactSize: manifest.artifact.size,
        timeoutMs: this.getArtifactTimeoutMs(manifest.artifact.size),
        cacheDir: this.cacheDir,
        cacheSchema: CACHE_SCHEMA,
        keyVersion: KEY_VERSION,
        inputsJson: this.canonicalJson(inputs),
        builderVersion: await this.getAilyBuilderVersion()
      }
    };
  }

  private async fetchRemoteArchive(hit: ArchiveCacheHit): Promise<ArchiveCacheFetchResult> {
    const fetch = hit.fetch;
    if (!fetch || fetch.schema !== FETCH_REQUEST_SCHEMA) {
      return {
        key: hit.cacheKey,
        hit,
        success: false,
        error: 'missing or invalid fetch request'
      };
    }

    try {
      const artifactResponse = await this.fetchRemote(fetch.artifactUrl, fetch.timeoutMs);
      if (artifactResponse.statusCode !== 200) {
        return {
          key: hit.cacheKey,
          hit,
          success: false,
          error: `remote artifact status ${artifactResponse.statusCode}`
        };
      }

      const artifactHash = this.sha256Buffer(artifactResponse.body);
      if (artifactHash !== fetch.artifactSha256 || artifactResponse.body.length !== fetch.artifactSize) {
        return {
          key: hit.cacheKey,
          hit,
          success: false,
          error: 'remote artifact verify failed'
        };
      }

      const inputs = JSON.parse(fetch.inputsJson) as ArchiveBuildInputs;
      const target = this.createTargetFromFetch(fetch);
      await this.writeEntryFromBuffer(target, inputs, fetch.key, artifactResponse.body, 'cloud-download');

      if (!await this.verifyLocalEntry(this.getEntryDir(fetch.key), fetch.key, target)) {
        return {
          key: hit.cacheKey,
          hit,
          success: false,
          error: 'downloaded entry failed local verification'
        };
      }

      const localArchivePath = path.join(this.getEntryDir(fetch.key), fetch.archiveName);
      await this.copyArchive(localArchivePath, hit.buildArchivePath);
      this.logger.debug(`[ARCHIVE_CLOUD_CACHE] remote download ready ${fetch.archiveName} ${fetch.key}`);

      return {
        key: hit.cacheKey,
        hit,
        success: true
      };
    } catch (error) {
      this.remoteDisabledForRun = true;
      return {
        key: hit.cacheKey,
        hit,
        success: false,
        error: error instanceof Error ? error.message : String(error)
      };
    }
  }

  private createTargetFromFetch(fetch: ArchiveCacheFetchRequest): ArchiveTarget {
    return {
      dependency: undefined as any,
      dependencyName: fetch.dependencyName,
      dependencyType: fetch.dependencyType,
      archiveName: fetch.archiveName
    };
  }

  private async storeOne(
    target: ArchiveTarget,
    inputs: ArchiveBuildInputs,
    sourceArchivePath: string,
    origin: 'local-build'
  ): Promise<number> {
    const key = this.computeKey(inputs);
    const entryDir = this.getEntryDir(key);
    const manifestPath = path.join(entryDir, 'manifest.json');

    if (await fs.pathExists(manifestPath)) {
      if (await this.verifyLocalEntry(entryDir, key, target)) {
        return 0;
      }
      this.logger.warn(`[ARCHIVE_CLOUD_CACHE] existing entry mismatch, keeping old entry ${target.archiveName} ${key}`);
      return 0;
    }

    const stat = await fs.stat(sourceArchivePath);
    await this.writeEntryFromFile(target, inputs, key, sourceArchivePath, origin);
    this.logger.debug(`[ARCHIVE_CLOUD_CACHE] stored ${target.archiveName} ${key}`);
    return stat.size;
  }

  private async computeInputs(target: ArchiveTarget, dependencies: Dependency[], compileConfig: any): Promise<ArchiveBuildInputs> {
    const platform = compileConfig?.arduino?.platform || {};
    const verified = usesVerifiedLocalArchiveCache() && this.verifiedInputs;
    const compileArgs = this.createCompileSignature(dependencies, compileConfig);
    const dependency = target.dependency;
    const observedInputs = target.dependencyType === 'library' && dependency.headerInputsScheme === LIBRARY_HEADER_INPUTS_SCHEME
      ? dependency.headerInputs : undefined;
    // The verified envelope already includes every response, library input
    // and include directory. Add the ordered archive source list separately
    // so a change in which translation units are linked also changes the key.
    const sourceHash = verified
      ? this.sha256String(this.canonicalJson((target.dependency.includes || []).map(file =>
        verified.pathIdentity(file)
      )))
      : await this.hashDependencySources(dependency, observedInputs);

    const inputs: ArchiveBuildInputs = {
      schema: INPUT_SCHEMA,
      target: {
        kind: target.dependencyType,
        name: target.dependencyName,
        archiveName: target.archiveName
      },
      builder: {
        keyVersion: this.getKeyVersion(),
        ...(target.dependencyType === 'library' ? { dependencyAnalysis: DEPENDENCY_ANALYZER_VERSION } : {})
      },
      board: this.createBoardSignature(platform),
      toolchain: await this.createToolchainSignature(compileConfig),
      sdk: await this.createSdkSignature(platform, compileConfig),
      compile: {
        effectiveCompileArgs: compileArgs,
        ...(!verified ? {
          responseFilesHash: await this.hashFilesByNameAndContent(await this.collectResponseFiles(compileConfig))
        } : {})
      },
      sources: {
        sourceHash,
        ...(verified ? { verifiedInputsHash: verified.fingerprint } : {
          projectConfigHeaderHash: await this.hashFilesByNameAndContent(await this.collectProjectConfigFiles())
        })
      }
    };
    if (!headerInputsCurrent(observedInputs)) throw new Error('Library dependency inputs changed before archive lookup');
    return inputs;
  }

  private getKeyVersion(): string {
    return usesVerifiedLocalArchiveCache() ? VERIFIED_LOCAL_LAYOUT : KEY_VERSION;
  }

  private async captureVerifiedInputs(dependencies: Dependency[], compileConfig: any): Promise<VerifiedArchiveInputs | undefined> {
    try {
      const snapshot = await captureVerifiedArchiveInputs(dependencies, compileConfig, this.verifiedInputMemo);
      const { compilerMs, hashingMs, files, reused } = snapshot.timings;
      this.logger.debug(`[ARCHIVE_CLOUD_CACHE] verified-local inputs: compiler=${compilerMs}ms, scan=${hashingMs}ms, files=${files}, reused=${reused}`);
      return snapshot;
    } catch (error) {
      this.logger.debug(`[ARCHIVE_CLOUD_CACHE] verified-local disabled for this build: ${error instanceof Error ? error.message : error}`);
      return undefined;
    }
  }

  private async collectTargets(dependencies: Dependency[]): Promise<ArchiveTarget[]> {
    const targets: ArchiveTarget[] = [];
    for (const dependency of dependencies) {
      if (!dependency.includes || dependency.includes.length === 0) {
        continue;
      }

      if (dependency.type === 'core' || dependency.name === 'core') {
        targets.push({
          dependency,
          dependencyName: dependency.name,
          dependencyType: 'core',
          archiveName: 'core.a'
        });
      } else if (dependency.type === 'library') {
        const eligibility = await this.getLibraryArchiveEligibility(dependency);
        if (!eligibility.eligible) {
          this.logger.debug(
            `[ARCHIVE_CLOUD_CACHE] skip ${dependency.name}.a: ` +
            `compiled files=${eligibility.sourceFileCount}, ` +
            `compiled size=${this.formatFileSize(eligibility.sourceFileSize)} ` +
            `(requires >${LIBRARY_ARCHIVE_CACHE_MIN_COMPILE_FILES} files or >=${this.formatFileSize(LIBRARY_ARCHIVE_CACHE_MIN_COMPILE_BYTES)})`
          );
          continue;
        }

        targets.push({
          dependency,
          dependencyName: dependency.name,
          dependencyType: 'library',
          archiveName: `${dependency.name}.a`
        });
      }
    }
    return targets;
  }

  private async getLibraryArchiveEligibility(dependency: Dependency): Promise<{
    eligible: boolean;
    sourceFileCount: number;
    sourceFileSize: number;
  }> {
    const sourceFiles = this.collectCompiledSourceFiles(dependency.includes || []);
    let sourceFileSize = 0;

    for (const sourceFile of sourceFiles) {
      try {
        const stat = await fs.stat(sourceFile);
        if (stat.isFile()) {
          sourceFileSize += stat.size;
        }
      } catch {
        // Missing source files will fail the normal build path; keep cache filtering non-fatal.
      }
    }

    return {
      eligible:
        sourceFiles.length > LIBRARY_ARCHIVE_CACHE_MIN_COMPILE_FILES ||
        sourceFileSize >= LIBRARY_ARCHIVE_CACHE_MIN_COMPILE_BYTES,
      sourceFileCount: sourceFiles.length,
      sourceFileSize
    };
  }

  private collectCompiledSourceFiles(files: string[]): string[] {
    return Array.from(new Set(
      files
        .filter(file => this.isCompiledSourceFile(file))
        .map(file => path.resolve(file))
    )).sort((a, b) => this.normalizePath(a).localeCompare(this.normalizePath(b)));
  }

  private isCompiledSourceFile(filePath: string): boolean {
    const ext = path.extname(filePath).toLowerCase();
    return ext === '.c' || ext === '.cpp' || ext === '.s';
  }

  /** Also needed by build-local Ninja outputs below the archive cache threshold. */
  async hashDependencySources(dependency: Dependency, observedInputs: Dependency['headerInputs']): Promise<string> {
    const files = new Set(await this.collectSourceFiles(dependency));
    // Include resolved fragments even when their suffix is outside the scan
    // patterns (e.g. .inl). A lookup may also have observed a directory.
    for (const [file, identity] of observedInputs || []) {
      if (identity !== null && !files.has(file) && (await fs.stat(file)).isFile()) files.add(file);
    }
    return this.hashFiles([...files], dependency.path || '');
  }

  private async collectSourceFiles(dependency: Dependency): Promise<string[]> {
    const files = new Set<string>();
    for (const file of dependency.includes || []) {
      files.add(path.resolve(file));
    }

    if (dependency.path && await fs.pathExists(dependency.path)) {
      try {
        const scanned = await glob(LIBRARY_FINGERPRINT_FILE_GLOBS, {
          cwd: dependency.path,
          absolute: true,
          nodir: true,
          ignore: ['**/examples/**', '**/extras/**']
        });
        for (const file of scanned) {
          files.add(path.resolve(file));
        }
      } catch (error) {
        this.logger.debug(`[ARCHIVE_CLOUD_CACHE] failed to scan ${dependency.name}: ${error instanceof Error ? error.message : error}`);
      }
    }

    return Array.from(files).sort((a, b) => this.normalizePath(a).localeCompare(this.normalizePath(b)));
  }

  private async collectProjectConfigFiles(): Promise<string[]> {
    const names = [
      'lv_conf.h',
      'User_Setup.h',
      'config.h',
      'sdkconfig.h',
      'build_opt.h',
      'file_opts',
      'build.opt',
      'Updater_Signing.h'
    ];
    const dirs = [
      process.env['SKETCH_DIR_PATH'],
      process.cwd()
    ].filter(Boolean) as string[];

    const result = new Set<string>();
    for (const dir of dirs) {
      for (const name of names) {
        const candidate = path.resolve(dir, name);
        if (await fs.pathExists(candidate)) {
          result.add(candidate);
        }
      }
    }

    return Array.from(result).sort((a, b) => this.normalizePath(a).localeCompare(this.normalizePath(b)));
  }

  private async collectResponseFiles(compileConfig: any): Promise<string[]> {
    const args = [
      compileConfig?.args?.c,
      compileConfig?.args?.cpp,
      compileConfig?.args?.s
    ].filter(Boolean) as string[];

    const files = new Set<string>();
    const responsePattern = /(?:"@([^"]+)"|'@([^']+)'|@"([^"]+)"|@'([^']+)'|@([^\s"']+))/g;
    for (const argString of args) {
      let match: RegExpExecArray | null;
      while ((match = responsePattern.exec(argString)) !== null) {
        const rawPath = match[1] || match[2] || match[3] || match[4] || match[5];
        const resolved = path.resolve(rawPath);
        if (await fs.pathExists(resolved)) {
          files.add(resolved);
        }
      }
    }

    return Array.from(files).sort((a, b) => this.normalizePath(a).localeCompare(this.normalizePath(b)));
  }

  private createCompileSignature(dependencies: Dependency[], compileConfig: any): Record<string, any> {
    const verified = usesVerifiedLocalArchiveCache();
    return {
      c: this.normalizeCompileString(compileConfig?.args?.c || '', dependencies, verified),
      cpp: this.normalizeCompileString(compileConfig?.args?.cpp || '', dependencies, verified),
      s: this.normalizeCompileString(compileConfig?.args?.s || '', dependencies, verified)
    };
  }

  private createBoardSignature(platform: Record<string, any>): Record<string, any> {
    return {
      fqbn: platform['build.fqbn'] || '',
      build: this.pickPrefix(platform, 'build.')
    };
  }

  private async createToolchainSignature(compileConfig: any): Promise<Record<string, any>> {
    const compiler = compileConfig?.compiler || {};
    const identity = compileConfig?.compilerIdentity || compiler;
    const cppCommand = compiler.cpp || '';
    const cCommand = compiler.c || '';
    const arCommand = compiler.ar || '';
    const [cppBinary, cBinary, arBinary] = await Promise.all([
      this.getCommandBinarySignature(cppCommand),
      this.getCommandBinarySignature(cCommand),
      this.getCommandBinarySignature(arCommand)
    ]);

    return {
      host: {
        platform: process.platform,
        arch: process.arch
      },
      c: this.getCommandIdentity(identity.c || cCommand),
      cpp: this.getCommandIdentity(identity.cpp || cppCommand),
      ar: this.getCommandIdentity(identity.ar || arCommand),
      cBinary,
      cppBinary,
      arBinary,
      cppVersion: await this.getCommandVersion(cppCommand),
      cVersion: await this.getCommandVersion(cCommand),
      arVersion: await this.getCommandVersion(arCommand)
    };
  }

  private async createSdkSignature(platform: Record<string, any>, compileConfig: any): Promise<Record<string, any>> {
    const cacheIdentity = compileConfig?.cacheIdentity || {};
    const runtimePlatformPath = platform['runtime.platform.path'] || process.env['SDK_PATH'] || '';
    const sdkIdentity = typeof cacheIdentity.sdkIdentity === 'string' && cacheIdentity.sdkIdentity
      ? cacheIdentity.sdkIdentity
      : extractPackageIdentityFromPath(runtimePlatformPath || process.env['SDK_PATH'] || '', process.env['platform']);
    const toolPackages = Array.isArray(cacheIdentity.toolPackages) && cacheIdentity.toolPackages.length > 0
      ? Array.from(new Set(cacheIdentity.toolPackages.filter((value: any) => typeof value === 'string' && value))).sort()
      : this.collectCompileRelevantToolPackages(platform, compileConfig);

    const signature: Record<string, any> = {};
    if (sdkIdentity) {
      signature.identity = sdkIdentity;
    }
    if (toolPackages.length > 0) {
      signature.toolPackages = toolPackages;
    }

    if (sdkIdentity) {
      return signature;
    }

    const files = [
      runtimePlatformPath ? path.join(runtimePlatformPath, 'platform.txt') : '',
      runtimePlatformPath ? path.join(runtimePlatformPath, 'boards.txt') : '',
      process.env['SDK_PATH'] ? path.join(process.env['SDK_PATH']!, 'platform.txt') : '',
      process.env['SDK_PATH'] ? path.join(process.env['SDK_PATH']!, 'boards.txt') : ''
    ].filter(Boolean);

    signature.manifestHash = await this.hashFilesByNameAndContent(files);
    return signature;
  }

  private collectCompileRelevantToolPackages(platform: Record<string, any>, compileConfig: any): string[] {
    const compilerIdentity = compileConfig?.compilerIdentity || compileConfig?.compiler;
    const compileText = [
      compileConfig?.args?.c,
      compileConfig?.args?.cpp,
      compileConfig?.args?.s,
      compilerIdentity?.c,
      compilerIdentity?.cpp,
      compilerIdentity?.ar
    ].filter(Boolean).join('\n').replace(/\\/g, '/');

    const paths: string[] = [];
    for (const [key, value] of Object.entries(platform || {})) {
      if (typeof value !== 'string') {
        continue;
      }

      const normalized = value.replace(/\\/g, '/');
      if (key === 'compiler.sdk.path' || (key.startsWith('runtime.tools.') && compileText.includes(normalized))) {
        paths.push(value);
      }
    }

    return collectPackageIdentitiesFromPaths(paths);
  }

  private pickPrefix(source: Record<string, any>, prefix: string): Record<string, any> {
    const result: Record<string, any> = {};
    for (const [key, value] of Object.entries(source)) {
      if (key.startsWith(prefix) && typeof value !== 'function') {
        result[key] = this.normalizeValue(value);
      }
    }
    return result;
  }

  private normalizeCompileString(value: string, dependencies: Dependency[], preferSpecificPaths = false): string {
    return this.createCompilePathNormalizer(dependencies, preferSpecificPaths)(value);
  }

  private createCompilePathNormalizer(dependencies: Dependency[], preferSpecificPaths: boolean): (value: string) => string {
    const replacements: Array<[string | undefined, string]> = [
      [process.env['BUILD_PATH'], '$BUILD_PATH'],
      [process.env['SKETCH_DIR_PATH'], '$SKETCH_DIR_PATH'],
      [process.env['SKETCH_PATH'], '$SKETCH_PATH'],
      [process.env['SDK_PATH'], '$SDK_PATH'],
      [process.env['TOOLS_PATH'], '$TOOLS_PATH'],
      [process.env['COMPILER_PATH'], '$COMPILER_PATH'],
      [os.homedir(), '~']
    ];

    for (const dep of dependencies) {
      replacements.push([dep.path, `$DEP_${dep.name.replace(/[^a-zA-Z0-9]/g, '_')}`]);
    }

    // A frozen library can itself be under the user directory or build
    // root. Preserve its logical role before replacing any broader prefix.
    if (preferSpecificPaths) replacements.sort(([a], [b]) => (b?.length || 0) - (a?.length || 0));
    const normalized = replacements.flatMap(([from, to]) => from ? [[this.normalizePath(from), to]] : []);
    return value => normalized.reduce((result, [from, to]) => result.split(from).join(to), this.normalizePath(value || ''));
  }

  private normalizeValue(value: any): any {
    if (typeof value === 'string') {
      return this.normalizeCompileString(value, []);
    }
    if (Array.isArray(value)) {
      return value.map(item => this.normalizeValue(item));
    }
    if (value && typeof value === 'object') {
      const result: Record<string, any> = {};
      for (const [key, child] of Object.entries(value)) {
        result[key] = this.normalizeValue(child);
      }
      return result;
    }
    return value;
  }

  private normalizeIdentity(value: string): string {
    if (!value) return '';
    return this.normalizeCompileString(value, []);
  }

  private normalizePath(value: string): string {
    return value.replace(/\\/g, '/');
  }

  private async verifyLocalEntry(entryDir: string, key: string, target: ArchiveTarget): Promise<ArchiveManifest['artifact'] | null> {
    try {
      const manifestPath = path.join(entryDir, 'manifest.json');
      const archivePath = path.join(entryDir, target.archiveName);
      const manifest = await fs.readJson(manifestPath) as ArchiveManifest;

      if (!this.isManifestUsable(manifest, key, target)) {
        return null;
      }
      if (usesVerifiedLocalArchiveCache() &&
        (manifest.inputs?.file !== 'inputs.json' || manifest.inputs.sha256 !== key ||
          await this.hashFile(path.join(entryDir, 'inputs.json')) !== key)) {
        return null;
      }

      const stat = await fs.stat(archivePath);
      if (stat.size !== manifest.artifact.size) {
        return null;
      }

      const artifactHash = await this.hashFile(archivePath);
      return artifactHash === manifest.artifact.sha256 ? manifest.artifact : null;
    } catch {
      return null;
    }
  }

  private async matchesMaterializedArchive(filePath: string, artifact: ArchiveManifest['artifact']): Promise<boolean> {
    try {
      const before = await fs.lstat(filePath);
      if (!before.isFile() || before.nlink !== 1 || before.size !== artifact.size) return false;
      if (await this.hashFile(filePath) !== artifact.sha256) return false;
      return fileStatIdentity(await fs.lstat(filePath)) === fileStatIdentity(before);
    } catch {
      return false;
    }
  }

  private isManifestUsable(manifest: ArchiveManifest, key: string, target: ArchiveTarget): boolean {
    return !!manifest &&
      manifest.schema === CACHE_SCHEMA &&
      manifest.keyAlgorithm === 'sha256' &&
      manifest.key === key &&
      manifest.target?.kind === target.dependencyType &&
      manifest.target?.name === target.dependencyName &&
      manifest.target?.archiveName === target.archiveName &&
      manifest.artifact?.file === target.archiveName &&
      typeof manifest.artifact?.sha256 === 'string' &&
      typeof manifest.artifact?.size === 'number' &&
      manifest.builder?.keyVersion === this.getKeyVersion();
  }

  private async writeEntryFromFile(
    target: ArchiveTarget,
    inputs: ArchiveBuildInputs,
    key: string,
    sourceArchivePath: string,
    origin: 'local-build' | 'cloud-download'
  ): Promise<void> {
    const artifactHash = await this.hashFile(sourceArchivePath);
    const stat = await fs.stat(sourceArchivePath);
    await this.writeEntry(target, inputs, key, origin, artifactHash, stat.size, async (archivePath) => {
      await fs.copy(sourceArchivePath, archivePath);
    });
  }

  private async writeEntryFromBuffer(
    target: ArchiveTarget,
    inputs: ArchiveBuildInputs,
    key: string,
    archiveBuffer: Buffer,
    origin: 'local-build' | 'cloud-download'
  ): Promise<void> {
    const artifactHash = this.sha256Buffer(archiveBuffer);
    await this.writeEntry(target, inputs, key, origin, artifactHash, archiveBuffer.length, async (archivePath) => {
      await fs.writeFile(archivePath, archiveBuffer);
    });
  }

  private async writeEntry(
    target: ArchiveTarget,
    inputs: ArchiveBuildInputs,
    key: string,
    origin: 'local-build' | 'cloud-download',
    artifactHash: string,
    artifactSize: number,
    writeArchive: (archivePath: string) => Promise<void>
  ): Promise<void> {
    const entryDir = this.getEntryDir(key);
    const tmpDir = path.join(this.cacheDir, '.tmp', `${process.pid}-${Date.now()}-${Math.random().toString(16).slice(2)}`);
    const archivePath = path.join(tmpDir, target.archiveName);
    const inputsPath = path.join(tmpDir, 'inputs.json');
    const manifestPath = path.join(tmpDir, 'manifest.json');

    await fs.ensureDir(tmpDir);
    try {
      await writeArchive(archivePath);

      const inputsJson = this.canonicalJson(inputs);
      const inputsHash = this.sha256String(inputsJson);
      await fs.writeFile(inputsPath, inputsJson, 'utf8');

      const manifest: ArchiveManifest = {
        schema: CACHE_SCHEMA,
        keyAlgorithm: 'sha256',
        key,
        createdAt: new Date().toISOString(),
        origin,
        target: {
          kind: target.dependencyType,
          name: target.dependencyName,
          archiveName: target.archiveName
        },
        artifact: {
          file: target.archiveName,
          sha256: artifactHash,
          size: artifactSize
        },
        inputs: {
          file: 'inputs.json',
          sha256: inputsHash
        },
        builder: {
          ailyBuilderVersion: await this.getAilyBuilderVersion(),
          keyVersion: this.getKeyVersion()
        }
      };

      await fs.writeFile(manifestPath, this.canonicalJson(manifest), 'utf8');
      await fs.ensureDir(path.dirname(entryDir));

      if (await fs.pathExists(entryDir)) {
        await fs.remove(tmpDir);
        return;
      }

      await fs.move(tmpDir, entryDir, { overwrite: false });
    } catch (error) {
      await fs.remove(tmpDir).catch(() => undefined);
      throw error;
    }
  }

  private async copyArchive(sourcePath: string, targetPath: string): Promise<void> {
    await fs.ensureDir(path.dirname(targetPath));
    await fs.remove(targetPath).catch(() => undefined);
    await fs.copy(sourcePath, targetPath);
  }

  private async touchEntryAccess(entryDir: string): Promise<void> {
    const now = new Date();
    const pending = [entryDir];

    while (pending.length > 0) {
      const currentDir = pending.pop()!;
      let items: Dirent[];

      try {
        items = await fs.readdir(currentDir, { withFileTypes: true });
      } catch (error) {
        this.logger.debug(`[ARCHIVE_CLOUD_CACHE] failed to read cache entry ${currentDir}: ${error}`);
        continue;
      }

      for (const item of items) {
        const itemPath = path.join(currentDir, item.name);
        if (item.isDirectory()) {
          pending.push(itemPath);
          continue;
        }

        try {
          await fs.utimes(itemPath, now, now);
        } catch (error) {
          this.logger.debug(`[ARCHIVE_CLOUD_CACHE] failed to update access time ${itemPath}: ${error}`);
        }
      }
    }
  }

  private async hashFiles(files: string[], baseDir?: string): Promise<string> {
    const normalized = Array.from(new Set(files.filter(Boolean).map(file => path.resolve(file))))
      .sort((a, b) => this.normalizePath(a).localeCompare(this.normalizePath(b)));
    const hash = createHash('sha256');
    const resolvedBaseDir = baseDir ? path.resolve(baseDir) : '';
    for (const file of normalized) {
      const identity = resolvedBaseDir && this.isPathInside(file, resolvedBaseDir)
        ? this.normalizePath(path.relative(resolvedBaseDir, file))
        : this.normalizeIdentity(file);
      hash.update(identity);
      hash.update('\0');
      if (await fs.pathExists(file)) {
        hash.update(await this.hashFile(file));
      } else {
        hash.update('<missing>');
      }
      hash.update('\0');
    }
    return hash.digest('hex');
  }

  private async hashFilesByNameAndContent(files: string[]): Promise<string> {
    const entries: Array<{ name: string; hash: string; size: number }> = [];
    const normalized = Array.from(new Set(files.filter(Boolean).map(file => path.resolve(file))))
      .sort((a, b) => this.normalizePath(a).localeCompare(this.normalizePath(b)));

    for (const file of normalized) {
      if (!await fs.pathExists(file)) {
        entries.push({ name: path.basename(file), hash: '<missing>', size: 0 });
        continue;
      }

      const stat = await fs.stat(file);
      entries.push({
        name: path.basename(file),
        hash: await this.hashFile(file),
        size: stat.size
      });
    }

    entries.sort((a, b) => {
      const nameCompare = a.name.localeCompare(b.name);
      return nameCompare || a.hash.localeCompare(b.hash) || a.size - b.size;
    });

    return this.sha256String(this.canonicalJson(entries));
  }

  private isPathInside(filePath: string, dirPath: string): boolean {
    const relative = path.relative(dirPath, filePath);
    return !!relative && !relative.startsWith('..') && !path.isAbsolute(relative);
  }

  private async hashFile(filePath: string): Promise<string> {
    const resolved = path.resolve(filePath);
    const stat = await fs.stat(resolved);
    const cacheKey = `${resolved}:${fileStatIdentity(stat)}`;
    const cached = this.fileHashCache.get(cacheKey);
    if (cached) {
      return cached;
    }

    const buffer = await fs.readFile(resolved);
    const hash = this.sha256Buffer(buffer);
    this.fileHashCache.set(cacheKey, hash);
    return hash;
  }

  private async getCommandVersion(command: string): Promise<string> {
    if (!command) return '';
    if (this.compilerVersionCache.has(command)) {
      return this.compilerVersionCache.get(command)!;
    }

    try {
      const result = spawnSync(command, ['--version'], {
        encoding: 'utf8',
        timeout: 1500,
        env: this.createToolEnv()
      });
      const output = `${result.stdout || ''}${result.stderr || ''}`.trim().split(/\r?\n/).slice(0, 3).join('\n');
      this.compilerVersionCache.set(command, output);
      return output;
    } catch {
      this.compilerVersionCache.set(command, '');
      return '';
    }
  }

  private async getCommandBinarySignature(command: string): Promise<Record<string, any>> {
    if (!command) return { sha256: '', size: 0 };
    if (this.commandBinarySignatureCache.has(command)) {
      return this.commandBinarySignatureCache.get(command)!;
    }

    const resolved = await this.resolveCommandPath(command);
    if (!resolved) {
      const missing = { sha256: '', size: 0 };
      this.commandBinarySignatureCache.set(command, missing);
      return missing;
    }

    try {
      const stat = await fs.stat(resolved);
      const signature = {
        sha256: await this.hashFile(resolved),
        size: stat.size
      };
      this.commandBinarySignatureCache.set(command, signature);
      return signature;
    } catch {
      const unreadable = { sha256: '', size: 0 };
      this.commandBinarySignatureCache.set(command, unreadable);
      return unreadable;
    }
  }

  private async resolveCommandPath(command: string): Promise<string | null> {
    const cleaned = command.replace(/^["']|["']$/g, '');
    if (!cleaned) return null;

    const hasDirectory = path.dirname(cleaned) !== '.';
    const searchDirectories = hasDirectory
      ? ['']
      : (this.createToolEnv().PATH || '').split(path.delimiter).filter(Boolean);
    const extensions = process.platform === 'win32' && !path.extname(cleaned)
      ? (process.env['PATHEXT'] || '.EXE;.CMD;.BAT;.COM').split(';').filter(Boolean)
      : [''];

    for (const directory of searchDirectories) {
      for (const extension of extensions) {
        const candidate = path.resolve(directory || process.cwd(), `${cleaned}${extension}`);
        try {
          const stat = await fs.stat(candidate);
          if (stat.isFile()) return candidate;
        } catch {
          // Try the next PATH entry or executable extension.
        }
      }
    }

    return null;
  }

  private getCommandIdentity(command: string): string {
    const cleaned = command.replace(/^["']|["']$/g, '');
    if (!cleaned) {
      return '';
    }
    return path.basename(cleaned);
  }

  private createToolEnv(): NodeJS.ProcessEnv {
    return {
      ...process.env,
      PATH: [
        process.env['COMPILER_PATH'],
        process.env['ESPTOOL_PY_PATH'],
        process.env['PATH']
      ].filter(Boolean).join(path.delimiter)
    };
  }

  private async getAilyBuilderVersion(): Promise<string> {
    if (this.packageVersion) {
      return this.packageVersion;
    }

    const candidates = [
      path.resolve(__dirname, '..', 'package.json'),
      path.resolve(__dirname, '..', '..', 'package.json'),
      path.resolve(process.cwd(), 'package.json')
    ];

    for (const candidate of candidates) {
      try {
        if (await fs.pathExists(candidate)) {
          const pkg = await fs.readJson(candidate);
          if (pkg?.version) {
            this.packageVersion = String(pkg.version);
            return this.packageVersion;
          }
        }
      } catch {
        // Try the next candidate.
      }
    }

    this.packageVersion = 'unknown';
    return this.packageVersion;
  }

  private async fetchRemote(url: string, timeoutMs: number): Promise<FetchResponse> {
    return new Promise((resolve, reject) => {
      const client = url.startsWith('https:') ? https : http;
      const request = client.get(url, { timeout: timeoutMs }, (response) => {
        const statusCode = response.statusCode || 0;
        const location = response.headers.location;
        if (location && [301, 302, 307, 308].includes(statusCode)) {
          request.destroy();
          const redirected = new URL(location, url).toString();
          this.fetchRemote(redirected, timeoutMs).then(resolve, reject);
          return;
        }

        const chunks: Buffer[] = [];
        response.on('data', (chunk) => chunks.push(Buffer.isBuffer(chunk) ? chunk : Buffer.from(chunk)));
        response.on('end', () => {
          resolve({ statusCode, body: Buffer.concat(chunks) });
        });
      });

      request.on('timeout', () => {
        request.destroy(new Error(`Request timed out after ${timeoutMs}ms`));
      });
      request.on('error', reject);
    });
  }

  private joinRemoteUrl(baseUrl: string, key: string, fileName: string): string {
    const cleanBase = baseUrl.replace(/\/+$/, '');
    return `${cleanBase}/${key.substring(0, 2)}/${key.substring(2, 4)}/${key}/${encodeURIComponent(fileName)}`;
  }

  private getRemoteBaseUrl(): string {
    return (process.env['AILY_BUILDER_ARCHIVE_CLOUD_CACHE_URL'] || DEFAULT_REMOTE_BASE_URL).replace(/\/+$/, '');
  }

  private getConfiguredCacheDir(): string {
    if (process.env['AILY_BUILDER_ARCHIVE_CLOUD_CACHE_DIR']) {
      return path.resolve(process.env['AILY_BUILDER_ARCHIVE_CLOUD_CACHE_DIR']);
    }

    return getAilyBuilderCacheDirectory('archive-cloud-cache');
  }

  private isLocalOnly(): boolean {
    return usesVerifiedLocalArchiveCache() || this.readBooleanEnv('AILY_BUILDER_ARCHIVE_CLOUD_CACHE_LOCAL_ONLY', false);
  }

  private shouldFetchRemote(): boolean {
    return !this.isLocalOnly() && this.readBooleanEnv('AILY_BUILDER_FETCH_ARCHIVE_CLOUD_CACHE', true);
  }

  private readBooleanEnv(name: string, defaultValue: boolean): boolean {
    const value = process.env[name];
    if (value === undefined || value === '') {
      return defaultValue;
    }
    return !['0', 'false', 'no', 'off'].includes(value.toLowerCase());
  }

  private getArtifactTimeoutMs(size: number): number {
    const sizeMb = Math.max(1, Math.ceil(size / (1024 * 1024)));
    return Math.max(DEFAULT_REMOTE_TIMEOUT_MS, Math.min(30000, sizeMb * 2000));
  }

  private sha256String(value: string): string {
    return createHash('sha256').update(value).digest('hex');
  }

  private sha256Buffer(value: Buffer): string {
    return createHash('sha256').update(value).digest('hex');
  }

  private canonicalJson(value: any): string {
    return JSON.stringify(this.sortForJson(value));
  }

  private sortForJson(value: any): any {
    if (Array.isArray(value)) {
      return value.map(item => this.sortForJson(item));
    }
    if (value && typeof value === 'object') {
      const sorted: Record<string, any> = {};
      for (const key of Object.keys(value).sort()) {
        sorted[key] = this.sortForJson(value[key]);
      }
      return sorted;
    }
    return value;
  }

  private formatFileSize(bytes: number): string {
    const units = ['B', 'KB', 'MB', 'GB'];
    let size = bytes;
    let index = 0;
    while (size >= 1024 && index < units.length - 1) {
      size /= 1024;
      index++;
    }
    return `${size.toFixed(1)}${units[index]}`;
  }
}

interface FetchResponse {
  statusCode: number;
  body: Buffer;
}
