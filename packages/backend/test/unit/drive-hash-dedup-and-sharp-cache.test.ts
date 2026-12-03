/*
 * SPDX-FileCopyrightText: syuilo and misskey-project
 * SPDX-License-Identifier: AGPL-3.0-only
 */

import { fileURLToPath } from 'node:url';
import sharp from 'sharp';
import { beforeEach, describe, expect, test, vi } from 'vitest';
import { DriveService } from '@/core/DriveService.js';
import { FileInfoService } from '@/core/FileInfoService.js';
import type { MiDriveFile } from '@/models/DriveFile.js';
import type { MiRemoteUser } from '@/models/User.js';

describe('Sharp operation cache', () => {
	test.each(['loadSharp', 'loadSharpBmp'] as const)('%s disables the cache on first use', async (loader) => {
		const previous = sharp.cache();
		sharp.cache(true);
		vi.resetModules();

		try {
			const loaders = await import('@/misc/lazy-runtime-libraries.js');
			await loaders[loader]();
			expect(sharp.cache()).toMatchObject({
				memory: { max: 0 },
				items: { max: 0 },
				files: { max: 0 },
			});
		} finally {
			sharp.cache({ memory: previous.memory.max, items: previous.items.max, files: previous.files.max });
		}
	});
});

describe('DriveService MD5 deduplication', () => {
	const path = fileURLToPath(new URL('../resources/emptyfile', import.meta.url));
	const md5 = 'd41d8cd98f00b204e9800998ecf8427e';
	const user = { id: 'user', host: 'remote.example' } as MiRemoteUser;
	let driveService: DriveService;
	let fileInfoService: FileInfoService;
	const findOneBy = vi.fn();
	const update = vi.fn();

	beforeEach(() => {
		findOneBy.mockReset().mockResolvedValue(null);
		update.mockReset().mockResolvedValue(undefined);
		fileInfoService = Object.create(FileInfoService.prototype) as FileInfoService;
		driveService = Object.assign(Object.create(DriveService.prototype) as DriveService, {
			fileInfoService,
			driveFilesRepository: {
				findOneBy,
				update,
				insertOne: async (file: MiDriveFile) => file,
			},
			meta: { sensitiveMediaDetection: 'none' },
			roleService: { getUserPolicies: async () => ({}) },
			userEntityService: { isLocalUser: () => false },
			userProfilesRepository: { findOneBy: async () => null },
			idService: { gen: () => 'new-file' },
			registerLogger: { info: vi.fn(), debug: vi.fn(), succ: vi.fn() },
			driveFileEntityService: { pack: async () => ({}) },
			globalEventService: { publishMainStream: vi.fn(), publishDriveStream: vi.fn() },
			driveChart: { update: vi.fn() },
			perUserDriveChart: { update: vi.fn() },
		});
	});

	test.each([
		{ sensitive: false, alreadySensitive: false, promote: false },
		{ sensitive: true, alreadySensitive: false, promote: true },
		{ sensitive: true, alreadySensitive: true, promote: false },
	])('returns a hash match without file inspection ($sensitive, $alreadySensitive)', async ({ sensitive, alreadySensitive, promote }) => {
		const matched = { id: 'matched', isSensitive: alreadySensitive };
		findOneBy.mockResolvedValue(matched);
		const getFileInfo = vi.spyOn(fileInfoService, 'getFileInfo');

		await expect(driveService.addFile({ user, path, sensitive })).resolves.toBe(matched);

		expect(findOneBy).toHaveBeenCalledExactlyOnceWith({ md5, userId: user.id });
		expect(getFileInfo).not.toHaveBeenCalled();
		expect(matched.isSensitive).toBe(alreadySensitive || promote);
		if (promote) {
			expect(update).toHaveBeenCalledExactlyOnceWith({ id: matched.id }, { isSensitive: true });
		} else {
			expect(update).not.toHaveBeenCalled();
		}
	});

	test.each([
		{ label: 'MD5 miss', owner: user, force: false, lookup: true, precomputedMd5: md5 },
		{ label: 'forced upload', owner: user, force: true, lookup: false, precomputedMd5: md5 },
		{ label: 'ownerless upload', owner: null, force: false, lookup: false, precomputedMd5: undefined },
	])('hashes once and inspects the file on $label', async ({ owner, force, lookup, precomputedMd5 }) => {
		const calcHash = vi.spyOn(fileInfoService, 'calcHash');
		const getFileInfo = vi.spyOn(fileInfoService, 'getFileInfo');

		await expect(driveService.addFile({ user: owner, path, force, isLink: true })).resolves.toMatchObject({
			id: 'new-file',
			md5,
		});

		expect(findOneBy).toHaveBeenCalledTimes(lookup ? 1 : 0);
		if (lookup) {
			expect(findOneBy).toHaveBeenCalledBefore(getFileInfo);
		}
		expect(getFileInfo).toHaveBeenCalledExactlyOnceWith(path, expect.objectContaining({ precomputedMd5 }));
		expect(calcHash).toHaveBeenCalledExactlyOnceWith(path);
	});

	test('propagates missing file errors before checking for a match', async () => {
		const getFileInfo = vi.spyOn(fileInfoService, 'getFileInfo');

		await expect(driveService.addFile({ user, path: path + '.missing' })).rejects.toMatchObject({ code: 'ENOENT' });

		expect(findOneBy).not.toHaveBeenCalled();
		expect(getFileInfo).not.toHaveBeenCalled();
	});
});
