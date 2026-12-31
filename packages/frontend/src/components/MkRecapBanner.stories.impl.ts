/*
 * SPDX-FileCopyrightText: syuilo and misskey-project
 * SPDX-License-Identifier: AGPL-3.0-only
 */

/* eslint-disable @typescript-eslint/explicit-function-return-type */
/* eslint-disable import/no-default-export */
import type { StoryObj } from '@storybook/vue3-vite';
import MkRecapBanner from './MkRecapBanner.vue';

export const Default = {
	render(args) {
		return {
			components: { MkRecapBanner },
			setup() {
				return { args };
			},
			template: '<MkRecapBanner v-bind="args"/>',
		};
	},
	args: { layout: 'wide' },
	parameters: { layout: 'centered' },
} satisfies StoryObj<typeof MkRecapBanner>;

export const IconOnly = {
	...Default,
	args: { layout: 'tile' },
} satisfies StoryObj<typeof MkRecapBanner>;

export const Horizontal = {
	...Default,
	args: { layout: 'bar' },
} satisfies StoryObj<typeof MkRecapBanner>;
