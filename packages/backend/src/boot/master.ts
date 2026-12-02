/*
 * SPDX-FileCopyrightText: syuilo and misskey-project
 * SPDX-License-Identifier: AGPL-3.0-only
 */

import * as fs from 'node:fs';
import { once } from 'node:events';
import * as os from 'node:os';
import cluster from 'node:cluster';
import chalk from 'chalk';
import chalkTemplate from 'chalk-template';
import Logger from '@/logger.js';
import { loadConfig } from '@/config.js';
import type { Config } from '@/config.js';
import { configureLogging, shutdownLogging } from '@/logging/logging-runtime.js';
import type { LogFormat } from '@/logging/types.js';
import { envOption } from '@/env.js';
import { initTelemetry, shutdownTelemetry } from '@/core/telemetry/telemetry-registry.js';
import { hasDedicatedServer, initExtraThreadPool, jobQueue, launchDedicatedServer, server } from './common.js';
import { installShutdownSignalHandlers } from './shutdown-handler.js';
import type { ShutdownTask } from './shutdown-handler.js';

const logger = new Logger('core', 'cyan');
const bootLogger = logger.createSubLogger('boot', 'magenta');

const themeColor = chalk.hex('#86b300');

/** 起動時の案内を、選択されたログ形式に合わせて出力します。 */
function greet(props: { version: string; format: LogFormat }) {
	if (!envOption.quiet && props.format === 'json') {
		// JSONモードでは生のコンソール出力を避け、各案内を1件ずつ構造化ログにします。
		bootLogger.info('Welcome to Misskey!');
		bootLogger.info(`Misskey v${props.version}`, null, true);
		bootLogger.info('Misskey is an open-source decentralized microblogging platform.');
		bootLogger.info('If you like Misskey, please consider donating to support dev. https://misskey-hub.net/docs/donate/');
		return;
	}

	if (!envOption.quiet) {
		//#region Misskey logo
		const v = `v${props.version}`;
		console.log(themeColor('  _____ _         _           '));
		console.log(themeColor(' |     |_|___ ___| |_ ___ _ _ '));
		console.log(themeColor(' | | | | |_ -|_ -| \'_| -_| | |'));
		console.log(themeColor(' |_|_|_|_|___|___|_,_|___|_  |'));
		console.log(' ' + chalk.gray(v) + themeColor('                        |___|\n'.substring(v.length)));
		//#endregion

		console.log(' Misskey is an open-source decentralized microblogging platform.');
		console.log(chalk.rgb(255, 136, 0)(' If you like Misskey, please consider donating to support dev. https://misskey-hub.net/docs/donate/'));

		console.log('');
		console.log(chalkTemplate`--- ${os.hostname()} {gray (PID: ${process.pid.toString()})} ---`);
	}

	bootLogger.info('Welcome to Misskey!');
	bootLogger.info(`Misskey v${props.version}`, { version: props.version, hostname: os.hostname(), pid: process.pid }, true);
}

/**
 * Init master process
 */
export async function masterMain() {
	let config!: Config;

	// initialize app
	try {
		config = loadConfigBoot();
		logger.info(`Start main process... pid: ${process.pid}`);
		bootLogger.createSubLogger('config').succ('Loaded');
		greet({ version: config.version, format: config.logging?.format ?? 'pretty' });
		showEnvironment();
		showNodejsVersion();
		//await connectDb();
		if (config.pidFile) fs.writeFileSync(config.pidFile, process.pid.toString());
	} catch (e) {
		bootLogger.error('Fatal error occurred during initialization', { error: e }, true);
		process.exit(1);
	}

	bootLogger.succ('Misskey initialized');

	initExtraThreadPool(config);

	try {
		await initTelemetry(config);
	} catch (e) {
		bootLogger.error(e instanceof Error ? e : new Error(String(e)), null, true);
		process.exit(1);
	}
	let dedicatedServer: Promise<ShutdownTask> | undefined;
	installShutdownSignalHandlers({
		shutdownTasks: [
			async () => {
				if (dedicatedServer) {
					await (await dedicatedServer)();
				} else if (hasDedicatedServer && !envOption.disableClustering) {
					await Promise.all(Object.values(cluster.workers ?? {}).map(async worker => {
						if (!worker || worker.isDead()) return;
						const exited = once(worker, 'exit');
						worker.process.kill('SIGTERM');
						await exited;
					}));
				}
			},
			shutdownTelemetry,
			shutdownLogging,
		],
		onRegistered: message => bootLogger.info(message),
	});

	bootLogger.info(
		`mode: [disableClustering: ${envOption.disableClustering}, onlyServer: ${envOption.onlyServer}, onlyQueue: ${envOption.onlyQueue}, onlyStreaming: ${envOption.onlyStreaming}]`,
	);

	try {
		if (envOption.disableClustering) {
			if (hasDedicatedServer) {
				dedicatedServer = launchDedicatedServer(config);
				await dedicatedServer;
			} else {
				if (!envOption.onlyQueue) await server();
				if (!envOption.onlyServer) await jobQueue();
			}
		} else {
			if (!envOption.onlyServer && !envOption.onlyQueue && !envOption.onlyStreaming) await server();
			if (envOption.onlyStreaming && config.socket) fs.rmSync(config.socket, { force: true });
			await spawnWorkers(config.clusterLimit);
		}
	} catch (error) {
		bootLogger.error(error as Error, null, true);
		process.exit(1);
	}

	if (envOption.onlyQueue) {
		bootLogger.succ(envOption.healthCheckPort === undefined ? 'Queue started' : `Queue started with health checks on port ${envOption.healthCheckPort}`, null, true);
	} else {
		bootLogger.succ(config.socket ? `Now listening on socket ${config.socket} on ${config.url}` : `Now listening on port ${config.port} on ${config.url}`, null, true);
	}
}

function showEnvironment(): void {
	const env = process.env.NODE_ENV;
	const logger = bootLogger.createSubLogger('env');
	logger.info(typeof env === 'undefined' ? 'NODE_ENV is not set' : `NODE_ENV: ${env}`);

	if (env !== 'production') {
		logger.warn('The environment is not in production mode.');
		logger.warn('DO NOT USE FOR PRODUCTION PURPOSE!', null, true);
	}
}

function showNodejsVersion(): void {
	const nodejsLogger = bootLogger.createSubLogger('nodejs');

	nodejsLogger.info(`Version ${process.version} detected.`);
}

/** 設定を読み込み、成功時に後続のログ出力形式を適用します。 */
function loadConfigBoot(): Config {
	const configLogger = bootLogger.createSubLogger('config');
	let config;

	try {
		config = loadConfig();
		configureLogging(config.logging);
	} catch (exception) {
		if (typeof exception === 'string') {
			configLogger.error(exception, null, true);
			process.exit(1);
		} else if ((exception as NodeJS.ErrnoException | null | undefined)?.code === 'ENOENT') {
			configLogger.error('Configuration file not found', null, true);
			process.exit(1);
		}
		throw exception;
	}

	return config;
}

/*
async function connectDb(): Promise<void> {
	const dbLogger = bootLogger.createSubLogger('db');

	// Try to connect to DB
	try {
		dbLogger.info('Connecting...');
		await initDb();
		const v = await db.query('SHOW server_version').then(x => x[0].server_version);
		dbLogger.succ(`Connected: v${v}`);
	} catch (err) {
		dbLogger.error('Cannot connect', null, true);
		dbLogger.error(err);
		process.exit(1);
	}
}
*/

async function spawnWorkers(limit = 1) {
	const workers = Math.min(limit, os.cpus().length);
	bootLogger.info(`Starting ${workers} worker${workers === 1 ? '' : 's'}...`);
	await Promise.all([...Array(workers)].map(spawnWorker));
	bootLogger.succ('All workers started');
}

function spawnWorker(): Promise<void> {
	return new Promise(res => {
		const worker = cluster.fork();
		worker.on('message', message => {
			if (message === 'listenFailed') {
				bootLogger.error('A worker failed to start. See the worker logs for details.');
				process.exit(1);
			}
			if (message !== 'ready') return;
			res();
		});
	});
}
