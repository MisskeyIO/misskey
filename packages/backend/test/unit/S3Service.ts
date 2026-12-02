/*
 * SPDX-FileCopyrightText: syuilo and misskey-project
 * SPDX-License-Identifier: AGPL-3.0-only
 */

process.env.NODE_ENV = 'test';

import { once } from 'node:events';
import { createReadStream } from 'node:fs';
import { afterAll, beforeAll, beforeEach, describe, test, expect, vi } from 'vitest';
import { Test } from '@nestjs/testing';
import {
	CompleteMultipartUploadCommand,
	CreateMultipartUploadCommand,
	PutObjectCommand,
	S3Client,
	UploadPartCommand,
} from '@aws-sdk/client-s3';
import { Upload } from '@aws-sdk/lib-storage';
import { mockClient } from 'aws-sdk-client-mock';
import { GlobalModule } from '@/GlobalModule.js';
import { CoreModule } from '@/core/CoreModule.js';
import { S3Service } from '@/core/S3Service.js';
import { MiMeta } from '@/models/_.js';
import type { TestingModule } from '@nestjs/testing';

describe('S3Service', () => {
	let app: TestingModule;
	let s3Service: S3Service;
	// aws-sdk-client-mockの型定義と@aws-sdk/client-s3の型定義が一致しないので、一時的な処置
	const s3Mock = mockClient(S3Client);

	beforeAll(async () => {
		app = await Test.createTestingModule({
			imports: [GlobalModule, CoreModule],
			providers: [S3Service],
		}).compile();
		app.enableShutdownHooks();
		s3Service = app.get<S3Service>(S3Service);
	});

	beforeEach(async () => {
		s3Mock.reset();
	});

	afterAll(async () => {
		await app.close();
	});

	describe('upload', () => {
		test('upload a file', async () => {
			s3Mock.on(PutObjectCommand).resolves({});

			await s3Service.upload({ objectStorageRegion: 'us-east-1' } as MiMeta, {
				Bucket: 'fake',
				Key: 'fake',
				Body: 'x',
			});
		});

		test('does not open the file while S3 initializes or if initialization fails', async () => {
			const error = new Error('S3 SDK failed to load');
			const client = Promise.withResolvers<S3Client>();
			vi.spyOn(s3Service, 'getS3Client').mockReturnValueOnce(client.promise);
			const openStream = vi.fn(() => createReadStream(new URL('../resources/192.png', import.meta.url)));

			const upload = s3Service.upload({} as MiMeta, { Bucket: 'fake', Key: 'fake', Body: openStream });
			await new Promise<void>(resolve => setImmediate(resolve));
			expect(openStream).not.toHaveBeenCalled();
			client.reject(error);
			await expect(upload).rejects.toBe(error);
			expect(openStream).not.toHaveBeenCalled();
		});

		test('rejects cleanly when the file cannot be opened', async () => {
			await expect(s3Service.upload({} as MiMeta, {
				Bucket: 'fake',
				Key: 'fake',
				Body: () => createReadStream(new URL('../resources/missing-upload-file', import.meta.url)),
			})).rejects.toMatchObject({ code: 'ENOENT' });
			expect(s3Mock.calls()).toHaveLength(0);
		});

		test('closes the file when the SDK fails before consuming it', async () => {
			const error = new Error('S3 upload failed');
			vi.spyOn(Upload.prototype, 'done').mockRejectedValueOnce(error);
			let closed: Promise<unknown> | undefined;

			await expect(s3Service.upload({} as MiMeta, {
				Bucket: 'fake',
				Key: 'fake',
				Body: () => {
					const stream = createReadStream(new URL('../resources/192.png', import.meta.url));
					closed = once(stream, 'close');
					return stream;
				},
			})).rejects.toBe(error);

			await expect(closed).resolves.toEqual([]);
		});

		test('upload a large file', async () => {
			s3Mock.on(CreateMultipartUploadCommand).resolves({ UploadId: '1' });
			s3Mock.on(UploadPartCommand).resolves({ ETag: '1' });
			s3Mock.on(CompleteMultipartUploadCommand).resolves({ Bucket: 'fake', Key: 'fake' });

			await s3Service.upload({} as MiMeta, {
				Bucket: 'fake',
				Key: 'fake',
				Body: 'x'.repeat(8 * 1024 * 1024 + 1), // デフォルトpartSizeにしている 8 * 1024 * 1024 を越えるサイズ
			});
		});

		test('upload a file error', async () => {
			s3Mock.on(PutObjectCommand).rejects({ name: 'Fake Error' });

			await expect(s3Service.upload({ objectStorageRegion: 'us-east-1' } as MiMeta, {
				Bucket: 'fake',
				Key: 'fake',
				Body: 'x',
			})).rejects.toThrow(Error);
		});

		test('upload a large file error', async () => {
			s3Mock.on(UploadPartCommand).rejects();

			await expect(s3Service.upload({} as MiMeta, {
				Bucket: 'fake',
				Key: 'fake',
				Body: 'x'.repeat(8 * 1024 * 1024 + 1), // デフォルトpartSizeにしている 8 * 1024 * 1024 を越えるサイズ
			})).rejects.toThrow(Error);
		});
	});
});
