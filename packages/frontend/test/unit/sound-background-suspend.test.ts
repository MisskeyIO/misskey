/*
 * SPDX-FileCopyrightText: syuilo and misskey-project
 * SPDX-License-Identifier: AGPL-3.0-only
 */

import { afterEach, beforeEach, expect, test, vi } from 'vitest';

vi.mock('@/i.js', () => ({ $i: null }));
vi.mock('@/preferences/manager.js', () => ({ getInitialPrefValue: vi.fn() }));

class FakeSource extends EventTarget {
	public onended: (() => void) | null = null;
	public readonly playbackRate = { value: 1 };
	public readonly start = vi.fn();
	public readonly connect = () => ({ connect: this.connect });

	// ブラウザと同じく、onended プロパティと ended イベントのリスナーの両方に通知する
	public end() {
		this.onended?.();
		this.dispatchEvent(new Event('ended'));
	}
}

const audioContext = globalThis.AudioContext;
const contexts: FakeAudioContext[] = [];
const sources: FakeSource[] = [];

class FakeAudioContext {
	public state: AudioContextState = 'running';
	public readonly suspend = vi.fn(async () => {
		this.state = 'suspended';
	});
	public readonly resume = vi.fn(async () => {
		this.state = 'running';
	});
	public readonly decodeAudioData = vi.fn(async () => ({}));
	public readonly createStereoPanner = () => ({ pan: { value: 0 } });
	public readonly createGain = () => ({ gain: { value: 0 } });
	public readonly createBufferSource = () => {
		const source = new FakeSource();
		sources.push(source);
		return source;
	};

	constructor() {
		contexts.push(this);
	}
}

function setVisibility(state: DocumentVisibilityState) {
	Object.defineProperty(window.document, 'visibilityState', { configurable: true, get: () => state });
	window.document.dispatchEvent(new Event('visibilitychange'));
}

async function playOnce() {
	const { playUrl } = await import('@/utility/sound.js');
	await playUrl('/client-assets/sounds/syuilo/n-ea.mp3', { volume: 1 });
	const context = contexts.at(-1);
	const source = sources.at(-1);
	if (context == null || source == null) throw new Error('playback must create an audio context and a source');
	return { context, source };
}

beforeEach(() => {
	vi.resetModules();
	contexts.length = 0;
	sources.length = 0;
	vi.stubGlobal('AudioContext', FakeAudioContext);
	vi.spyOn(window, 'fetch').mockResolvedValue(new Response());
	setVisibility('visible');
});

afterEach(() => {
	vi.restoreAllMocks();
	vi.stubGlobal('AudioContext', audioContext);
	setVisibility('visible');
	Reflect.deleteProperty(window.document, 'visibilityState');
});

test('suspends the audio context while the page is hidden and resumes it when shown again', async () => {
	const { context } = await playOnce();

	setVisibility('hidden');
	expect(context.suspend).toHaveBeenCalledOnce();
	await vi.waitFor(() => expect(context.state).toBe('suspended'));

	setVisibility('visible');
	expect(context.resume).toHaveBeenCalledOnce();
	await vi.waitFor(() => expect(context.state).toBe('running'));
});

test('resumes to play a sound in the background and suspends again once it has finished', async () => {
	const { context, source: foreground } = await playOnce();
	foreground.end();
	setVisibility('hidden');
	await vi.waitFor(() => expect(context.state).toBe('suspended'));

	const { source } = await playOnce();
	expect(context.resume).toHaveBeenCalledOnce();
	expect(source.start).toHaveBeenCalledOnce();
	await vi.waitFor(() => expect(context.state).toBe('running'));

	source.end();
	expect(context.suspend).toHaveBeenCalledTimes(2);
	await vi.waitFor(() => expect(context.state).toBe('suspended'));
});

test('does not suspend after a sound ends while the page is visible', async () => {
	const { context, source } = await playOnce();

	source.end();

	expect(context.suspend).not.toHaveBeenCalled();
	expect(context.state).toBe('running');
});

test('waits for every background sound to finish before suspending', async () => {
	const { context, source: first } = await playOnce();
	const { source: second } = await playOnce();
	setVisibility('hidden');
	await vi.waitFor(() => expect(context.state).toBe('suspended'));
	const { source: third } = await playOnce();
	await vi.waitFor(() => expect(context.state).toBe('running'));

	first.end();
	second.end();
	expect(context.suspend).toHaveBeenCalledOnce();

	third.end();
	expect(context.suspend).toHaveBeenCalledTimes(2);
});

test('still suspends after a background sound when the caller has replaced onended', async () => {
	const { context, source: foreground } = await playOnce();
	foreground.end();
	setVisibility('hidden');
	await vi.waitFor(() => expect(context.state).toBe('suspended'));

	const { source } = await playOnce();
	source.onended = () => {};
	await vi.waitFor(() => expect(context.state).toBe('running'));

	source.end();
	expect(context.suspend).toHaveBeenCalledTimes(2);
	await vi.waitFor(() => expect(context.state).toBe('suspended'));
});
