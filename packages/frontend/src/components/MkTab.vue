<!--
SPDX-FileCopyrightText: syuilo and misskey-project
SPDX-License-Identifier: AGPL-3.0-only
-->

<template>
	<div ref="tabsRoot" :class="[$style.tabsRoot, { [$style.scrollable]: scrollable }]" @focusin="onFocusIn">
		<button
			v-for="option in tabs"
			:key="option.key"
			:class="['_button', $style.tabButton, { [$style.active]: modelValue === option.key }]"
			:disabled="!scrollable && modelValue === option.key"
			:aria-pressed="scrollable ? modelValue === option.key : undefined"
			@click="update(option.key)"
		>
			<i v-if="option.icon" :class="[option.icon, $style.icon]"></i>
			{{ option.label }}
		</button>
	</div>
</template>

<script lang="ts">
export type Tab<T = string> = {
	key: T;
	icon?: string;
	label?: string;
};
</script>

<script setup lang="ts" generic="const T extends Tab">
import { useTemplateRef, watch } from 'vue';

const props = defineProps<{
	tabs: T[];
	scrollable?: boolean;
}>();

const model = defineModel<T['key']>();
const tabsRoot = useTemplateRef('tabsRoot');

function revealTab(button: HTMLButtonElement) {
	const root = tabsRoot.value;
	if (!props.scrollable || !root || root.scrollWidth <= root.clientWidth) return;

	const row = root.getBoundingClientRect();
	const tab = button.getBoundingClientRect();
	const left = tab.left - row.left;
	const right = tab.right - row.right;
	if (left < 0 || right > 0) {
		root.scrollBy({ left: left < 0 ? left : right, behavior: 'instant' });
	}
}

function revealSelectedTab() {
	const selected = tabsRoot.value?.querySelector<HTMLButtonElement>('button[aria-pressed="true"]');
	if (selected) revealTab(selected);
}

function onFocusIn(event: FocusEvent) {
	if (event.target instanceof HTMLButtonElement) revealTab(event.target);
}

watch(model, revealSelectedTab, { flush: 'post' });
watch(() => props.scrollable ? tabsRoot.value : null, (root, _, onCleanup) => {
	if (!root) return;

	const observer = new ResizeObserver(revealSelectedTab);
	observer.observe(root);
	onCleanup(() => observer.disconnect());
}, { flush: 'post' });

function update(key: T['key']) {
	model.value = key;
}
</script>

<style module lang="scss">
.tabsRoot {
	display: flex;
	font-size: 90%;
}

.tabButton {
	flex: 1;
	padding: 10px 8px;
	border-radius: 999px;

	&:disabled {
		opacity: 1 !important;
		cursor: default;
	}

	&.active {
		color: var(--MI_THEME-accent);
		background: var(--MI_THEME-accentedBg);
	}

	&:not(.active):hover {
		color: var(--MI_THEME-fgHighlighted);
		background: var(--MI_THEME-panelHighlight);
	}

	&:not(:first-child) {
		margin-left: 8px;
	}

	> .icon {
		margin-right: 6px;
	}
}

.scrollable {
	overflow-x: auto;

	> .tabButton {
		min-width: max-content;
		max-width: none;
		white-space: nowrap;
	}
}

@container (max-width: 500px) {
	.tabsRoot {
		font-size: 80%;
	}

	.tabButton {
		padding: 11px 8px;
	}
}
</style>
