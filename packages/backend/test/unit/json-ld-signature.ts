/*
 * SPDX-FileCopyrightText: syuilo and misskey-project
 * SPDX-License-Identifier: AGPL-3.0-only
 */

import { createPrivateKey } from 'node:crypto';
import { expect, test } from 'vitest';
import { mock } from 'vitest-mock-extended';
import { JsonLd } from '@/core/activitypub/JsonLdService.js';
import { genRsaKeyPair } from '@/misc/gen-key-pair.js';
import type { HttpRequestService } from '@/core/HttpRequestService.js';

test.each(['pkcs1', 'pkcs8'] as const)('signs and verifies JSON-LD with a %s key', async (type) => {
	const { privateKey, publicKey } = await genRsaKeyPair();
	const pem = createPrivateKey(privateKey).export({ type, format: 'pem' }).toString();
	const jsonLd = new JsonLd(mock<HttpRequestService>());
	jsonLd.freeze();
	const note = {
		'@context': 'https://www.w3.org/ns/activitystreams',
		id: 'https://example.com/notes/42',
		type: 'Note',
		content: 'Hello',
	};

	const signed = await jsonLd.signRsaSignature2017(note, pem, 'https://example.com/users/1#main-key');

	expect(await jsonLd.verifyRsaSignature2017(signed, publicKey)).toBe(true);
	expect(await jsonLd.verifyRsaSignature2017({ ...signed, content: 'Changed' }, publicKey)).toBe(false);
});
