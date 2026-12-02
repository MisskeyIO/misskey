/*
 * SPDX-FileCopyrightText: syuilo and misskey-project
 * SPDX-License-Identifier: AGPL-3.0-only
 */

import { generateKeyPairSync, verify } from 'node:crypto';
import { init, RsaKeyPair } from 'slacc';
import { beforeAll, beforeEach, describe, expect, test, vi } from 'vitest';

vi.mock('slacc', async (importOriginal) => {
	const slacc = await importOriginal<typeof import('slacc')>();
	return {
		...slacc,
		RsaKeyPair: {
			// Count parses while keeping both parsing and signing native.
			fromPem: vi.fn((pem: string) => slacc.RsaKeyPair.fromPem(pem)),
			prototype: slacc.RsaKeyPair.prototype,
		},
	};
});

const MAX_KEYPAIR_CACHE_SIZE = 2_000;
const invalidPemMessage = 'Invalid RSA private key PEM';
const data = Buffer.from('ActivityPub signature payload');
const { privateKey, publicKey } = generateKeyPairSync('rsa', { modulusLength: 2048 });
const pkcs1 = privateKey.export({ type: 'pkcs1', format: 'pem' }).toString();
const pkcs8 = privateKey.export({ type: 'pkcs8', format: 'pem' }).toString();
const fromPem = vi.mocked(RsaKeyPair.fromPem);
let signRsaSha256: typeof import('./rsa-signature.js').signRsaSha256;

beforeAll(() => {
	try {
		init(4);
	} catch (err) {
		if (!(err instanceof Error) || !err.message.includes('already initialized')) throw err;
	}
});

beforeEach(async () => {
	vi.resetModules();
	fromPem.mockClear();
	({ signRsaSha256 } = await import('./rsa-signature.js'));
});

describe('signRsaSha256', () => {
	test.each([
		['PKCS#1', pkcs1],
		['PKCS#8', pkcs8],
	])('signs with a %s private key', async (_format, pem) => {
		const signature = await signRsaSha256(data, pem);
		expect(verify('RSA-SHA256', data, publicKey, signature)).toBe(true);
	});

	test('verifies 50 concurrent signatures from one parsed key', async () => {
		const messages = Array.from({ length: 50 }, (_, index) => Buffer.from(`message ${index}`));
		const signatures = await Promise.all(messages.map(message => signRsaSha256(message, pkcs1)));

		expect(fromPem).toHaveBeenCalledTimes(1);
		for (const [index, signature] of signatures.entries()) {
			expect(verify('RSA-SHA256', messages[index], publicKey, signature)).toBe(true);
		}
	});

	test('keeps the original errors for values rejected during normalization', async () => {
		const ec = generateKeyPairSync('ec', { namedCurve: 'prime256v1' }).privateKey;
		const ecSec1 = ec.export({ type: 'sec1', format: 'pem' }).toString();
		await expect(signRsaSha256(data, null as unknown as string)).rejects.toEqual(new Error(invalidPemMessage));
		for (const pem of ['not a PEM', ecSec1]) {
			await expect(signRsaSha256(data, pem)).rejects.toMatchObject({
				name: 'Error',
				message: invalidPemMessage,
				cause: expect.any(Error),
			});
		}
		expect(fromPem).not.toHaveBeenCalled();
	});

	test('does not cache malformed or non-RSA PKCS#8 PEMs', async () => {
		const ec = generateKeyPairSync('ec', { namedCurve: 'prime256v1' }).privateKey;
		const ecPkcs8 = ec.export({ type: 'pkcs8', format: 'pem' }).toString();
		const malformed = '-----BEGIN PRIVATE KEY-----\nAAAA\n-----END PRIVATE KEY-----';
		for (const pem of [malformed, ecPkcs8]) {
			for (let attempt = 0; attempt < 2; attempt++) {
				await expect(signRsaSha256(data, pem)).rejects.toMatchObject({
					name: 'Error',
					message: invalidPemMessage,
					cause: expect.any(Error),
				});
			}
		}
		expect(fromPem).toHaveBeenCalledTimes(4);
	});

	test('keeps only the 2,000 most recently used PEMs', async () => {
		// Distinct raw PEMs share one generated RSA key to keep the test fast.
		const pems = Array.from({ length: MAX_KEYPAIR_CACHE_SIZE + 1 }, (_, index) => pkcs8 + ' '.repeat(index));
		for (const pem of pems.slice(0, MAX_KEYPAIR_CACHE_SIZE)) {
			await signRsaSha256(data, pem);
		}
		await signRsaSha256(data, pems[0]);
		expect(fromPem).toHaveBeenCalledTimes(MAX_KEYPAIR_CACHE_SIZE);

		await signRsaSha256(data, pems[MAX_KEYPAIR_CACHE_SIZE]);
		expect(fromPem).toHaveBeenCalledTimes(MAX_KEYPAIR_CACHE_SIZE + 1);

		await signRsaSha256(data, pems[0]);
		for (const pem of pems.slice(2)) {
			await signRsaSha256(data, pem);
		}
		expect(fromPem).toHaveBeenCalledTimes(MAX_KEYPAIR_CACHE_SIZE + 1);

		await signRsaSha256(data, pems[1]);
		expect(fromPem).toHaveBeenCalledTimes(MAX_KEYPAIR_CACHE_SIZE + 2);
	});
});
