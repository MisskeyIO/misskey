<!--
SPDX-FileCopyrightText: syuilo and misskey-project
SPDX-License-Identifier: AGPL-3.0-only
-->

<template>
<component :is="prefer.s.enablePullToRefresh ? MkPullToRefresh : 'div'" :refresher="() => reloadTimeline()">
	<MkLoading v-if="paginator.fetching.value"/>

	<MkError v-else-if="paginator.error.value" @retry="paginator.init()"/>

	<div v-else-if="paginator.items.value.length === 0" key="_empty_">
		<slot name="empty"><MkResult type="empty" :text="i18n.ts.noNotes"/></slot>
	</div>

	<div v-else ref="rootEl">
		<div v-if="paginator.queuedAheadItemsCount.value > 0" :class="$style.new">
			<div :class="$style.newBg1"></div>
			<div :class="$style.newBg2"></div>
			<button class="_button" :class="$style.newButton" @click="releaseQueue()"><i class="ti ti-circle-arrow-up"></i> {{ i18n.ts.newNote }}</button>
		</div>
		<component
			:is="prefer.s.animation ? TransitionGroup : 'div'"
			:class="$style.notes"
			:enterActiveClass="$style.transition_x_enterActive"
			:leaveActiveClass="$style.transition_x_leaveActive"
			:enterFromClass="$style.transition_x_enterFrom"
			:leaveToClass="$style.transition_x_leaveTo"
			:moveClass="$style.transition_x_move"
			tag="div"
		>
			<template v-for="(note, i) in paginator.items.value" :key="note.id">
				<div v-if="note._shouldInsertGapMarker_" :class="$style.gapMarker" :data-scroll-anchor="note.id">
					<span aria-hidden="true">⋮</span>
				</div>
				<div v-else-if="getTimelineSeparatorInfo(i)" :data-scroll-anchor="note.id">
					<div :class="$style.date">
						<span><i class="ti ti-chevron-up"></i> {{ getSeparatorInfo(paginator.items.value[i -1].createdAt, note.createdAt)?.prevText }}</span>
						<span style="height: 1em; width: 1px; background: var(--MI_THEME-divider);"></span>
						<span>{{ getSeparatorInfo(paginator.items.value[i -1].createdAt, note.createdAt)?.nextText }} <i class="ti ti-chevron-down"></i></span>
					</div>
					<MkNote :class="$style.note" :note="asNote(note)" :withHardMute="true"/>
				</div>
				<div v-else-if="note._shouldInsertAd_" :data-scroll-anchor="note.id">
					<MkNote :class="$style.note" :note="asNote(note)" :withHardMute="true"/>
					<div :class="$style.ad">
						<MkAd :preferForms="['horizontal', 'horizontal-big']"/>
					</div>
				</div>
				<MkNote v-else :class="$style.note" :note="asNote(note)" :withHardMute="true" :data-scroll-anchor="note.id"/>
			</template>
		</component>
		<button v-show="paginator.canFetchOlder.value" key="_more_" v-appear="prefer.s.enableInfiniteScroll ? paginator.fetchOlder : null" :disabled="paginator.fetchingOlder.value" class="_button" :class="$style.more" @click="paginator.fetchOlder">
			<div v-if="!paginator.fetchingOlder.value">{{ i18n.ts.loadMore }}</div>
			<MkLoading v-else :inline="true"/>
		</button>
	</div>
</component>
</template>

<script lang="ts" setup>
import { computed, watch, onUnmounted, provide, useTemplateRef, TransitionGroup, onMounted, markRaw } from 'vue';
import * as Misskey from 'misskey-js';
import { useDocumentVisibility } from '@@/js/use-document-visibility.js';
import { getScrollContainer, scrollToTop } from '@@/js/scroll.js';
import type { BasicTimelineType } from '@/timelines.js';
import type { SoundStore } from '@/preferences/def.js';
import type { IPaginator } from '@/utility/paginator.js';
import MkPullToRefresh from '@/components/MkPullToRefresh.vue';
import { useStream } from '@/stream.js';
import * as sound from '@/utility/sound.js';
import { deepMerge } from '@/utility/merge.js';
import type { DeepPartial } from '@/utility/merge.js';
import { $i } from '@/i.js';
import { instance } from '@/instance.js';
import { prefer } from '@/preferences.js';
import MkNote from '@/components/MkNote.vue';
import { i18n } from '@/i18n.js';
import { DI } from '@/di.js';
import { useGlobalEvent } from '@/events.js';
import { isSeparatorNeeded, getSeparatorInfo } from '@/utility/timeline-date-separate.js';
import { retryWithFibonacciBackoff } from '@/utility/retry.js';
import { Paginator, SECOND_FETCH_LIMIT } from '@/utility/paginator.js';

const props = withDefaults(defineProps<{
	src: BasicTimelineType | 'mentions' | 'directs' | 'list' | 'antenna' | 'channel' | 'role';
	list?: string;
	antenna?: string;
	channel?: string;
	role?: string;
	dimension?: number;
	sound?: boolean;
	customSound?: SoundStore | null;
	withRenotes?: boolean;
	withReplies?: boolean;
	withSensitive?: boolean;
	onlyFiles?: boolean;
}>(), {
	withRenotes: true,
	withReplies: false,
	withSensitive: true,
	onlyFiles: false,
	sound: false,
	customSound: null,
});

const emit = defineEmits<{
	note: [];
}>();

provide('inTimeline', true);
provide('tl_withSensitive', computed(() => props.withSensitive));
provide('tl_dimension', computed(() => props.dimension ?? prefer.r.dimension.value));
provide(DI.inChannel, computed(() => props.src === 'channel' ? props.channel ?? null : null));

type TimelineItem = Misskey.entities.Note & {
	_shouldInsertAd_?: boolean;
	_shouldInsertGapMarker_?: boolean;
};
type StreamNote = Pick<Misskey.entities.Note, 'id'> & DeepPartial<Misskey.entities.Note>;

let paginator: IPaginator<TimelineItem>;

if (props.src === 'antenna') {
	paginator = markRaw(new Paginator('antennas/notes', {
		computedParams: computed(() => ({
			antennaId: props.antenna!,
		})),
		useShallowRef: true,
	}));
} else if (props.src === 'home') {
	paginator = markRaw(new Paginator('notes/timeline', {
		computedParams: computed(() => ({
			withRenotes: props.withRenotes,
			withFiles: props.onlyFiles ? true : undefined,
			dimension: props.dimension ?? prefer.r.dimension.value,
		})),
		useShallowRef: true,
	}));
} else if (props.src === 'local') {
	paginator = markRaw(new Paginator('notes/local-timeline', {
		computedParams: computed(() => ({
			withRenotes: props.withRenotes,
			withReplies: props.withReplies,
			withFiles: props.onlyFiles ? true : undefined,
			dimension: props.dimension ?? prefer.r.dimension.value,
		})),
		useShallowRef: true,
	}));
} else if (props.src === 'media') {
	paginator = markRaw(new Paginator('notes/hybrid-timeline', {
		computedParams: computed(() => ({
			withRenotes: props.withRenotes,
			withReplies: props.withReplies,
			withFiles: true,
			dimension: props.dimension ?? prefer.r.dimension.value,
		})),
		useShallowRef: true,
	}));
} else if (props.src === 'social') {
	paginator = markRaw(new Paginator('notes/hybrid-timeline', {
		computedParams: computed(() => ({
			withRenotes: props.withRenotes,
			withReplies: props.withReplies,
			withFiles: props.onlyFiles ? true : undefined,
			dimension: props.dimension ?? prefer.r.dimension.value,
		})),
		useShallowRef: true,
	}));
} else if (props.src === 'global') {
	paginator = markRaw(new Paginator('notes/global-timeline', {
		computedParams: computed(() => ({
			withRenotes: props.withRenotes,
			withFiles: props.onlyFiles ? true : undefined,
			dimension: props.dimension ?? prefer.r.dimension.value,
		})),
		useShallowRef: true,
	}));
} else if (props.src === 'mentions') {
	paginator = markRaw(new Paginator('notes/mentions', {
		useShallowRef: true,
	}));
} else if (props.src === 'directs') {
	paginator = markRaw(new Paginator('notes/mentions', {
		params: {
			visibility: 'specified',
		},
		useShallowRef: true,
	}));
} else if (props.src === 'list') {
	paginator = markRaw(new Paginator('notes/user-list-timeline', {
		computedParams: computed(() => ({
			withRenotes: props.withRenotes,
			withFiles: props.onlyFiles ? true : undefined,
			listId: props.list!,
		})),
		useShallowRef: true,
	}));
} else if (props.src === 'channel') {
	paginator = markRaw(new Paginator('channels/timeline', {
		computedParams: computed(() => ({
			channelId: props.channel!,
			dimension: props.dimension ?? prefer.r.dimension.value,
		})),
		useShallowRef: true,
	}));
} else if (props.src === 'role') {
	paginator = markRaw(new Paginator('roles/notes', {
		computedParams: computed(() => ({
			roleId: props.role!,
			dimension: props.dimension ?? prefer.r.dimension.value,
		})),
		useShallowRef: true,
	}));
} else {
	throw new Error('Unrecognized timeline type: ' + props.src);
}

onMounted(() => {
	paginator.init();

	if (paginator.computedParams) {
		watch(paginator.computedParams, () => {
			paginator.reload();
		}, { immediate: false, deep: true });
	}
});

// High-DPR screens can report a fractional scrollTop (e.g. 0.33) while scrolled to the very top
const TOP_TOLERANCE_PX = 1;

function isTop() {
	if (scrollContainer == null) return true;
	if (rootEl.value == null) return true;
	const scrollTop = scrollContainer.scrollTop;
	const tlTop = rootEl.value.offsetTop - scrollContainer.offsetTop;
	return scrollTop <= tlTop + TOP_TOLERANCE_PX;
}

let scrollContainer: HTMLElement | null = null;

function onScrollContainerScroll() {
	if (isTop()) {
		paginator.releaseQueue();
	}
}

const rootEl = useTemplateRef('rootEl');
watch(rootEl, (el) => {
	if (el && scrollContainer == null) {
		scrollContainer = getScrollContainer(el);
		if (scrollContainer == null) return;
		scrollContainer.addEventListener('scroll', onScrollContainerScroll, { passive: true }); // ほんとはscrollendにしたいけどiosが非対応
	}
}, { immediate: true });

onUnmounted(() => {
	if (scrollContainer) {
		scrollContainer.removeEventListener('scroll', onScrollContainerScroll);
	}
});

const visibility = useDocumentVisibility();
let isPausingUpdate = false;
let hiddenAt: number | null = null;

// After this long in the background the page may have been frozen and missed notes even though the socket survived
const CATCH_UP_AFTER_HIDDEN_MS = 1000 * 30;

watch(visibility, () => {
	if (visibility.value === 'hidden') {
		isPausingUpdate = true;
		hiddenAt = Date.now();
		markCatchUpStart();
	} else { // 'visible'
		isPausingUpdate = false;
		const hiddenFor = hiddenAt == null ? 0 : Date.now() - hiddenAt;
		hiddenAt = null;
		if (isTop()) {
			releaseQueue();
		}
		if (catchUpRequested || catchUpFailed || hiddenFor >= CATCH_UP_AFTER_HIDDEN_MS) {
			requestCatchUp();
		} else {
			forgetCatchUpStart();
			void loadUnloadedNotes();
		}
	}
});

let adInsertionCounter = 0;
const notVisibleNoteData: StreamNote[] = [];
const pendingNoteFetches = new Map<string, Promise<void>>();

useGlobalEvent('noteDeleted', (noteId) => {
	paginator.removeItem(noteId);
});

useGlobalEvent('noteRemovedFromAntenna', (antennaId, noteId) => {
	if (props.src === 'antenna' && props.antenna === antennaId) {
		paginator.removeItem(noteId);
	}
});

function releaseQueue() {
	paginator.releaseQueue();
	if (rootEl.value) scrollToTop(rootEl.value);
}

function getTimelineSeparatorInfo(index: number) {
	const previous = paginator.items.value[index - 1];
	const current = paginator.items.value[index];
	if (!previous || !current || previous._shouldInsertGapMarker_) return null;
	if (!isSeparatorNeeded(previous.createdAt, current.createdAt)) return null;
	return getSeparatorInfo(previous.createdAt, current.createdAt);
}

function asNote(note: unknown): Misskey.entities.Note {
	return note as Misskey.entities.Note;
}

async function fetchNoteJson(id: string): Promise<Misskey.entities.Note> {
	const response = await window.fetch(`/notes/${id}.json`, {
		credentials: 'omit',
	});
	if (!response.ok) {
		throw new Error(`ノートJSONの取得に失敗しました: ${response.status}`);
	}
	return await response.json() as Misskey.entities.Note;
}

function insertResolvedNote(note: TimelineItem, toQueue = !isTop() || isPausingUpdate) {
	adInsertionCounter++;

	if (instance.notesPerOneAd > 0 && adInsertionCounter % instance.notesPerOneAd === 0) {
		note._shouldInsertAd_ = true;
	}

	if (toQueue) {
		paginator.enqueue(note);
	} else {
		paginator.insertById(note);
	}
}

function scheduleMinimizedNoteRetry(data: StreamNote) {
	if (pendingNoteFetches.has(data.id)) return;

	const retry = retryWithFibonacciBackoff(() => fetchNoteJson(data.id), {
		maxAttempts: 3,
		initialDelayMs: 100,
	}).then((note) => {
		void prepend(deepMerge<Misskey.entities.Note>(data, note));
	}).catch((error) => {
		console.error('ノートJSONの再取得に失敗しました', data.id, error);
	}).finally(() => {
		pendingNoteFetches.delete(data.id);
	});

	pendingNoteFetches.set(data.id, retry);
}

async function fulfillNoteData(data: StreamNote): Promise<Misskey.entities.Note | null> {
	// 軽量通知にはvisibilityがない
	if (data.visibility == null) {
		if (pendingNoteFetches.has(data.id)) return null;

		try {
			const note = await fetchNoteJson(data.id);
			return deepMerge<Misskey.entities.Note>(data, note);
		} catch {
			scheduleMinimizedNoteRetry(data);
			return null;
		}
	}

	return data as Misskey.entities.Note;
}

async function prepend(data: StreamNote) {
	let note = data;

	if (window.document.hidden) {
		notVisibleNoteData.push(data);
		if (notVisibleNoteData.length > 10) notVisibleNoteData.shift();
	} else {
		const resolvedNote = await fulfillNoteData(data);
		if (resolvedNote == null) return;
		note = resolvedNote;
		insertResolvedNote(resolvedNote);
	}

	emit('note');

	if (props.sound) {
		if (props.customSound) {
			sound.playMisskeySfxFile(props.customSound);
		} else {
			sound.playMisskeySfx($i && (note.userId === $i.id) ? 'noteMy' : 'note');
		}
	}
}

// init()/reload() replaces the list, so notes inserted while it runs would be lost or duplicated
function waitForReload(): Promise<void> {
	if (!paginator.fetching.value) return Promise.resolve();
	return new Promise(resolve => {
		const stop = watch(paginator.fetching, () => {
			stop();
			resolve();
		});
	});
}

async function loadUnloadedNotes() {
	await waitForReload();
	if (window.document.hidden || notVisibleNoteData.length === 0) return;

	const items = notVisibleNoteData.splice(0);
	const notes = await Promise.allSettled(items.map(fulfillNoteData));
	const fulfilledNotes = notes
		.filter((result): result is PromiseFulfilledResult<Misskey.entities.Note> => result.status === 'fulfilled' && result.value != null)
		.map(result => result.value);
	if (fulfilledNotes.length === 0) return;

	const toQueue = !isTop();
	if (items.length >= 10) {
		if (toQueue) {
			paginator.enqueue({
				id: `gap-marker-${Date.now()}`,
				_shouldInsertGapMarker_: true,
			} as TimelineItem);
		} else {
			for (const id of paginator.items.value.map(item => item.id)) {
				paginator.removeItem(id);
			}
		}
	}

	for (const note of fulfilledNotes) {
		insertResolvedNote(note, toQueue);
	}
}

const stream = useStream();

// Notes posted while the socket was down never arrive through it, so fetch them over HTTP.
// Requests made during a running catch-up run it once more afterwards, because the running one may have
// started before the channels were subscribed again. While hidden the request waits for the page to be visible.
let catchUpRunning = false;
let catchUpRequested = false;
let catchUpFailed = false;
// The newest note known before notes could go missing. Live notes can be listed before the missing ones
// are fetched, so the newest listed note is not a safe starting point.
let catchUpSinceId: string | null = null;
let streamWasDisconnected = false;

const CATCH_UP_RETRY = { maxAttempts: 4, initialDelayMs: 1000 };

function markCatchUpStart() {
	catchUpSinceId ??= paginator.getNewestId() ?? null;
}

function forgetCatchUpStart() {
	if (streamWasDisconnected || catchUpRunning || catchUpRequested || catchUpFailed) return;
	catchUpSinceId = null;
}

// A reload fetches the newest notes, so nothing before it is left to catch up
watch(paginator.fetching, (fetching) => {
	if (!fetching) return;
	catchUpSinceId = null;
	catchUpFailed = false;
}, { flush: 'sync' });

function requestCatchUp() {
	catchUpRequested = true;
	if (catchUpRunning || window.document.hidden) return;
	catchUpRunning = true;
	void (async () => {
		try {
			while (catchUpRequested) {
				catchUpRequested = false;
				try {
					await retryWithFibonacciBackoff(catchUpOnce, CATCH_UP_RETRY);
					catchUpFailed = false;
				} catch (error) {
					console.error('タイムラインの追いつき取得に失敗しました', error);
					// catchUpSinceId is kept, so the next reconnect or return to the page fetches the same range
					catchUpFailed = true;
					await loadUnloadedNotes();
				}
			}
		} finally {
			catchUpRunning = false;
			forgetCatchUpStart();
		}
	})();
}

function dropBufferedNotes(covered: Set<StreamNote>) {
	for (let i = notVisibleNoteData.length - 1; i >= 0; i--) {
		if (covered.has(notVisibleNoteData[i]!)) notVisibleNoteData.splice(i, 1);
	}
}

/** Throws when the missing notes could not be fetched */
async function catchUpOnce() {
	await waitForReload();

	// Only the notes buffered before the request are sure to be in its response
	const covered = new Set(notVisibleNoteData);

	// Nothing to continue from (e.g. the first fetch failed while offline)
	if (paginator.items.value.length === 0 && paginator.queuedAheadItemsCount.value === 0) {
		await reloadItems();
		if (paginator.error.value) throw new Error('reload failed');
		dropBufferedNotes(covered);
		return;
	}

	const sinceId = catchUpSinceId ?? paginator.getNewestId();
	if (sinceId == null) throw new Error('no note to continue from');
	catchUpSinceId = sinceId;
	const toQueue = !isTop();
	const result = await paginator.fetchNewer({ toQueue, sinceId });
	if (!result.ok) throw new Error('fetch failed');

	dropBufferedNotes(covered);
	catchUpSinceId = result.newestId ?? sinceId;

	// A full page means newer notes are still missing above what was fetched
	if (result.count >= SECOND_FETCH_LIMIT) {
		if (toQueue) {
			paginator.enqueue({
				id: `gap-marker-${Date.now()}`,
				_shouldInsertGapMarker_: true,
			} as TimelineItem);
		} else {
			await reloadItems();
		}
	}

	void loadUnloadedNotes();
}

function onStreamDisconnected() {
	streamWasDisconnected = true;
	markCatchUpStart();
}

function onStreamConnected() {
	// The first connection is covered by the initial fetch
	if (!streamWasDisconnected) return;
	streamWasDisconnected = false;
	requestCatchUp();
}

stream.on('_disconnected_', onStreamDisconnected);
stream.on('_connected_', onStreamConnected);

const connections = {
	antenna: null as Misskey.IChannelConnection<Misskey.Channels['antenna']> | null,
	homeTimeline: null as Misskey.IChannelConnection<Misskey.Channels['homeTimeline']> | null,
	localTimeline: null as Misskey.IChannelConnection<Misskey.Channels['localTimeline']> | null,
	hybridTimeline: null as Misskey.IChannelConnection<Misskey.Channels['hybridTimeline']> | null,
	globalTimeline: null as Misskey.IChannelConnection<Misskey.Channels['globalTimeline']> | null,
	main: null as Misskey.IChannelConnection<Misskey.Channels['main']> | null,
	userList: null as Misskey.IChannelConnection<Misskey.Channels['userList']> | null,
	channel: null as Misskey.IChannelConnection<Misskey.Channels['channel']> | null,
	roleTimeline: null as Misskey.IChannelConnection<Misskey.Channels['roleTimeline']> | null,
};

function connectChannel() {
	const dimension = props.dimension ?? prefer.r.dimension.value;

	if (props.src === 'antenna') {
		if (props.antenna == null) return;
		connections.antenna = stream.useChannel('antenna', {
			antennaId: props.antenna,
			minimize: true,
		});
		connections.antenna.on('note', prepend);
	} else if (props.src === 'home') {
		connections.homeTimeline = stream.useChannel('homeTimeline', {
			withRenotes: props.withRenotes,
			withFiles: props.onlyFiles ? true : undefined,
			dimension,
			minimize: true,
		});
		connections.main = stream.useChannel('main');
		connections.homeTimeline.on('note', prepend);
	} else if (props.src === 'local') {
		connections.localTimeline = stream.useChannel('localTimeline', {
			withRenotes: props.withRenotes,
			withReplies: props.withReplies,
			withFiles: props.onlyFiles ? true : undefined,
			dimension,
			minimize: true,
		});
		connections.localTimeline.on('note', prepend);
	} else if (props.src === 'media') {
		connections.hybridTimeline = stream.useChannel('hybridTimeline', {
			withRenotes: props.withRenotes,
			withReplies: props.withReplies,
			withFiles: true,
			dimension,
			minimize: true,
		});
		connections.hybridTimeline.on('note', prepend);
	} else if (props.src === 'social') {
		connections.hybridTimeline = stream.useChannel('hybridTimeline', {
			withRenotes: props.withRenotes,
			withReplies: props.withReplies,
			withFiles: props.onlyFiles ? true : undefined,
			dimension,
			minimize: true,
		});
		connections.hybridTimeline.on('note', prepend);
	} else if (props.src === 'global') {
		connections.globalTimeline = stream.useChannel('globalTimeline', {
			withRenotes: props.withRenotes,
			withFiles: props.onlyFiles ? true : undefined,
			dimension,
			minimize: true,
		});
		connections.globalTimeline.on('note', prepend);
	} else if (props.src === 'mentions') {
		connections.main = stream.useChannel('main');
		connections.main.on('mention', prepend);
	} else if (props.src === 'directs') {
		connections.main = stream.useChannel('main');
		connections.main.on('mention', note => {
			if (note.visibility === 'specified') {
				prepend(note);
			}
		});
	} else if (props.src === 'list') {
		if (props.list == null) return;
		connections.userList = stream.useChannel('userList', {
			withRenotes: props.withRenotes,
			withFiles: props.onlyFiles ? true : undefined,
			listId: props.list,
			minimize: true,
		});
		connections.userList.on('note', prepend);
	} else if (props.src === 'channel') {
		if (props.channel == null) return;
		connections.channel = stream.useChannel('channel', {
			channelId: props.channel,
			dimension,
			minimize: true,
		});
		connections.channel.on('note', prepend);
	} else if (props.src === 'role') {
		if (props.role == null) return;
		connections.roleTimeline = stream.useChannel('roleTimeline', {
			roleId: props.role,
			dimension,
			minimize: true,
		});
		connections.roleTimeline.on('note', prepend);
	}
}

function disconnectChannel() {
	for (const key in connections) {
		const conn = connections[key as keyof typeof connections];
		if (conn != null) {
			conn.dispose();
			connections[key as keyof typeof connections] = null;
		}
	}
}

connectChannel();

watch(() => [props.list, props.antenna, props.channel, props.role, props.withRenotes, props.dimension], () => {
	disconnectChannel();
	connectChannel();
});
watch(() => props.withSensitive, reloadTimeline);

onUnmounted(() => {
	disconnectChannel();
	stream.off('_disconnected_', onStreamDisconnected);
	stream.off('_connected_', onStreamConnected);
});

function reloadItems() {
	adInsertionCounter = 0;
	return paginator.reload();
}

function reloadTimeline() {
	// A manual refresh is also a hint that live updates stopped, so make sure the socket is alive
	void stream.probe();
	return reloadItems();
}

defineExpose({
	reloadTimeline,
});
</script>

<style lang="scss" module>
.transition_x_move {
	transition: transform 0.7s cubic-bezier(0.23, 1, 0.32, 1);
}

.transition_x_enterActive {
	transition: transform 0.7s cubic-bezier(0.23, 1, 0.32, 1), opacity 0.7s cubic-bezier(0.23, 1, 0.32, 1);

	&.note,
	.note {
		/* Skip Note Rendering有効時、TransitionGroupでnoteを追加するときに一瞬がくっとなる問題を抑制する */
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
	.transition_x_leaveTo {
		interpolate-size: allow-keywords; // heightのtransitionを動作させるために必要
		height: 0;
	}
}

.transition_x_leaveTo {
	opacity: 0;
}

.notes {
	container-type: inline-size;
	background: var(--MI_THEME-panel);
}

.note:not(:empty) {
	border-bottom: solid 0.5px var(--MI_THEME-divider);
}

.gapMarker {
	display: flex;
	align-items: center;
	justify-content: center;
	padding: 8px 0;
	border-bottom: solid 0.5px var(--MI_THEME-divider);
	color: var(--MI_THEME-textSoft);
	font-size: 1.2em;
	user-select: none;
}

.new {
	--gapFill: 0.5px; // 上位ヘッダーの高さにフォントの関係などで少数が含まれると、レンダリングエンジンによっては隙間が表示されてしまうため、隙間を隠すために少しずらす

	position: sticky;
	top: calc(var(--MI-stickyTop, 0px) - var(--gapFill));
	z-index: 1000;
	width: 100%;
	box-sizing: border-box;
	padding: calc(10px + var(--gapFill)) 0 10px 0;
}

/* 疑似progressive blur */
.newBg1, .newBg2 {
	position: absolute;
	top: 0;
	left: 0;
	right: 0;
	bottom: 0;
}

.newBg1 {
	height: 100%;
	-webkit-backdrop-filter: var(--MI-blur, blur(2px));
	backdrop-filter: var(--MI-blur, blur(2px));
	mask-image: linear-gradient( /* 疑似Easing Linear Gradients */
		to top,
		rgb(0 0 0 / 0%) 0%,
		rgb(0 0 0 / 4.9%) 7.75%,
		rgb(0 0 0 / 10.4%) 11.25%,
		rgb(0 0 0 / 45%) 23.55%,
		rgb(0 0 0 / 55%) 26.45%,
		rgb(0 0 0 / 89.6%) 38.75%,
		rgb(0 0 0 / 95.1%) 42.25%,
		rgb(0 0 0 / 100%) 50%
	);
}

.newBg2 {
	height: 75%;
	-webkit-backdrop-filter: var(--MI-blur, blur(4px));
	backdrop-filter: var(--MI-blur, blur(4px));
	mask-image: linear-gradient( /* 疑似Easing Linear Gradients */
		to top,
		rgb(0 0 0 / 0%) 0%,
		rgb(0 0 0 / 4.9%) 15.5%,
		rgb(0 0 0 / 10.4%) 22.5%,
		rgb(0 0 0 / 45%) 47.1%,
		rgb(0 0 0 / 55%) 52.9%,
		rgb(0 0 0 / 89.6%) 77.5%,
		rgb(0 0 0 / 95.1%) 91.9%,
		rgb(0 0 0 / 100%) 100%
	);
}

.newButton {
	position: relative;
	display: block;
	padding: 6px 12px;
	border-radius: 999px;
	width: max-content;
	margin: auto;
	background: var(--MI_THEME-accent);
	color: var(--MI_THEME-fgOnAccent);
	font-size: 90%;

	&:hover {
		background: hsl(from var(--MI_THEME-accent) h s calc(l + 5));
	}

	&:active {
		background: hsl(from var(--MI_THEME-accent) h s calc(l - 5));
	}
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

.ad {
	padding: 8px;
	background-size: auto auto;
	background-image: repeating-linear-gradient(45deg, transparent, transparent 8px, var(--MI_THEME-bg) 8px, var(--MI_THEME-bg) 14px);
	border-bottom: solid 0.5px var(--MI_THEME-divider);

	&:empty {
		display: none;
	}
}

.more {
	display: block;
	width: 100%;
	box-sizing: border-box;
	padding: 16px;
	background: var(--MI_THEME-panel);
}
</style>
