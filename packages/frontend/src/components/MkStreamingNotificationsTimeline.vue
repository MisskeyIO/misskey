<!--
SPDX-FileCopyrightText: syuilo and misskey-project
SPDX-License-Identifier: AGPL-3.0-only
-->

<template>
<component :is="prefer.s.enablePullToRefresh ? MkPullToRefresh : 'div'" :refresher="() => reload()">
	<MkLoading v-if="paginator.fetching.value"/>

	<MkError v-else-if="paginator.error.value" @retry="init()"/>

	<div v-else-if="displayedNotifications.length === 0" key="_empty_">
		<slot name="empty"><MkResult type="empty" :text="i18n.ts.noNotifications"/></slot>
	</div>

	<div v-else ref="rootEl">
		<component
			:is="prefer.s.animation ? TransitionGroup : 'div'" :class="[$style.notifications]"
			:enterActiveClass="$style.transition_x_enterActive"
			:leaveActiveClass="$style.transition_x_leaveActive"
			:enterFromClass="$style.transition_x_enterFrom"
			:leaveToClass="$style.transition_x_leaveTo"
			:moveClass="$style.transition_x_move"
			tag="div"
		>
			<div v-for="(notification, i) in displayedNotifications" :key="notification.id" :data-scroll-anchor="notification.id" :class="$style.item">
				<div v-if="getNotificationSeparatorInfo(i)" :class="$style.date">
					<span><i class="ti ti-chevron-up"></i> {{ getNotificationSeparatorInfo(i)?.prevText }}</span>
					<span style="height: 1em; width: 1px; background: var(--MI_THEME-divider);"></span>
					<span>{{ getNotificationSeparatorInfo(i)?.nextText }} <i class="ti ti-chevron-down"></i></span>
				</div>
				<MkNote v-if="isNoteNotification(notification)" :class="$style.content" :note="notification.note" :withHardMute="true"/>
				<XNotification v-else :class="$style.content" :notification="notification" :withTime="true" :full="true"/>
			</div>
		</component>
		<button v-show="paginator.canFetchOlder.value" key="_more_" v-appear="prefer.s.enableInfiniteScroll ? paginator.fetchOlder : null" :disabled="paginator.fetchingOlder.value" class="_button" :class="$style.more" @click="paginator.fetchOlder">
			<div v-if="!paginator.fetchingOlder.value">{{ i18n.ts.loadMore }}</div>
			<MkLoading v-else/>
		</button>
	</div>
</component>
</template>

<script lang="ts" setup>
import { onUnmounted, onMounted, onActivated, onDeactivated, computed, useTemplateRef, TransitionGroup, markRaw, watch } from 'vue';
import * as Misskey from 'misskey-js';
import { notificationTypes } from 'misskey-js';
import { useDocumentVisibility } from '@@/js/use-document-visibility.js';
import { getScrollContainer, scrollToTop } from '@@/js/scroll.js';
import XNotification from '@/components/MkNotification.vue';
import MkNote from '@/components/MkNote.vue';
import { useStream } from '@/stream.js';
import { i18n } from '@/i18n.js';
import MkPullToRefresh from '@/components/MkPullToRefresh.vue';
import { prefer } from '@/preferences.js';
import { isSeparatorNeeded, getSeparatorInfo } from '@/utility/timeline-date-separate.js';
import { filterMutedNotification } from '@/utility/filter-muted-notification.js';
import type { IPaginator } from '@/utility/paginator.js';
import { Paginator } from '@/utility/paginator.js';
import { $i } from '@/i.js';
import { markNotificationsReadLocally } from '@/accounts.js';

const props = defineProps<{
	excludeTypes?: typeof notificationTypes[number][] | null;
}>();

const rootEl = useTemplateRef('rootEl');

type Notification = Misskey.entities.Notification;
type NoteNotification = Extract<Notification, { type: 'reply' | 'quote' | 'mention' }>;

const paginator: IPaginator<Notification> = prefer.s.useGroupedNotifications ? markRaw(new Paginator('i/notifications-grouped', {
	limit: 20,
	computedParams: computed(() => ({
		excludeTypes: props.excludeTypes ?? undefined,
	})),
})) : markRaw(new Paginator('i/notifications', {
	limit: 20,
	computedParams: computed(() => ({
		excludeTypes: props.excludeTypes ?? undefined,
	})),
}));

const displayedNotifications = computed(() => paginator.items.value.filter(filterMutedNotification));

function isNoteNotification(notification: Notification): notification is NoteNotification {
	return notification.type === 'reply' || notification.type === 'quote' || notification.type === 'mention';
}

function getNotificationSeparatorInfo(index: number) {
	const previous = displayedNotifications.value[index - 1];
	const current = displayedNotifications.value[index];
	if (!previous || !current || !isSeparatorNeeded(previous.createdAt, current.createdAt)) return null;
	return getSeparatorInfo(previous.createdAt, current.createdAt);
}

function isTop() {
	if (scrollContainer == null) return true;
	if (rootEl.value == null) return true;
	const scrollTop = scrollContainer.scrollTop;
	const tlTop = rootEl.value.offsetTop - scrollContainer.offsetTop;
	return scrollTop <= tlTop;
}

function releaseQueue() {
	paginator.releaseQueue();
	scrollToTop(rootEl.value!);
}

let scrollContainer: HTMLElement | null = null;

function onScrollContainerScroll() {
	if (isTop()) {
		paginator.releaseQueue();
	}
}

watch(rootEl, (el) => {
	if (el && scrollContainer == null) {
		scrollContainer = getScrollContainer(el);
		if (scrollContainer == null) return;
		scrollContainer.addEventListener('scroll', onScrollContainerScroll, { passive: true }); // ほんとはscrollendにしたいけどiosが非対応
	}
}, { immediate: true });

const visibility = useDocumentVisibility();
let isPausingUpdate = false;
// <KeepAlive> でキャッシュされて画面外にある間は false
let isActive = true;
// 画面外にある間に受信し、まだ既読にしていない通知があるか
let hasUnreadOffscreen = false;

function isOnScreen() {
	return isActive && window.document.visibilityState === 'visible';
}

function readNotificationsOnScreen() {
	const hasUnread = hasUnreadOffscreen || ($i != null && ($i.hasUnreadNotification || $i.unreadNotificationsCount > 0));
	if (!hasUnread) return;
	hasUnreadOffscreen = false;
	useStream().send('readNotification');
	markNotificationsReadLocally();
}

watch(visibility, () => {
	if (visibility.value === 'hidden') {
		isPausingUpdate = true;
	} else { // 'visible'
		isPausingUpdate = false;
		if (isTop()) {
			releaseQueue();
		}
		if (isActive) {
			readNotificationsOnScreen();
		}
	}
});

function onNotification(notification: Misskey.entities.Notification) {
	const isMuted = props.excludeTypes?.some(type => type === notification.type) ?? false;
	if (isMuted || isOnScreen()) {
		useStream().send('readNotification');
	} else {
		hasUnreadOffscreen = true;
	}

	if (!isMuted && filterMutedNotification(notification)) {
		if (isTop() && !isPausingUpdate) {
			paginator.prepend(notification);
		} else {
			paginator.enqueue(notification);
		}
	}
}

async function fetchNotifications(load: () => Promise<void>) {
	await load();
	// 取得が後続の init/reload に置き換えられた場合 (fetching のまま) や失敗時は何もしない
	if (paginator.fetching.value || paginator.error.value) return;
	// i/notifications(-grouped) は通知を返したときにサーバー側で既読化するので、
	// WebSocket の readAllNotifications を待たずに未読バッジを消す
	if (paginator.items.value.length > 0) {
		markNotificationsReadLocally();
	}
}

function init() {
	return fetchNotifications(() => paginator.init());
}

function reload() {
	return fetchNotifications(() => paginator.reload());
}

let connection: Misskey.IChannelConnection<Misskey.Channels['main']> | null = null;

onMounted(() => {
	init();

	if (paginator.computedParams) {
		watch(paginator.computedParams, () => {
			reload();
		}, { immediate: false, deep: true });
	}

	connection = useStream().useChannel('main');
	connection.on('notification', onNotification);
	connection.on('notificationFlushed', reload);
});

onDeactivated(() => {
	isActive = false;
});

onActivated(() => {
	// 初回マウント時は init() が既読化するので、<KeepAlive> からの復帰時のみ処理する
	if (isActive) return;
	isActive = true;
	if (isTop()) {
		paginator.releaseQueue();
	}
	if (window.document.visibilityState === 'visible') {
		readNotificationsOnScreen();
	}
});

onUnmounted(() => {
	if (connection) connection.dispose();
	if (scrollContainer != null) {
		scrollContainer.removeEventListener('scroll', onScrollContainerScroll);
	}
});

defineExpose({
	reload,
});
</script>

<style lang="scss" module>
.transition_x_move {
	transition: transform 0.7s cubic-bezier(0.23, 1, 0.32, 1);
}

.transition_x_enterActive {
	transition: transform 0.7s cubic-bezier(0.23, 1, 0.32, 1), opacity 0.7s cubic-bezier(0.23, 1, 0.32, 1);

	&.content,
	.content {
		/* Skip Note Rendering有効時、TransitionGroupで通知を追加するときに一瞬がくっとなる問題を抑制する */
		content-visibility: visible !important;
	}
}

.transition_x_leaveActive {
	transition: height 0.2s cubic-bezier(0,.5,.5,1), opacity 0.2s cubic-bezier(0,.5,.5,1);
}

.transition_x_enterFrom {
	opacity: 0;
	transform: translateY(max(-64px, -100%));
}

@supports (interpolate-size: allow-keywords) {
	.transition_x_enterFrom {
		interpolate-size: allow-keywords; // heightのtransitionを動作させるために必要
		height: 0;
	}
}

.transition_x_leaveTo {
	opacity: 0;
}

.notifications {
	container-type: inline-size;
	background: var(--MI_THEME-panel);
}

.item {
	border-bottom: solid 0.5px var(--MI_THEME-divider);
}

.date {
	display: flex;
	font-size: 85%;
	align-items: center;
	justify-content: center;
	gap: 1em;
	padding: 8px 8px;
	margin: 0 auto;
	border-bottom: solid 0.5px var(--MI_THEME-divider);
}

.more {
	display: block;
	width: 100%;
	box-sizing: border-box;
	padding: 16px;
	background: var(--MI_THEME-panel);
	border-top: solid 0.5px var(--MI_THEME-divider);
}
</style>
