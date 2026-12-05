/*
 * SPDX-FileCopyrightText: syuilo and misskey-project
 * SPDX-License-Identifier: AGPL-3.0-only
 */

import { afterEach, beforeEach, expect, test, vi } from 'vitest';
import { cleanup, render, waitFor } from '@testing-library/vue';
import type * as Misskey from 'misskey-js';
import { preferState } from '../setup.unit.js';
import * as sound from '@/utility/sound.js';
import WidgetJobQueue from '@/widgets/WidgetJobQueue.vue';

const channel = vi.hoisted(() => ({
	on: vi.fn<(event: string, listener: (stats: Misskey.entities.QueueStats) => void) => void>(),
	off: vi.fn(),
	send: vi.fn(),
	dispose: vi.fn(),
}));

vi.mock('@/stream.js', () => ({ useStream: () => ({ useChannel: () => channel }) }));
vi.mock('@/os.js', () => ({}));
vi.mock('@/utility/sound.js', () => ({
	isMute: vi.fn(),
	loadAudio: vi.fn(),
	createSourceNode: vi.fn(),
}));

const jammed = { activeSincePrevTick: 0, active: 0, waiting: 1, delayed: 0 };
const buffer = {} as AudioBuffer;
const start = vi.fn();

beforeEach(() => {
	vi.clearAllMocks();
	vi.mocked(sound.loadAudio).mockResolvedValue(buffer);
	vi.mocked(sound.isMute).mockReturnValue(false);
	vi.mocked(sound.createSourceNode).mockReturnValue({
		soundSource: { start } as unknown as AudioBufferSourceNode,
		panNode: {} as StereoPannerNode,
		gainNode: {} as GainNode,
	});
});

afterEach(() => {
	cleanup();
	delete preferState['sound.masterVolume'];
});

test('applies the current master volume and mute setting to queue alerts', async () => {
	preferState['sound.masterVolume'] = 0;
	render(WidgetJobQueue, { props: { widget: { id: 'widget-1', data: { sound: true } } } });
	await waitFor(() => expect(sound.loadAudio).toHaveBeenCalledOnce());

	const onStats = channel.on.mock.calls.find(([event]) => event === 'stats')?.[1];
	expect(onStats).toBeDefined();
	const stats = { inbox: jammed, deliver: jammed };

	onStats?.(stats);
	expect(start).not.toHaveBeenCalled();

	preferState['sound.masterVolume'] = 0.4;
	vi.mocked(sound.isMute).mockReturnValue(true);
	onStats?.(stats);
	expect(start).not.toHaveBeenCalled();

	vi.mocked(sound.isMute).mockReturnValue(false);
	onStats?.(stats);
	expect(sound.createSourceNode).toHaveBeenCalledWith(buffer, { volume: 0.4 });
	expect(start).toHaveBeenCalledOnce();
});
