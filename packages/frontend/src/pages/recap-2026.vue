<!--
SPDX-FileCopyrightText: syuilo and misskey-project
SPDX-License-Identifier: AGPL-3.0-only
-->

<template>
<PageWithHeader>
	<MkLoading v-if="state === 'loading'"/>
	<div v-else-if="state !== 'open'" class="_spacer _gaps" style="--MI_SPACER-w: 560px;">
		<MkInfo :warn="state === 'error'">{{ state === 'error' ? t.connectionError : t.unavailable }}</MkInfo>
		<MkButton v-if="state === 'error'" @click="start">{{ i18n.ts.retry }}</MkButton>
	</div>
	<div v-if="proposal" class="_spacer _gaps" style="--MI_SPACER-w: 640px;">
		<h2 ref="heading" tabindex="-1">{{ t.confirmTitle }}</h2>
		<video v-if="proposal.blob.type === 'video/mp4'" :class="$style.media" :src="preview" :aria-label="proposal.alt" controls playsinline preload="metadata"></video>
		<img v-else :class="$style.media" :src="preview" :alt="proposal.alt"/>
		<div :class="$style.text">{{ proposal.text }}</div>
		<details><summary>{{ t.caption }}</summary>{{ proposal.alt }}</details>
		<MkInfo>{{ t.confirmDescription }}</MkInfo>
		<div class="_buttons">
			<MkButton primary :disabled="uploading" @click="decide(true)">{{ uploading ? t.uploading : t.openComposer }}</MkButton>
			<MkButton @click="decide(false)">{{ i18n.ts.cancel }}</MkButton>
		</div>
	</div>
	<iframe
		v-show="state === 'open' && !proposal"
		ref="viewer"
		:class="$style.viewer"
		:title="t.title"
		referrerpolicy="no-referrer"
		sandbox="allow-same-origin allow-scripts allow-downloads"
		allow="fullscreen; web-share; clipboard-write"
	></iframe>
</PageWithHeader>
</template>

<script lang="ts" setup>
import { nextTick, onActivated, onBeforeUnmount, onDeactivated, onMounted, ref, shallowRef, useTemplateRef } from 'vue';
import { i18n } from '@/i18n.js';
import { definePage } from '@/page.js';
import { ensureSignin } from '@/i.js';
import { instance } from '@/instance.js';
import { miLocalStorage } from '@/local-storage.js';
import * as os from '@/os.js';
import MkInfo from '@/components/MkInfo.vue';
import MkButton from '@/components/MkButton.vue';
import { generateClientTransactionId } from '@/utility/misskey-api.js';
import { getProxiedImageUrl } from '@/utility/media-proxy.js';
import { uploadFile, UploadAbortedError } from '@/utility/drive.js';
import { attachRecap, recapContext } from '@/utility/recap-2026.js';
import type { RecapMedia } from '@/utility/recap-2026.js';

const t = i18n.ts._recap2026;
const me = ensureSignin();
const owner = { id: me.id, token: me.token };
const viewer = useTemplateRef('viewer');
const heading = useTemplateRef('heading');
const proposal = shallowRef<RecapMedia | null>(null);
const preview = ref('');
const uploading = ref(false);
const state = ref<'loading' | 'open' | 'closed' | 'error'>('loading');
let controller: AbortController | null = null;
let disconnect: (() => void) | null = null;
let confirmMedia: ((ok: boolean) => void) | null = null;
let cancelUpload: (() => void) | null = null;

function account() {
	const saved = miLocalStorage.getItemAsJson('account');
	return saved?.id === owner.id && saved.token === owner.token && me.id === owner.id && me.token === owner.token ? me : null;
}

async function portrait(): Promise<string | null> {
	const canvas = window.document.createElement('canvas');
	canvas.width = canvas.height = 384;
	const g = canvas.getContext('2d');
	if (!g) return null;
	const img = new Image();
	img.crossOrigin = 'anonymous';
	img.referrerPolicy = 'no-referrer';
	const deadline = AbortSignal.timeout(5000);
	try {
		if (!me.avatarUrl) return null;
		img.src = getProxiedImageUrl(me.avatarUrl, 'avatar', true);
		await Promise.race([img.decode(), new Promise((_, reject) => deadline.addEventListener('abort', () => reject(new Error('timeout')), { once: true }))]);
		const side = Math.min(img.naturalWidth, img.naturalHeight);
		g.drawImage(img, (img.naturalWidth - side) / 2, (img.naturalHeight - side) / 2, side, side, 0, 0, 384, 384);
		return canvas.toDataURL('image/png');
	} catch {
		return null;
	}
}

function clearPreview() {
	if (preview.value) URL.revokeObjectURL(preview.value);
	preview.value = '';
	proposal.value = null;
	uploading.value = false;
	cancelUpload = null;
}

function restoreFocus() {
	nextTick(() => {
		if (state.value === 'open' && !proposal.value) viewer.value?.focus();
	});
}

function decide(ok: boolean) {
	confirmMedia?.(ok);
	confirmMedia = null;
	if (!ok) {
		cancelUpload?.();
		clearPreview();
		restoreFocus();
	}
}

function expire() {
	state.value = 'closed';
	controller?.abort();
	controller = null;
	disconnect?.();
	disconnect = null;
	decide(false);
}

function changed() {
	if (!account()) expire();
}

async function start() {
	if (controller) return;
	const current = new AbortController();
	controller = current;
	state.value = 'loading';
	try {
		if (!account()) return expire();
		const context = await recapContext(me.token, generateClientTransactionId('recap'), AbortSignal.any([current.signal, AbortSignal.timeout(15000)]));
		if (current.signal.aborted) return;
		const frame = viewer.value;
		if (!context || !frame || !account()) return expire();
		disconnect = attachRecap(context, {
			frame,
			account,
			maxText: instance.maxNoteTextLength,
			maxBytes: Math.min(instance.maxFileSize, me.policies.maxFileSizeMb * 1024 * 1024),
			portrait,
			connected: () => {
				state.value = 'open';
			},
			unavailable: () => {
				expire();
				state.value = 'error';
			},
			expire,
			login: async url => {
				if (!navigator.userActivation?.isActive) {
					const result = await os.confirm({ type: 'question', title: t.continue, text: t.loginDescription });
					if (result.canceled || current.signal.aborted || !account()) return false;
				}
				window.location.assign(url);
				return true;
			},
			approve: media => new Promise<boolean>(resolve => {
				proposal.value = media;
				preview.value = URL.createObjectURL(media.blob);
				confirmMedia = resolve;
				nextTick(() => heading.value?.focus());
			}),
			upload: async (media, name) => {
				uploading.value = true;
				const upload = uploadFile(media.blob, { name, caption: media.alt });
				cancelUpload = upload.abort;
				try {
					return await upload.filePromise;
				} catch (error) {
					if (error instanceof UploadAbortedError) return null;
					throw error;
				} finally {
					if (cancelUpload === upload.abort) clearPreview();
				}
			},
			compose: (file, text) => {
				void os.post({ initialFiles: [file], initialText: text }).finally(restoreFocus);
			},
		});
	} catch {
		if (!current.signal.aborted) {
			state.value = 'error';
			controller = null;
		}
	}
}

function resume() {
	window.addEventListener('storage', changed);
	window.addEventListener('pagehide', expire);
	window.addEventListener('pageshow', start);
	void start();
}

function stop() {
	window.removeEventListener('storage', changed);
	window.removeEventListener('pagehide', expire);
	window.removeEventListener('pageshow', start);
	expire();
}

onMounted(resume);
onActivated(resume);
onBeforeUnmount(stop);
onDeactivated(stop);

definePage(() => ({
	title: t.title,
	icon: 'ti ti-movie',
}));
</script>

<style lang="scss" module>
.viewer {
	display: block;
	width: 100%;
	height: calc(100dvh - var(--MI-stickyTop, 60px) - var(--MI-stickyBottom, 0px));
	min-height: 400px;
	border: 0;
}

.media {
	display: block;
	max-width: 100%;
	max-height: 48dvh;
	margin-inline: auto;
}

.text {
	white-space: pre-wrap;
	overflow-wrap: anywhere;
}
</style>
