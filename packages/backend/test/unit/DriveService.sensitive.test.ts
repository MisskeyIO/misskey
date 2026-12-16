/*
 * SPDX-FileCopyrightText: syuilo and misskey-project
 * SPDX-License-Identifier: AGPL-3.0-only
 */

import { fileURLToPath } from 'node:url';
import { describe, expect, test, vi } from 'vitest';
import { DriveService } from '@/core/DriveService.js';
import { FileInfoService } from '@/core/FileInfoService.js';
import type { MiDriveFile } from '@/models/DriveFile.js';
import type { MiLocalUser } from '@/models/User.js';

const path = fileURLToPath(new URL('../resources/192.jpg', import.meta.url));
const localUser = { id: 'local-user', host: null } as MiLocalUser;

type Options = {
	userDefault?: boolean;
	roleForced?: boolean;
	autoSensitive?: boolean;
	instanceAutoSensitive?: boolean;
	detectedSensitive?: boolean;
};

function setup({ userDefault = false, roleForced = false, autoSensitive = false, instanceAutoSensitive = false, detectedSensitive = false }: Options = {}) {
	const fileInfoService = Object.create(FileInfoService.prototype) as FileInfoService;
	vi.spyOn(fileInfoService, 'getFileInfo').mockResolvedValue({
		size: 1,
		md5: 'md5',
		type: { mime: 'image/jpeg', ext: 'jpg' },
		width: 1,
		height: 1,
		orientation: undefined,
		blurhash: undefined,
		sensitive: detectedSensitive,
		porn: false,
		warnings: [],
	});
	const driveService = Object.assign(Object.create(DriveService.prototype), {
		meta: { sensitiveMediaDetection: 'all', setSensitiveFlagAutomatically: instanceAutoSensitive },
		fileInfoService,
		driveFilesRepository: { findOneBy: async () => null },
		userProfilesRepository: { findOneBy: async () => ({ alwaysMarkNsfw: userDefault, autoSensitive }) },
		userEntityService: {
			isLocalUser: (user: { host: string | null }) => user.host == null,
			isRemoteUser: (user: { host: string | null }) => user.host != null,
		},
		roleService: {
			getUserPolicies: async () => ({ alwaysMarkNsfw: roleForced, skipNsfwDetection: false }),
			isModerator: async () => true,
		},
		idService: { gen: () => 'file' },
		driveFileEntityService: { validateFileName: () => true, pack: async () => ({}) },
		registerLogger: { info: vi.fn(), debug: vi.fn(), succ: vi.fn(), error: vi.fn() },
		globalEventService: { publishMainStream: vi.fn(), publishDriveStream: vi.fn() },
		driveChart: { update: vi.fn() },
		perUserDriveChart: { update: vi.fn() },
	}) as DriveService;
	vi.spyOn(driveService as unknown as { save: (file: MiDriveFile) => Promise<MiDriveFile> }, 'save').mockImplementation(async file => file);
	return driveService;
}

async function upload(options: Options, args: { sensitive: boolean; ignoreAlwaysMarkNsfw?: boolean }) {
	const file = await setup(options).addFile({ user: localUser, path, name: 'image.jpg', force: true, ...args });
	return file.isSensitive;
}

describe('DriveService.addFile sensitive flag', () => {
	test.each([
		{ label: 'a client that does not opt out keeps the user default (third-party compatibility)', args: { sensitive: false }, expected: true },
		{ label: 'an explicit opt-out unmarks the file', args: { sensitive: false, ignoreAlwaysMarkNsfw: true }, expected: false },
		{ label: 'the opt-out flag does not unmark a file the client marked', args: { sensitive: true, ignoreAlwaysMarkNsfw: true }, expected: true },
	])('user default on: $label', async ({ args, expected }) => {
		expect(await upload({ userDefault: true }, args)).toBe(expected);
	});

	test.each([false, true])('role-enforced NSFW cannot be bypassed (user default: %s)', async userDefault => {
		expect(await upload({ userDefault, roleForced: true }, { sensitive: false, ignoreAlwaysMarkNsfw: true })).toBe(true);
	});

	test.each([
		{ label: 'the user auto-sensitive setting', options: { autoSensitive: true } },
		{ label: 'the instance auto-sensitive setting', options: { instanceAutoSensitive: true } },
	])('automatic detection via $label still marks the file after an opt-out', async ({ options }) => {
		expect(await upload({ userDefault: true, detectedSensitive: true, ...options }, { sensitive: false, ignoreAlwaysMarkNsfw: true })).toBe(true);
	});

	test('without the user default the client choice is used as is', async () => {
		expect(await upload({}, { sensitive: false })).toBe(false);
		expect(await upload({}, { sensitive: true })).toBe(true);
		expect(await upload({}, { sensitive: false, ignoreAlwaysMarkNsfw: true })).toBe(false);
	});
});
