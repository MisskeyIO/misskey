/*
 * SPDX-FileCopyrightText: syuilo and misskey-project
 * SPDX-License-Identifier: AGPL-3.0-only
 */

import { fileURLToPath } from 'node:url';
import { beforeEach, describe, expect, test, vi } from 'vitest';
import { ApImageService } from '@/core/activitypub/models/ApImageService.js';
import type { IObject } from '@/core/activitypub/type.js';
import { DriveService } from '@/core/DriveService.js';
import { FileInfoService } from '@/core/FileInfoService.js';
import { DriveFileEntityService } from '@/core/entities/DriveFileEntityService.js';
import { createTemp } from '@/misc/create-temp.js';
import type { MiDriveFile } from '@/models/DriveFile.js';
import type { MiRemoteUser } from '@/models/User.js';

vi.mock('@/misc/create-temp.js', async (importOriginal) => ({
	...await importOriginal<typeof import('@/misc/create-temp.js')>(),
	createTemp: vi.fn(),
}));

const path = fileURLToPath(new URL('../../test/resources/192.jpg', import.meta.url));
const md5 = '8c9ed0677dd2b8f9f7472c3af247e5e3';
const url = 'https://remote.example/image.jpg';
const user = { id: 'remote-user', host: 'remote.example', isSuspended: false } as MiRemoteUser;
const remoteLink = { user, url, uri: url, isLink: true };
const suppliedBlurhash = '000000';

function image(blurhash: unknown, fields: Partial<IObject> = {}) {
	return { type: 'Image', url, blurhash, ...fields };
}

function setup(cacheRemoteFiles = false) {
	const logger = { info: vi.fn(), debug: vi.fn(), succ: vi.fn(), error: vi.fn() };
	const meta = { cacheRemoteFiles, cacheRemoteSensitiveFiles: false, proxyRemoteFiles: true, sensitiveMediaDetection: 'none' };
	const config = { url: 'https://local.example', mediaProxy: 'https://local.example/proxy' };
	const cleanup = vi.fn();
	vi.mocked(createTemp).mockResolvedValue([path, cleanup]);
	const downloadUrl = vi.fn().mockResolvedValue({ filename: 'image.jpg' });
	const findOneBy = vi.fn().mockResolvedValue(null);
	const update = vi.fn().mockResolvedValue(undefined);
	const insertOne = vi.fn(async (file: MiDriveFile) => file);
	const repository = { findOneBy, update, insertOne };

	const fileInfoService = Object.create(FileInfoService.prototype) as FileInfoService;
	const driveFileEntityService = Object.assign(Object.create(DriveFileEntityService.prototype), {
		config,
		meta,
	}) as DriveFileEntityService;
	const save = vi.fn(async (file: MiDriveFile, _path: string, name: string, type: string, hash: string, size: number) =>
		Object.assign(file, { name, type, md5: hash, size }));
	const driveService = Object.assign(Object.create(DriveService.prototype), {
		meta,
		fileInfoService,
		driveFilesRepository: repository,
		userProfilesRepository: { findOneBy: async () => ({ alwaysMarkNsfw: false }) },
		userEntityService: { isLocalUser: (owner: { host: string | null }) => owner.host == null },
		roleService: {
			getUserPolicies: async () => ({ uploadableFileTypes: ['image/*'], driveCapacityMb: 10, maxFileSizeMb: 10 }),
			isModerator: async () => true,
		},
		idService: { gen: () => 'file' },
		downloadService: { downloadUrl },
		driveFileEntityService: {
			validateFileName: driveFileEntityService.validateFileName,
			pack: async () => ({}),
			calcDriveUsageOf: async () => 0,
		},
		registerLogger: logger,
		downloaderLogger: logger,
		globalEventService: { publishMainStream: vi.fn(), publishDriveStream: vi.fn() },
		driveChart: { update: vi.fn() },
		perUserDriveChart: { update: vi.fn() },
		pendingRemoteLinks: new Map(),
	}) as DriveService;
	vi.spyOn(driveService as unknown as { save: typeof save }, 'save').mockImplementation(save);
	const apImageService = new ApImageService(...[
		meta,
		repository,
		{ createResolver: async () => ({ resolve: async (value: unknown) => value }) },
		driveService,
		{ logger },
	] as unknown as ConstructorParameters<typeof ApImageService>);

	const calcHash = vi.spyOn(fileInfoService, 'calcHash');
	const getFileInfo = vi.spyOn(fileInfoService, 'getFileInfo');
	const getBlurhash = vi.spyOn(fileInfoService as unknown as { getBlurhash: (path: string, mime: string) => Promise<string> }, 'getBlurhash');
	return { driveService, fileInfoService, apImageService, driveFileEntityService, meta, downloadUrl, cleanup, findOneBy, update, insertOne, calcHash, getFileInfo, getBlurhash, save };
}

describe('DriveService remote link uploads', () => {
	beforeEach(() => {
		vi.mocked(createTemp).mockReset();
	});

	test('shares an overlapping upload and still redownloads a later reference for MD5 reuse and sensitivity promotion', async () => {
		const { driveService, downloadUrl, cleanup, findOneBy, update, insertOne, calcHash, getFileInfo } = setup();
		const [file, reused] = await Promise.all([
			driveService.uploadFromUrl(remoteLink),
			driveService.uploadFromUrl(remoteLink),
		]);

		expect(reused).toBe(file);
		expect(downloadUrl).toHaveBeenCalledExactlyOnceWith(url, path);
		expect(calcHash).toHaveBeenCalledExactlyOnceWith(path);
		expect(getFileInfo).toHaveBeenCalledOnce();
		expect(insertOne).toHaveBeenCalledOnce();
		expect(cleanup).toHaveBeenCalledOnce();

		findOneBy.mockResolvedValue(file);
		await expect(driveService.uploadFromUrl({ ...remoteLink, sensitive: true })).resolves.toBe(file);
		expect(downloadUrl).toHaveBeenCalledTimes(2);
		expect(calcHash).toHaveBeenCalledTimes(2);
		expect(findOneBy).toHaveBeenLastCalledWith({ md5, userId: user.id });
		expect(getFileInfo).toHaveBeenCalledOnce();
		expect(update).toHaveBeenCalledExactlyOnceWith({ id: file.id }, { isSensitive: true });
		expect(file.isSensitive).toBe(true);
	});

	test('inspects changed content served later at the same URL', async () => {
		const { driveService, cleanup, downloadUrl } = setup();
		const png = fileURLToPath(new URL('../../test/resources/192.png', import.meta.url));
		const args = { ...remoteLink, remoteBlurhash: suppliedBlurhash };

		await expect(driveService.uploadFromUrl(args)).resolves.toMatchObject({ type: 'image/jpeg', md5 });
		vi.mocked(createTemp).mockResolvedValue([png, cleanup]);

		const replacement = await driveService.uploadFromUrl(args);
		expect(replacement.type).toBe('image/png');
		expect(replacement.md5).not.toBe(md5);
		expect(downloadUrl).toHaveBeenCalledTimes(2);
	});

	test.each([
		{ user: { ...user, id: 'another-user' } },
		{ url: 'https://remote.example/other.jpg', uri: 'https://remote.example/other.jpg' },
		{ sensitive: true },
		{ comment: 'another caption' },
		{ remoteBlurhash: suppliedBlurhash },
		{ force: true },
		{ isLink: false },
		{ uri: null },
		{ folderId: 'folder' },
		{ requestIp: '192.0.2.1' },
		{ requestHeaders: { 'user-agent': 'test' } },
	])('keeps overlapping requests with different upload inputs independent (%j)', async (overrides) => {
		const { driveService, downloadUrl } = setup();
		vi.mocked(downloadUrl).mockRejectedValue(new Error('download failed'));

		const outcomes = await Promise.allSettled([
			driveService.uploadFromUrl(remoteLink),
			driveService.uploadFromUrl({ ...remoteLink, ...overrides }),
		]);

		expect(outcomes.map(outcome => outcome.status)).toEqual(['rejected', 'rejected']);
		expect(downloadUrl).toHaveBeenCalledTimes(2);
	});

	test('shares a download failure and retries the same URL after cleanup', async () => {
		const { driveService, downloadUrl, cleanup } = setup();
		const failure = new Error('download failed');
		downloadUrl.mockRejectedValueOnce(failure);

		const outcomes = await Promise.allSettled([
			driveService.uploadFromUrl(remoteLink),
			driveService.uploadFromUrl(remoteLink),
		]);

		expect(outcomes).toEqual([
			{ status: 'rejected', reason: failure },
			{ status: 'rejected', reason: failure },
		]);
		expect(downloadUrl).toHaveBeenCalledOnce();
		expect(cleanup).toHaveBeenCalledOnce();
		await expect(driveService.uploadFromUrl(remoteLink)).resolves.toMatchObject({ md5 });
		expect(downloadUrl).toHaveBeenCalledTimes(2);
		expect(cleanup).toHaveBeenCalledTimes(2);
	});

	test('uses a valid ActivityPub BlurHash and preserves inspected metadata and proxy URLs', async () => {
		const { apImageService, driveFileEntityService, getBlurhash, calcHash } = setup(true);

		const file = await apImageService.resolveImage(user, image(suppliedBlurhash, {
			type: 'Document', width: 1, height: 2, mediaType: 'image/png', sensitive: true,
		}));

		expect(file).toMatchObject({
			uri: url,
			url,
			type: 'image/jpeg',
			properties: { width: 192, height: 192 },
			blurhash: suppliedBlurhash,
			isSensitive: true,
			isLink: true,
			size: 0,
			md5,
		});
		expect(getBlurhash).not.toHaveBeenCalled();
		expect(calcHash).toHaveBeenCalledExactlyOnceWith(path);
		expect(driveFileEntityService.getPublicUrl(file!)).toBe(`https://local.example/files/${file!.webpublicAccessKey}`);
		expect(driveFileEntityService.getPublicUrl(file!, { mode: 'avatar' })).toContain('/proxy/avatar/');
		expect(driveFileEntityService.getThumbnailUrl(file!)).toContain('/proxy/static/');
	});

	test.each([
		undefined,
		123,
		'0000000',
		'00000!',
		'~' + '0'.repeat(65),
		'|' + '0'.repeat(167),
	])('generates the usual BlurHash when the supplied value is missing or invalid (%j)', async (blurhash) => {
		const { apImageService, getBlurhash } = setup();

		const file = await apImageService.resolveImage(user, image(blurhash));

		expect(file?.blurhash).toHaveLength(54);
		expect(getBlurhash).toHaveBeenCalledExactlyOnceWith(path, 'image/jpeg');
	});

	test('does not use a supplied BlurHash to bypass image dimension limits', async () => {
		const { apImageService, cleanup, getBlurhash } = setup();
		const oversized = fileURLToPath(new URL('../../test/resources/25000x25000.png', import.meta.url));
		vi.mocked(createTemp).mockResolvedValue([oversized, cleanup]);

		await expect(apImageService.resolveImage(user, image(suppliedBlurhash)))
			.resolves.toMatchObject({ type: 'application/octet-stream', blurhash: null });
		expect(getBlurhash).not.toHaveBeenCalled();
	});

	test('runs configured sensitivity detection independently of the supplied BlurHash', async () => {
		const { apImageService, meta, fileInfoService, getBlurhash } = setup();
		meta.sensitiveMediaDetection = 'all';
		const detectSensitivity = vi.spyOn(fileInfoService as unknown as {
			detectSensitivity: () => Promise<[boolean, boolean]>;
		}, 'detectSensitivity').mockResolvedValue([true, false]);

		await expect(apImageService.resolveImage(user, image(suppliedBlurhash))).resolves.toMatchObject({ maybeSensitive: true });

		expect(detectSensitivity).toHaveBeenCalledExactlyOnceWith(path, 'image/jpeg', 0.5, 0.75, false);
		expect(getBlurhash).not.toHaveBeenCalled();
	});

	test('generates and stores metadata for a cached remote image and a local upload', async () => {
		const { driveService, apImageService, getBlurhash, calcHash, save } = setup(true);

		await expect(apImageService.resolveImage(user, image(suppliedBlurhash)))
			.resolves.toMatchObject({ isLink: false, size: 5131, md5, blurhash: expect.stringMatching(/^.{54}$/) });
		await expect(driveService.addFile({ user: { id: 'local-user', host: null }, path, name: 'local.jpg' }))
			.resolves.toMatchObject({ isLink: false, size: 5131, md5, blurhash: expect.stringMatching(/^.{54}$/) });

		expect(getBlurhash).toHaveBeenCalledTimes(2);
		expect(calcHash).toHaveBeenCalledTimes(2);
		expect(save).toHaveBeenCalledTimes(2);
	});
});
