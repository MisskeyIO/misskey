<!--
SPDX-FileCopyrightText: syuilo and misskey-project
SPDX-License-Identifier: AGPL-3.0-only
-->

<template>
<div v-if="managedPending && !shouldHide" ref="slotEl" :style="reserveStyle" aria-hidden="true"></div>
<div v-else-if="chosen && !shouldHide" ref="slotEl">
	<div
		v-if="!showMenu"
		:class="[$style.main, {
			[$style.form_square]: chosen.place === 'square',
			[$style.form_horizontal]: chosen.place === 'horizontal',
			[$style.form_horizontalBig]: chosen.place === 'horizontal-big',
			[$style.form_vertical]: chosen.place === 'vertical',
		}]"
	>
		<div :class="$style.creative">
			<component
				:is="hideSensitive ? 'div' : 'a'"
				ref="creativeLink"
				:class="$style.link"
				:href="hideSensitive ? undefined : chosen.url"
				:rel="hideSensitive || sameOrigin ? undefined : 'nofollow noopener'"
				:target="hideSensitive || sameOrigin ? undefined : '_blank'"
				:aria-label="hideSensitive ? undefined : creativeAlt.trim() || i18n.ts.ads"
				@click="onAdClicked"
			>
				<div :class="[$style.imgBox, (chosen.isSensitive && prefer.s.highlightSensitiveMedia) && $style.sensitive]">
					<ImgWithBlurhash
						:class="$style.img"
						:hash="chosen.imageBlurhash"
						:src="hideSensitive ? null : chosen.imageUrl"
						:alt="creativeAlt"
						:forceBlurhash="hideSensitive"
						:cover="false"
						:width="adDimensions.width"
						:height="adDimensions.height"
						:style="hideSensitive ? 'filter: brightness(0.7);' : null"
					/>
				</div>
			</component>
			<button v-if="hideSensitive" ref="revealButton" type="button" class="_button" :class="$style.hiddenText" @click.stop="showHiddenSensitiveAd">
				<span :class="$style.hiddenTextWrapper">
					<b style="display: block;"><i class="ti ti-eye-exclamation" aria-hidden="true"></i> {{ i18n.ts.sensitiveAd }}</b>
					<span style="display: block;">{{ i18n.ts.clickToShow }}</span>
				</span>
			</button>
			<button ref="infoButton" type="button" class="_button" :class="$style.i" :aria-label="i18n.ts.info" @click.stop="toggleMenu"><i :class="$style.iIcon" class="ti ti-info-circle" aria-hidden="true"></i></button>
		</div>
	</div>
	<div v-else :class="$style.menu">
		<div>Ads by {{ host }}</div>
		<!--<MkButton class="button" primary>{{ i18n.ts._ad.like }}</MkButton>-->
		<MkButton v-if="chosen.ratio !== 0" :class="$style.menuButton" @click="reduceFrequency">{{ i18n.ts._ad.reduceFrequencyOfThisAd }}</MkButton>
		<button ref="backButton" type="button" class="_textButton" @click="toggleMenu">{{ i18n.ts._ad.back }}</button>
	</div>
</div>
</template>

<script lang="ts" setup>
/* eslint-disable id-denylist */
import { ref, computed, nextTick, onActivated, onMounted, useTemplateRef, watch } from 'vue';
import { url as local, host } from '@@/js/config.js';
import { getScrollContainer } from '@@/js/scroll.js';
import type { ManagedAdView } from '@/composables/use-managed-ad.js';
import { i18n } from '@/i18n.js';
import { instance } from '@/instance.js';
import MkButton from '@/components/MkButton.vue';
import ImgWithBlurhash from '@/components/MkImgWithBlurhash.vue';
import { store } from '@/store.js';
import * as os from '@/os.js';
import { $i } from '@/i.js';
import { prefer } from '@/preferences.js';
import { usageReport } from '@/utility/usage-report.js';
import { sensitiveContentConsent, requestSensitiveContentConsent } from '@/utility/sensitive-content-consent.js';
import { isMkAdSelf, shouldBypassManagedAd, useManagedAd } from '@/composables/use-managed-ad.js';

type Ad = (typeof instance)['ads'][number];
const ALL_PLACES = ['square', 'horizontal', 'horizontal-big', 'vertical'] as const;

const props = defineProps<{
	preferForms?: string[];
	specify?: Ad;
}>();

const showMenu = ref(false);
const creativeLink = useTemplateRef<HTMLElement>('creativeLink');
const revealButton = useTemplateRef('revealButton');
const infoButton = useTemplateRef('infoButton');
const backButton = useTemplateRef('backButton');

async function toggleMenu(): Promise<void> {
	showMenu.value = !showMenu.value;
	await nextTick();
	(showMenu.value ? backButton.value : infoButton.value)?.focus();
}

const displayOfSensitiveAds = prefer.r.displayOfSensitiveAds;
const excludeSensitive = computed(() => displayOfSensitiveAds.value === 'filtered' || sensitiveContentConsent.value === false);

const choseAd = (): Ad | null => {
	if (props.specify) {
		return props.specify;
	}

	const baseAds = (excludeSensitive.value ? instance.ads.filter(ad => !ad.isSensitive) : instance.ads);

	const allAds = baseAds.map(ad => store.s.mutedAds.includes(ad.id) ? {
		...ad,
		ratio: 0,
	} : ad);

	const valuableAds = allAds.filter(ad => ad.ratio !== 0);
	const lowPriorityAds = allAds.filter(ad => ad.ratio === 0);
	const preferForms = props.preferForms ?? [];

	let ads: Ad[];
	const preferredAds = valuableAds.filter(ad => preferForms.includes(ad.place));
	if (preferredAds.length !== 0) {
		ads = preferredAds;
	} else {
		ads = lowPriorityAds.filter(ad => preferForms.includes(ad.place));
	}

	if (ads.length === 0) {
		const nonPreferredAds = valuableAds.filter(ad => !preferForms.includes(ad.place));
		if (nonPreferredAds.length !== 0) {
			ads = nonPreferredAds;
		} else {
			ads = lowPriorityAds.filter(ad => !preferForms.includes(ad.place));
		}
	}

	if (ads.length === 0) return null;

	const totalFactor = ads.reduce((a, b) => a + b.ratio, 0);
	if (totalFactor === 0) return ads[Math.floor(Math.random() * ads.length)];
	const r = Math.random() * totalFactor;

	let stackedFactor = 0;
	for (const ad of ads) {
		if (r >= stackedFactor && r <= stackedFactor + ad.ratio) {
			return ad;
		} else {
			stackedFactor += ad.ratio;
		}
	}

	return null;
};

// useManagedAd の currentId 監視より前に宣言する
const chosen = ref<Ad | ManagedAdView | null>(null);
const slotEl = useTemplateRef<HTMLElement>('slotEl');

const shouldHide = computed(() => {
	const hideByPolicy = !prefer.s.forceShowAds && $i && $i.policies.canHideAds && (props.specify == null);
	if (hideByPolicy) return true;

	const ad = chosen.value;
	if (!ad?.isSensitive) return false;
	return excludeSensitive.value;
});

function reportLegacyView(ad: Ad | ManagedAdView | null): void {
	if (shouldHide.value || ad == null || isManaged(ad)) return;
	usageReport({
		t: Math.floor(Date.now() / 1000),
		e: 'a',
		i: ad.id,
		a: 'v',
	});
}

const { pending: managedPending, reserveStyle, isManaged } = useManagedAd({
	slotEl,
	origin: globalThis.location.origin,
	enabled: () => !shouldBypassManagedAd({
		specify: props.specify,
		forceShowAds: prefer.s.forceShowAds,
		canHideAds: Boolean($i?.policies.canHideAds),
	}),
	places: () => (props.preferForms && props.preferForms.length > 0 ? props.preferForms : ALL_PLACES),
	mutedIds: () => store.s.mutedAds,
	excludeSensitive: () => excludeSensitive.value,
	currentId: () => chosen.value?.id,
	scrollRoot: () => (slotEl.value ? getScrollContainer(slotEl.value) : null),
	onResolve: (ad) => {
		if (ad != null) {
			chosen.value = ad;
		} else {
			const fallbackAd = choseAd();
			chosen.value = fallbackAd;
			reportLegacyView(fallbackAd);
		}
	},
});

if (!managedPending.value) {
	chosen.value = choseAd();
}

const sameOrigin = computed(() => isMkAdSelf(chosen.value, local, isManaged(chosen.value)));
const creativeAlt = computed(() => isManaged(chosen.value) ? chosen.value.alt : '');

const adDimensions = computed(() => {
	switch (chosen.value?.place) {
		case 'horizontal': return { width: 600, height: 80 };
		case 'horizontal-big': return { width: 600, height: 250 };
		case 'vertical': return { width: 300, height: 450 };
		case 'square':
		default: return { width: 300, height: 300 };
	}
});

function calcHideSensitive(): boolean {
	const ad = chosen.value;
	if (!ad?.isSensitive) return false;
	if (sensitiveContentConsent.value !== true) return true;
	return displayOfSensitiveAds.value !== 'always';
}

const hideSensitive = ref(calcHideSensitive());

watch([chosen, displayOfSensitiveAds, sensitiveContentConsent], () => {
	hideSensitive.value = calcHideSensitive();
});

watch([excludeSensitive, chosen], () => {
	if (props.specify != null) return;
	if (excludeSensitive.value && chosen.value?.isSensitive) {
		chosen.value = choseAd();
		showMenu.value = false;
	}
}, { immediate: true });

watch(excludeSensitive, excluded => {
	if (excluded || managedPending.value || props.specify != null || chosen.value != null || shouldHide.value) return;
	chosen.value = choseAd();
	reportLegacyView(chosen.value);
});

function reduceFrequency(): void {
	if (chosen.value == null) return;
	const current = chosen.value;
	const managedAd = isManaged(current) ? current : null;
	const alreadyMuted = store.s.mutedAds.includes(current.id);
	if (alreadyMuted && (!managedAd?.advertiserKey || store.s.mutedAds.includes(managedAd.advertiserKey))) return;
	if (!alreadyMuted) {
		store.push('mutedAds', current.id);
	}
	if (managedAd?.advertiserKey && !store.s.mutedAds.includes(managedAd.advertiserKey)) {
		store.push('mutedAds', managedAd.advertiserKey);
	}
	os.success();
	chosen.value = choseAd();
	void toggleMenu();
}

function onAdClicked(): void {
	if (chosen.value == null || hideSensitive.value || isManaged(chosen.value)) return;
	usageReport({
		t: Math.floor(Date.now() / 1000),
		e: 'a',
		i: chosen.value.id,
		a: 'c',
	});
}

async function showHiddenSensitiveAd(): Promise<void> {
	const ad = chosen.value;
	if (!hideSensitive.value || !ad?.isSensitive || excludeSensitive.value) return;

	if (sensitiveContentConsent.value !== true) {
		const opener = revealButton.value;
		const request = { display: displayOfSensitiveAds.value, revealedByDialog: false };
		const allowed = await requestSensitiveContentConsent(() => {
			if (opener == null || revealButton.value !== opener) return;
			// The dialog can save either display mode before Vue updates the reveal button.
			request.display = displayOfSensitiveAds.value;
			request.revealedByDialog = request.display === 'always';
		});
		if (chosen.value !== ad || showMenu.value || displayOfSensitiveAds.value !== request.display) return;
		if (!request.revealedByDialog && revealButton.value !== opener) return;
		if (!allowed) {
			if (props.specify == null) {
				chosen.value = choseAd();
				showMenu.value = false;
			}
			return;
		}
	}

	if (shouldHide.value) return;
	hideSensitive.value = false;
	await nextTick();
	if (chosen.value === ad && creativeLink.value instanceof HTMLAnchorElement) {
		creativeLink.value.focus();
	}
}

onMounted(() => {
	reportLegacyView(chosen.value);
});

onActivated(() => {
	reportLegacyView(chosen.value);
});
</script>

<style lang="scss" module>
.main {
	text-align: center;

	&.form_square {
		> .creative,
		.imgBox {
			max-width: min(300px, 100%);
			max-height: 300px;
		}
	}

	&.form_horizontal {
		> .creative,
		.imgBox {
			max-width: min(600px, 100%);
			max-height: 80px;
		}
	}

	&.form_horizontalBig {
		> .creative,
		.imgBox {
			max-width: min(600px, 100%);
			max-height: 250px;
		}
	}

	&.form_vertical {
		> .creative,
		.imgBox {
			max-width: min(300px, 100%);
			max-height: 450px;
		}
	}
}

.creative {
	display: inline-block;
	position: relative;
	vertical-align: bottom;
}

.link {
	display: block;

	&:hover {
		.img {
			filter: contrast(120%);
		}
	}
}

.imgBox {
	position: relative;
	width: 100%;
}

.img {
	display: block;
	margin: auto;
	border-radius: 5px;
	overflow: hidden;
}

.i {
	position: absolute;
	top: 1px;
	right: 1px;
	display: grid;
	place-content: center;
	background: var(--MI_THEME-panel);
	border-radius: 100%;
	padding: 2px;
	z-index: 2;
}

.iIcon {
	font-size: 14px;
	line-height: 17px;
}

.hiddenText {
	position: absolute;
	left: 0;
	top: 0;
	width: 100%;
	height: 100%;
	z-index: 1;
	display: flex;
	justify-content: center;
	align-items: center;
	cursor: pointer;
}

.hiddenTextWrapper {
	display: table-cell;
	text-align: center;
	font-size: 0.8em;
	color: #fff;
}

.sensitive {
	position: relative;

	&::after {
		content: "";
		position: absolute;
		top: 0;
		left: 0;
		width: 100%;
		height: 100%;
		pointer-events: none;
		border-radius: 5px;
		box-shadow: inset 0 0 0 4px var(--MI_THEME-warn);
	}
}

.menu {
	text-align: center;
	padding: 8px;
	margin: 0 auto;
	max-width: 400px;
	background: var(--MI_THEME-panel);
	border: solid 1px var(--MI_THEME-divider);
}

.menuButton {
	margin: 8px auto;
}
</style>
