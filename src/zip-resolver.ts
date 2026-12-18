import fs from 'node:fs/promises';
import path from 'node:path';
import { glob, isDynamicPattern } from 'tinyglobby';
import { open as openZip, type Entry } from 'yauzl';
import type { Config, TargetName } from './config';
import { PreflightError } from './errors';

export interface ZipPreset {
  name: string;
  pattern: string;
}

/**
 * 各フレームワークのデフォルトのzip出力先。
 * カスタム出力名の場合は設定の zip で明示指定する。
 */
export const ZIP_PRESETS: Record<TargetName, readonly ZipPreset[]> = {
  chrome: [
    { name: 'Extension.js', pattern: 'dist/*-chrome.zip' },
    { name: 'vite-plugin-webext', pattern: 'dist/chrome.zip' },
    { name: 'Plasmo', pattern: 'build/chrome-mv3-*.zip' },
  ],
  firefox: [
    { name: 'Extension.js', pattern: 'dist/*-firefox.zip' },
    { name: 'vite-plugin-webext', pattern: 'dist/firefox.zip' },
    { name: 'Plasmo', pattern: 'build/firefox-mv*-*.zip' },
  ],
};

export type ZipSource = 'cli' | 'target-config' | 'config' | 'auto';

export interface ResolvedZip {
  target: TargetName;
  /** 絶対パス */
  path: string;
  source: ZipSource;
  /** ログ表示用の検出元（例: "Extension.js, 最新" / "設定 (zip)"） */
  label: string;
  /** 自動検出で複数候補があり最新を採用した場合の全候補（更新日時の新しい順） */
  candidates?: string[];
}

export interface ResolveZipOptions {
  target: TargetName;
  cliZip?: string;
  config: Config;
  /** 設定ファイルのディレクトリ。設定内のzipパス・自動検出の基準 */
  projectRoot: string;
  /** CLIの --zip の基準ディレクトリ */
  cwd: string;
}

export interface ManifestInfo {
  name: string;
  version: string;
}

export function toDisplayPath(projectRoot: string, absolutePath: string): string {
  const relative = path.relative(projectRoot, absolutePath);
  if (
    relative !== '' &&
    relative !== '..' &&
    !relative.startsWith(`..${path.sep}`) &&
    !path.isAbsolute(relative)
  ) {
    return relative.split(path.sep).join('/');
  }
  return absolutePath;
}

async function globFiles(pattern: string, cwd: string): Promise<string[]> {
  const matches = await glob(pattern, {
    cwd,
    absolute: true,
    onlyFiles: true,
    dot: true,
    expandDirectories: false,
  });
  return [...new Set(matches.map((match) => path.resolve(match)))].sort();
}

async function assertZipFile(filePath: string, original: string): Promise<void> {
  let stat: Awaited<ReturnType<typeof fs.stat>>;
  try {
    stat = await fs.stat(filePath);
  } catch (error) {
    const code = (error as NodeJS.ErrnoException).code;
    if (code === 'ENOENT' || code === 'ENOTDIR') {
      throw new PreflightError(`zipファイルが見つかりません: ${original}`);
    }
    throw new PreflightError(`zipファイルを確認できません: ${original} (${(error as Error).message})`);
  }
  if (!stat.isFile()) {
    throw new PreflightError(`zipのパスがファイルではありません: ${original}`);
  }
}

async function resolveExplicit(
  target: TargetName,
  rawPattern: string,
  projectRoot: string,
  source: Exclude<ZipSource, 'auto'>,
  label: string,
): Promise<ResolvedZip> {
  if (!isDynamicPattern(rawPattern)) {
    const filePath = path.resolve(projectRoot, rawPattern);
    await assertZipFile(filePath, rawPattern);
    return { target, path: filePath, source, label };
  }

  const matches = await globFiles(rawPattern, projectRoot);
  if (matches.length === 0) {
    throw new PreflightError(
      `zipが見つかりません: ${rawPattern}（指定したパターンに一致するファイルがありません）`,
    );
  }
  if (matches.length > 1) {
    const lines = matches.map((match) => `  ${toDisplayPath(projectRoot, match)}`).join('\n');
    throw new PreflightError(
      `zipの指定が複数のファイルに一致しました: ${rawPattern}\n${lines}\n1つのファイルに絞れるパターンを指定してください`,
    );
  }
  return { target, path: matches[0] as string, source, label };
}

async function autoDetect(target: TargetName, projectRoot: string): Promise<ResolvedZip> {
  const matchedGroups: Array<{ preset: ZipPreset; matches: string[] }> = [];
  for (const preset of ZIP_PRESETS[target]) {
    const matches = await globFiles(preset.pattern, projectRoot);
    if (matches.length > 0) matchedGroups.push({ preset, matches });
  }

  if (matchedGroups.length === 0) {
    const searched = ZIP_PRESETS[target]
      .map((preset) => `${preset.pattern} (${preset.name})`)
      .join(', ');
    throw new PreflightError(
      `対応するzipが自動検出できませんでした。設定の zip でパスを指定してください。探索パターン: ${searched}`,
    );
  }

  if (matchedGroups.length > 1) {
    const lines = matchedGroups
      .flatMap(({ preset, matches }) =>
        matches.map((match) => `  ${toDisplayPath(projectRoot, match)} (${preset.name})`),
      )
      .join('\n');
    throw new PreflightError(
      `複数のフレームワークのzipが見つかりました。設定の zip で使用するファイルを指定してください:\n${lines}`,
    );
  }

  const group = matchedGroups[0] as { preset: ZipPreset; matches: string[] };
  if (group.matches.length === 1) {
    return {
      target,
      path: group.matches[0] as string,
      source: 'auto',
      label: group.preset.name,
    };
  }

  const withStats = await Promise.all(
    group.matches.map(async (match) => {
      let mtimeMs = 0;
      try {
        mtimeMs = (await fs.stat(match)).mtimeMs;
      } catch {
        mtimeMs = 0;
      }
      return { path: match, mtimeMs };
    }),
  );
  withStats.sort((a, b) => b.mtimeMs - a.mtimeMs || a.path.localeCompare(b.path));
  return {
    target,
    path: withStats[0]!.path,
    source: 'auto',
    label: `${group.preset.name}, 最新`,
    candidates: withStats.map((entry) => entry.path),
  };
}

/** ターゲットごとに使用するzipを解決する（優先順位: --zip > targets.<t>.zip > zip > 自動検出） */
export async function resolveZipForTarget(options: ResolveZipOptions): Promise<ResolvedZip> {
  const { target, cliZip, config, projectRoot, cwd } = options;

  if (cliZip !== undefined) {
    if (cliZip.trim() === '') {
      throw new PreflightError('--zip には空でないパスを指定してください');
    }
    const filePath = path.resolve(cwd, cliZip);
    await assertZipFile(filePath, cliZip);
    return { target, path: filePath, source: 'cli', label: 'CLI (--zip)' };
  }

  const targetZip = target === 'chrome' ? config.targets.chrome?.zip : config.targets.firefox?.zip;
  if (targetZip !== undefined) {
    return resolveExplicit(target, targetZip, projectRoot, 'target-config', `設定 (targets.${target}.zip)`);
  }

  if (config.zip !== undefined) {
    return resolveExplicit(target, config.zip, projectRoot, 'config', '設定 (zip)');
  }

  return autoDetect(target, projectRoot);
}

const MAX_MANIFEST_BYTES = 1_000_000;

/** zip直下の manifest.json を読み取り、name と version を返す */
export function inspectZipManifest(zipPath: string, label = zipPath): Promise<ManifestInfo> {
  return new Promise((resolve, reject) => {
    openZip(zipPath, { lazyEntries: true }, (openError, zipfile) => {
      if (openError || !zipfile) {
        reject(
          new PreflightError(`zipとして開けません: ${label} (${openError?.message ?? 'unknown error'})`),
        );
        return;
      }

      let settled = false;
      const finish = (error: Error | null, info?: ManifestInfo): void => {
        if (settled) return;
        settled = true;
        try {
          zipfile.close();
        } catch {
          // ignore
        }
        if (error) reject(error);
        else resolve(info as ManifestInfo);
      };

      zipfile.on('error', (error) => {
        finish(new PreflightError(`zipの読み込みに失敗しました: ${label} (${error.message})`));
      });

      zipfile.on('end', () => {
        if (!settled) {
          finish(new PreflightError(`zipのルートに manifest.json がありません: ${label}`));
        }
      });

      zipfile.on('entry', (entry: Entry) => {
        if (settled) return;
        const normalized = entry.fileName.replace(/^\.\//, '');
        if (normalized !== 'manifest.json' || entry.fileName.endsWith('/')) {
          zipfile.readEntry();
          return;
        }

        zipfile.openReadStream(entry, (streamError, stream) => {
          if (streamError || !stream) {
            finish(
              new PreflightError(
                `manifest.json を読み込めません: ${label} (${streamError?.message ?? 'unknown error'})`,
              ),
            );
            return;
          }

          const chunks: Buffer[] = [];
          let total = 0;

          stream.on('data', (chunk: Buffer | string) => {
            if (settled) return;
            const buffer = typeof chunk === 'string' ? Buffer.from(chunk) : chunk;
            total += buffer.length;
            if (total > MAX_MANIFEST_BYTES) {
              stream.destroy();
              finish(new PreflightError(`manifest.json が大きすぎます: ${label}`));
              return;
            }
            chunks.push(buffer);
          });

          stream.on('error', (error) => {
            finish(
              new PreflightError(`manifest.json の読み込みに失敗しました: ${label} (${error.message})`),
            );
          });

          stream.on('end', () => {
            if (settled) return;
            let parsed: unknown;
            try {
              parsed = JSON.parse(Buffer.concat(chunks).toString('utf8'));
            } catch (error) {
              finish(
                new PreflightError(
                  `manifest.json が有効なJSONではありません: ${label} (${(error as Error).message})`,
                ),
              );
              return;
            }
            if (typeof parsed !== 'object' || parsed === null || Array.isArray(parsed)) {
              finish(new PreflightError(`manifest.json の内容がオブジェクトではありません: ${label}`));
              return;
            }
            const record = parsed as Record<string, unknown>;
            if (typeof record.name !== 'string' || record.name.trim() === '') {
              finish(new PreflightError(`manifest.json に name がありません: ${label}`));
              return;
            }
            if (typeof record.version !== 'string' || record.version.trim() === '') {
              finish(new PreflightError(`manifest.json に version がありません: ${label}`));
              return;
            }
            finish(null, { name: record.name, version: record.version });
          });
        });
      });

      zipfile.readEntry();
    });
  });
}
