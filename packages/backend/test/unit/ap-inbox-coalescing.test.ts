/*
 * SPDX-FileCopyrightText: syuilo and misskey-project
 * SPDX-License-Identifier: AGPL-3.0-only
 */

import { createHash, generateKeyPairSync, sign } from 'node:crypto';
import { setImmediate } from 'node:timers/promises';
import { expect, test, vi } from 'vitest';
import { ApInboxService } from '@/core/activitypub/ApInboxService.js';
import { ApPersonService } from '@/core/activitypub/models/ApPersonService.js';
import { InboxProcessorService } from '@/queue/processors/InboxProcessorService.js';
import { ActivityPubServerService } from '@/server/ActivityPubServerService.js';
import type { IUpdate } from '@/core/activitypub/type.js';
import type { MiRemoteUser } from '@/models/User.js';

const actorUri = 'https://remote.example/users/alice';

test('stale actor refreshes coalesce while pending and retry after either outcome', async () => {
	const refresh = Promise.withResolvers<void>();
	const refreshActor = vi.fn().mockReturnValueOnce(refresh.promise)
		.mockRejectedValueOnce(new Error('fetch failed')).mockResolvedValue(undefined);
	const updatePerson = vi.fn((uri: string, resolver?: object) => resolver ? Promise.resolve() : refreshActor(uri));
	const person = { type: 'Person', id: actorUri };
	const resolver = { resolve: vi.fn().mockResolvedValue(person) };
	const error = vi.fn();
	const service: ApInboxService = Object.assign(Object.create(ApInboxService.prototype), {
		staleActorRefreshes: new Set(),
		apResolverService: { createResolver: () => resolver },
		apPersonService: { updatePerson },
		logger: { error, debug: vi.fn() },
	});
	const actor = { uri: actorUri, lastFetchedAt: null } as MiRemoteUser;
	const deliver = () => service.performActivity(actor, { type: 'Unknown' });

	await Promise.all(Array.from({ length: 50 }, deliver));
	await setImmediate();
	expect(refreshActor.mock.calls).toEqual([[actorUri]]);
	const update: IUpdate = { type: 'Update', actor: actorUri, object: person };
	await expect(service.performActivity(actor, update)).resolves.toBe('ok: Person updated');
	expect(updatePerson).toHaveBeenLastCalledWith(actorUri, resolver, person);
	await deliver();
	await setImmediate();
	expect(refreshActor).toHaveBeenCalledTimes(1);

	refresh.resolve();
	await setImmediate();
	await deliver();
	await setImmediate();
	expect(refreshActor).toHaveBeenCalledTimes(2);
	expect(error).toHaveBeenCalledWith(new Error('fetch failed'));

	await deliver();
	await setImmediate();
	expect(refreshActor).toHaveBeenCalledTimes(3);
});

test('featured notes resolve one at a time and stop after five valid notes in source order', async () => {
	const orderedItems = ['one', 'bad-object', 'not-note', 'bad-note', 'empty', 'two', 'three', 'four', 'five', 'extra'];
	const firstItem = Promise.withResolvers<{ id: string; type: string }>();
	const resolve = vi.fn(async (id: string) => {
		if (id === 'one') return firstItem.promise;
		if (id === 'bad-object') throw new Error('object unavailable');
		return { id, type: id === 'not-note' ? 'Article' : 'Note' };
	});
	const resolveNote = vi.fn(async ({ id }: { id: string }) => {
		if (id === 'bad-note') throw new Error('note unavailable');
		return id === 'empty' ? null : { id };
	});
	const resolver = {
		resolve,
		resolveCollection: vi.fn().mockResolvedValue({ type: 'OrderedCollection', orderedItems }),
	};
	const insert = vi.fn();
	const error = vi.fn();
	const service: ApPersonService = Object.assign(Object.create(ApPersonService.prototype), {
		usersRepository: { findOneByOrFail: vi.fn().mockResolvedValue({ id: 'alice', uri: actorUri, featured: actorUri + '/featured' }) },
		userEntityService: { isRemoteUser: () => true },
		apResolverService: { createResolver: () => resolver },
		logger: { info: vi.fn(), error },
		idService: { gen: (timestamp: number) => timestamp.toString() },
		apNoteService: { resolveNote },
		db: { transaction: async (run: (manager: object) => Promise<void>) => run({ delete: vi.fn(), insert }) },
	});

	const updating = service.updateFeatured('alice');
	await setImmediate();
	expect(resolve.mock.calls).toEqual([['one']]);
	firstItem.resolve({ id: 'one', type: 'Note' });
	await updating;

	expect(resolve.mock.calls.flat()).toEqual(orderedItems.slice(0, -1));
	expect(resolveNote.mock.calls.map(([item]) => item.id)).toEqual(['one', 'bad-note', 'empty', 'two', 'three', 'four', 'five']);
	expect(insert.mock.calls.map(([, pin]) => pin.noteId)).toEqual(['one', 'two', 'three', 'four', 'five']);
	expect(error.mock.calls).toEqual([[new Error('object unavailable')], [new Error('note unavailable')]]);
});

test('signature loading retries in both inbox paths and verifies a signed activity', async () => {
	const host = 'local.example';
	const url = '/inbox';
	const keyId = actorUri + '#main-key';
	const activity = { type: 'Like', actor: actorUri, id: actorUri + '/likes/1' };
	const rawBody = Buffer.from(JSON.stringify(activity));
	const digest = 'SHA-256=' + createHash('sha256').update(rawBody).digest('base64');
	const date = new Date().toUTCString();
	const keys = generateKeyPairSync('rsa', { modulusLength: 2048 });
	const signingString = `(request-target): post ${url}\nhost: ${host}\ndate: ${date}\ndigest: ${digest}`;
	const signature = sign('RSA-SHA256', Buffer.from(signingString), keys.privateKey).toString('base64');
	const headers = {
		host,
		date,
		digest,
		signature: `keyId="${keyId}",algorithm="rsa-sha256",headers="(request-target) host date digest",signature="${signature}"`,
	};
	const enqueue = vi.fn();
	const server: ActivityPubServerService = Object.assign(Object.create(ActivityPubServerService.prototype), {
		meta: { federation: 'all' },
		config: { host },
		queueService: { inbox: enqueue },
	});
	const performActivity = vi.fn().mockResolvedValue('ok');
	const processor: InboxProcessorService = Object.assign(Object.create(InboxProcessorService.prototype), {
		logger: { isLevelEnabled: () => false },
		meta: {},
		utilityService: {
			toPuny: (hostname: string) => hostname,
			isFederationAllowedHost: () => true,
			extractHost: (uri: string) => new URL(uri).hostname,
		},
		apDbResolverService: {
			getAuthUserFromKeyId: () => ({
				user: { uri: actorUri, host: 'remote.example' },
				key: { keyPem: keys.publicKey.export({ type: 'spki', format: 'pem' }) },
			}),
		},
		apRequestChart: { inbox: vi.fn() },
		federationChart: { inbox: vi.fn() },
		federatedInstanceService: { fetch: () => null },
		apInboxService: { performActivity },
	});
	const code = vi.fn();
	const request = { raw: { method: 'POST', url, headers }, headers, rawBody, body: activity };
	const receive = () => server['inbox'](request as unknown as Parameters<ActivityPubServerService['inbox']>[0], { code } as unknown as Parameters<ActivityPubServerService['inbox']>[1]);
	const processActivity = (parsedSignature: object) => processor.process({ data: { activity, signature: parsedSignature } } as Parameters<InboxProcessorService['process']>[0]);
	const loadError = new Error('signature module unavailable');
	vi.doMock('@peertube/http-signature', () => { throw loadError; });
	try {
		const failedRequests = await Promise.allSettled([receive(), receive(), processActivity({ keyId }), processActivity({ keyId })]);
		for (const result of failedRequests) {
			expect(result).toMatchObject({ status: 'rejected', reason: { cause: loadError } });
		}
	} finally {
		vi.doUnmock('@peertube/http-signature');
	}

	await receive();
	expect(code).toHaveBeenLastCalledWith(202);
	const parsedSignature = enqueue.mock.calls[0][2];
	await expect(processActivity(parsedSignature)).resolves.toBe('ok');
	expect(performActivity).toHaveBeenCalledOnce();
	await expect(processActivity({ ...parsedSignature, signingString: signingString + '\ntampered' }))
		.rejects.toThrow('http-signature verification failed');
	headers.signature = 'invalid';
	await receive();
	expect(code).toHaveBeenLastCalledWith(401);
	expect(enqueue).toHaveBeenCalledOnce();
});
