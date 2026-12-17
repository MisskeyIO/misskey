/*
 * SPDX-FileCopyrightText: syuilo and misskey-project
 * SPDX-License-Identifier: AGPL-3.0-only
 */

import 'reflect-metadata';
import { EventEmitter } from 'node:events';
import { CleanupFollowNotificationsError, cleanupFollowNotificationsUsage, parseCleanupFollowNotificationsArgs } from '@/cli/cleanup-follow-notifications.js';

process.title = 'Misskey Cli';

Error.stackTraceLimit = Infinity;
EventEmitter.defaultMaxListeners = 128;

const command = process.argv[2] ?? 'help';

if (command === 'cleanup-follow-notifications') {
	const controller = new AbortController();
	const abort = () => controller.abort();
	process.on('SIGINT', abort);
	process.on('SIGTERM', abort);

	try {
		const options = parseCleanupFollowNotificationsArgs(process.argv.slice(3));
		const { runCleanupFollowNotifications } = await import('@/cli/run-cleanup-follow-notifications.js');
		const summary = await runCleanupFollowNotifications(options, controller.signal);
		controller.signal.throwIfAborted();
		console.log(JSON.stringify(summary));
	} catch (error) {
		if (error instanceof CleanupFollowNotificationsError) {
			if (error.counts) console.log(JSON.stringify(error.counts));
			console.error(error.message);
		} else {
			console.error(controller.signal.aborted ? 'Follow notification cleanup interrupted.' : 'Follow notification cleanup failed while loading the cleanup command.');
		}
		process.exitCode = 1;
	} finally {
		process.off('SIGINT', abort);
		process.off('SIGTERM', abort);
	}
} else if (command === 'help') {
	console.log('Available commands:');
	console.log('  help - Displays this help message');
	console.log('  reset-captcha - Resets the captcha');
	console.log('  ' + cleanupFollowNotificationsUsage);
	console.log('    Count matching follow notifications by default. Apply requires a new backup file.');
} else if (command === 'ping' || command === 'reset-captcha') {
	const { NestFactory } = await import('@nestjs/core');
	const { NestLogger } = await import('@/NestLogger.js');
	const { CommandModule } = await import('@/cli/CommandModule.js');
	const { CommandService } = await import('@/cli/CommandService.js');
	const app = await NestFactory.createApplicationContext(CommandModule, {
		logger: new NestLogger(),
	});
	const commandService = app.get(CommandService);
	if (command === 'ping') {
		await commandService.ping();
	} else {
		await commandService.resetCaptcha();
		console.log('Captcha has been reset.');
	}
	process.exit(0);
} else {
	console.error(`Unrecognized command: ${command}`);
	console.error('Use "help" to see available commands.');
	process.exitCode = 1;
}
