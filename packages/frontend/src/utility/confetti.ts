/*
 * SPDX-FileCopyrightText: syuilo and misskey-project
 * SPDX-License-Identifier: AGPL-3.0-only
 */

import _confetti from 'canvas-confetti';
import type * as Misskey from 'misskey-js';
import * as os from '@/os.js';
import { prefer } from '@/preferences.js';
import { isBirthday } from '@/utility/is-birthday.js';

export function confetti(options: { duration?: number; } = {}) {
	if (!prefer.s.animation) return;

	startConfetti(options.duration ?? 1000 * 4);
}

export function birthdayConfetti(user: Misskey.entities.UserDetailed) {
	if (!prefer.s.animation && !prefer.s.showBirthdayConfettiWithoutUiAnimations) return;
	if (!isBirthday(user)) return;

	startConfetti(1000 * 4);
}

function startConfetti(duration: number) {
	const animationEnd = Date.now() + duration;
	const defaults = {
		startVelocity: 30,
		spread: 360,
		ticks: 60,
		zIndex: os.claimZIndex('high'),
	} satisfies _confetti.Options;

	function randomInRange(min: number, max: number) {
		return Math.random() * (max - min) + min;
	}

	const interval = window.setInterval(() => {
		const timeLeft = animationEnd - Date.now();

		if (timeLeft <= 0) {
			return window.clearInterval(interval);
		}

		const particleCount = 50 * (timeLeft / duration);
		// since particles fall down, start a bit higher than random
		_confetti(Object.assign({}, defaults, { particleCount, origin: { x: randomInRange(0.1, 0.3), y: Math.random() - 0.2 } }));
		_confetti(Object.assign({}, defaults, { particleCount, origin: { x: randomInRange(0.7, 0.9), y: Math.random() - 0.2 } }));
	}, 250);
}
