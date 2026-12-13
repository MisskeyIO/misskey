/*
 * SPDX-FileCopyrightText: syuilo and misskey-project
 * SPDX-License-Identifier: AGPL-3.0-only
 */

import { expect, test, vi } from 'vitest';
import { PushNotificationService } from '@/core/PushNotificationService.js';
import { LoggerService } from '@/core/LoggerService.js';
import { loadWebPush } from '@/misc/lazy-runtime-libraries.js';
import type { Config } from '@/config.js';
import type { MiMeta, SwSubscriptionsRepository } from '@/models/_.js';
import type { Redis } from 'ioredis';

vi.mock('@/misc/lazy-runtime-libraries.js', () => ({
	loadWebPush: vi.fn(),
}));

test('logs a failed Web Push load and resolves for fire-and-forget callers', async () => {
	const error = new Error('Web Push failed to load');
	vi.mocked(loadWebPush).mockRejectedValueOnce(error);

	const loggerService = new LoggerService();
	const logger = loggerService.getLogger('web-push');
	const logError = vi.spyOn(logger, 'error').mockImplementation(() => {});
	vi.spyOn(loggerService, 'getLogger').mockReturnValue(logger);
	const service = new PushNotificationService(
		{ url: 'https://misskey.example.net' } as Config,
		{ enableServiceWorker: true, swPublicKey: 'public', swPrivateKey: 'private' } as MiMeta,
		{} as Redis,
		{} as SwSubscriptionsRepository,
		loggerService,
	);

	try {
		await expect(service.pushNotification('user', 'readAllNotifications', undefined)).resolves.toBeUndefined();
		expect(logError).toHaveBeenCalledWith('Failed to process Web Push notification', { error });
	} finally {
		service.dispose();
	}
});
