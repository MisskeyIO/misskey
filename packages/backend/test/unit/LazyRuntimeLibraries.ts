/*
 * SPDX-FileCopyrightText: syuilo and misskey-project
 * SPDX-License-Identifier: AGPL-3.0-only
 */

import { resolve } from 'node:path';
import { createRequire } from 'node:module';
import { buffer } from 'node:stream/consumers';
import { describe, expect, test } from 'vitest';
import { ImageProcessingService } from '@/core/ImageProcessingService.js';
import {
	loadArchiver,
	loadFFmpeg,
	loadNodemailer,
	loadQRCode,
	loadS3,
	loadS3HttpHandler,
	loadS3Upload,
	loadSharp,
	loadSharpBmp,
	loadWebPush,
} from '@/misc/lazy-runtime-libraries.js';

describe('lazy runtime libraries', () => {
	test.each([
		['S3', loadS3],
		['S3 upload', loadS3Upload],
		['S3 HTTP handler', loadS3HttpHandler],
		['Sharp', loadSharp],
		['Sharp BMP', loadSharpBmp],
		['Nodemailer', loadNodemailer],
		['Web Push', loadWebPush],
		['FFmpeg', loadFFmpeg],
		['QRCode', loadQRCode],
		['Archiver', loadArchiver],
	] as const)('%s shares its first load and caches the result', async (_name, load) => {
		const pending = load();
		expect(load()).toBe(pending);
		await expect(pending).resolves.toBeDefined();
		expect(load()).toBe(pending);
	});

	test('S3 uses the same client and commands as the SDK', async () => {
		const [client, upload, handler] = await Promise.all([loadS3(), loadS3Upload(), loadS3HttpHandler()]);
		const require = createRequire(import.meta.url);
		expect(client.S3Client).toBe(require('@aws-sdk/client-s3').S3Client);
		expect(client.DeleteObjectCommand).toBe(require('@aws-sdk/client-s3').DeleteObjectCommand);
		expect(upload.Upload).toBe(require('@aws-sdk/lib-storage').Upload);
		expect(handler.NodeHttpHandler).toBe(require('@smithy/node-http-handler').NodeHttpHandler);
	});

	test('Sharp returns a resized WebP stream', async () => {
		const sharp = await loadSharp();
		const path = resolve(import.meta.dirname, '../resources/192.png');
		const { data, type, ext } = await new ImageProcessingService().convertToWebpStream(path, 32, 32);
		expect({ type, ext }).toEqual({ type: 'image/webp', ext: 'webp' });
		expect(await sharp(await buffer(data)).metadata()).toMatchObject({ format: 'webp', width: 32, height: 32 });
	});

	test('the BMP reader decodes a 24-bit pixel', async () => {
		// 1 × 1 Windows BMP with a red pixel and row padding.
		const bmp = Buffer.from(
			'424d3a0000000000000036000000280000000100000001000000010018000000000004000000000000000000000000000000000000000000ff00',
			'hex',
		);
		const { sharpBmp } = await loadSharpBmp();
		const image = await sharpBmp(bmp, 'image/bmp');
		expect(await image.removeAlpha().raw().toBuffer()).toEqual(Buffer.from([255, 0, 0]));
	});

	test('Nodemailer sends a message through a stream transport', async () => {
		const { createTransport } = await loadNodemailer();
		const transport = createTransport({ streamTransport: true, buffer: true });
		const result = await transport.sendMail({
			from: 'from@example.net',
			to: 'to@example.net',
			subject: 'Test subject',
			text: 'Test message',
		});
		expect(result.envelope).toEqual({ from: 'from@example.net', to: ['to@example.net'] });
		expect(result.message.toString()).toContain('Subject: Test subject\r\n');
	});

	test('Web Push builds an encrypted notification request', async () => {
		const push = await loadWebPush();
		const vapidKeys = push.generateVAPIDKeys();
		const endpoint = 'https://push.example.net/subscription';
		const payload = '{"type":"readAllNotifications"}';
		const request = push.generateRequestDetails({
			endpoint,
			keys: { p256dh: push.generateVAPIDKeys().publicKey, auth: Buffer.alloc(16, 1).toString('base64url') },
		}, payload, {
			vapidDetails: { subject: 'https://misskey.example.net', ...vapidKeys },
		});
		expect(request).toMatchObject({ endpoint, method: 'POST' });
		expect(request.headers.Authorization).toMatch(/^vapid /);
		expect(request.body.length).toBeGreaterThan(Buffer.byteLength(payload));
	});

	test('FFmpeg can create a command and exposes ffprobe', async () => {
		const FFmpeg = await loadFFmpeg();
		expect(FFmpeg({ source: 'input.mp4' })).toBeInstanceOf(FFmpeg);
		expect(FFmpeg.ffprobe).toEqual(expect.any(Function));
	});

	test('QRCode encodes an authenticator URL as a PNG data URL', async () => {
		const { toDataURL } = await loadQRCode();
		const url = await toDataURL('otpauth://totp/example?secret=JBSWY3DPEHPK3PXP');
		expect(url).toMatch(/^data:image\/png;base64,iVBORw0KGgo/);
	});

	test('Archiver writes a ZIP with the supplied entry', async () => {
		const { ZipArchive } = await loadArchiver();
		const archive = new ZipArchive({ zlib: { level: 0 } });
		const output = buffer(archive);
		archive.append('{"metaVersion":2}', { name: 'meta.json' });
		await archive.finalize();
		const zip = await output;
		expect(zip.readUInt32LE()).toBe(0x04034b50);
		expect(zip.includes('meta.json')).toBe(true);
		expect(zip.includes('{"metaVersion":2}')).toBe(true);
	});
});
