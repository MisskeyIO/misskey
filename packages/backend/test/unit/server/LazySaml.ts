/*
 * SPDX-FileCopyrightText: syuilo and misskey-project
 * SPDX-License-Identifier: AGPL-3.0-only
 */

import { afterAll, expect, test, vi } from 'vitest';

afterAll(() => {
	vi.doUnmock('samlify');
	vi.doUnmock('@authenio/samlify-node-xmllint');
	vi.resetModules();
});

test('SAML loads on demand, shares initialization, and retries a failed registration', async () => {
	const error = new Error('Validator registration failed');
	const setSchemaValidator = vi.fn().mockImplementationOnce(() => { throw error; });
	const loadSamlify = vi.fn(() => ({ setSchemaValidator }));
	const validate = vi.fn();
	const loadValidator = vi.fn(() => ({ validate }));
	vi.doMock('samlify', loadSamlify);
	vi.doMock('@authenio/samlify-node-xmllint', loadValidator);

	const { loadSaml } = await import('@/misc/lazy-runtime-libraries.js');
	expect(loadSamlify).not.toHaveBeenCalled();
	expect(loadValidator).not.toHaveBeenCalled();

	const failed = loadSaml();
	expect(loadSaml()).toBe(failed);
	await expect(failed).rejects.toBe(error);
	expect(setSchemaValidator).toHaveBeenCalledTimes(1);

	const retry = loadSaml();
	expect(retry).not.toBe(failed);
	expect(loadSaml()).toBe(retry);
	await expect(retry).resolves.toMatchObject({ setSchemaValidator });
	expect(setSchemaValidator).toHaveBeenCalledTimes(2);
	expect(setSchemaValidator).toHaveBeenLastCalledWith(expect.objectContaining({ validate }));
	expect(loadSaml()).toBe(retry);
	expect(loadSamlify).toHaveBeenCalledTimes(1);
	expect(loadValidator).toHaveBeenCalledTimes(1);
});
