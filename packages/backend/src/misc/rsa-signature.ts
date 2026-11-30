/*
 * SPDX-FileCopyrightText: syuilo and misskey-project
 * SPDX-License-Identifier: AGPL-3.0-only
 */

import { createPrivateKey } from 'node:crypto';
import { promisify } from 'node:util';
import { RsaKeyPair } from 'slacc';

const sign = promisify(RsaKeyPair.prototype.sign);

function cleanPem(pem: string): string {
	return pem
		.replace(/^\uFEFF/, '')
		.split(/\r?\n/)
		.map(line => line.trim())
		.filter(line => line.length > 0)
		.join('\n');
}

export function normalizeRsaPrivateKey(pem: string): string {
	if (typeof pem !== 'string') {
		throw new Error('Invalid RSA private key PEM');
	}

	const cleaned = cleanPem(pem);
	// slacc only accepts PKCS#8 and validates the key when it loads the PEM.
	if (cleaned.startsWith('-----BEGIN PRIVATE KEY-----\n')) return cleaned;

	try {
		const keyObject = createPrivateKey(cleaned);
		if (keyObject.asymmetricKeyType !== 'rsa') {
			throw new Error(`Unsupported key type: ${keyObject.asymmetricKeyType ?? 'unknown'}`);
		}
		return keyObject.export({ type: 'pkcs8', format: 'pem' }).toString().trim();
	} catch (cause) {
		throw new Error('Invalid RSA private key PEM', { cause });
	}
}

export function tryNormalizeRsaPrivateKey(pem: unknown): string | undefined {
	if (typeof pem !== 'string') return undefined;
	try {
		return normalizeRsaPrivateKey(pem);
	} catch {
		return undefined;
	}
}

export async function signRsaSha256(data: Buffer, privateKeyPem: string): Promise<Buffer> {
	const pem = normalizeRsaPrivateKey(privateKeyPem);
	let keyPair: RsaKeyPair;
	try {
		keyPair = RsaKeyPair.fromPem(pem);
	} catch (cause) {
		throw new Error('Invalid RSA private key PEM', { cause });
	}

	return await sign.call(keyPair, data);
}
