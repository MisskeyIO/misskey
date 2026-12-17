/*
 * SPDX-FileCopyrightText: syuilo and misskey-project
 * SPDX-License-Identifier: AGPL-3.0-only
 */

import { afterEach, beforeEach, expect, test, vi } from 'vitest';
import type * as Misskey from 'misskey-js';
import type { PossiblyNonNormalizedPreferencesProfile } from '@/preferences/manager.js';
import { PreferencesManager } from '@/preferences/manager.js';
import { birthdayConfetti, confetti } from '@/utility/confetti.js';

const renderConfetti = vi.hoisted(() => vi.fn());
let preferencesManager: PreferencesManager;

vi.mock('canvas-confetti', () => ({ default: renderConfetti }));
vi.mock('@/os.js', () => ({ claimZIndex: () => 100 }));
vi.mock('@/preferences.js', () => ({
	get prefer() {
		return preferencesManager;
	},
}));

function loadPreferences(animation: boolean, birthdayOptIn?: boolean) {
	const preferences: PossiblyNonNormalizedPreferencesProfile['preferences'] = {
		animation: [[{}, animation, {}]],
	};
	if (birthdayOptIn !== undefined) {
		preferences.showBirthdayConfettiWithoutUiAnimations = [[{}, birthdayOptIn, {}]];
	}

	preferencesManager = new PreferencesManager({
		load: () => ({
			id: 'profile-1',
			version: '2026.7.0-io.3s',
			type: 'main',
			modifiedAt: 1,
			name: '',
			preferences,
		}),
		save: () => {},
		cloudGet: async () => null,
		cloudGetBulk: async () => ({}),
		cloudSet: async () => {},
	}, null);
}

beforeEach(() => {
	vi.useFakeTimers();
	vi.setSystemTime(new Date(2026, 4, 15));
	renderConfetti.mockClear();
});

afterEach(() => {
	vi.useRealTimers();
});

test.each([
	{ animation: true, birthdayOptIn: undefined, plays: true },
	{ animation: true, birthdayOptIn: false, plays: true },
	{ animation: false, birthdayOptIn: undefined, plays: false },
	{ animation: false, birthdayOptIn: false, plays: false },
	{ animation: false, birthdayOptIn: true, plays: true },
])('誕生日の紙吹雪（UIアニメーション: $animation、例外: $birthdayOptIn）', ({ animation, birthdayOptIn, plays }) => {
	loadPreferences(animation, birthdayOptIn);
	expect(preferencesManager.s.showBirthdayConfettiWithoutUiAnimations).toBe(birthdayOptIn ?? false);

	birthdayConfetti({ birthday: '2000-05-15' } as Misskey.entities.UserDetailed);
	vi.advanceTimersByTime(4000);

	// 250ms ごとに左右へ発射し、4秒で停止する。
	expect(renderConfetti).toHaveBeenCalledTimes(plays ? 30 : 0);
	expect(vi.getTimerCount()).toBe(0);
});

test.each(['2000-05-14', null])('今日が誕生日でないプロフィールには紙吹雪を表示しない（誕生日: %s）', (birthday) => {
	loadPreferences(false, true);

	birthdayConfetti({ birthday } as Misskey.entities.UserDetailed);
	vi.advanceTimersByTime(250);

	expect(renderConfetti).not.toHaveBeenCalled();
});

test.each([false, true])('他の紙吹雪はUIアニメーション設定に従う（UIアニメーション: %s）', (animation) => {
	loadPreferences(animation, true);

	confetti({ duration: 500 });
	vi.advanceTimersByTime(500);

	expect(renderConfetti).toHaveBeenCalledTimes(animation ? 2 : 0);
	expect(vi.getTimerCount()).toBe(0);
});
