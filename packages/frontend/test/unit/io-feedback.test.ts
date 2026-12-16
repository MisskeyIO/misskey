/*
 * SPDX-FileCopyrightText: syuilo and misskey-project
 * SPDX-License-Identifier: AGPL-3.0-only
 */

import { afterEach, assert, describe, expect, test, vi } from 'vitest';
import type { Context, Options } from 'modern-screenshot';
import { focusTrap } from '@/utility/focus-trap.js';
import { detectIoFeedbackDeviceType, handleIoFeedbackShortcut, installIoFeedbackCollector, openIoFeedbackModal, redactIoFeedbackSecrets, setIoFeedbackUiMode, startIoFeedbackPicker } from '@/utility/io-feedback.js';

const { account, createContext, destroyContext, renderCanvas, screenshotModule, alert } = vi.hoisted(() => {
	const createContext = vi.fn(async (node: Node, options: Options) => ({ ...options, node, drawImageCount: 0 } as Context));
	const destroyContext = vi.fn<(context: Context) => void>();
	const renderCanvas = vi.fn<(context: Context) => Promise<HTMLCanvasElement>>();
	return {
		account: { id: 'user-id', username: 'feedback-user', token: 'example-private-account-token' },
		createContext,
		destroyContext,
		renderCanvas,
		screenshotModule: { createContext, destroyContext, domToCanvas: renderCanvas },
		alert: vi.fn<typeof import('@/os.js').alert>().mockResolvedValue(undefined),
	};
});

vi.mock('@/i.js', () => ({ $i: account }));
vi.mock('@/os.js', () => ({ alert }));
vi.mock('modern-screenshot', () => screenshotModule);

afterEach(() => {
	document.removeEventListener('keydown', handleIoFeedbackShortcut);
	document.body.replaceChildren();
	Reflect.deleteProperty(document, 'elementsFromPoint');
	createContext.mockClear();
	destroyContext.mockClear();
	renderCanvas.mockReset();
	vi.useRealTimers();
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

function pressFeedbackShortcut(target: EventTarget, options: KeyboardEventInit = {}) {
	const event = new KeyboardEvent('keydown', { key: 'F8', shiftKey: true, bubbles: true, cancelable: true, ...options });
	target.dispatchEvent(event);
	return event;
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

function mockImageEncoding() {
	const url = 'blob:https://example.test/image';
	const createObjectURL = vi.spyOn(URL, 'createObjectURL').mockReturnValue(url);
	const revokeObjectURL = vi.spyOn(URL, 'revokeObjectURL').mockImplementation(() => {});
	const decode = vi.spyOn(HTMLImageElement.prototype, 'decode').mockResolvedValue(undefined);
	vi.spyOn(HTMLImageElement.prototype, 'naturalWidth', 'get').mockReturnValue(200);
	vi.spyOn(HTMLImageElement.prototype, 'naturalHeight', 'get').mockReturnValue(100);
	const drawImage = vi.fn();
	vi.spyOn(HTMLCanvasElement.prototype, 'getContext').mockReturnValue({ drawImage } as unknown as CanvasRenderingContext2D);
	const encode = vi.spyOn(HTMLCanvasElement.prototype, 'toDataURL').mockReturnValue('data:image/webp;base64,YWJjZA==');
	return { url, createObjectURL, revokeObjectURL, decode, drawImage, encode };
}

function getControl<T extends HTMLElement>(container: ParentNode, selector: string): T {
	const control = container.querySelector<T>(selector);
	if (!control) throw new Error(`Missing control: ${selector}`);
	return control;
}

function selectImage(dialog: HTMLDialogElement, file: File) {
	const input = getControl<HTMLInputElement>(dialog, 'input[type="file"]');
	const transfer = new DataTransfer();
	transfer.items.add(file);
	input.files = transfer.files;
	input.dispatchEvent(new Event('change'));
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

	test.each([
		{ key: 'F8', shiftKey: false }, { key: 'f' }, { ctrlKey: true }, { altKey: true },
		{ metaKey: true }, { repeat: true }, { isComposing: true },
	])('leaves unrelated or composing shortcut events untouched (%j)', options => {
		document.addEventListener('keydown', handleIoFeedbackShortcut);
		expect(pressFeedbackShortcut(document.body, options).defaultPrevented).toBe(false);
		expect(getDialog()).toBeNull();
	});

	test('leaves editable controls and handled key events untouched', () => {
		document.addEventListener('keydown', handleIoFeedbackShortcut);
		document.body.innerHTML = '<input><textarea></textarea><select></select><div contenteditable><span>draft</span></div><button></button>';
		// Happy DOM does not compute inherited content-editability.
		Object.defineProperty(getControl(document.body, 'span'), 'isContentEditable', { value: true });
		for (const target of document.body.querySelectorAll('input, textarea, select, span')) {
			expect(pressFeedbackShortcut(target).defaultPrevented).toBe(false);
			expect(getDialog()).toBeNull();
		}

		const button = getControl(document.body, 'button');
		button.addEventListener('keydown', event => event.preventDefault());
		expect(pressFeedbackShortcut(button).defaultPrevented).toBe(true);
		expect(getDialog()).toBeNull();
	});

	test.each(['element', 'viewport'])('captures an already open popup in %s mode via the shortcut', async mode => {
		document.addEventListener('keydown', handleIoFeedbackShortcut);
		const background = document.createElement('main');
		const popup = document.createElement('section');
		popup.innerHTML = '<button data-backdrop>Outside</button><button data-testid="detail"><span>Emoji detail</span></button>';
		const opener = getControl(popup, '[data-testid="detail"]');
		const icon = getControl(opener, 'span');
		const backdrop = getControl(popup, '[data-backdrop]');
		const dismiss = vi.fn();
		backdrop.addEventListener('mousedown', dismiss);
		backdrop.addEventListener('click', dismiss);
		document.body.append(background, popup);
		const { release } = focusTrap(popup);
		try {
			opener.focus();
			const blur = vi.spyOn(opener, 'blur');
			const matches = opener.matches.bind(opener);
			vi.spyOn(opener, 'matches').mockImplementation(selector => selector !== ':focus-visible' && matches(selector));
			expect(pressFeedbackShortcut(opener).defaultPrevented).toBe(true);
			expect(blur).not.toHaveBeenCalled();
			const dialog = getDialog();
			expect(dialog.open).toBe(true);
			expect(pressFeedbackShortcut(dialog).defaultPrevented).toBe(false);
			expect(document.querySelectorAll('dialog')).toHaveLength(1);
			expect(background.inert).toBe(true);

			const canvas = document.createElement('canvas');
			const draw = { scale: vi.fn(), fillRect: vi.fn(), strokeRect: vi.fn() };
			vi.spyOn(canvas, 'getContext').mockReturnValue(draw as unknown as CanvasRenderingContext2D);
			vi.spyOn(canvas, 'toDataURL').mockReturnValue('data:image/webp;base64,YWJjZA==');
			vi.spyOn(opener, 'getBoundingClientRect').mockReturnValue(new DOMRect(10, 20, 30, 40));
			renderCanvas.mockResolvedValue(canvas);

			getControl<HTMLButtonElement>(dialog, `[data-capture="${mode}"]`).click();
			expect(dialog.open).toBe(false);
			if (mode === 'element') {
				const pickerBar = getControl(document.body, '[data-feedback-ignore] [role="status"]').parentElement;
				assert.exists(pickerBar);
				expect(pickerBar.inert).toBe(false);
				Object.defineProperty(document, 'elementsFromPoint', { configurable: true, value: () => [pickerBar, icon, opener] });
				expect(backdrop.dispatchEvent(new MouseEvent('mousedown', { bubbles: true, cancelable: true }))).toBe(false);
				point(icon, 'click', 'mouse');
			}
			expect(dismiss).not.toHaveBeenCalled();
			await vi.waitFor(() => expect(dialog.open).toBe(true));
			const capture = renderCanvas.mock.lastCall;
			assert.exists(capture);
			const [context] = capture;
			expect(context.node.contains(popup)).toBe(true);
			expect(context.filter?.(popup)).toBe(true);
			expect(context.filter?.(opener)).toBe(true);
			expect(context.filter?.(dialog)).toBe(false);
			expect(getControl(dialog, 'img').getAttribute('src')).toBe('data:image/webp;base64,YWJjZA==');
			if (mode === 'element') {
				expect(getControl(dialog, 'figcaption').textContent).toContain('選択箇所: Emoji detail');
				expect(draw.strokeRect).toHaveBeenCalledExactlyOnceWith(10, 20, 30, 40);
			}

			const focus = vi.spyOn(opener, 'focus');
			getControl(dialog, '[data-capture]').dispatchEvent(new KeyboardEvent('keydown', { key: 'Escape', bubbles: true, cancelable: true }));
			expect(dialog.isConnected).toBe(false);
			expect(focus).toHaveBeenCalledWith({ preventScroll: true });
			expect(popup.isConnected).toBe(true);
			expect(background.inert).toBe(true);
		} finally {
			release();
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
			expect(renderCanvas.mock.lastCall?.[0].filter?.(overlay)).toBe(false);
			for (const event of events) expect(target.dispatchEvent(event())).toBe(false);
			expect(onInput).not.toHaveBeenCalled();
			if (succeeds) capture.resolve(canvas);
			else capture.reject(new Error('screenshot failed'));
			await vi.waitFor(() => expect(dialog.open).toBe(true));
			expect(overlay.isConnected).toBe(false);
			expect(getCaptureStatus()).toBeNull();
			for (const event of events) expect(target.dispatchEvent(event())).toBe(true);
			expect(onInput).toHaveBeenCalledTimes(events.length);
			if (succeeds) {
				expect(dialog.querySelector('img')?.getAttribute('src')).toBe('data:image/webp;base64,YWJjZA==');
				expect(dialog.querySelector('figcaption')?.textContent).toContain('送信前のプレビュー');
			} else {
				expect(dialog.querySelector('[role="status"]')?.textContent).toBe('スクリーンショットの取得に失敗しました。');
			}
		}
		if (mode === 'element') expect(draw.strokeRect).toHaveBeenCalledExactlyOnceWith(10, 20, 30, 40);
	});

	test.each([
		{ userAgent: 'iPhone Safari', touch: 5, width: 430, height: 487, scale: 1, ios: true },
		{ userAgent: 'Macintosh Safari', touch: 5, width: 800, height: 1000, scale: 1, ios: true },
		{ userAgent: 'Desktop Chrome', touch: 0, width: 1200, height: 800, scale: 1.5, ios: false },
		{ userAgent: 'Desktop Chrome', touch: 0, width: 6000, height: 4000, scale: 2048 / 6000, ios: false },
	])('bounds capture for $userAgent at $width x $height', async ({ userAgent, touch, width, height, scale, ios }) => {
		vi.spyOn(globalThis, 'navigator', 'get').mockReturnValue(Object.assign({}, navigator, { userAgent, maxTouchPoints: touch }));
		vi.spyOn(window, 'innerWidth', 'get').mockReturnValue(width);
		vi.spyOn(window, 'innerHeight', 'get').mockReturnValue(height);
		vi.spyOn(window, 'devicePixelRatio', 'get').mockReturnValue(3);
		const canvas = document.createElement('canvas');
		vi.spyOn(canvas, 'toDataURL').mockReturnValue('data:image/webp;base64,YWJjZA==');
		renderCanvas.mockResolvedValueOnce(canvas);

		openIoFeedbackModal();
		const dialog = getDialog();
		getControl<HTMLButtonElement>(dialog, '[data-capture="viewport"]').click();
		await vi.waitFor(() => expect(dialog.open).toBe(true));

		const [root] = createContext.mock.calls[0];
		expect(root.isConnected).toBe(false);
		expect(root.hasChildNodes()).toBe(false);
		const [context] = renderCanvas.mock.calls[0];
		expect(context.node).toBe(document.documentElement);
		expect(context).toMatchObject({ width, height, scale, maximumCanvasSize: 2048, timeout: 1500 });
		expect(context.font).toEqual(ios ? false : {});
		expect(context.features).toMatchObject({ restoreScrollPosition: true });
		for (const tagName of ['video', 'canvas', 'iframe', 'head', 'noscript', 'template']) {
			expect(context.filter?.(document.createElement(tagName))).toBe(false);
		}
		expect(context.filter?.(document.createElement('img'))).toBe(true);
		expect(context.filter?.(document.createTextNode('token=secret-value'))).toBe(false);
		context.drawImageCount = 100;
		await context.onEmbedNode?.(root);
		expect(context.drawImageCount).toBe(2);
		expect(destroyContext).toHaveBeenCalledExactlyOnceWith(context);
		expect(canvas.width).toBe(0);
		expect(canvas.height).toBe(0);
	});

	test('keeps the boxes of offscreen timeline entries and skips their descendants', async () => {
		const note = document.createElement('article');
		note.style.setProperty('content-visibility', 'auto');
		const child = document.createElement('img');
		note.append(child);
		document.body.append(note);
		const canvas = document.createElement('canvas');
		vi.spyOn(canvas, 'toDataURL').mockReturnValue('data:image/webp;base64,YWJjZA==');
		renderCanvas.mockResolvedValueOnce(canvas);

		openIoFeedbackModal();
		const dialog = getDialog();
		getControl<HTMLButtonElement>(dialog, '[data-capture="viewport"]').click();
		await vi.waitFor(() => expect(dialog.open).toBe(true));

		const filter = renderCanvas.mock.calls[0][0].filter;
		assert(filter);
		vi.spyOn(note, 'getBoundingClientRect').mockReturnValue(new DOMRect(10, 0, 100, 200));
		expect(filter(note)).toBe(true);
		expect(filter(child)).toBe(true);
		vi.mocked(note.getBoundingClientRect).mockReturnValue(new DOMRect(10, -220, 100, 200));
		expect(filter(note)).toBe(true);
		expect(filter(child)).toBe(false);
	});

	test('submits a screenshot failure diagnostic with browser details redacted', async () => {
		const requests = vi.spyOn(window, 'fetch').mockResolvedValue(Response.json({ reportId: 'rep_capture_error' }));
		renderCanvas.mockRejectedValueOnce(new TypeError(
			`Unable to draw https://example.test/user-1?token=${account.token} (#note-1)`,
		));

		openIoFeedbackModal();
		const dialog = getDialog();
		getControl<HTMLTextAreaElement>(dialog, 'textarea').value = '撮影に失敗しました';
		getControl<HTMLButtonElement>(dialog, '[data-capture="viewport"]').click();
		await vi.waitFor(() => expect(dialog.open).toBe(true));
		expect(renderCanvas).toHaveBeenCalledOnce();
		expect(destroyContext).toHaveBeenCalledOnce();
		submit(dialog);
		await vi.waitFor(() => expect(alert).toHaveBeenCalledOnce());

		const body = String(requests.mock.lastCall?.[1]?.body);
		const payload = JSON.parse(body);
		expect(payload.diagnostics.errors.at(-1)).toEqual({
			kind: 'console.error',
			message: 'feedback.screenshot: TypeError: [REDACTED]',
			timestamp: expect.any(String),
		});
		expect(body).not.toContain(account.token);
		expect(body).not.toContain('https://example.test/user-1');
		expect(body).not.toContain('note-1');
	});

	test.each([
		new DOMException('Invalid transform', 'SyntaxError'),
		new TypeError('Failed to construct DOMMatrix'),
	])('retries a failed scroll restoration with a fresh context for %s', async error => {
		const canvas = document.createElement('canvas');
		const image = 'data:image/webp;base64,YWJjZA==';
		vi.spyOn(canvas, 'toDataURL').mockReturnValue(image);
		renderCanvas.mockRejectedValueOnce(error).mockImplementationOnce(async () => {
			expect(destroyContext).toHaveBeenCalledExactlyOnceWith(renderCanvas.mock.calls[0][0]);
			return canvas;
		});

		openIoFeedbackModal();
		const dialog = getDialog();
		getControl<HTMLButtonElement>(dialog, '[data-capture="viewport"]').click();
		await vi.waitFor(() => expect(dialog.open).toBe(true));

		expect(renderCanvas).toHaveBeenCalledTimes(2);
		const [[first], [second]] = renderCanvas.mock.calls;
		expect(first.features).toMatchObject({ restoreScrollPosition: true });
		expect(second.features).toMatchObject({ restoreScrollPosition: false });
		expect(second).not.toBe(first);
		expect(destroyContext).toHaveBeenNthCalledWith(2, second);
		expect(dialog.querySelector('img')?.getAttribute('src')).toBe(image);
	});

	test('gives the retry only the remaining time in the original capture deadline', async () => {
		vi.useFakeTimers();
		const start = Date.now();
		const first = Promise.withResolvers<HTMLCanvasElement>();
		const second = Promise.withResolvers<HTMLCanvasElement>();
		renderCanvas.mockReturnValueOnce(first.promise).mockReturnValueOnce(second.promise);
		const requests = vi.spyOn(window, 'fetch').mockResolvedValue(Response.json({ reportId: 'rep_capture_timeout' }));

		openIoFeedbackModal();
		const dialog = getDialog();
		getControl<HTMLTextAreaElement>(dialog, 'textarea').value = '撮影がタイムアウトしました';
		getControl<HTMLButtonElement>(dialog, '[data-capture="viewport"]').click();
		await vi.waitFor(() => expect(renderCanvas).toHaveBeenCalledOnce());
		await vi.advanceTimersByTimeAsync(5900 - (Date.now() - start));
		first.reject(new SyntaxError('Invalid transform'));
		await vi.advanceTimersByTimeAsync(0);
		expect(renderCanvas).toHaveBeenCalledTimes(2);
		expect(renderCanvas.mock.calls[1][0].features).toMatchObject({ restoreScrollPosition: false });

		await vi.advanceTimersByTimeAsync(99);
		expect(dialog.open).toBe(false);
		await vi.advanceTimersByTimeAsync(1);
		expect(dialog.open).toBe(true);
		expect(dialog.querySelector('[role="status"]')?.textContent).toContain('時間内に完了しませんでした');

		second.reject(new SyntaxError('Late failure'));
		await vi.advanceTimersByTimeAsync(0);
		expect(renderCanvas).toHaveBeenCalledTimes(2);
		expect(destroyContext).toHaveBeenCalledTimes(2);

		submit(dialog);
		await vi.waitFor(() => expect(alert).toHaveBeenCalledOnce());
		const payload = JSON.parse(String(requests.mock.lastCall?.[1]?.body));
		expect(payload.diagnostics.errors.at(-1)).toMatchObject({
			kind: 'console.error',
			message: 'feedback.screenshot: ScreenshotTimeoutError: Screenshot timed out',
		});
	});

	test('keeps SVG use elements with safe fragments and skips unsafe href and xlink:href fragments', async () => {
		document.body.insertAdjacentHTML('beforeend', `
			<svg>
				<symbol id="icon-ok"></symbol>
				<use href="#icon:1"></use>
				<use xlink:href="#icon:1"></use>
				<use href="#icon-ok" xlink:href="#icon:1"></use>
				<use xlink:href="#icon-ok"></use>
			</svg>
		`);
		const uses = Array.from(document.querySelectorAll('svg use'));
		const canvas = document.createElement('canvas');
		const image = 'data:image/webp;base64,YWJjZA==';
		vi.spyOn(canvas, 'toDataURL').mockReturnValue(image);
		const embedded: Element[] = [];
		renderCanvas.mockImplementationOnce(async ({ filter }) => {
			assert(filter);
			for (const use of uses.filter(filter)) {
				const href = use.getAttribute('href') ?? use.getAttribute('xlink:href');
				const id = href?.split('#')[1];
				const definition = document.querySelector(`svg #${id}`);
				assert(definition);
				embedded.push(definition);
			}
			return canvas;
		});

		openIoFeedbackModal();
		const dialog = getDialog();
		getControl<HTMLButtonElement>(dialog, '[data-capture="viewport"]').click();
		await vi.waitFor(() => expect(dialog.open).toBe(true));

		expect(renderCanvas).toHaveBeenCalledOnce();
		expect(dialog.querySelector('img')?.getAttribute('src')).toBe(image);
		const definition = document.getElementById('icon-ok');
		expect(embedded).toEqual([definition, definition]);
		expect(uses[0].getAttribute('href')).toBe('#icon:1');
		expect(uses[1].getAttribute('xlink:href')).toBe('#icon:1');
	});

	test.each(['element', 'viewport'])('recovers and can retry when %s capture never settles', async mode => {
		vi.useFakeTimers();
		const { icon, target } = addTarget();
		const pending = Promise.withResolvers<HTMLCanvasElement>();
		const { encode } = mockImageEncoding();
		renderCanvas.mockReturnValueOnce(pending.promise);
		openIoFeedbackModal();
		const dialog = getDialog();
		const textarea = getControl<HTMLTextAreaElement>(dialog, 'textarea');
		const button = getControl<HTMLButtonElement>(dialog, `[data-capture="${mode}"]`);
		const submitButton = getControl<HTMLButtonElement>(dialog, 'button[type="submit"]');
		textarea.value = '撮影前の下書き';
		selectImage(dialog, new File(['image'], 'photo.jpg', { type: 'image/jpeg' }));
		await vi.waitFor(() => expect(submitButton.disabled).toBe(false));
		encode.mockRestore();

		button.click();
		if (mode === 'element') point(icon, 'click', 'mouse');
		await vi.waitFor(() => expect(renderCanvas).toHaveBeenCalledOnce());
		expect(dialog.open).toBe(false);
		expect(getCaptureStatus()).not.toBeNull();

		await vi.advanceTimersByTimeAsync(6000);
		expect(dialog.open).toBe(true);
		expect(getCaptureStatus()).toBeNull();
		expect(dialog.querySelector('[role="status"]')?.textContent).toContain('時間内に完了しませんでした');
		expect(textarea.value).toBe('撮影前の下書き');
		expect(dialog.querySelector('figcaption')?.textContent).toContain('添付画像');
		expect(submitButton.disabled).toBe(false);
		expect(target.dispatchEvent(new WheelEvent('wheel', { bubbles: true, cancelable: true }))).toBe(true);
		const [expiredContext] = renderCanvas.mock.calls[0];
		expect(() => expiredContext.filter?.(target)).toThrow('Screenshot timed out');

		const retry = document.createElement('canvas');
		const retryImage = 'data:image/webp;base64,cmV0cnk=';
		vi.spyOn(retry, 'toDataURL').mockReturnValue(retryImage);
		renderCanvas.mockResolvedValueOnce(retry);
		getControl<HTMLButtonElement>(dialog, '[data-capture="viewport"]').click();
		await vi.waitFor(() => expect(dialog.open).toBe(true));

		const staleCanvas = document.createElement('canvas');
		const staleEncode = vi.spyOn(staleCanvas, 'toDataURL');
		pending.resolve(staleCanvas);
		await vi.waitFor(() => expect(destroyContext).toHaveBeenCalledTimes(2));
		expect(staleEncode).not.toHaveBeenCalled();
		expect(staleCanvas.width).toBe(0);
		expect(dialog.querySelector('img')?.getAttribute('src')).toBe(retryImage);
	});

	test.each(['file selection', 'clipboard paste', 'file drop'])('previews and submits an image from %s', async source => {
		const { url, createObjectURL, revokeObjectURL } = mockImageEncoding();
		const requests = vi.spyOn(window, 'fetch').mockResolvedValue(Response.json({ reportId: 'rep_image' }));
		const file = new File(['image'], 'screenshot.png', { type: 'image/png' });
		openIoFeedbackModal();
		const dialog = getDialog();
		const textarea = getControl<HTMLTextAreaElement>(dialog, 'textarea');
		textarea.value = '画像付きの報告';

		if (source === 'file selection') {
			const input = getControl<HTMLInputElement>(dialog, 'input[type="file"]');
			const click = vi.spyOn(input, 'click');
			expect(input.accept).toBe('image/*');
			getControl<HTMLButtonElement>(dialog, '[data-select-image]').click();
			expect(click).toHaveBeenCalledOnce();
			selectImage(dialog, file);
		} else {
			const transfer = new DataTransfer();
			transfer.items.add(file);
			if (source === 'clipboard paste') {
				const paste = new ClipboardEvent('paste', { clipboardData: transfer, bubbles: true, cancelable: true });
				expect(textarea.dispatchEvent(paste)).toBe(false);
			} else {
				transfer.items.add(new File(['another image'], 'photo.jpg', { type: 'image/jpeg' }));
				Object.defineProperty(transfer, 'types', { value: ['Files'] });
				const dragover = Object.assign(new Event('dragover', { bubbles: true, cancelable: true }), { dataTransfer: transfer });
				const drop = Object.assign(new Event('drop', { bubbles: true, cancelable: true }), { dataTransfer: transfer });
				expect(textarea.dispatchEvent(dragover)).toBe(false);
				expect(transfer.dropEffect).toBe('copy');
				expect(textarea.dispatchEvent(drop)).toBe(false);
			}
		}

		await vi.waitFor(() => expect(dialog.querySelector('figure')?.hidden).toBe(false));
		expect(dialog.querySelector('img')?.getAttribute('src')).toBe('data:image/webp;base64,YWJjZA==');
		expect(dialog.querySelector('figcaption')?.textContent).toContain('添付画像');
		expect(createObjectURL).toHaveBeenCalledExactlyOnceWith(file);
		expect(revokeObjectURL).toHaveBeenCalledExactlyOnceWith(url);
		submit(dialog);
		await vi.waitFor(() => expect(alert).toHaveBeenCalledOnce());
		const payload = JSON.parse(String(requests.mock.lastCall?.[1]?.body));
		expect(payload).toMatchObject({
			message: '画像付きの報告',
			screenshotBase64: 'YWJjZA==',
			screenshotMimeType: 'image/webp',
		});
		expect(requests.mock.lastCall?.[1]?.body).not.toContain('screenshot.png');
	});

	test('allows text paste and reports invalid attachments while preserving the previous preview', async () => {
		const { url, createObjectURL, revokeObjectURL, decode } = mockImageEncoding();
		openIoFeedbackModal();
		const dialog = getDialog();
		const textarea = getControl<HTMLTextAreaElement>(dialog, 'textarea');
		const status = getControl<HTMLParagraphElement>(dialog, '[role="status"]');
		const clipboard = new DataTransfer();
		clipboard.setData('text/plain', '下書き');
		expect(textarea.dispatchEvent(new ClipboardEvent('paste', { clipboardData: clipboard, bubbles: true, cancelable: true }))).toBe(true);

		selectImage(dialog, new File(['text'], 'notes.txt', { type: 'text/plain' }));
		expect(status.textContent).toBe('画像ファイルを選択してください。');
		expect(createObjectURL).not.toHaveBeenCalled();

		selectImage(dialog, new File(['image'], 'photo.jpg', { type: 'image/jpeg' }));
		await vi.waitFor(() => expect(status.textContent).toBe('画像を添付しました。'));

		decode.mockRejectedValueOnce(new DOMException('Image decoding failed', 'EncodingError'));
		selectImage(dialog, new File(['broken'], 'screenshot.png', { type: 'image/png' }));
		await vi.waitFor(() => expect(status.textContent).toBe('画像を読み込めませんでした。別の画像を選択してください。'));
		expect(revokeObjectURL).toHaveBeenCalledTimes(2);
		expect(revokeObjectURL).toHaveBeenLastCalledWith(url);
		expect(dialog.querySelector('img')?.getAttribute('src')).toBe('data:image/webp;base64,YWJjZA==');

		getControl<HTMLButtonElement>(dialog, '[data-clear]').click();
		expect(dialog.querySelector('figure')?.hidden).toBe(true);
		expect(dialog.querySelector('img')?.hasAttribute('src')).toBe(false);
		expect(document.activeElement).toBe(dialog.querySelector('[data-select-image]'));
	});

	test.each([true, false])('resizes an oversized source and handles whether encoding meets the limit (%s)', async fits => {
		const { url, revokeObjectURL, drawImage, encode } = mockImageEncoding();
		vi.spyOn(HTMLImageElement.prototype, 'naturalWidth', 'get').mockReturnValue(8000);
		vi.spyOn(HTMLImageElement.prototype, 'naturalHeight', 'get').mockReturnValue(4000);
		const overLimit = 'A'.repeat(2_000_004);
		encode.mockImplementation(function (this: HTMLCanvasElement, mimeType) {
			const data = fits && this.width < 4096 && mimeType === 'image/jpeg' ? 'YWJjZA==' : overLimit;
			return `data:${mimeType};base64,${data}`;
		});

		openIoFeedbackModal();
		const dialog = getDialog();
		const file = new File([new Uint8Array(1_500_001)], 'screenshot.heic', { type: 'image/heic' });
		selectImage(dialog, file);
		await vi.waitFor(() => expect(dialog.querySelector('[role="status"]')?.textContent).toBe(fits
			? '画像を添付しました。'
			: '画像を1.5 MB以下に縮小できませんでした。小さい画像を選択してください。'));
		expect(drawImage).toHaveBeenNthCalledWith(1, expect.any(HTMLImageElement), 0, 0, 4096, 2048);
		expect(drawImage).toHaveBeenNthCalledWith(2, expect.any(HTMLCanvasElement), 0, 0, 2458, 1229);
		expect(dialog.querySelector('img')?.getAttribute('src')).toBe(fits ? 'data:image/jpeg;base64,YWJjZA==' : null);
		expect(revokeObjectURL).toHaveBeenCalledExactlyOnceWith(url);
	});

	test('blocks capture and submission while decoding an attachment', async () => {
		const pending = Promise.withResolvers<void>();
		const { createObjectURL, decode } = mockImageEncoding();
		decode.mockReturnValueOnce(pending.promise);
		const requests = vi.spyOn(window, 'fetch').mockClear();
		openIoFeedbackModal();
		const dialog = getDialog();
		getControl<HTMLTextAreaElement>(dialog, 'textarea').value = '画像付きの下書き';
		const file = new File(['image'], 'photo.jpg', { type: 'image/jpeg' });

		selectImage(dialog, file);
		selectImage(dialog, file);
		getControl<HTMLButtonElement>(dialog, '[data-capture="viewport"]').click();
		submit(dialog);
		expect(dialog.open).toBe(true);
		expect(createObjectURL).toHaveBeenCalledOnce();
		expect(renderCanvas).not.toHaveBeenCalled();
		expect(requests).not.toHaveBeenCalled();

		pending.resolve();
		await vi.waitFor(() => expect(dialog.querySelector('button[type="submit"]')).toHaveProperty('disabled', false));
	});

	test.each([
		new TypeError('Importing a module script failed.'),
		new TypeError('Failed to fetch dynamically imported module'),
		Object.assign(new Error('Loading chunk failed'), { name: 'ChunkLoadError' }),
	])('offers a reload hint when the screenshot import rejects with %s', async error => {
		vi.doUnmock('modern-screenshot');
		vi.doMock('modern-screenshot', () => Promise.reject(error));
		try {
			const requests = vi.spyOn(window, 'fetch').mockResolvedValue(Response.json({ reportId: 'rep_capture_import' }));
			openIoFeedbackModal();
			const dialog = getDialog();
			const captureButton = dialog.querySelector<HTMLButtonElement>('[data-capture="viewport"]');
			assert(captureButton);
			captureButton.click();
			expect(dialog.open).toBe(false);
			await vi.waitFor(() => expect(dialog.open).toBe(true));
			expect(dialog.querySelector('[role="status"]')?.textContent).toBe(
				'スクリーンショットの取得に失敗しました。ページを再読み込みすると改善する場合があります。',
			);
			expect(dialog.querySelector('figure')?.hidden).toBe(true);
			expect(getCaptureStatus()).toBeNull();
			expect(renderCanvas).not.toHaveBeenCalled();

			getControl<HTMLTextAreaElement>(dialog, 'textarea').value = '読み込みに失敗しました';
			submit(dialog);
			await vi.waitFor(() => expect(alert).toHaveBeenCalledOnce());
			const body = String(requests.mock.lastCall?.[1]?.body);
			const payload = JSON.parse(body);
			expect(payload.diagnostics.errors.at(-1)).toMatchObject({
				kind: 'console.error',
				message: 'feedback.screenshot: ScreenshotModuleLoadError: Could not load the screenshot module',
			});
		} finally {
			vi.doMock('modern-screenshot', () => screenshotModule);
		}
	});

	test.each([
		{ failure: 'import', dismiss: 'button', keyboard: true },
		{ failure: 'import', dismiss: 'Escape', keyboard: true },
		{ failure: 'alert', dismiss: 'backdrop', keyboard: false },
	])('shows a native receipt after $failure rejects and closes it with $dismiss', async ({ failure, dismiss, keyboard }) => {
		if (failure === 'import') {
			vi.doMock('@/os.js', () => Promise.reject(new TypeError('Importing a module script failed.')));
		} else {
			alert.mockRejectedValueOnce(new Error('Could not open alert'));
		}
		const onUnhandledRejection = vi.fn();
		window.addEventListener('unhandledrejection', onUnhandledRejection);
		try {
			const reportId = 'rep_mif_13';
			const requests = vi.spyOn(window, 'fetch').mockResolvedValue(Response.json({ reportId }));
			requests.mockClear();
			const opener = document.createElement('button');
			document.body.append(opener);
			opener.addEventListener('click', openIoFeedbackModal);
			opener.focus();
			vi.spyOn(opener, 'matches').mockImplementation(selector => selector === ':focus-visible');
			opener.dispatchEvent(new MouseEvent('click', { detail: 0 }));
			const focusOpener = vi.spyOn(opener, 'focus');
			const formDialog = getDialog();
			const textarea = formDialog.querySelector('textarea');
			const submitButton = formDialog.querySelector('button[type="submit"]');
			assert(textarea && submitButton);
			textarea.value = '送信結果の確認';
			submitButton.dispatchEvent(new MouseEvent('click', { bubbles: true, cancelable: true, detail: keyboard ? 0 : 1 }));

			await vi.waitFor(() => expect(document.querySelector('[aria-labelledby="io-feedback-completion-title"]')).not.toBeNull());
			const completion = getDialog();
			expect(formDialog.isConnected).toBe(false);
			expect(formDialog.open).toBe(false);
			expect(completion.open).toBe(true);
			expect(completion.classList.contains('io-feedback-dialog')).toBe(true);
			expect(completion.hasAttribute('data-feedback-ignore')).toBe(true);
			expect(completion.querySelector('h2')?.textContent).toBe('フィードバックを送信しました');
			expect(completion.querySelector('p')?.textContent).toBe(`ご協力ありがとうございます。\n受付 ID: ${reportId}`);
			expect(requests).toHaveBeenCalledExactlyOnceWith('https://feedback.misskey.io/api/reports', expect.objectContaining({ method: 'POST' }));
			expect(alert).toHaveBeenCalledTimes(failure === 'import' ? 0 : 1);

			const closeButton = completion.querySelector('button');
			assert(closeButton);
			expect(closeButton.textContent).toBe('閉じる');
			expect(document.activeElement).toBe(closeButton);
			expect(focusOpener).not.toHaveBeenCalled();
			if (dismiss === 'Escape') {
				closeButton.dispatchEvent(new KeyboardEvent('keydown', { key: 'Escape', bubbles: true, cancelable: true }));
			} else if (dismiss === 'backdrop') {
				vi.spyOn(completion, 'getBoundingClientRect').mockReturnValue(new DOMRect(10, 10, 100, 100));
				completion.dispatchEvent(new MouseEvent('click', { clientX: 20, clientY: 20 }));
				expect(completion.open).toBe(true);
				completion.dispatchEvent(new MouseEvent('click', { clientX: 5, clientY: 5 }));
			} else {
				closeButton.click();
			}
			expect(completion.isConnected).toBe(false);
			expect(completion.open).toBe(false);
			if (keyboard) {
				expect(focusOpener).toHaveBeenCalledExactlyOnceWith({ preventScroll: true });
				expect(document.activeElement).toBe(opener);
			} else {
				expect(focusOpener).not.toHaveBeenCalled();
				expect(document.activeElement).not.toBe(opener);
			}
			expect(onUnhandledRejection).not.toHaveBeenCalled();
		} finally {
			window.removeEventListener('unhandledrejection', onUnhandledRejection);
			if (failure === 'import') vi.doMock('@/os.js', () => ({ alert }));
		}
	});

	test('restores keyboard focus after the standard completion alert closes', async () => {
		const dismissed = Promise.withResolvers<void>();
		alert.mockReturnValueOnce(dismissed.promise);
		vi.spyOn(window, 'fetch').mockResolvedValue(Response.json({ reportId: 'rep_keyboard' }));
		const opener = document.createElement('button');
		document.body.append(opener);
		opener.focus();
		vi.spyOn(opener, 'matches').mockImplementation(selector => selector === ':focus-visible');
		openIoFeedbackModal();
		const dialog = getDialog();
		const textarea = dialog.querySelector('textarea');
		const submitButton = dialog.querySelector<HTMLButtonElement>('button[type="submit"]');
		assert(textarea && submitButton);
		textarea.value = '送信結果の確認';
		textarea.focus();
		submitButton.click();
		await vi.waitFor(() => expect(alert).toHaveBeenCalledOnce());
		expect(dialog.isConnected).toBe(false);
		expect(document.activeElement).not.toBe(opener);
		dismissed.resolve();
		await vi.waitFor(() => expect(document.activeElement).toBe(opener));
		expect(document.querySelector('dialog')).toBeNull();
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
		const checkbox = dialog.querySelector<HTMLInputElement>('input[type="checkbox"]')!;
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
		expect(dialog.querySelector<HTMLInputElement>('input[type="checkbox"]')?.checked).toBe(false);
		expect(dialog.querySelector('[data-category="feature"]')?.getAttribute('aria-pressed')).toBe('true');
		expect(dialog.querySelector('figcaption')?.textContent).toContain('タイムライン');
		expect(dialog.querySelector('img')?.getAttribute('src')).toBe('data:image/webp;base64,YWJjZA==');
		expect(draw.strokeRect).toHaveBeenCalledTimes(1);

		const options = renderCanvas.mock.calls[0][0];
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
			optOutDialog.querySelector<HTMLInputElement>('input[type="checkbox"]')!.checked = false;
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

	test('pre-initializes a standards-mode sandbox iframe without srcdoc and cleans it up after capture', async () => {
		const canvas = document.createElement('canvas');
		vi.spyOn(canvas, 'toDataURL').mockReturnValue('data:image/webp;base64,YWJjZA==');
		const sandboxBody = document.createElement('body');
		const sandboxDoc = {
			open: vi.fn(),
			write: vi.fn(),
			close: vi.fn(),
			body: sandboxBody,
			querySelector: vi.fn(() => sandboxBody),
		};
		vi.spyOn(HTMLIFrameElement.prototype, 'contentDocument', 'get').mockReturnValue(sandboxDoc as unknown as Document);
		let seenSandbox: HTMLIFrameElement | undefined;
		let connectedDuringCapture = false;
		let hadSrcdocDuringCapture = false;
		renderCanvas.mockImplementationOnce(async context => {
			seenSandbox = context.sandbox;
			connectedDuringCapture = Boolean(seenSandbox?.isConnected);
			hadSrcdocDuringCapture = Boolean(seenSandbox?.hasAttribute('srcdoc'));
			return canvas;
		});

		openIoFeedbackModal();
		const dialog = getDialog();
		dialog.querySelector<HTMLButtonElement>('[data-capture="viewport"]')!.click();
		await vi.waitFor(() => expect(dialog.open).toBe(true));

		expect(seenSandbox).toBeInstanceOf(HTMLIFrameElement);
		expect(seenSandbox?.hasAttribute('data-feedback-ignore')).toBe(true);
		expect(connectedDuringCapture).toBe(true);
		expect(hadSrcdocDuringCapture).toBe(false);
		expect(sandboxDoc.open).toHaveBeenCalledTimes(1);
		expect(sandboxDoc.write).toHaveBeenCalledWith(expect.stringContaining('<!DOCTYPE html>'));
		expect(sandboxDoc.close).toHaveBeenCalledTimes(1);
		expect(seenSandbox?.isConnected).toBe(false);
		expect(document.querySelectorAll('iframe')).toHaveLength(0);
	});

	test('removes the pre-initialized sandbox iframe when capture rejects', async () => {
		const sandboxBody = document.createElement('body');
		const sandboxDoc = {
			open: vi.fn(),
			write: vi.fn(),
			close: vi.fn(),
			body: sandboxBody,
			querySelector: vi.fn(() => sandboxBody),
		};
		vi.spyOn(HTMLIFrameElement.prototype, 'contentDocument', 'get').mockReturnValue(sandboxDoc as unknown as Document);
		let seenSandbox: HTMLIFrameElement | undefined;
		renderCanvas.mockImplementationOnce(async context => {
			seenSandbox = context.sandbox;
			throw new TypeError('Simulated render failure');
		});

		openIoFeedbackModal();
		const dialog = getDialog();
		dialog.querySelector<HTMLButtonElement>('[data-capture="viewport"]')!.click();
		await vi.waitFor(() => expect(dialog.open).toBe(true));

		expect(seenSandbox).toBeInstanceOf(HTMLIFrameElement);
		expect(seenSandbox?.isConnected).toBe(false);
		expect(document.querySelectorAll('iframe')).toHaveLength(0);
	});

	test('skips in-viewport noscript and template fallbacks that would render inside the SVG capture', async () => {
		document.body.insertAdjacentHTML('afterbegin', '<noscript><p>JavaScriptを有効にしてください</p></noscript><template><p>template</p></template>');
		const noscript = document.querySelector('noscript')!;
		const template = document.querySelector('template')!;
		// Chrome keeps noscript display: inline, so the in-viewport box is not removed by the offscreen check.
		for (const node of [noscript, template]) vi.spyOn(node, 'getBoundingClientRect').mockReturnValue(new DOMRect(0, 0, 400, 42));
		const canvas = document.createElement('canvas');
		vi.spyOn(canvas, 'toDataURL').mockReturnValue('data:image/webp;base64,YWJjZA==');
		renderCanvas.mockResolvedValueOnce(canvas);

		openIoFeedbackModal();
		const dialog = getDialog();
		getControl<HTMLButtonElement>(dialog, '[data-capture="viewport"]').click();
		await vi.waitFor(() => expect(dialog.open).toBe(true));

		const filter = renderCanvas.mock.calls[0][0].filter;
		assert(filter);
		expect(filter(noscript)).toBe(false);
		expect(filter(template)).toBe(false);
		expect(filter(document.createElement('div'))).toBe(true);
	});

	function decodeUtf8Base64(base64: string) {
		return new TextDecoder().decode(Uint8Array.from(atob(base64), char => char.charCodeAt(0)));
	}

	async function submitSelectedElement(target: HTMLElement) {
		document.body.append(target);
		Object.defineProperty(document, 'elementsFromPoint', { configurable: true, value: () => [target] });
		const canvas = document.createElement('canvas');
		vi.spyOn(canvas, 'getContext').mockReturnValue({ scale: vi.fn(), fillRect: vi.fn(), strokeRect: vi.fn() } as unknown as CanvasRenderingContext2D);
		vi.spyOn(canvas, 'toDataURL').mockReturnValue('data:image/webp;base64,YWJjZA==');
		renderCanvas.mockResolvedValueOnce(canvas);
		const requests = vi.spyOn(window, 'fetch').mockResolvedValue(Response.json({ reportId: 'rep_selected' }));

		openIoFeedbackModal();
		const dialog = getDialog();
		dialog.querySelector('textarea')!.value = '選択箇所の報告';
		dialog.querySelector<HTMLButtonElement>('[data-capture="element"]')!.click();
		point(target, 'click', 'mouse');
		await vi.waitFor(() => expect(dialog.open).toBe(true));
		submit(dialog);
		await vi.waitFor(() => expect(alert).toHaveBeenCalledOnce());
		return String(requests.mock.lastCall?.[1]?.body);
	}

	test('sends the selected DOM snippet only as redacted UTF-8 Base64 so raw HTML never reaches the WAF', async () => {
		const target = document.createElement('div');
		target.dataset.testid = 'drive-file';
		target.innerHTML = `
			<img src="https://media.example/x.webp?token=${account.token}" class="thumb" loading="eager" draggable="false" tabindex="-1" style="-webkit-user-drag: none;">
			<input type="password" name="password" value="hunter2-password-value">
			<span>写真 😀 token=${account.token}</span>
		`;

		const body = await submitSelectedElement(target);
		expect(body).not.toContain('<img');
		expect(body).not.toContain('\\u003cimg');
		expect(body).not.toContain('"domSnippet"');
		expect(body).not.toContain(account.token);
		expect(body).not.toContain('hunter2-password-value');

		const selected = JSON.parse(body).diagnostics.selectedElement;
		expect(selected).not.toHaveProperty('domSnippet');
		expect(selected).toMatchObject({ selector: '[data-testid="drive-file"]', tagName: 'div' });
		expect(selected.domSnippetBase64).toMatch(/^(?:[A-Za-z0-9+/]{4})*(?:[A-Za-z0-9+/]{2}==|[A-Za-z0-9+/]{3}=)?$/);
		const snippet = decodeUtf8Base64(selected.domSnippetBase64);
		expect(snippet).toContain('<img src="https://media.example/x.webp?token=[REDACTED_SECRET]" class="thumb" loading="eager"');
		expect(snippet).toContain('写真 😀 token=[REDACTED_SECRET]');
		expect(snippet).toContain('<input type="password" name="password">');
		expect(snippet).not.toContain(account.token);
		expect(snippet).not.toContain('hunter2-password-value');
	});

	test.each([
		{ name: 'a surrogate pair at the cut', fill: (room: number) => 'x'.repeat(room - 1) + '😀'.repeat(10), expected: (room: number) => 'x'.repeat(room - 1) },
		{ name: 'three-byte characters', fill: (room: number) => 'あ'.repeat(room + 100), expected: (room: number) => 'あ'.repeat(room) },
	])('truncates the DOM snippet to 8,192 code units before encoding with $name', async ({ fill, expected }) => {
		const target = document.createElement('div');
		target.dataset.testid = 'long';
		const prefix = target.outerHTML.indexOf('</div>');
		const room = 8192 - prefix;
		target.textContent = fill(room);

		const body = await submitSelectedElement(target);
		const { domSnippetBase64 } = JSON.parse(body).diagnostics.selectedElement;
		expect(domSnippetBase64.length).toBeLessThanOrEqual(32768);
		expect(domSnippetBase64).not.toMatch(/\s/);
		const snippet = decodeUtf8Base64(domSnippetBase64);
		expect(snippet).toBe(`<div data-testid="long">${expected(room)}`);
		expect(snippet).not.toContain('�');
	});

	test('keeps the draft open when the image picker is dismissed and still closes on the dialog cancel', () => {
		openIoFeedbackModal();
		const dialog = getDialog();
		const textarea = getControl<HTMLTextAreaElement>(dialog, 'textarea');
		textarea.value = 'draft message';
		const fileInput = getControl<HTMLInputElement>(dialog, 'input[type="file"]');

		const pickerCancel = new Event('cancel', { bubbles: true, cancelable: true });
		fileInput.dispatchEvent(pickerCancel);
		expect(pickerCancel.defaultPrevented).toBe(false);
		expect(dialog.open).toBe(true);
		expect(dialog.isConnected).toBe(true);
		expect(textarea.value).toBe('draft message');

		dialog.dispatchEvent(new Event('cancel', { cancelable: true }));
		expect(dialog.open).toBe(false);
		expect(dialog.isConnected).toBe(false);
	});

	test('keeps the fallback completion dialog open for a bubbling cancel from its contents', async () => {
		alert.mockRejectedValueOnce(new Error('Could not open alert'));
		vi.spyOn(window, 'fetch').mockResolvedValue(Response.json({ reportId: 'rep_completion_cancel' }));
		openIoFeedbackModal();
		const dialog = getDialog();
		dialog.querySelector('textarea')!.value = '完了ダイアログ';
		submit(dialog);
		await vi.waitFor(() => expect(document.querySelector('[aria-labelledby="io-feedback-completion-title"]')).not.toBeNull());
		const completion = getDialog();

		completion.querySelector('button')!.dispatchEvent(new Event('cancel', { bubbles: true, cancelable: true }));
		expect(completion.open).toBe(true);
		expect(completion.isConnected).toBe(true);

		completion.dispatchEvent(new Event('cancel', { cancelable: true }));
		expect(completion.isConnected).toBe(false);
	});
});
