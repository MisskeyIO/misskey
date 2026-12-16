/*
 * SPDX-FileCopyrightText: syuilo and misskey-project
 * SPDX-License-Identifier: AGPL-3.0-only
 */

import { cleanup, fireEvent, render } from '@testing-library/vue';
import { afterEach, expect, test, vi } from 'vitest';
import MkPaginationControl from '@/components/MkPaginationControl.vue';
import { Paginator } from '@/utility/paginator.js';

vi.mock('@/utility/misskey-api.js', () => ({ misskeyApi: vi.fn() }));
vi.mock('@/os.js', () => ({ popup: vi.fn() }));
vi.mock('@/components/global/MkA.vue', () => ({ default: {} }));

afterEach(() => {
	cleanup();
	vi.restoreAllMocks();
});

async function openDateInput() {
	const now = new Date(2031, 5, 15, 12).getTime();
	vi.spyOn(Date, 'now').mockReturnValue(now);

	const paginator = new Paginator('users/notes', {});
	const reload = vi.spyOn(paginator, 'reload').mockResolvedValue();
	const view = render(MkPaginationControl, {
		props: { paginator },
		global: {
			directives: { tooltip: {}, 'adaptive-border': {} },
			stubs: { MkSelect: true },
		},
	});

	const toggle = view.container.querySelector('.ti-calendar-clock')?.closest('button');
	if (!toggle) throw new Error('Missing calendar button');

	await fireEvent.click(toggle);
	const input = view.container.querySelector<HTMLInputElement>('input[type="date"]');
	if (!input) throw new Error('Missing date input');

	expect(input.value).toBe('2031-06-15');
	expect(paginator.initialDate).toBe(now);
	reload.mockClear();

	return { input, paginator, reload, toggle };
}

test.each(['Enter', 'NumpadEnter', 'focusout'])('applies the complete date on %s after editing the year', async (commitEvent) => {
	const { input, paginator, reload } = await openDateInput();
	const initialDate = paginator.initialDate;

	for (const value of ['0002-06-15', '0020-06-15', '', '0202-06-15', '2024-06-15']) {
		await fireEvent.update(input, value);
		expect(input.value).toBe(value);
		expect(paginator.initialDate).toBe(initialDate);
		expect(reload).not.toHaveBeenCalled();
	}

	if (commitEvent === 'focusout') {
		await fireEvent.focusOut(input);
	} else {
		await fireEvent.keyDown(input, { key: 'Enter', code: commitEvent });
	}

	expect(paginator.initialDate).toBe(Date.UTC(2024, 5, 15));
	expect(input.value).toBe('2024-06-15');
	expect(reload).toHaveBeenCalledOnce();

	await fireEvent.focusOut(input);
	expect(reload).toHaveBeenCalledOnce();
});

test.each(['Enter', 'NumpadEnter'])('does not apply the date on %s while the IME is composing', async (code) => {
	const { input, paginator, reload } = await openDateInput();
	const initialDate = paginator.initialDate;

	await fireEvent.update(input, '2024-06-15');
	await fireEvent.keyDown(input, { key: 'Enter', code, isComposing: true });
	await fireEvent.keyDown(input, { key: 'Process', code, keyCode: 229 });

	expect(paginator.initialDate).toBe(initialDate);
	expect(reload).not.toHaveBeenCalled();

	await fireEvent.keyDown(input, { key: 'Enter', code });

	expect(paginator.initialDate).toBe(Date.UTC(2024, 5, 15));
	expect(reload).toHaveBeenCalledOnce();
});

test('ignores an unchanged or empty date and clears the filter when the calendar is closed', async () => {
	const { input, paginator, reload, toggle } = await openDateInput();
	const initialDate = paginator.initialDate;

	await fireEvent.focusOut(input);
	expect(paginator.initialDate).toBe(initialDate);
	expect(reload).not.toHaveBeenCalled();

	await fireEvent.update(input, '');
	await fireEvent.focusOut(input);

	expect(paginator.initialDate).toBe(initialDate);
	expect(reload).not.toHaveBeenCalled();

	await fireEvent.click(toggle);

	expect(input.isConnected).toBe(false);
	expect(paginator.initialDate).toBeNull();
	expect(reload).toHaveBeenCalledOnce();
});
