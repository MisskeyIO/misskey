import { defineConfig, RolldownMagicString } from 'rolldown';
import { parseSync, Visitor } from 'rolldown/utils';
import { version as summalyVersion } from '@misskey-dev/summaly';
import { execa, execaNode } from 'execa';
import fkill from 'fkill';
import esmShim from '@rollup/plugin-esm-shim';
import { transform, version as esbuildVersion } from 'esbuild';
import type { ResultPromise } from 'execa';
import type { Plugin, ExternalOption, SourceMap } from 'rolldown';

// The package's CommonJS declarations describe its callable ESM default as a namespace.
const createEsmShim = esmShim as unknown as () => Plugin;
const nonAscii = /\P{ASCII}/u;

// Rolldown 1.1.5 has no charset option. Escape the final code after minification.
export function asciiChunksPlugin(): Plugin {
	return {
		name: 'ascii-chunks',
		renderChunk(code, chunk) {
			if (!nonAscii.test(code)) return;

			// esbuild leaves regex bodies and legal comments untouched.
			const { program, comments, errors } = parseSync(chunk.fileName, code);
			if (errors.length) this.error(`Cannot parse ${chunk.fileName}: ${errors[0].message}`);

			const edits = new RolldownMagicString(code);
			new Visitor({
				Literal(node) {
					if (!('regex' in node) || !nonAscii.test(node.regex.pattern)) return;

					// Preserve .source and Unicode matching by passing the exact pattern as
					// a string. The literal's constructor also avoids a local RegExp binding.
					const { pattern, flags } = node.regex;
					edits.overwrite(node.start, node.end, `(new (/(?:)/.constructor)(${JSON.stringify(pattern)},${JSON.stringify(flags)}))`);
				},
			}).visit(program);
			for (const { start, end, value } of comments) {
				if (!nonAscii.test(value)) continue;
				const comment = code.slice(start, end).replace(/[\u0080-\uffff]/g, character => {
					if (character === '\u2028' || character === '\u2029') return '\n';
					return `\\u${character.charCodeAt(0).toString(16).padStart(4, '0')}`;
				});
				edits.overwrite(start, end, comment);
			}
			if (edits.hasChanged()) return edits;
		},
		augmentChunkHash() {
			return `ascii-chunks-v2-esbuild-${esbuildVersion}`;
		},
		async generateBundle(options, bundle) {
			for (const chunk of Object.values(bundle)) {
				if (chunk.type !== 'chunk' || !nonAscii.test(chunk.code)) continue;

				const originalMap = chunk.map;
				// Keep Rolldown's original source list for chunks with no mappings.
				const inputMap = originalMap?.mappings ? originalMap : null;
				const sourceMapComment = chunk.code.match(/\n\/\/# sourceMappingURL=[^\n]*\n?$/)?.[0] ?? '';
				const source = chunk.code.slice(0, chunk.code.length - sourceMapComment.length);
				// esbuild composes the generated mappings with Rolldown's inline input map.
				const result = await transform(inputMap ? `${source}\n//# sourceMappingURL=${inputMap.toUrl()}` : source, {
					sourcefile: chunk.fileName,
					sourcemap: inputMap !== null,
					charset: 'ascii',
					// Nest uses class names as provider tokens. Preserve them through esbuild's renaming.
					keepNames: true,
					minifyWhitespace: typeof options.minify === 'object',
					legalComments: 'inline',
					// Lower tagged templates so the original raw and cooked strings survive.
					supported: { 'template-literal': false },
				});

				if (inputMap) {
					const composedMap = JSON.parse(result.map) as SourceMap;
					const ignoredSources = new Set(inputMap.x_google_ignoreList?.map(index => inputMap.sources[index]));
					const ignoreList = composedMap.sources.flatMap((source, index) => ignoredSources.has(source) ? [index] : []);
					Object.assign(inputMap, composedMap, { x_google_ignoreList: ignoreList });

					const mapAsset = chunk.sourcemapFileName && bundle[chunk.sourcemapFileName];
					if (mapAsset && mapAsset.type === 'asset') mapAsset.source = inputMap.toString();
				}

				chunk.code = result.code + (options.sourcemap === 'inline' && originalMap
					? `//# sourceMappingURL=${originalMap.toUrl()}\n`
					: sourceMapComment.trimStart());
				if (nonAscii.test(chunk.code)) this.error(`Non-ASCII output in ${chunk.fileName}`);
			}
		},
	};
}

/**
 * Watchモード時にバックエンドの起動・停止制御を行うプラグイン
 */
function backendDevServerPlugin(): Plugin {
	let backendProcess: ResultPromise | null = null;
	let backendShutdownPromise: Promise<void> | null = null;

	async function runBuildAssets() {
		await execa('pnpm', ['run', 'build-assets'], {
			cwd: '../../',
			stdout: process.stdout,
			stderr: process.stderr,
		});
	}

	async function killBackendProcess() {
		if (backendShutdownPromise) return backendShutdownPromise;
		if (!backendProcess) return;

		const processToKill = backendProcess;
		backendProcess = null;
		processToKill.catch(() => {}); // プロセスの終了によって発生する例外を無視するためにcatch()を呼び出す

		backendShutdownPromise = (async () => {
			if (process.platform === 'win32' && processToKill.pid != null) {
				await fkill(processToKill.pid, {
					force: true,
					tree: true,
					silent: true,
					waitForExit: 5000,
				});
			} else {
				processToKill.kill();
			}

			await processToKill.catch(() => {});
		})().finally(() => {
			backendShutdownPromise = null;
		});

		return backendShutdownPromise;
	}

	return {
		name: 'backend-dev-server',
		async closeBundle() {
			await runBuildAssets();
			if (backendProcess) {
				await killBackendProcess();
			}
			backendProcess = execaNode('./built/entry.js', [], {
				stdout: process.stdout,
				stderr: process.stderr,
				env: {
					NODE_ENV: 'development',
				},
			});
		},
		async watchChange() {
			if (backendProcess) {
				await killBackendProcess();
				await runBuildAssets();
			}
		},
		async closeWatcher() {
			await killBackendProcess();
		},
	};
}

// eslint-disable-next-line import/no-default-export -- The Rolldown CLI loads the default export.
export default defineConfig((args) => {
	const isWatchMode = args.watch != null && args.watch !== 'false';
	const isE2E = args.e2e != null && args.e2e !== 'false';

	// 通常のビルド時にexternalとするモジュール
	const externalModules: ExternalOption = [
		/^slacc-.*/,
		'class-transformer',
		'class-validator',
		/^@sentry\/.*/,
		/^@sentry-internal\/.*/,
		'@nestjs/websockets/socket-module',
		'@nestjs/microservices/microservices-module',
		'@nestjs/microservices',
		// Nest loads this adapter only for its own HTTP server. Misskey uses Fastify.
		'@nestjs/platform-express',
		/^@napi-rs\/.*/,
		'mock-aws-s3',
		'aws-sdk',
		'nock',
		'pg-native',
		'sharp',
		'jsdom',
		're2',
		'ipaddr.js',
		'file-type',
		// Keep the lazy SAML validator's asm.js intact.
		'@authenio/samlify-node-xmllint',
		// バンドルするとSentryの自動計装が正しく行われなくなるため外しておく
		'pg',
	];

	const define: Record<string, string> = {
		// Summalyのバージョンを埋め込む
		'_SUMMALY_VERSION_': JSON.stringify(summalyVersion),
	};

	if (isE2E) {
		return {
			input: './test-server/entry.ts',
			platform: 'node',
			tsconfig: './test-server/tsconfig.json',
			plugins: [
				createEsmShim(),
				asciiChunksPlugin(),
			],
			transform: {
				define,
			},
			output: {
				keepNames: true,
				sourcemap: true,
				dir: './built-test',
				cleanDir: true,
				format: 'esm',
			},
			external: externalModules,
		};
	} else {
		return {
			input: [
				'./src/boot/entry.ts',
				'./src/boot/cli.ts',
				'./src/config.ts',
				'./src/postgres.ts',
				'./src/server/api/openapi/gen-spec.ts',
			],
			platform: 'node',
			tsconfig: true,
			plugins: [
				createEsmShim(),
				asciiChunksPlugin(),
				...(isWatchMode ? [backendDevServerPlugin()] : []),
			],
			transform: {
				define,
			},
			output: {
				keepNames: true,
				minify: !isWatchMode,
				sourcemap: true,
				dir: './built',
				cleanDir: !isWatchMode,
				format: 'esm',
			},
			watch: {
				include: ['src/**/*.{ts,js,mjs,cjs,tsx,json}'],
				clearScreen: false,
			},
			// ビルドの高速化のために、watchモードのときは外部モジュールは全てバンドルしないようにする
			external: isWatchMode ? /^(?!@\/|\0)[^.\/](?!:[\/\\])/ : externalModules,
		};
	}
});
