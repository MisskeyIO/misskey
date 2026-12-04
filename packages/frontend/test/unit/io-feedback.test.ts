/*
 * SPDX-FileCopyrightText: syuilo and misskey-project
 * SPDX-License-Identifier: AGPL-3.0-only
 */

import { afterEach, describe, expect, test, vi } from 'vitest';
import type { Options } from 'modern-screenshot';
import { detectIoFeedbackDeviceType, installIoFeedbackCollector, openIoFeedbackModal, redactIoFeedbackSecrets, setIoFeedbackUiMode, startIoFeedbackPicker } from '@/utility/io-feedback.js';

const { account, renderCanvas, alert } = vi.hoisted(() => ({
	account: { id: 'user-id', username: 'feedback-user', token: 'example-private-account-token' },
	renderCanvas: vi.fn<(node: Node, options: Options) => Promise<HTMLCanvasElement>>(),
	alert: vi.fn<typeof import('@/os.js').alert>().mockResolvedValue(undefined),
}));

vi.mock('@/i.js', () => ({ $i: account }));
vi.mock('@/os.js', () => ({ alert }));
vi.mock('modern-screenshot', () => ({
	domToCanvas: renderCanvas,
}));

afterEach(() => {
	document.body.replaceChildren();
	Reflect.deleteProperty(document, 'elementsFromPoint');
	renderCanvas.mockReset();
	alert.mockClear();
	vi.restoreAllMocks();
	setIoFeedbackUiMode(undefined);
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

function getCaptureStatus() {
	return document.body.querySelector('[data-feedback-ignore] [role="status"][aria-live="polite"]');
}

describe('Misskey.io feedback', () => {
	test('describes the diagnostics checkbox in plain language', () => {
		openIoFeedbackModal();
		const label = getDialog().querySelector('input[type="checkbox"]')!.closest('label')!;
		const title = label.querySelector('span')!.firstChild?.textContent?.trim();
		const description = label.querySelector('small')!.textContent;
		expect(title).toBe('診断情報を含める');
		expect(description).toBe('不具合の調査に必要なエラーログやブラウザ・画面情報などを送信します。');
		expect(description).not.toMatch(/IP|パスワード|DOM/i);
	});

	test.each([
		{ userAgent: 'iPad Mobile Safari', deviceType: 'tablet' },
		{ userAgent: 'Android Tablet', userAgentData: { mobile: true }, deviceType: 'tablet' },
		{ userAgent: 'Android Chrome', deviceType: 'tablet' },
		{ userAgent: 'Android Mobile Chrome', deviceType: 'mobile' },
		{ userAgent: 'iPod Safari', deviceType: 'mobile' },
		{ userAgent: 'Chrome', userAgentData: { mobile: true }, deviceType: 'mobile' },
		{ userAgent: 'Chrome', userAgentData: { mobile: 'true' }, deviceType: 'desktop' },
	])('detects $deviceType for $userAgent with $userAgentData', ({ userAgent, userAgentData, deviceType }) => {
		vi.spyOn(globalThis, 'navigator', 'get').mockReturnValue(Object.assign({}, navigator, { userAgent, userAgentData, maxTouchPoints: 0 }));
		expect(detectIoFeedbackDeviceType()).toBe(deviceType);
	});

	test.each([
		{ userAgent: 'iPhone Safari', maxTouchPoints: 5, standalone: true, deviceType: 'mobile', uiMode: 'zen', language: 'ja-JP' },
		{ userAgent: 'Macintosh Safari', maxTouchPoints: 5, standalone: false, deviceType: 'tablet', uiMode: 'deck', language: 'en-US' },
		{ userAgent: 'Macintosh Safari', maxTouchPoints: 0, standalone: false, deviceType: 'desktop', uiMode: 'universal', language: 'en-x-abcdefgh-abcdefgh-abcdefgh-abcdefgh' },
	])('submits $deviceType client diagnostics in $uiMode mode', async ({ userAgent, maxTouchPoints, standalone, deviceType, uiMode, language }) => {
		vi.spyOn(globalThis, 'navigator', 'get').mockReturnValue(Object.assign({}, navigator, { userAgent, maxTouchPoints, standalone, language }));
		expect(window.matchMedia('(display-mode: standalone)').matches).toBe(false);
		setIoFeedbackUiMode(uiMode);
		const requests = vi.spyOn(window, 'fetch').mockResolvedValue(Response.json({ reportId: 'rep_environment' }));

		openIoFeedbackModal();
		const dialog = getDialog();
		dialog.querySelector('textarea')!.value = '端末環境の報告';
		submit(dialog);
		await vi.waitFor(() => expect(alert).toHaveBeenCalledOnce());

		const payload = JSON.parse(String(requests.mock.lastCall?.[1]?.body));
		expect(payload.diagnostics).toMatchObject({
			userAgent,
			deviceType,
			uiMode,
			language: language.slice(0, 32),
			isPwa: standalone,
		});
	});

	test.each([
		{ open: 'pointer', close: 'pointer', restoreFocus: false },
		{ open: 'pointer', close: 'escape', restoreFocus: false },
		{ open: 'keyboard', close: 'pointer', restoreFocus: false },
		{ open: 'keyboard', close: 'touch', restoreFocus: false },
		{ open: 'keyboard', close: 'cancel', restoreFocus: false },
		{ open: 'keyboard', close: 'escape', restoreFocus: true },
		{ open: 'keyboard', close: 'keyboard', restoreFocus: true },
	])('restores focus after $open open and $close close only for keyboard operation', ({ open, close, restoreFocus }) => {
		const opener = document.createElement('button');
		document.body.append(opener);
		opener.addEventListener('click', openIoFeedbackModal);
		opener.focus();
		const blur = vi.spyOn(opener, 'blur');
		vi.spyOn(opener, 'matches').withImplementation(selector => selector === ':focus-visible' && open === 'keyboard', () => {
			opener.dispatchEvent(new MouseEvent('click', { detail: open === 'pointer' ? 1 : 0 }));
		});
		expect(blur).toHaveBeenCalledTimes(open === 'pointer' ? 1 : 0);
		const focus = vi.spyOn(opener, 'focus');
		const dialog = getDialog();
		const textarea = dialog.querySelector('textarea')!;
		textarea.focus();
		textarea.value = '入力済み';
		if (close === 'escape') {
			textarea.dispatchEvent(new KeyboardEvent('keydown', { key: 'Escape', bubbles: true, cancelable: true }));
		} else if (close === 'cancel') {
			dialog.dispatchEvent(new Event('cancel', { cancelable: true }));
		} else if (close === 'touch') {
			dialog.querySelector('[data-close]')!.dispatchEvent(new PointerEvent('click', { pointerType: 'touch' }));
		} else {
			dialog.querySelector('[data-close]')!.dispatchEvent(new MouseEvent('click', { detail: close === 'pointer' ? 1 : 0 }));
		}
		expect(dialog.isConnected).toBe(false);
		if (restoreFocus) {
			expect(focus).toHaveBeenCalledExactlyOnceWith({ preventScroll: true });
			expect(document.activeElement).toBe(opener);
		} else {
			expect(focus).not.toHaveBeenCalled();
			expect(document.activeElement).not.toBe(opener);
		}
	});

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

	test('blocks page shortcuts during selection and keeps keyboard activation for picker controls', async () => {
		const { target, icon } = addTarget();
		const onKey = vi.fn();
		target.addEventListener('keydown', onKey);
		const pick = startIoFeedbackPicker();
		const [confirm, cancel] = document.querySelectorAll<HTMLButtonElement>('[data-feedback-ignore] button');
		expect(document.activeElement).toBe(cancel);
		for (const key of ['x', 'Enter', ' ']) {
			expect(target.dispatchEvent(new KeyboardEvent('keydown', { key, bubbles: true, cancelable: true }))).toBe(false);
		}
		expect(onKey).not.toHaveBeenCalled();
		point(icon, 'click', 'touch');
		cancel.dispatchEvent(new KeyboardEvent('keydown', { key: 'Tab', bubbles: true, cancelable: true }));
		expect(document.activeElement).toBe(confirm);
		for (const key of ['Enter', ' ']) {
			expect(confirm.dispatchEvent(new KeyboardEvent('keydown', { key, bubbles: true, cancelable: true }))).toBe(true);
		}
		confirm.click();
		await expect(pick).resolves.toBe(target);
	});

	test.each(['element', 'viewport'])('locks %s capture until success or failure', async mode => {
		const { target, icon } = addTarget();
		const rect = vi.spyOn(target, 'getBoundingClientRect').mockReturnValue(new DOMRect(10, 20, 30, 40));
		const canvas = document.createElement('canvas');
		const draw = { scale: vi.fn(), fillRect: vi.fn(), strokeRect: vi.fn() };
		vi.spyOn(canvas, 'getContext').mockReturnValue(draw as unknown as CanvasRenderingContext2D);
		vi.spyOn(canvas, 'toDataURL').mockReturnValue('data:image/webp;base64,YWJjZA==');
		const onInput = vi.fn();
		const events = [
			() => new MouseEvent('click', { bubbles: true, cancelable: true, detail: 1 }),
			() => new WheelEvent('wheel', { bubbles: true, cancelable: true }),
			() => new KeyboardEvent('keydown', { key: 'ArrowDown', bubbles: true, cancelable: true }),
		];
		for (const event of events) target.addEventListener(event().type, onInput);
		openIoFeedbackModal();
		const dialog = getDialog();
		const button = dialog.querySelector<HTMLButtonElement>(`[data-capture="${mode}"]`)!;

		for (const succeeds of [true, false]) {
			const capture = Promise.withResolvers<HTMLCanvasElement>();
			renderCanvas.mockReturnValueOnce(capture.promise);
			onInput.mockClear();
			rect.mockClear();
			button.click();
			if (mode === 'element') {
				point(icon, 'click', 'mouse');
				expect(rect).toHaveBeenCalledTimes(1);
			}
			expect(dialog.open).toBe(false);
			expect(getCaptureStatus()?.textContent).toContain('撮影中');
			expect(target.dispatchEvent(events[1]())).toBe(false);
			await vi.waitFor(() => expect(renderCanvas).toHaveBeenCalledTimes(succeeds ? 1 : 2));
			const status = getCaptureStatus();
			expect(status?.textContent).toContain('撮影中');
			const overlay = status!.closest('[data-feedback-ignore]')!;
			expect(renderCanvas.mock.lastCall?.[1].filter?.(overlay)).toBe(false);
			for (const event of events) expect(target.dispatchEvent(event())).toBe(false);
			expect(onInput).not.toHaveBeenCalled();
			if (succeeds) capture.resolve(canvas);
			else capture.reject(new Error('screenshot failed'));
			await vi.waitFor(() => expect(dialog.open).toBe(true));
			expect(overlay.isConnected).toBe(false);
			expect(getCaptureStatus()).toBeNull();
			for (const event of events) expect(target.dispatchEvent(event())).toBe(true);
			expect(onInput).toHaveBeenCalledTimes(events.length);
			if (succeeds) expect(dialog.querySelector('img')?.getAttribute('src')).toBe('data:image/webp;base64,YWJjZA==');
			else expect(dialog.querySelector('[role="status"]')?.textContent).toContain('スクリーンショットの取得に失敗しました');
		}
		if (mode === 'element') expect(draw.strokeRect).toHaveBeenCalledExactlyOnceWith(10, 20, 30, 40);
	});

	test('keeps the draft and attachment on failure and shows the receipt after a successful retry', async () => {
		const canvas = document.createElement('canvas');
		vi.spyOn(canvas, 'toDataURL').mockReturnValue('data:image/webp;base64,YWJjZA==');
		renderCanvas.mockResolvedValueOnce(canvas);
		const fetchOriginal = window.fetch;
		const requests = vi.fn<typeof window.fetch>()
			.mockResolvedValueOnce(Response.json({ error: 'Service unavailable' }, { status: 503 }))
			.mockResolvedValueOnce(Response.json({ reportId: 'rep_retry' }));
		vi.spyOn(window, 'fetch').mockImplementation((input, init) => input === 'https://feedback.misskey.io/api/reports'
			? requests(input, init)
			: fetchOriginal(input, init));
		openIoFeedbackModal();
		const dialog = getDialog();
		const textarea = dialog.querySelector('textarea')!;
		const submitButton = dialog.querySelector<HTMLButtonElement>('button[type="submit"]')!;
		textarea.value = '再送する下書き';
		textarea.dispatchEvent(new Event('input'));
		dialog.querySelector<HTMLButtonElement>('[data-capture="viewport"]')!.click();
		await vi.waitFor(() => expect(dialog.open).toBe(true));
		submitButton.click();
		await vi.waitFor(() => expect(dialog.querySelector('[role="status"]')?.textContent).toBe('送信に失敗しました（Service unavailable）。'));
		expect(dialog.open).toBe(true);
		expect(textarea.value).toBe('再送する下書き');
		expect(dialog.querySelector('img')?.getAttribute('src')).toBe('data:image/webp;base64,YWJjZA==');
		expect(submitButton.disabled).toBe(false);
		expect(alert).not.toHaveBeenCalled();

		alert.mockImplementationOnce(async () => {
			expect(dialog.open).toBe(false);
			expect(dialog.isConnected).toBe(false);
		});
		submitButton.click();
		await vi.waitFor(() => expect(alert).toHaveBeenCalledExactlyOnceWith({
			type: 'success',
			title: 'フィードバックを送信しました',
			text: 'ご協力ありがとうございます。\n受付 ID: rep_retry',
		}));
		expect(requests).toHaveBeenCalledTimes(2);
		expect(requests.mock.lastCall?.[1]?.body).toBe(requests.mock.calls[0][1]?.body);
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
		await vi.waitFor(() => expect(alert).toHaveBeenCalledWith(expect.objectContaining({ text: expect.stringContaining('rep_screenshot') })));
		expect(dialog.isConnected).toBe(false);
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
			await vi.waitFor(() => expect(alert).toHaveBeenCalledWith(expect.objectContaining({ text: expect.stringContaining('rep_example') })));
			expect(dialog.isConnected).toBe(false);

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
			expect(payload.diagnostics).not.toHaveProperty('uiMode');
			expect(payload.diagnostics.errors.map((entry: { kind: string }) => entry.kind)).toContain('error');
			expect(payload.diagnostics.errors.at(-1)).toMatchObject({ kind: 'unhandledrejection', message: 'Example rejection' });
			expect(params?.body).not.toContain('discarded');

			openIoFeedbackModal();
			const optOutDialog = getDialog();
			optOutDialog.querySelector('input')!.checked = false;
			optOutDialog.querySelector('textarea')!.value = '診断情報なし';
			submit(optOutDialog);
			await vi.waitFor(() => expect(alert).toHaveBeenCalledTimes(2));
			expect(optOutDialog.isConnected).toBe(false);
			const optOutPayload = JSON.parse(String(requests.mock.lastCall?.[1]?.body));
			expect(optOutPayload.includeDiagnostics).toBe(false);
			expect(optOutPayload).not.toHaveProperty('diagnostics');
		} finally {
			window.fetch = fetchOriginal;
			console.error = consoleOriginal;
		}
	});
});
