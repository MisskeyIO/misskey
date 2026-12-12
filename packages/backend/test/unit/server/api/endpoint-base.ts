/*
 * SPDX-FileCopyrightText: syuilo and misskey-project
 * SPDX-License-Identifier: AGPL-3.0-only
 */

import _Ajv from 'ajv';
import { expect, test, vi } from 'vitest';
import type { Schema } from '@/misc/json-schema.js';
import { Endpoint } from '@/server/api/endpoint-base.js';
import endpoints, { type IEndpointMeta } from '@/server/api/endpoints.js';

class TestEndpoint<Ps extends Schema> extends Endpoint<IEndpointMeta, Ps> {}

test('compiles the request schema on first execution and reuses the validator', async () => {
	const compile = vi.spyOn(_Ajv.default.prototype, 'compile');
	const paramDef = {
		type: 'object',
		properties: { count: { type: 'integer', default: 1 } },
	} as const;
	const handler = vi.fn(async () => ({}));
	const endpoint = new TestEndpoint({}, paramDef, handler);

	expect(compile).not.toHaveBeenCalled();
	await endpoint.exec({}, null, null);
	expect(compile).toHaveBeenCalledExactlyOnceWith(paramDef);
	expect(handler.mock.calls).toEqual([[{ count: 1 }, null, null, undefined, undefined, undefined, undefined]]);

	await expect(endpoint.exec({ count: 'invalid' }, null, null)).rejects.toMatchObject({
		message: 'Invalid param.',
		code: 'INVALID_PARAM',
		id: '3d81ceae-475f-4600-b2a8-2bc116157532',
		info: { param: '#/properties/count/type', reason: 'must be integer' },
	});
	expect(compile).toHaveBeenCalledTimes(1);
	expect(handler).toHaveBeenCalledTimes(1);
});

test.each(endpoints)('compiles the request schema for $name', async ({ params }) => {
	const endpoint = new TestEndpoint({}, params, async () => ({}));
	await endpoint.exec({}, null, null).catch((error: unknown) => {
		expect(error).toMatchObject({ code: 'INVALID_PARAM' });
	});
});
