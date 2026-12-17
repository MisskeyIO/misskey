/*
 * SPDX-FileCopyrightText: syuilo and misskey-project
 * SPDX-License-Identifier: AGPL-3.0-only
 */

import { afterEach, beforeEach, expect, test, vi } from 'vitest';
import { preferState } from '../setup.unit.js';
import type { SoundStore } from '@/preferences/def.js';

vi.mock('@/i.js', () => ({ $i: { policies: { canUseDriveFileInSoundSettings: true } } }));
vi.mock('@/preferences/manager.js', () => ({
	getInitialPrefValue: () => ({ type: 'syuilo/n-ea', volume: 1 }),
}));

const driveSound: SoundStore = {
	type: '_driveFile_',
	fileId: 'file-1',
	fileUrl: 'https://example.test/sound.mp3',
	volume: 0.5,
};

const audioContext = globalThis.AudioContext;
const gain = { value: 0 };
const start = vi.fn();
const connect = () => ({ connect });
const decodeAudioData = vi.fn().mockResolvedValue({});

beforeEach(() => {
	vi.resetModules();
	start.mockClear();
	decodeAudioData.mockClear();
	preferState['sound.masterVolume'] = 0.5;
	preferState['sound.on.notification'] = driveSound;
	vi.stubGlobal('AudioContext', class {
		decodeAudioData = decodeAudioData;
		createStereoPanner = () => ({ pan: { value: 0 } });
		createGain = () => ({ gain });
		createBufferSource = () => ({ connect, playbackRate: { value: 1 }, start });
	});
});

afterEach(() => {
	vi.restoreAllMocks();
	vi.stubGlobal('AudioContext', audioContext);
	delete preferState['sound.masterVolume'];
	delete preferState['sound.on.notification'];
	Reflect.deleteProperty(navigator, 'userActivation');
});

function setActivation(hasBeenActive: boolean) {
	Object.defineProperty(navigator, 'userActivation', { configurable: true, value: { hasBeenActive } });
}

function mockAudioFetch() {
	const originalFetch = window.fetch;
	const fetchAudio = vi.fn<typeof fetch>();
	vi.spyOn(window, 'fetch').mockImplementation((input, init) => (
		typeof input === 'string' && input.endsWith('.mp3')
			? fetchAudio(input, init)
			: originalFetch(input, init)
	));
	return fetchAudio;
}

test('does not load the fallback when playback has no user activation', async () => {
	setActivation(false);
	const { playMisskeySfx } = await import('@/utility/sound.js');
	const fetchAudio = mockAudioFetch();

	playMisskeySfx('notification');
	await Promise.resolve();

	expect(fetchAudio).not.toHaveBeenCalled();
});

test('keeps the drive-file fallback within the playback guard and applies the configured volume', async () => {
	setActivation(true);
	const { playMisskeySfxFile } = await import('@/utility/sound.js');
	const fetchAudio = mockAudioFetch()
		.mockRejectedValueOnce(new Error('Audio unavailable'))
		.mockResolvedValueOnce(new Response());

	const playing = playMisskeySfxFile(driveSound, 'notification');
	await expect(playMisskeySfxFile(driveSound, 'notification')).resolves.toBe(false);
	await expect(playing).resolves.toBe(true);

	expect(fetchAudio.mock.calls.map(([url]) => url)).toEqual([
		driveSound.fileUrl,
		'/client-assets/sounds/syuilo/n-ea.mp3',
	]);
	expect(gain.value).toBe(0.25);
	expect(start).toHaveBeenCalledOnce();
});

test('honors volume changes made while audio is loading', async () => {
	setActivation(true);
	const buffer = Promise.withResolvers<AudioBuffer>();
	decodeAudioData.mockReturnValueOnce(buffer.promise);
	const { playMisskeySfxFile } = await import('@/utility/sound.js');
	mockAudioFetch().mockResolvedValueOnce(new Response());

	const playing = playMisskeySfxFile(driveSound, 'notification');
	await vi.waitFor(() => expect(decodeAudioData).toHaveBeenCalledOnce());
	preferState['sound.masterVolume'] = 0;
	buffer.resolve({} as AudioBuffer);
	await expect(playing).resolves.toBe(true);

	expect(start).not.toHaveBeenCalled();
});
