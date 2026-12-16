<!--
SPDX-FileCopyrightText: syuilo and misskey-project
SPDX-License-Identifier: AGPL-3.0-only
-->

<template>
<PageWithHeader>
	<div class="_spacer" style="--MI_SPACER-w: 500px;">
		<div v-if="ads.length > 0" class="_gaps">
			<MkAd v-for="ad in ads" :key="(managedAdIds.has(ad.id) ? 'managed:' : 'legacy:') + ad.id" :specify="ad"/>
		</div>
		<MkResult v-else-if="loaded" type="empty"/>
	</div>
</PageWithHeader>
</template>

<script lang="ts" setup>
import { computed, onBeforeUnmount, onMounted, shallowRef } from 'vue';
import { definePage } from '@/page.js';
import { i18n } from '@/i18n.js';
import { instance } from '@/instance.js';
import { fetchManagedAdList, toSpecifyAd } from '@/composables/use-managed-ad.js';

type Ad = (typeof instance)['ads'][number];
const managedAds = shallowRef<Ad[]>([]);
// MkAd は初期化時に specify を読むため、同じ ID の既存広告が置き換わるときは再マウントする。
const managedAdIds = computed(() => new Set(managedAds.value.map(ad => ad.id)));
const loaded = shallowRef(false);
const controller = new AbortController();

const ads = computed(() => {
	const byId = new Map<string, Ad>();
	for (const ad of [...managedAds.value, ...(instance.ads ?? [])]) {
		if (!byId.has(ad.id)) byId.set(ad.id, ad);
	}
	return [...byId.values()];
});

onMounted(async () => {
	const list = await fetchManagedAdList(controller.signal);
	if (controller.signal.aborted) return;
	managedAds.value = list.map(toSpecifyAd);
	loaded.value = true;
});

onBeforeUnmount(() => controller.abort());

definePage(() => ({
	title: i18n.ts.ads,
	icon: 'ti ti-ad',
}));
</script>

