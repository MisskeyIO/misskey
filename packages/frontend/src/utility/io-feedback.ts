/*
 * SPDX-FileCopyrightText: syuilo and misskey-project
 * SPDX-License-Identifier: AGPL-3.0-only
 */

import { $i } from '@/i.js';

const endpoint = 'https://feedback.misskey.io/api/reports';
const ignoreSelector = '[data-feedback-ignore]';
const feedbackDialogSelector = '.io-feedback-dialog';
const feedbackShortcutKey = 'F8';
const maxMessageLength = 500;
const maxDomSnippetLength = 8192;
const maxScreenshotBytes = 1_500_000;
const maxAttachmentEdge = 4096;
const maxCaptureEdge = 2048;
const screenshotTimeout = 6000;
const redacted = '[REDACTED_SECRET]';
const secretKeys = 'i|token|password|passwd|secret|api[-_]?key|(?:access|refresh|session|id)[-_]?token|session|private[-_]?key|client[-_]?secret|authorization|(?:set[-_]?)?cookie';
const secretKey = new RegExp(`^(?:${secretKeys})$`, 'i');
const quotedSecret = new RegExp(`((?:^|[^\\w-])["']?(?:${secretKeys})["']?\\s*[:=]\\s*)(?:"(?:\\\\.|[^"\\\\])*"|'(?:\\\\.|[^'\\\\])*')`, 'gi');
const bareSecret = new RegExp(`((?:^|[^\\w?&#=-])(?:${secretKeys})\\s*[:=][ \\t]*)(?!["'\\[])[^\\s,;<>}\\]]+`, 'gi');

export function redactIoFeedbackSecrets(text: string): string {
	const token = $i?.token;
	return (token ? text.replaceAll(token, redacted) : text)
		.replace(/(https?:\/\/)[^\s/?#@]+@/gi, `$1${redacted}@`)
		.replace(/([?&#])([^?&#=\s"'<>]+)=([^&#\s"'<>]*)/g, (match, separator: string, key: string) =>
			secretKey.test(new URLSearchParams(`${key}=`).keys().next().value ?? '') ? `${separator}${key}=${redacted}` : match)
		.replace(quotedSecret, `$1"${redacted}"`)
		.replace(/(\b(?:set-)?cookie[ \t]*[:=][ \t]*)[^\s"'\[][^\r\n]*?(?=\s+(?:cf-ray\s*[:=]|https?:\/\/)|$)/gim, `$1${redacted}`)
		.replace(/(\bauthorization[ \t]*[:=][ \t]*)(?:bearer|basic)[ \t]+[^\s,;"'<>]+/gi, `$1${redacted}`)
		.replace(/\b(Bearer)[ \t]+[\w.+/~=-]{12,}/gi, `$1 ${redacted}`)
		.replace(bareSecret, `$1${redacted}`)
		.replace(/\beyJ[\w-]+\.[\w-]+\.[\w-]+\b/g, redacted)
		.replace(/\b(?:gh[pousr]_[\w]{20,}|github_pat_[\w]{20,}|xox[baprs]-[\w-]{16,}|ATATT3xFfGF0[\w=+-]{20,}|sk-[\w-]{20,}|(?:AKIA|ASIA)[0-9A-Z]{16})\b/g, redacted);
}

type ErrorKind = 'error' | 'unhandledrejection' | 'console.error';

const errors: { kind: ErrorKind; message: string; stack?: string; timestamp: string }[] = [];
const failedApis: { method: string; endpoint: string; status: number; cfRay?: string; timestamp: string }[] = [];
let installed = false;
let uiMode: string | undefined;

export function setIoFeedbackUiMode(mode: string | null | undefined) {
	uiMode = mode ?? undefined;
}

export function detectIoFeedbackDeviceType(): 'mobile' | 'tablet' | 'desktop' {
	const { userAgent, maxTouchPoints } = navigator;
	if (/iPad|Tablet/i.test(userAgent) || (/Macintosh/i.test(userAgent) && maxTouchPoints > 1) ||
		(/Android/i.test(userAgent) && !/Mobile/i.test(userAgent))) {
		return 'tablet';
	}

	const userAgentData: unknown = 'userAgentData' in navigator ? navigator.userAgentData : undefined;
	const isMobile = typeof userAgentData === 'object' && userAgentData !== null &&
		'mobile' in userAgentData && userAgentData.mobile === true;
	return isMobile || /iPhone|iPod|Mobile/i.test(userAgent) ? 'mobile' : 'desktop';
}

function formatError(value: unknown): string {
	if (typeof value === 'string') return value;
	if (value instanceof Error) return `${value.name}: ${value.message}`;
	try {
		if (typeof value !== 'object') return String(value);
		return String(JSON.stringify(value));
	} catch {
		return '[Unserializable error]';
	}
}

function recordError(kind: ErrorKind, value: unknown, stack?: string) {
	errors.push({
		kind,
		message: redactIoFeedbackSecrets(formatError(value)).slice(0, 2000),
		stack: stack ? redactIoFeedbackSecrets(stack).slice(0, 2000) : undefined,
		timestamp: new Date().toISOString(),
	});
	if (errors.length > 40) errors.shift();
}

export function installIoFeedbackCollector() {
	if (installed) return;
	installed = true;

	window.addEventListener('error', event => {
		recordError('error', event.error instanceof Error ? event.error : event.message || 'Error', event.error instanceof Error ? event.error.stack : undefined);
	});
	window.addEventListener('unhandledrejection', event => {
		recordError('unhandledrejection', event.reason, event.reason instanceof Error ? event.reason.stack : undefined);
	});

	const originalConsoleError = console.error;
	console.error = (...args: unknown[]) => {
		try {
			recordError('console.error', args.map(formatError).join(' '));
		} catch {
			// Formatting a diagnostic must never interfere with the original call.
		}
		originalConsoleError.apply(console, args);
	};

	const originalFetch = window.fetch.bind(window);
	const collectFetch: typeof window.fetch = async (input, init) => {
		const recordFailure = (status: number, cfRay?: string) => {
			try {
				const rawUrl = input instanceof Request ? input.url : String(input);
				if (new URL(rawUrl, window.location.href).origin !== window.location.origin) return;
				failedApis.push({
					method: (init?.method ?? (input instanceof Request ? input.method : 'GET')).toUpperCase().slice(0, 12),
					endpoint: redactIoFeedbackSecrets(rawUrl).slice(0, 512),
					status,
					cfRay: cfRay?.trim().slice(0, 80),
					timestamp: new Date().toISOString(),
				});
				if (failedApis.length > 25) failedApis.shift();
			} catch {
				// A malformed URL or diagnostic must not change fetch's result.
			}
		};

		let response: Response;
		try {
			response = await originalFetch(input, init);
		} catch (err) {
			if (!(err instanceof DOMException && err.name === 'AbortError')) recordFailure(0);
			throw err;
		}
		if (response.status >= 400) recordFailure(response.status, response.headers.get('cf-ray') ?? undefined);
		return response;
	};
	Object.assign(window, { fetch: collectFetch });
}

const snapSelector = 'button, a, article, section, nav, header, footer, aside, form, dialog, [role], [data-testid]';
const tinySelector = 'svg, path, circle, rect, line, polyline, polygon, g, use, i, span, b, strong, em, small';

function elementLabel(element: Element): string {
	const label = [
		element.getAttribute('aria-label')?.trim(),
		element.getAttribute('title')?.trim(),
		element.textContent.replace(/\s+/g, ' ').trim(),
	].find(Boolean) ?? element.localName;
	return redactIoFeedbackSecrets(label).slice(0, 160);
}

function isSecretInput(node: Element): boolean {
	return (node instanceof HTMLInputElement || node instanceof HTMLTextAreaElement) &&
		(node.matches('input[type="password"], [autocomplete="current-password"], [autocomplete="new-password"], [autocomplete="one-time-code"]') ||
			secretKey.test(node.name) || secretKey.test(node.id));
}

function truncateCodeUnits(text: string, maxLength: number): string {
	if (text.length <= maxLength) return text;
	const last = text.charCodeAt(maxLength - 1);
	// Do not leave half of a surrogate pair at the cut.
	return text.slice(0, last >= 0xd800 && last <= 0xdbff ? maxLength - 1 : maxLength);
}

function encodeUtf8Base64(text: string): string {
	const bytes = new TextEncoder().encode(text);
	let binary = '';
	for (let offset = 0; offset < bytes.length; offset += 0x8000) {
		binary += String.fromCharCode(...bytes.subarray(offset, offset + 0x8000));
	}
	return window.btoa(binary);
}

function snapshotElement(element: Element) {
	const parts: string[] = [];
	const doc = window.document;
	for (let node: Element | null = element; node && node !== doc.body && node !== doc.documentElement && parts.length < 6; node = node.parentElement) {
		const testId = node.getAttribute('data-testid');
		if (testId) {
			parts.unshift(`[data-testid="${CSS.escape(testId)}"]`);
			break;
		}
		if (node.id) {
			parts.unshift(`#${CSS.escape(node.id)}`);
			break;
		}
		const tagName = node.localName;
		const siblings = Array.from(node.parentElement?.children ?? []).filter(sibling => sibling.localName === tagName);
		parts.unshift(siblings.length > 1 ? `${tagName}:nth-of-type(${siblings.indexOf(node) + 1})` : tagName);
	}

	const clone = element.cloneNode(true) as Element;
	for (const node of clone.querySelectorAll(`${ignoreSelector}, script, style`)) node.remove();
	for (const node of [clone, ...clone.querySelectorAll('*')]) {
		if (isSecretInput(node)) {
			node.removeAttribute('value');
			if (node instanceof HTMLTextAreaElement) node.textContent = '';
		}
		for (const attr of Array.from(node.attributes)) {
			const value = secretKey.test(attr.name.replace(/^data-/, '')) ? redacted : redactIoFeedbackSecrets(attr.value);
			if (value !== attr.value) attr.value = value;
		}
	}
	const textNodes = doc.createTreeWalker(clone, NodeFilter.SHOW_TEXT);
	while (textNodes.nextNode()) {
		const node = textNodes.currentNode;
		if (node instanceof Text) node.data = redactIoFeedbackSecrets(node.data);
	}

	const { x, y, width, height } = element.getBoundingClientRect();
	return {
		selector: redactIoFeedbackSecrets(parts.join(' > ')).slice(0, 512),
		tagName: element.localName.slice(0, 64),
		accessibleName: elementLabel(clone),
		role: redactIoFeedbackSecrets(element.getAttribute('role') ?? '').slice(0, 64) || undefined,
		rect: { x: Math.round(x), y: Math.round(y), width: Math.round(width), height: Math.round(height) },
		// Cloudflare WAF rejects raw HTML in the request body without CORS headers, so send it as UTF-8 Base64.
		domSnippetBase64: encodeUtf8Base64(truncateCodeUnits(redactIoFeedbackSecrets(clone.outerHTML), maxDomSnippetLength)),
	};
}

function blockInput(event: Event) {
	event.preventDefault();
	event.stopImmediatePropagation();
}

function isKeyboardClick(event: MouseEvent) {
	return event.detail === 0 && !('pointerType' in event && event.pointerType);
}

export function startIoFeedbackPicker(onSelect?: (target: Element) => void): Promise<Element | null> {
	const doc = window.document;
	const overlay = doc.createElement('div');
	const bar = doc.createElement('div');
	overlay.setAttribute('data-feedback-ignore', '');
	bar.setAttribute('data-feedback-ignore', '');
	overlay.hidden = true;
	Object.assign(overlay.style, {
		position: 'fixed', pointerEvents: 'none', zIndex: '2147483645', boxSizing: 'border-box',
		border: '2px solid var(--MI_THEME-accent)', borderRadius: '6px',
		background: 'color-mix(in srgb, var(--MI_THEME-accent) 16%, transparent)',
	});
	Object.assign(bar.style, {
		position: 'fixed', left: '50%', bottom: 'max(20px, env(safe-area-inset-bottom))', transform: 'translateX(-50%)',
		zIndex: '2147483646', display: 'flex', alignItems: 'center', gap: '8px', padding: '10px 14px',
		boxSizing: 'border-box', borderRadius: '20px', width: 'max-content', maxWidth: 'calc(100% - 24px)',
		background: 'var(--MI_THEME-panel)', color: 'var(--MI_THEME-fg)', border: '1px solid var(--MI_THEME-divider)',
		boxShadow: '0 8px 28px rgba(0,0,0,.45)', fontSize: '13px',
	});
	bar.innerHTML = `
		<span role="status" style="min-width:0;overflow:hidden;text-overflow:ellipsis;white-space:nowrap">問題のある場所を選択してください（Esc で中止）</span>
		<button class="_button" type="button" style="flex-shrink:0;color:var(--MI_THEME-accent)" hidden>ここを選択</button>
		<button class="_button" type="button" style="flex-shrink:0">キャンセル</button>
	`;
	const status = queryRequired<HTMLSpanElement>(bar, 'span');
	const [confirmButton, cancelButton] = bar.querySelectorAll('button');
	const instructions = status.textContent;
	const listeners = new AbortController();
	const capture = { capture: true, signal: listeners.signal };
	let highlighted: Element | null = null;
	let touchTarget: Element | null = null;
	let pointerType = '';

	function pickAt(event: MouseEvent): Element | null {
		const candidate = doc.elementsFromPoint(event.clientX, event.clientY).find(element =>
			element !== doc.body && element !== doc.documentElement && !element.closest(ignoreSelector));
		if (!candidate) return null;
		return candidate.matches(tinySelector) ? candidate.closest(snapSelector) ?? candidate : candidate;
	}

	function highlight(target: Element | null) {
		highlighted = target;
		overlay.hidden = target == null;
		confirmButton.hidden = target == null || target !== touchTarget;
		status.textContent = target == null ? instructions : `${target === touchTarget ? '選択中' : '選択対象'}: ${elementLabel(target)}`;
		if (!target) return;
		const rect = target.getBoundingClientRect();
		Object.assign(overlay.style, {
			left: `${rect.left}px`, top: `${rect.top}px`, width: `${rect.width}px`, height: `${rect.height}px`,
		});
	}

	return new Promise((resolve, reject) => {
		const finish = (target: Element | null) => {
			try {
				if (target) onSelect?.(target);
				resolve(target);
			} catch (err) {
				reject(err);
			} finally {
				listeners.abort();
				overlay.remove();
				bar.remove();
			}
		};
		const isPickerControl = (target: EventTarget | null) => target instanceof Node && bar.contains(target);

		window.addEventListener('pointermove', event => {
			if (event.pointerType !== 'mouse' || isPickerControl(event.target)) return;
			touchTarget = null;
			highlight(pickAt(event));
		}, capture);
		window.addEventListener('pointerdown', event => {
			if (isPickerControl(event.target)) return;
			pointerType = event.pointerType;
			if (pointerType === 'mouse') event.preventDefault();
			event.stopImmediatePropagation();
		}, capture);
		window.addEventListener('pointerup', event => {
			if (!isPickerControl(event.target)) event.stopImmediatePropagation();
		}, capture);
		window.addEventListener('pointercancel', () => { pointerType = ''; }, capture);
		// Compatibility mouse events can also trigger a popup's outside-click handler.
		for (const type of ['mousedown', 'mouseup']) {
			window.addEventListener(type, event => {
				if (!isPickerControl(event.target)) blockInput(event);
			}, capture);
		}
		window.addEventListener('click', event => {
			if (isPickerControl(event.target)) return;
			event.preventDefault();
			event.stopImmediatePropagation();
			if (event.button !== 0 || (event.detail === 0 && !pointerType)) return;
			const target = pickAt(event);
			const type = event instanceof PointerEvent ? event.pointerType || pointerType : pointerType;
			pointerType = '';
			if (target && (type === 'mouse' || target === touchTarget)) {
				finish(target);
			} else {
				touchTarget = target;
				highlight(target);
			}
		}, capture);
		window.addEventListener('keydown', event => {
			if (event.key === 'Escape') {
				blockInput(event);
				finish(null);
			} else if (event.key === 'Tab') {
				blockInput(event);
				const next = !confirmButton.hidden && doc.activeElement !== confirmButton ? confirmButton : cancelButton;
				next.focus({ preventScroll: true });
			} else if (!isPickerControl(event.target) || (event.key !== 'Enter' && event.key !== ' ')) {
				blockInput(event);
			}
		}, capture);
		// Keep native button activation without forwarding its keys to page shortcuts.
		bar.addEventListener('keydown', event => event.stopPropagation());
		window.addEventListener('scroll', () => highlight(highlighted?.isConnected ? highlighted : null), capture);
		window.addEventListener('resize', () => highlight(highlighted?.isConnected ? highlighted : null), capture);
		confirmButton.addEventListener('click', () => finish(touchTarget?.isConnected ? touchTarget : null));
		cancelButton.addEventListener('click', () => finish(null));
		doc.body.append(overlay, bar);
		cancelButton.focus({ preventScroll: true });
	});
}

type ElementSnapshot = ReturnType<typeof snapshotElement>;

function lockScreenshot() {
	const overlay = window.document.createElement('div');
	overlay.setAttribute('data-feedback-ignore', '');
	Object.assign(overlay.style, {
		position: 'fixed', inset: '0', zIndex: '2147483646', cursor: 'wait', touchAction: 'none', userSelect: 'none',
		background: 'rgba(0, 0, 0, 0.18)', display: 'flex', alignItems: 'center', justifyContent: 'center', padding: '16px',
	});
	const status = window.document.createElement('div');
	status.setAttribute('role', 'status');
	status.setAttribute('aria-live', 'polite');
	status.textContent = 'スクリーンショットを撮影中…（操作せずにお待ちください）';
	Object.assign(status.style, {
		padding: '12px 16px', borderRadius: 'var(--MI-radius)', textAlign: 'center',
		background: 'var(--MI_THEME-panel)', color: 'var(--MI_THEME-fg)',
		border: '1px solid var(--MI_THEME-divider)',
	});
	overlay.append(status);
	const listeners = new AbortController();
	const options = { capture: true, passive: false, signal: listeners.signal };
	for (const type of [
		'pointerdown', 'pointerup', 'pointermove', 'pointercancel', 'mousedown', 'mouseup',
		'click', 'dblclick', 'auxclick', 'contextmenu', 'touchstart', 'touchmove', 'touchend', 'touchcancel',
		'wheel', 'keydown', 'keyup',
	]) {
		window.addEventListener(type, blockInput, options);
	}
	window.document.body.append(overlay);
	return () => {
		listeners.abort();
		overlay.remove();
	};
}

function waitForScreenshotPaint() {
	if (typeof window.requestAnimationFrame !== 'function') return;
	return new Promise<void>(resolve => {
		// Leave a paint between callbacks, with a timeout when frames are paused.
		let frame = window.requestAnimationFrame(() => {
			frame = window.requestAnimationFrame(() => {
				window.clearTimeout(timeout);
				resolve();
			});
		});
		const timeout = window.setTimeout(() => {
			window.cancelAnimationFrame(frame);
			resolve();
		}, 100);
	});
}

function queryRequired<T extends Element>(container: Element, selector: string): T {
	const element = container.querySelector<T>(selector);
	if (!element) throw new Error(`Missing feedback element: ${selector}`);
	return element;
}

class ScreenshotCaptureError extends Error {}

class ScreenshotModuleLoadError extends ScreenshotCaptureError {
	override name = 'ScreenshotModuleLoadError';
}

class ScreenshotTimeoutError extends ScreenshotCaptureError {
	override name = 'ScreenshotTimeoutError';
}

function recordScreenshotError(error: unknown) {
	// Browser errors can include page URLs, selectors, and DOM content. Only record known messages.
	let name = 'Error';
	let message = '[REDACTED]';
	if (error instanceof ScreenshotCaptureError) {
		name = error.name;
		message = error.message;
	} else if (error instanceof Error || error instanceof DOMException) {
		if (/^(?:SyntaxError|TypeError|SecurityError|InvalidStateError|IndexSizeError|AbortError)$/.test(error.name)) {
			name = error.name;
		}
		if (/\bDOMMatrix\b/.test(error.message)) message = 'DOMMatrix rejected a transform';
	}
	recordError('console.error', `feedback.screenshot: ${name}: ${message}`);
}

async function captureScreenshot(rect?: ElementSnapshot['rect']) {
	const controller = new AbortController();
	const { signal } = controller;
	const error = new ScreenshotTimeoutError('Screenshot timed out');
	let timer: number | undefined;
	const deadline = new Promise<never>((_, reject) => {
		timer = window.setTimeout(() => {
			controller.abort(error);
			reject(error);
		}, screenshotTimeout);
	});
	try {
		return await Promise.race([renderScreenshot(signal, rect), deadline]);
	} catch (error) {
		recordScreenshotError(error);
		throw error;
	} finally {
		window.clearTimeout(timer);
	}
}

async function renderScreenshot(signal: AbortSignal, rect?: ElementSnapshot['rect']) {
	const screenshotModule = await import('modern-screenshot').catch((cause: unknown) => {
		throw new ScreenshotModuleLoadError('Could not load the screenshot module', { cause });
	});
	signal.throwIfAborted();
	await waitForScreenshotPaint();
	signal.throwIfAborted();

	const width = Math.max(1, window.innerWidth);
	const height = Math.max(1, window.innerHeight);
	const viewport = { width, height };
	const canvas = await renderScreenshotCanvas(screenshotModule, signal, viewport, true).catch((error: unknown) => {
		signal.throwIfAborted();
		if (!(error instanceof Error || error instanceof DOMException) ||
			(error.name !== 'SyntaxError' && !/\bDOMMatrix\b/.test(error.message))) throw error;
		return renderScreenshotCanvas(screenshotModule, signal, viewport, false);
	});

	try {
		signal.throwIfAborted();
		if (rect) {
			const ctx = canvas.getContext('2d');
			if (!ctx) throw new ScreenshotCaptureError('Canvas 2D context unavailable');
			ctx.scale(canvas.width / width, canvas.height / height);
			ctx.fillStyle = 'rgba(134, 179, 0, 0.14)';
			ctx.strokeStyle = '#86b300';
			ctx.lineWidth = 3;
			ctx.fillRect(rect.x, rect.y, rect.width, rect.height);
			ctx.strokeRect(rect.x, rect.y, rect.width, rect.height);
		}

		const screenshot = encodeScreenshot(canvas);
		if (!screenshot) throw new ScreenshotCaptureError('Screenshot exceeds size limit');
		return screenshot;
	} finally {
		canvas.width = canvas.height = 0;
	}
}

function createScreenshotSandbox(doc: Document): HTMLIFrameElement | undefined {
	const sandbox = doc.createElement('iframe');
	sandbox.setAttribute('data-feedback-ignore', '');
	sandbox.width = '0';
	sandbox.height = '0';
	sandbox.style.visibility = 'hidden';
	sandbox.style.position = 'fixed';
	doc.body.appendChild(sandbox);
	try {
		const sandboxDoc = sandbox.contentDocument;
		if (!sandboxDoc) {
			sandbox.remove();
			return undefined;
		}
		sandboxDoc.open();
		sandboxDoc.write('<!DOCTYPE html><meta charset="UTF-8"><title></title><body></body>');
		sandboxDoc.close();
		if (sandboxDoc.querySelector('body') == null) {
			sandbox.remove();
			return undefined;
		}
		return sandbox;
	} catch {
		sandbox.remove();
		return undefined;
	}
}

async function renderScreenshotCanvas(
	{ createContext, destroyContext, domToCanvas }: typeof import('modern-screenshot'),
	signal: AbortSignal,
	{ width, height }: { width: number; height: number },
	restoreScrollPosition: boolean,
) {
	const doc = window.document;
	const { userAgent, maxTouchPoints } = navigator;
	const ios = /iPhone|iPad|iPod/i.test(userAgent) || (/Macintosh/i.test(userAgent) && maxTouchPoints > 1);
	const offscreen = new WeakSet<Node>();
	let clonedElements = 0;
	// 4.7.0 waits for all original images and videos before applying the clone filter.
	// Initialize on an empty node so only assets in the filtered clone are embedded.
	const context = await createContext<HTMLElement>(doc.createElement('div'), {
		width,
		height,
		scale: Math.min(window.devicePixelRatio || 1, ios ? 1 : 1.5, maxCaptureEdge / Math.max(width, height)),
		maximumCanvasSize: maxCaptureEdge,
		timeout: 1500,
		font: ios ? false : {},
		features: { restoreScrollPosition },
		filter: node => {
			signal.throwIfAborted();
			if (node.parentNode && offscreen.has(node.parentNode)) return false;
			if (node instanceof Element) {
				// Video cloning waits for a seek that may never complete. Canvas and iframe cloning can allocate their own surfaces.
				// Scripts are disabled in the SVG image, so a cloned noscript would render its fallback text and shift the page.
				if (node.matches(`${ignoreSelector}, head, noscript, template, video, canvas, iframe`) || isSecretInput(node)) return false;
				if (node.namespaceURI === 'http://www.w3.org/2000/svg' && node.localName === 'use') {
					const href = node.getAttribute('href') ?? node.getAttribute('xlink:href');
					const id = href?.split('#')[1];
					// embedSvgUse in 4.7.0 interpolates the raw fragment into querySelector.
					if (id && id !== CSS.escape(id)) return false;
				}
				if (node instanceof HTMLInputElement || node instanceof HTMLTextAreaElement) {
					return node.value === redactIoFeedbackSecrets(node.value);
				}
				if (node instanceof HTMLElement) {
					const { top, right, bottom, left } = node.getBoundingClientRect();
					if (bottom <= 0 || top >= height || right <= 0 || left >= width) {
						const style = window.getComputedStyle(node);
						if (style.display === 'none') return false;
						// Keep the outer box of offscreen, paint-contained timeline entries to preserve scroll layout.
						if (style.getPropertyValue('content-visibility') === 'auto') offscreen.add(node);
					}
				}
			}
			return !(node instanceof Text) || node.data === redactIoFeedbackSecrets(node.data);
		},
		onCloneEachNode: async node => {
			if (ios && node instanceof HTMLElement) {
				node.style.removeProperty('backdrop-filter');
				node.style.removeProperty('-webkit-backdrop-filter');
			}
			// The library walks the tree in microtasks. Let the deadline run even on long timelines.
			if (++clonedElements % 128 === 0) await new Promise(resolve => window.setTimeout(resolve, 0));
			signal.throwIfAborted();
		},
	});
	// modern-screenshot 4.7.0 sets sandbox.srcdoc lazily without awaiting load;
	// yielding in onCloneEachNode lets that async navigation replace document.body with null.
	const sandbox = createScreenshotSandbox(doc);
	if (sandbox) context.sandbox = sandbox;
	context.node = doc.documentElement;
	context.onEmbedNode = () => {
		signal.throwIfAborted();
		// The Safari/Firefox SVG decode workaround redraws the full canvas once per embedded image.
		context.drawImageCount = Math.min(context.drawImageCount, 2);
	};

	try {
		signal.throwIfAborted();
		return await domToCanvas(context);
	} finally {
		destroyContext(context);
		sandbox?.remove();
	}
}

function encodeScreenshot(canvas: HTMLCanvasElement) {
	const doc = window.document;
	let image = canvas;
	for (let attempt = 0; attempt < 3; attempt++) {
		for (const mimeType of ['image/webp', 'image/jpeg']) {
			for (const quality of [0.82, 0.65, 0.48]) {
				const prefix = `data:${mimeType};base64,`;
				const dataUrl = image.toDataURL(mimeType, quality);
				if (!dataUrl.startsWith(prefix)) continue;
				const base64 = dataUrl.slice(prefix.length);
				if (base64.length > 0 && base64.length <= maxScreenshotBytes / 3 * 4) {
					return { dataUrl, base64, mimeType };
				}
			}
		}

		if (attempt === 2) break;
		const scaled = doc.createElement('canvas');
		scaled.width = Math.max(1, Math.round(image.width * 0.6));
		scaled.height = Math.max(1, Math.round(image.height * 0.6));
		const ctx = scaled.getContext('2d');
		if (!ctx) throw new Error('Canvas 2D context unavailable');
		ctx.drawImage(image, 0, 0, scaled.width, scaled.height);
		image = scaled;
	}
	return undefined;
}

async function encodeImageFile(file: File) {
	const doc = window.document;
	const url = URL.createObjectURL(file);
	try {
		const image = doc.createElement('img');
		image.src = url;
		await image.decode();
		const scale = Math.min(1, maxAttachmentEdge / Math.max(image.naturalWidth, image.naturalHeight));
		const canvas = doc.createElement('canvas');
		canvas.width = Math.max(1, Math.round(image.naturalWidth * scale));
		canvas.height = Math.max(1, Math.round(image.naturalHeight * scale));
		const ctx = canvas.getContext('2d');
		if (!ctx) throw new Error('Canvas 2D context unavailable');
		ctx.drawImage(image, 0, 0, canvas.width, canvas.height);
		return encodeScreenshot(canvas);
	} finally {
		URL.revokeObjectURL(url);
	}
}

export function handleIoFeedbackShortcut(event: KeyboardEvent) {
	if (event.key !== feedbackShortcutKey || !event.shiftKey || event.ctrlKey || event.altKey || event.metaKey ||
		event.defaultPrevented || event.repeat || event.isComposing) return;
	if (event.composedPath().some(node => node instanceof HTMLElement &&
		(node.isContentEditable || node.matches('input, textarea, select, [role="textbox"]')))) return;
	if (window.document.querySelector(feedbackDialogSelector)) return;

	blockInput(event);
	openIoFeedbackModal(event);
}

export function openIoFeedbackModal(openEvent?: MouseEvent | KeyboardEvent) {
	const doc = window.document;
	if (doc.querySelector(feedbackDialogSelector)) return;

	const opener = openEvent?.currentTarget instanceof HTMLElement ? openEvent.currentTarget : doc.activeElement;
	const keyboardOpener = opener instanceof HTMLElement && (openEvent instanceof KeyboardEvent ||
		(opener.matches(':focus-visible') && (!openEvent || isKeyboardClick(openEvent))));
	if (!keyboardOpener && opener instanceof HTMLElement) opener.blur();
	const dialog = doc.createElement('dialog');
	dialog.className = 'io-feedback-dialog';
	dialog.setAttribute('data-feedback-ignore', '');
	dialog.setAttribute('aria-labelledby', 'io-feedback-title');
	dialog.innerHTML = `
		<style>
			.io-feedback-dialog {
				width: min(520px, calc(100% - 32px)); max-height: 90dvh; overflow: auto;
				box-sizing: border-box; padding: 20px; border-radius: 14px;
				background: var(--MI_THEME-panel); color: var(--MI_THEME-fg);
				border: 1px solid var(--MI_THEME-divider); box-shadow: 0 20px 60px #0007;
			}
			.io-feedback-dialog::backdrop { background: #0009; }
			.io-feedback-dialog h2 { font-size: 16px; margin: 0 0 14px; }
			.io-feedback-dialog fieldset { border: 0; padding: 0; margin: 0; min-width: 0; }
			.io-feedback-dialog .actions { display: flex; gap: 8px; margin: 0 0 12px; }
			.io-feedback-dialog .actions > button { flex: 1; }
			.io-feedback-dialog button {
				padding: 9px 12px; border-radius: 9px; cursor: pointer; color: inherit;
				background: transparent; border: 1px solid var(--MI_THEME-divider);
			}
			.io-feedback-dialog button[aria-pressed="true"] {
				border-color: var(--MI_THEME-accent); background: var(--MI_THEME-accentedBg);
			}
			.io-feedback-dialog button[type="submit"] {
				background: var(--MI_THEME-accent); color: var(--MI_THEME-fgOnAccent);
			}
			.io-feedback-dialog button:disabled { opacity: .55; cursor: wait; }
			.io-feedback-dialog textarea {
				display: block; width: 100%; min-height: 110px; resize: vertical; box-sizing: border-box;
				background: var(--MI_THEME-bg); color: inherit; padding: 10px 12px;
				border: 1px solid var(--MI_THEME-divider); border-radius: 9px; font: inherit;
			}
			.io-feedback-dialog small { display: block; margin: 4px 0 12px; opacity: .8; }
			.io-feedback-dialog label { display: flex; align-items: flex-start; gap: 8px; }
			.io-feedback-dialog figure { margin: 0 0 12px; padding: 10px; border: 1px solid var(--MI_THEME-divider); border-radius: 9px; }
			.io-feedback-dialog img { display: block; width: 100%; max-height: 180px; object-fit: contain; }
			.io-feedback-dialog p[role="status"]:empty { margin: 0; }
			.io-feedback-dialog [hidden] { display: none; }
			.io-feedback-dialog figcaption, .io-feedback-dialog footer { display: flex; gap: 8px; align-items: center; }
			.io-feedback-dialog figcaption { justify-content: space-between; }
			.io-feedback-dialog footer { justify-content: flex-end; }
		</style>
		<h2 id="io-feedback-title">フィードバックを送信</h2>
		<form>
			<fieldset>
				<div class="actions" role="group" aria-label="フィードバックの種類">
					<button type="button" data-category="bug" aria-pressed="true">バグ・不具合の報告</button>
					<button type="button" data-category="feature" aria-pressed="false">機能改善の要望</button>
				</div>
				<small>アカウントやモデレーションに関するお問い合わせは、<a href="https://go.misskey.io/support" target="_blank" rel="noopener noreferrer">公式サポート</a>へお願いします。</small>
				<div class="actions">
					<button type="button" data-capture="element">場所を選択</button>
					<button type="button" data-capture="viewport">画面全体をスクリーンショット</button>
				</div>
				<small>メニューや詳細画面を撮影するには、撮りたい画面を開いてから <kbd>Shift</kbd> + <kbd>${feedbackShortcutKey}</kbd> でフィードバックを開けます。</small>
				<button type="button" data-select-image aria-describedby="io-feedback-image-help">画像を選択</button>
				<input type="file" accept="image/*" hidden>
				<small id="io-feedback-image-help">画像は1枚添付できます。貼り付けや、この画面へのドラッグ＆ドロップでも添付できます。</small>
				<figure hidden>
					<img alt="添付画像のプレビュー">
					<figcaption><span></span><button type="button" data-clear>クリア</button></figcaption>
				</figure>
				<textarea aria-label="フィードバックの内容" maxlength="${maxMessageLength}" required></textarea>
				<small data-counter style="text-align:right">0 / ${maxMessageLength}</small>
				<label>
					<input type="checkbox" checked>
					<span>診断情報を含める
						<small>不具合の調査に必要なエラーログやブラウザ・画面情報などを送信します。</small>
					</span>
				</label>
			</fieldset>
			<p role="status"></p>
			<footer>
				<button type="button" data-close>閉じる</button>
				<button type="submit">送信する</button>
			</footer>
		</form>
	`;

	const form = queryRequired<HTMLFormElement>(dialog, 'form');
	const fields = queryRequired<HTMLFieldSetElement>(form, 'fieldset');
	const textarea = queryRequired<HTMLTextAreaElement>(fields, 'textarea');
	const checkbox = queryRequired<HTMLInputElement>(fields, 'input[type="checkbox"]');
	const fileInput = queryRequired<HTMLInputElement>(fields, 'input[type="file"]');
	const selectImageButton = queryRequired<HTMLButtonElement>(fields, '[data-select-image]');
	const counter = queryRequired(fields, '[data-counter]');
	const categoryButtons = fields.querySelectorAll('button[data-category]');
	const preview = queryRequired<HTMLElement>(fields, 'figure');
	const image = queryRequired<HTMLImageElement>(preview, 'img');
	const caption = queryRequired(preview, 'span');
	const status = queryRequired<HTMLParagraphElement>(form, 'p');
	const submitButton = queryRequired<HTMLButtonElement>(form, 'button[type="submit"]');
	const closeButton = queryRequired<HTMLButtonElement>(form, 'button[data-close]');
	let category: 'bug' | 'feature' = 'bug';
	let selectedElement: ElementSnapshot | undefined;
	let screenshot: Awaited<ReturnType<typeof captureScreenshot>> | undefined;
	let attachmentCaption = '画面全体のスクリーンショット';
	let keyboardSubmit = false;

	function restoreOpenerFocus(keyboard: boolean) {
		if (opener instanceof HTMLElement) {
			if (keyboard && keyboardOpener && opener.isConnected) opener.focus({ preventScroll: true });
			else if (doc.activeElement === opener) opener.blur();
		}
	}

	function closeDialog(keyboard: boolean, target = dialog) {
		target.close();
		target.remove();
		restoreOpenerFocus(keyboard);
	}

	function showCompletionDialog(title: string, text: string, restoreFocus: boolean) {
		const completion = doc.createElement('dialog');
		completion.className = dialog.className;
		completion.setAttribute('data-feedback-ignore', '');
		completion.setAttribute('aria-labelledby', 'io-feedback-completion-title');
		completion.setAttribute('aria-describedby', 'io-feedback-completion-text');
		completion.innerHTML = `
			<h2 id="io-feedback-completion-title"></h2>
			<p id="io-feedback-completion-text" style="white-space: pre-line; overflow-wrap: anywhere"></p>
			<footer><button type="button" autofocus>閉じる</button></footer>
		`;
		completion.prepend(queryRequired(dialog, 'style'));
		queryRequired(completion, 'h2').textContent = title;
		queryRequired(completion, 'p').textContent = text;
		const button = queryRequired<HTMLButtonElement>(completion, 'button');
		const dismiss = () => closeDialog(restoreFocus, completion);
		button.addEventListener('click', dismiss);
		completion.addEventListener('keydown', event => {
			if (event.key !== 'Escape') return;
			blockInput(event);
			dismiss();
		});
		completion.addEventListener('cancel', event => {
			if (event.target !== completion) return;
			event.preventDefault();
			dismiss();
		});
		completion.addEventListener('click', event => {
			if (event.target !== completion) return;
			const { left, top, right, bottom } = completion.getBoundingClientRect();
			if (event.clientX < left || event.clientX > right || event.clientY < top || event.clientY > bottom) dismiss();
		});
		doc.body.append(completion);
		completion.showModal();
		button.focus();
	}

	function updateCategory() {
		for (const button of categoryButtons) button.setAttribute('aria-pressed', String(button.getAttribute('data-category') === category));
		textarea.placeholder = category === 'bug' ? '起きた現象や操作手順を入力してください（最大500文字）' : '改善してほしい点や欲しい機能を入力してください（最大500文字）';
	}

	function showStatus(text: string) {
		status.textContent = text;
	}

	function updatePreview() {
		preview.hidden = !screenshot && !selectedElement;
		image.hidden = !screenshot;
		if (screenshot) image.src = screenshot.dataUrl;
		else image.removeAttribute('src');
		const label = selectedElement ? `選択箇所: ${selectedElement.accessibleName}` : attachmentCaption;
		caption.textContent = screenshot ? `${label}（送信前のプレビュー）` : label;
	}

	async function attachImage(file: File) {
		if (!dialog.open || submitButton.disabled) return;
		if (file.type && !file.type.startsWith('image/')) {
			showStatus('画像ファイルを選択してください。');
			return;
		}

		const focused = doc.activeElement;
		fields.disabled = closeButton.disabled = submitButton.disabled = true;
		showStatus('画像を読み込み中…');
		try {
			const attachment = await encodeImageFile(file);
			if (!attachment) {
				showStatus('画像を1.5 MB以下に縮小できませんでした。小さい画像を選択してください。');
				return;
			}
			selectedElement = undefined;
			screenshot = attachment;
			attachmentCaption = '添付画像';
			updatePreview();
			showStatus('画像を添付しました。');
		} catch {
			showStatus('画像を読み込めませんでした。別の画像を選択してください。');
		} finally {
			fields.disabled = closeButton.disabled = submitButton.disabled = false;
			if (focused instanceof HTMLElement && dialog.contains(focused) && (doc.activeElement === doc.body || doc.activeElement === dialog)) {
				focused.focus({ preventScroll: true });
			}
		}
	}

	selectImageButton.addEventListener('click', () => fileInput.click());
	fileInput.addEventListener('change', () => {
		const file = fileInput.files?.[0];
		fileInput.value = '';
		if (file) void attachImage(file);
	});
	dialog.addEventListener('paste', event => {
		const clipboard = event.clipboardData;
		if (!clipboard) return;
		const imageItem = Array.from(clipboard.items).find(item => item.kind === 'file' && item.type.startsWith('image/'));
		const file = imageItem?.getAsFile() ?? Array.from(clipboard.files).at(0);
		if (!file) return;
		blockInput(event);
		void attachImage(file);
	});
	dialog.addEventListener('dragover', event => {
		if (!event.dataTransfer?.types.includes('Files')) return;
		blockInput(event);
		event.dataTransfer.dropEffect = submitButton.disabled ? 'none' : 'copy';
	});
	dialog.addEventListener('drop', event => {
		const files = Array.from(event.dataTransfer?.files ?? []);
		const file = files.find(candidate => candidate.type.startsWith('image/')) ?? files.at(0);
		if (!file) return;
		blockInput(event);
		void attachImage(file);
	});

	for (const button of categoryButtons) {
		button.addEventListener('click', () => {
			category = button.getAttribute('data-category') === 'feature' ? 'feature' : 'bug';
			updateCategory();
		});
	}
	for (const button of fields.querySelectorAll<HTMLButtonElement>('button[data-capture]')) {
		button.addEventListener('click', async () => {
			if (!dialog.open || submitButton.disabled) return;
			let unlockScreenshot: (() => void) | undefined;
			let captureElement: ElementSnapshot | undefined;

			function prepareCapture(element?: Element) {
				unlockScreenshot = lockScreenshot();
				captureElement = element ? snapshotElement(element) : undefined;
			}

			dialog.close();
			showStatus('');
			try {
				if (button.dataset.capture === 'element') {
					if (await startIoFeedbackPicker(prepareCapture) === null) return;
				} else {
					prepareCapture();
				}
				screenshot = await captureScreenshot(captureElement?.rect);
				selectedElement = captureElement;
				attachmentCaption = '画面全体のスクリーンショット';
			} catch (error) {
				if (!screenshot) selectedElement = captureElement;
				showStatus(error instanceof ScreenshotModuleLoadError
					? 'スクリーンショットの取得に失敗しました。ページを再読み込みすると改善する場合があります。'
					: error instanceof ScreenshotTimeoutError
						? 'スクリーンショットの撮影が時間内に完了しませんでした。画像を選択して添付できます。'
						: 'スクリーンショットの取得に失敗しました。');
			} finally {
				unlockScreenshot?.();
				updatePreview();
				dialog.showModal();
				button.focus();
			}
		});
	}
	queryRequired<HTMLButtonElement>(fields, 'button[data-clear]').addEventListener('click', event => {
		selectedElement = undefined;
		screenshot = undefined;
		updatePreview();
		showStatus('');
		if (isKeyboardClick(event)) selectImageButton.focus({ preventScroll: true });
	});
	textarea.addEventListener('input', () => { counter.textContent = `${textarea.value.length} / ${maxMessageLength}`; });
	closeButton.addEventListener('click', event => closeDialog(isKeyboardClick(event)));
	dialog.addEventListener('keydown', event => {
		if (event.key !== 'Escape') return;
		blockInput(event);
		if (!submitButton.disabled) closeDialog(true);
	});
	dialog.addEventListener('cancel', event => {
		// A file picker dismissal fires a bubbling cancel on the input.
		if (event.target !== dialog) return;
		event.preventDefault();
		if (!submitButton.disabled) closeDialog(false);
	});
	submitButton.addEventListener('click', event => { keyboardSubmit = isKeyboardClick(event); });
	form.addEventListener('submit', async event => {
		event.preventDefault();
		const restoreFocus = keyboardSubmit;
		keyboardSubmit = false;
		if (submitButton.disabled) return;
		const message = textarea.value.trim();
		if (!message || message.length > maxMessageLength) {
			showStatus('内容を500文字以内で入力してください。');
			return;
		}
		const includeDiagnostics = checkbox.checked;
		const { pathname, search } = window.location;
		const diagnostics = includeDiagnostics ? {
			buildVersion: _VERSION_,
			route: redactIoFeedbackSecrets(pathname + search).slice(0, 512),
			viewport: { width: window.innerWidth, height: window.innerHeight, dpr: window.devicePixelRatio || 1 },
			userAgent: navigator.userAgent,
			isPwa: window.matchMedia('(display-mode: standalone)').matches ||
				('standalone' in navigator && navigator.standalone === true),
			deviceType: detectIoFeedbackDeviceType(),
			uiMode,
			language: navigator.language ? navigator.language.slice(0, 32) : undefined,
			selectedElement,
			errors,
			failedApis,
		} : undefined;
		fields.disabled = closeButton.disabled = submitButton.disabled = true;
		submitButton.textContent = '送信中…';
		showStatus('');
		let reportId: string;
		try {
			const response = await window.fetch(endpoint, {
				method: 'POST',
				credentials: 'omit',
				headers: { 'Content-Type': 'application/json' },
				body: JSON.stringify({
					category,
					message: redactIoFeedbackSecrets(message),
					buildVersion: _VERSION_,
					includeDiagnostics,
					diagnostics,
					screenshotBase64: screenshot?.base64,
					screenshotMimeType: screenshot?.mimeType,
					clientUserHint: $i ? { userId: $i.id, username: $i.username } : undefined,
				}),
			});
			if (!response.ok) {
				const body: { error?: string } | null = await response.json().catch(() => null);
				throw new Error(body?.error ?? `HTTP ${response.status}`);
			}
			const result: { reportId?: string } = await response.json();
			if (typeof result.reportId !== 'string' || !result.reportId) throw new Error('受付 ID を確認できませんでした。');
			reportId = result.reportId;
		} catch (err) {
			const detail = err instanceof Error ? redactIoFeedbackSecrets(err.message) : '';
			showStatus(detail ? `送信に失敗しました（${detail}）。` : '送信に失敗しました。');
			return;
		} finally {
			fields.disabled = closeButton.disabled = submitButton.disabled = false;
			submitButton.textContent = '送信する';
		}
		closeDialog(false);
		const title = 'フィードバックを送信しました';
		const text = `ご協力ありがとうございます。\n受付 ID: ${reportId}`;
		try {
			const os = await import('@/os.js');
			await os.alert({ type: 'success', title, text });
		} catch {
			showCompletionDialog(title, text, restoreFocus);
			return;
		}
		// MkDialog resolves before MkModal releases its focus trap.
		if (restoreFocus && keyboardOpener) queueMicrotask(() => restoreOpenerFocus(true));
	});

	updateCategory();
	doc.body.append(dialog);
	dialog.showModal();
}
