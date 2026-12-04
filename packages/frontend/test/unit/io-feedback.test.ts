/*
 * SPDX-FileCopyrightText: syuilo and misskey-project
 * SPDX-License-Identifier: AGPL-3.0-only
 */

import { afterEach, describe, expect, test, vi } from 'vitest';
import type { Options } from 'modern-screenshot';
import { installIoFeedbackCollector, openIoFeedbackModal, redactIoFeedbackSecrets, startIoFeedbackPicker } from '@/utility/io-feedback.js';

const { account, renderCanvas } = vi.hoisted(() => ({
	account: { id: 'user-id', username: 'feedback-user', token: 'example-private-account-token' },
	renderCanvas: vi.fn<(node: Node, options: Options) => Promise<HTMLCanvasElement>>(),
}));

vi.mock('@/i.js', () => ({ $i: account }));
vi.mock('modern-screenshot', () => ({
	domToCanvas: renderCanvas,
}));

afterEach(() => {
	document.body.replaceChildren();
	Reflect.deleteProperty(document, 'elementsFromPoint');
	vi.restoreAllMocks();
});

function addTarget() {
	const target = document.createElement('button');
	target.innerHTML = '<span>タイムライン</span>';
	target.dataset.testid = 'timeline';
	const icon = target.firstElementChild!;
	document.body.append(target);
	Object.defineProperty(document, 'elementsFromPoint', { configurable: true, value: () => [icon, target] });
	return { target, icon };
}

function point(target: Element, type: string, pointerType: string) {
	target.dispatchEvent(new PointerEvent(type, { bubbles: true, cancelable: true, pointerType, detail: 1 }));
}

function getDialog() {
	return document.querySelector('dialog')!;
}

function submit(dialog: HTMLDialogElement) {
	dialog.querySelector('form')!.dispatchEvent(new Event('submit', { bubbles: true, cancelable: true }));
}

describe('Misskey.io feedback', () => {
	test('redacts secrets while preserving Ray IDs, build versions and ordinary URLs', () => {
		const text = [
			'{"Authorization":"Basic top-secret","Cookie":"session=cookie-secret","cf-ray":"aabb-NRT","i":"api-secret","password":"two words","apiKey":"api-key-secret"}',
			'Cookie: first=one; second=two; cf-ray: 1234-NRT',
			'Authorization: Bearer auth-secret',
			'https://example.test/path?q=debug&i=query-secret&pass%77ord=query-password&cf-ray=beef-NRT',
			'https://example.test?handle=@user',
			'https://user:password-secret@example.test/',
			'eyJhbGciOiJIUzI1NiJ9.eyJpZCI6MX0.sig123',
			`Build ${_VERSION_} token ${account.token}`,
		].join('\n');

		const result = redactIoFeedbackSecrets(text);
		for (const secret of [
			'top-secret', 'cookie-secret', 'api-secret', 'two words', 'api-key-secret',
			'first=one', 'second=two', 'auth-secret', 'query-secret', 'query-password',
			'password-secret', 'eyJhbGci', account.token,
		]) {
			expect(result).not.toContain(secret);
		}
		for (const diagnostic of ['aabb-NRT', '1234-NRT', 'beef-NRT', _VERSION_, 'https://example.test/path?q=debug', 'https://example.test?handle=@user']) {
			expect(result).toContain(diagnostic);
		}
	});

	test('snaps mouse hover to a meaningful container and consumes the confirming click', async () => {
		const { target, icon } = addTarget();
		const onClick = vi.fn();
		target.addEventListener('click', onClick);
		const pick = startIoFeedbackPicker();

		point(icon, 'pointermove', 'mouse');
		expect(document.querySelector('[role="status"]')?.textContent).toContain('選択対象: タイムライン');
		point(icon, 'click', 'mouse');

		await expect(pick).resolves.toBe(target);
		expect(onClick).not.toHaveBeenCalled();
		expect(document.querySelector('[data-feedback-ignore]')).toBeNull();
		point(icon, 'click', 'mouse');
		expect(onClick).toHaveBeenCalledTimes(1);
	});

	test.each(['touch', 'pen'])('highlights on the first %s tap and confirms on the second', async pointerType => {
		const { target, icon } = addTarget();
		const pick = startIoFeedbackPicker();
		point(icon, 'click', pointerType);
		expect(document.querySelector('[role="status"]')?.textContent).toContain('選択中: タイムライン');
		expect(document.querySelector<HTMLButtonElement>('[data-feedback-ignore] button')?.hidden).toBe(false);
		point(target, 'click', pointerType);
		await expect(pick).resolves.toBe(target);
		expect(document.querySelector('[data-feedback-ignore]')).toBeNull();
	});

	test('confirms from the mobile bar and cancels on Escape', async () => {
		const { target, icon } = addTarget();
		const pick = startIoFeedbackPicker();
		point(icon, 'click', 'touch');
		document.querySelector<HTMLButtonElement>('[data-feedback-ignore] button')!.click();
		await expect(pick).resolves.toBe(target);

		const canceled = startIoFeedbackPicker();
		window.dispatchEvent(new KeyboardEvent('keydown', { key: 'Escape', cancelable: true }));
		await expect(canceled).resolves.toBeNull();
		expect(document.querySelector('[data-feedback-ignore]')).toBeNull();
	});

	test('preserves draft, counter and opt-out across category changes and screenshot capture', async () => {
		const { icon } = addTarget();
		const canvas = document.createElement('canvas');
		const draw = { scale: vi.fn(), fillRect: vi.fn(), strokeRect: vi.fn() };
		vi.spyOn(canvas, 'getContext').mockReturnValue(draw as unknown as CanvasRenderingContext2D);
		vi.spyOn(canvas, 'toDataURL').mockReturnValue('data:image/webp;base64,YWJjZA==');
		renderCanvas.mockResolvedValue(canvas);

		openIoFeedbackModal();
		const dialog = getDialog();
		const input = dialog.querySelector('textarea')!;
		const checkbox = dialog.querySelector('input')!;
		expect(input.maxLength).toBe(500);
		expect(checkbox.checked).toBe(true);
		input.value = '下書き';
		input.dispatchEvent(new Event('input'));
		checkbox.checked = false;
		dialog.querySelector<HTMLButtonElement>('[data-category="feature"]')!.click();
		dialog.querySelector<HTMLButtonElement>('[data-capture="element"]')!.click();
		expect(dialog.open).toBe(false);

		point(icon, 'click', 'mouse');
		await vi.waitFor(() => expect(dialog.open).toBe(true));
		expect(dialog.querySelector('textarea')?.value).toBe('下書き');
		expect(dialog.querySelector('[data-counter]')?.textContent).toBe('3 / 500');
		expect(dialog.querySelector('input')?.checked).toBe(false);
		expect(dialog.querySelector('[data-category="feature"]')?.getAttribute('aria-pressed')).toBe('true');
		expect(dialog.querySelector('figcaption')?.textContent).toContain('タイムライン');
		expect(dialog.querySelector('img')?.getAttribute('src')).toBe('data:image/webp;base64,YWJjZA==');
		expect(draw.strokeRect).toHaveBeenCalledTimes(1);

		const options = renderCanvas.mock.calls[0][1];
		const password = document.createElement('input');
		password.type = 'password';
		expect(options.filter?.(password)).toBe(false);
		expect(options.filter?.(dialog)).toBe(false);

		const tooLarge = 'A'.repeat(2_000_004);
		vi.spyOn(canvas, 'toDataURL').mockImplementation(mimeType =>
			mimeType === 'image/webp' ? `data:image/webp;base64,${tooLarge}` : 'data:image/jpeg;base64,YWJjZA==');
		dialog.querySelector<HTMLButtonElement>('[data-capture="viewport"]')!.click();
		await vi.waitFor(() => expect(dialog.open).toBe(true));
		expect(dialog.querySelector('figcaption')?.textContent).toContain('画面全体のスクリーンショット');
		expect(draw.strokeRect).toHaveBeenCalledTimes(1);

		const requests = vi.spyOn(window, 'fetch').mockResolvedValue(Response.json({ reportId: 'rep_screenshot' }));
		submit(dialog);
		await vi.waitFor(() => expect(dialog.querySelector('[role="status"]')?.textContent).toContain('rep_screenshot'));
		expect(JSON.parse(String(requests.mock.lastCall?.[1]?.body))).toMatchObject({
			category: 'feature',
			message: '下書き',
			includeDiagnostics: false,
			screenshotBase64: 'YWJjZA==',
			screenshotMimeType: 'image/jpeg',
		});
	});

	test('collects bounded errors and same-origin failures, then submits only selected data', async () => {
		const fetchOriginal = window.fetch;
		const consoleOriginal = console.error;
		const requests = vi.fn<typeof window.fetch>();
		const log = vi.fn<typeof console.error>();
		window.fetch = requests;
		console.error = log;
		try {
			installIoFeedbackCollector();
			const wrappedFetch = window.fetch;
			installIoFeedbackCollector();
			expect(window.fetch).toBe(wrappedFetch);

			console.error('discarded');
			for (let index = 0; index < 39; index++) console.error({ i: account.token, index });
			window.dispatchEvent(new ErrorEvent('error', { error: new Error('Example window error') }));
			window.dispatchEvent(Object.assign(new Event('unhandledrejection'), { reason: 'Example rejection' }));
			expect(log).toHaveBeenCalledTimes(40);

			const networkError = new TypeError('Network error');
			requests.mockResolvedValueOnce(new Response(null, { status: 503, headers: { 'cf-ray': 'abcd-NRT' } }))
				.mockRejectedValueOnce(networkError)
				.mockResolvedValueOnce(new Response(null, { status: 403, headers: { 'cf-ray': 'external-NRT' } }));
			await expect(window.fetch('/api/notes?i=request-secret', { method: 'POST' })).resolves.toHaveProperty('status', 503);
			await expect(window.fetch('/api/network-error')).rejects.toBe(networkError);
			await window.fetch('https://external.example/failure');

			requests.mockImplementation(async () => Response.json({ reportId: 'rep_example' }));
			openIoFeedbackModal();
			const dialog = getDialog();
			dialog.querySelector('textarea')!.value = `不具合の詳細 ${account.token}`;
			submit(dialog);
			await vi.waitFor(() => expect(dialog.querySelector('[role="status"]')?.textContent).toContain('rep_example'));

			const [url, params] = requests.mock.lastCall!;
			expect(url).toBe('https://feedback.misskey.io/api/reports');
			expect(params).toMatchObject({ method: 'POST', credentials: 'omit', headers: { 'Content-Type': 'application/json' } });
			expect(params?.body).not.toContain(account.token);
			expect(params?.body).not.toContain('request-secret');
			const payload = JSON.parse(String(params?.body));
			expect(payload).toMatchObject({
				category: 'bug',
				message: '不具合の詳細 [REDACTED_SECRET]',
				buildVersion: _VERSION_,
				includeDiagnostics: true,
				clientUserHint: { userId: account.id, username: account.username },
				diagnostics: {
					buildVersion: _VERSION_,
					failedApis: [
						{ method: 'POST', status: 503, cfRay: 'abcd-NRT', endpoint: '/api/notes?i=[REDACTED_SECRET]' },
						{ method: 'GET', status: 0, endpoint: '/api/network-error' },
					],
				},
			});
			expect(payload.diagnostics.errors).toHaveLength(40);
			expect(payload.diagnostics.errors.map((entry: { kind: string }) => entry.kind)).toContain('error');
			expect(payload.diagnostics.errors.at(-1)).toMatchObject({ kind: 'unhandledrejection', message: 'Example rejection' });
			expect(params?.body).not.toContain('discarded');

			dialog.querySelector('input')!.checked = false;
			dialog.querySelector('textarea')!.value = '診断情報なし';
			submit(dialog);
			await vi.waitFor(() => expect(dialog.querySelector('textarea')?.value).toBe(''));
			const optOutPayload = JSON.parse(String(requests.mock.lastCall?.[1]?.body));
			expect(optOutPayload.includeDiagnostics).toBe(false);
			expect(optOutPayload).not.toHaveProperty('diagnostics');
		} finally {
			window.fetch = fetchOriginal;
			console.error = consoleOriginal;
		}
	});
});
