/*
 * SPDX-FileCopyrightText: syuilo and misskey-project
 * SPDX-License-Identifier: AGPL-3.0-only
 */

import { afterEach, describe, expect, test, vi } from 'vitest';
import { createApp, h, nextTick, ref } from 'vue';
import MkAnalogClock from '@/components/MkAnalogClock.vue';

const { renderers } = vi.hoisted(() => ({ renderers: new Set<() => void>() }));

vi.mock('@/utility/idle-render.js', () => ({
	defaultIdlingRenderScheduler: renderers,
}));

vi.mock('@/theme.js', () => ({
	themeManager: {
		currentCompiledTheme: { bg: '#fff', fg: '#000', accent: '#369' },
		on: vi.fn(),
		off: vi.fn(),
	},
}));

let unmount: (() => void) | undefined;

afterEach(() => {
	unmount?.();
	unmount = undefined;
	renderers.clear();
});

function mountClock(initialAnimation: 'none' | 'elastic') {
	const sAnimation = ref(initialAnimation);
	const container = document.createElement('div');
	let time = Date.UTC(2026, 0, 1, 10, 59, 58);
	const app = createApp({
		render: () => h(MkAnalogClock, { sAnimation: sAnimation.value, offset: 0, now: () => new Date(time) }),
	});
	app.mount(container);
	unmount = () => app.unmount();

	async function advance(seconds: number) {
		time += seconds * 1000;
		for (const render of [...renderers]) {
			render();
		}
		await nextTick();
	}

	const [secondHand, minuteHand, hourHand] = container.querySelectorAll('line');
	const secondAngle = () => Number(secondHand.style.transform.match(/^rotateZ\((.+)rad\)$/)?.[1]);
	return { secondHand, minuteHand, hourHand, secondAngle, sAnimation, advance };
}

describe('MkAnalogClock', () => {
	test('keeps all hands current across an hour boundary with animation disabled from mount', async () => {
		const { secondHand, minuteHand, hourHand, secondAngle, advance } = mountClock('none');

		expect(secondHand.classList).toHaveLength(1);
		expect(secondAngle()).toBeCloseTo(Math.PI * 58 / 30);

		await advance(1);
		await advance(1);
		await advance(15);

		const minuteAngle = Math.PI * 0.25 / 30;
		const hourAngle = Math.PI * (11 + 0.25 / 60) / 6;
		expect(Number(minuteHand.getAttribute('x2'))).toBeCloseTo(5 + 4 * Math.sin(minuteAngle));
		expect(Number(hourHand.getAttribute('x2'))).toBeCloseTo(5 + 2.75 * Math.sin(hourAngle));
		expect(secondAngle()).toBeCloseTo(Math.PI / 2);
	});

	test('turns off animation immediately even during the second hand rollover', async () => {
		const { secondHand, secondAngle, sAnimation, advance } = mountClock('elastic');

		expect(secondHand.classList.length).toBeGreaterThan(1);
		await advance(1);
		await advance(1);
		expect(secondAngle()).toBeCloseTo(Math.PI * 2);

		sAnimation.value = 'none';
		await nextTick();
		expect(secondHand.classList).toHaveLength(1);

		await advance(1);
		expect(secondAngle()).toBeCloseTo(Math.PI / 30);
	});
});
