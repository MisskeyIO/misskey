/*
 * SPDX-FileCopyrightText: syuilo and misskey-project
 * SPDX-License-Identifier: AGPL-3.0-only
 */

import { createCipheriv, createHmac, randomBytes } from 'node:crypto';
import type { MiLocalUser } from '@/models/User.js';

type Principal = Pick<MiLocalUser, 'id' | 'host' | 'isDeleted' | 'isSuspended' | 'movedToUri' | 'isBot'>;
const scope = 'io/2026/v1';
const earliest = Date.parse('2026-12-31T00:00:00+09:00');
const latest = Date.parse('2027-03-01T00:00:00+09:00');
const mac = (key: string, value: string) => createHmac('sha256', key).update(value).digest();
export const recapAudience = 'urn:misskey.io:recap:2026';

function recapConfig(instance: string, env: NodeJS.ProcessEnv) {
	if (env.MK_RECAP_ENABLED !== '1') return null;
	const opensAt = Date.parse(env.MK_RECAP_OPEN_AT ?? '');
	const closesAt = Date.parse(env.MK_RECAP_CLOSE_AT ?? '');
	if (!(opensAt >= earliest && closesAt <= latest && opensAt < closesAt)) return null;
	const origin = env.MK_RECAP_WORKER_ORIGIN;
	if (!origin || !URL.canParse(origin) || !origin.startsWith('https://') || new URL(origin).origin !== origin ||
		origin === instance || instance !== env.MK_RECAP_APP_ORIGIN || !env.MK_RECAP_SERVICE_ID) return null;
	const localKey = env.MK_RECAP_LOCAL_KEY;
	if (!localKey || !/^[a-zA-Z0-9_-]{43,128}$/.test(localKey)) return null;
	return { origin, localKey, opensAt, closesAt };
}

// HTML is shared across accounts. Preview links stay private.
export function publicRecapWindow(instance: string, env: NodeJS.ProcessEnv) {
	if (env.MK_RECAP_AUDIENCE !== 'all') return null;
	const config = recapConfig(instance, env);
	return config && { opensAt: config.opensAt, closesAt: config.closesAt };
}

// This describes a permitted embedding, not a login credential.
// The Worker accepts only assertions from the existing JWT SSO provider.
export function recapContext(me: Principal, instance: string, env: NodeJS.ProcessEnv, now: number) {
	if (!Number.isSafeInteger(now)) return null;
	if (me.host !== null || me.isDeleted || me.isSuspended || me.movedToUri || me.isBot || !/^[a-zA-Z0-9_-]{1,64}$/.test(me.id)) return null;
	const audience = env.MK_RECAP_AUDIENCE;
	if (audience !== 'all' && !(audience === 'preview' && env.MK_RECAP_TESTERS?.split(',').some(id => id.trim() === me.id))) return null;
	const config = recapConfig(instance, env);
	if (!config || now < config.opensAt || now >= config.closesAt) return null;
	const { origin, localKey, closesAt } = config;

	const subject = mac(localKey, scope + '/owner/' + me.id).toString('base64url');
	return { origin, subject, closesAt, serverTime: now };
}

export function recapAssertion(me: Principal, instance: string, env: NodeJS.ProcessEnv, now: number, nonce: unknown) {
	const context = recapContext(me, instance, env, now);
	const key = env.MK_RECAP_LOCAL_KEY;
	if (!context || !key || typeof nonce !== 'string' || !/^[a-zA-Z0-9_-]{43}$/.test(nonce)) return null;
	// Only the private reader shares this key. Keep the identifier out of the
	// Worker, including in its queue, and pad the plaintext to a constant size.
	const iv = randomBytes(12);
	const seal = createCipheriv('aes-256-gcm', mac(key, scope + '/caps'), iv);
	seal.setAAD(Buffer.from(scope + '/lookup'));
	const payload = JSON.stringify([me.id, context.closesAt]).padEnd(96, ' ');
	const ref = Buffer.concat([iv, seal.update(payload), seal.final(), seal.getAuthTag()]).toString('base64url');
	return {
		origin: context.origin,
		subject: context.subject,
		expires: Math.min(Math.floor(context.closesAt / 1000), Math.floor(now / 1000) + 120),
		payload: { ref, nonce },
	};
}
