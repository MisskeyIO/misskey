<!--
SPDX-FileCopyrightText: syuilo and misskey-project
SPDX-License-Identifier: AGPL-3.0-only
-->

<template>
<div
	:class="$style.root"
	@dragover.stop="onDragover"
	@dragenter="onDragenter"
	@dragleave="onDragleave"
	@drop.stop="onDrop"
>
	<header :class="$style.header">
		<div :class="$style.headerLeft">
			<button v-if="!fixed" :class="$style.cancel" class="_button" @click="cancel"><i class="ti ti-x"></i></button>
			<button ref="accountMenuEl" v-click-anime v-tooltip="i18n.ts.switchAccount" :class="$style.account" class="_button" :disabled="draftProcessing" @click="openAccountMenu">
				<MkAvatar :user="postAccount ?? $i" :class="$style.avatar"/>
			</button>
			<button v-if="$i.policies.noteDraftLimit > 0" v-tooltip="(postAccount != null && postAccount.id !== $i.id) ? null : i18n.ts.draft" class="_button" :class="$style.draftButton" :disabled="draftProcessing || (postAccount != null && postAccount.id !== $i.id)" @click="showDraftMenu"><i class="ti ti-pencil-minus"></i></button>
		</div>
		<div :class="$style.headerRight">
			<template v-if="!(targetChannel != null && fixed)">
				<button v-if="targetChannel == null" ref="visibilityButton" v-tooltip="i18n.ts.visibility" :class="['_button', $style.headerRightItem, $style.visibility]" @click="setVisibility">
					<span v-if="visibility === 'public'"><i class="ti ti-world"></i></span>
					<span v-if="visibility === 'home'"><i class="ti ti-home"></i></span>
					<span v-if="visibility === 'followers'"><i class="ti ti-lock"></i></span>
					<span v-if="visibility === 'specified'"><i class="ti ti-mail"></i></span>
					<span :class="$style.headerRightButtonText">{{ i18n.ts._visibility[visibility] }}</span>
				</button>
				<button v-else class="_button" :class="[$style.headerRightItem, $style.visibility]" disabled>
					<span><i class="ti ti-device-tv"></i></span>
					<span :class="$style.headerRightButtonText">{{ targetChannel.name }}</span>
				</button>
			</template>
			<button v-if="visibility !== 'specified'" v-tooltip="i18n.ts._visibility.disableFederation" class="_button" :class="[$style.headerRightItem, { [$style.danger]: localOnly }]" :disabled="isForcedLocalOnly" @click="toggleLocalOnly">
				<span v-if="!localOnly"><i class="ti ti-rocket"></i></span>
				<span v-else><i class="ti ti-rocket-off"></i></span>
			</button>
			<button ref="otherSettingsButton" v-tooltip="i18n.ts.other" class="_button" :class="$style.headerRightItem" @click="showOtherSettings"><i class="ti ti-dots"></i></button>
			<button ref="submitButtonEl" v-click-anime class="_button" :class="$style.submit" :disabled="!canPost" :aria-label="submitText" data-testid="post-form-submit" @click="post">
				<div :class="$style.submitInner">
					<template v-if="posted"></template>
					<template v-else-if="posting"><MkEllipsis/></template>
					<template v-else>
						<span :class="$style.submitButtonText">
							{{ submitText }}
						</span>
					</template>
					<i :class="[submitIcon, $style.submitButtonIcon]"></i>
				</div>
			</button>
		</div>
	</header>
	<MkInfo v-if="isPrivateDimension" warn style="margin-top: 8px;">
		<Mfm :text="i18n.tsx._postForm.dimensionPrivateNotice({ dimension })"/>
	</MkInfo>
	<MkInfo v-if="serverDraftId != null" :class="$style.editingServerDraft" data-testid="post-form-editing-server-draft">
		{{ i18n.ts._drafts.editingSavedDraft }} - <button class="_textButton" data-testid="post-form-detach-server-draft" @click="detachServerDraft">{{ i18n.ts._drafts.detachFromDraft }}</button>
	</MkInfo>
	<MkNoteSimple v-if="replyTargetNote" :class="$style.targetNote" :note="replyTargetNote"/>
	<MkNoteSimple v-if="renoteTargetNote" :class="$style.targetNote" :note="renoteTargetNote"/>
	<div v-if="quoteId" :class="$style.withQuote"><i class="ti ti-quote"></i> {{ i18n.ts.quoteAttached }}<button @click="quoteId = null; renoteTargetNote = null;"><i class="ti ti-x"></i></button></div>
	<div v-if="visibility === 'specified'" :class="$style.toSpecified">
		<span style="margin-right: 8px;">{{ i18n.ts.recipient }}</span>
		<div :class="$style.visibleUsers">
			<span v-for="u in visibleUsers" :key="u.id" :class="$style.visibleUser">
				<MkAcct :user="u"/>
				<button class="_button" style="padding: 4px 8px;" @click="removeVisibleUser(u.id)"><i class="ti ti-x"></i></button>
			</span>
			<button class="_buttonPrimary" style="padding: 4px; border-radius: 8px;" @click="addVisibleUser"><i class="ti ti-plus ti-fw"></i></button>
		</div>
	</div>
	<MkInfo v-if="!store.r.tips.value.postForm" :class="$style.showHowToUse" closable @close="closeTip('postForm')">
		<button class="_textButton" @click="showTour">{{ i18n.ts._postForm.showHowToUse }}</button>
	</MkInfo>
	<MkInfo v-if="scheduledAt != null" :class="$style.scheduledAt">
		<I18n :src="i18n.ts.scheduleToPostOnX" tag="span">
			<template #x>
				<MkTime :time="scheduledAt" :mode="'detail'" style="font-weight: bold;"/>
			</template>
		</I18n> - <button class="_textButton" @click="cancelSchedule()">{{ i18n.ts.cancel }}</button>
		<div v-if="scheduledTimeExceededPolicy" style="margin-top: 4px; color: var(--MI_THEME-infoWarnFg)">
			<Mfm :text="i18n.tsx._postForm.policyScheduleNoteMaxDaysExceeded({ max: $i.policies.scheduleNoteMaxDays })"/>
		</div>
	</MkInfo>
	<MkInfo v-if="hasNotSpecifiedMentions" warn :class="$style.hasNotSpecifiedMentions">{{ i18n.ts.notSpecifiedMentionWarning }} - <button class="_textButton" @click="addMissingMention()">{{ i18n.ts.add }}</button></MkInfo>
	<div v-show="useCw" :class="$style.cwOuter">
		<input ref="cwInputEl" v-model="cw" class="mk-input-text" :class="$style.cw" :placeholder="i18n.ts.annotation" @keydown="onKeydown" @keyup="onKeyup" @compositionend="onCompositionEnd">
		<div v-if="maxCwTextLength - cwTextLength < 20" :class="['_acrylic', $style.cwTextCount, { [$style.cwTextOver]: cwTextLength > maxCwTextLength }]">{{ maxCwTextLength - cwTextLength }}</div>
	</div>
	<div :class="[$style.textOuter, { [$style.withCw]: useCw }]">
		<div v-if="targetChannel" :class="$style.colorBar" :style="{ background: targetChannel.color }"></div>
		<textarea ref="textareaEl" v-model="text" :class="[$style.text]" :disabled="posting || posted" :readonly="textAreaReadOnly" :placeholder="placeholder" data-testid="post-form-text" @keydown="onKeydown" @keyup="onKeyup" @paste="onPaste" @compositionupdate="onCompositionUpdate" @compositionend="onCompositionEnd"></textarea>
		<div v-if="maxTextLength - textLength < 100" :class="['_acrylic', $style.textCount, { [$style.textOver]: textLength > maxTextLength }]">{{ maxTextLength - textLength }}</div>
	</div>
	<input v-show="withHashtags" ref="hashtagsInputEl" v-model="hashtags" class="mk-input-text" :class="$style.hashtags" :placeholder="i18n.ts.hashtags" list="hashtags" @compositionupdate="onHashtagsCompositionUpdate" @compositionend="onHashtagsCompositionEnd">
	<MkInfo v-if="(files.length > 0 || uploader.items.value.length > 0) && instance.tosUrl" warn style="margin-top: 8px;" :rounded="false">
		<Mfm :text="i18n.tsx._postForm.tosAndGuidelinesInfo({ tosUrl: instance.tosUrl })"/>
	</MkInfo>
	<XPostFormAttaches v-model="files" @detach="detachFile" @changeSensitive="updateFileSensitive" @changeName="updateFileName"/>
	<div v-if="uploader.items.value.length > 0" style="padding: 12px;">
		<MkTip k="postFormUploader">
			{{ i18n.ts._postForm.uploaderTip }}
		</MkTip>
		<MkUploaderItems :items="uploader.items.value" @showMenu="(item, ev) => showPerUploadItemMenu(item, ev)" @showMenuViaContextmenu="(item, ev) => showPerUploadItemMenuViaContextmenu(item, ev)"/>
	</div>
	<MkPollEditor v-if="poll" v-model="poll" @destroyed="poll = null"/>
	<MkNotePreview v-if="showPreview" :class="$style.preview" :text="text" :files="files" :poll="poll ?? undefined" :useCw="useCw" :cw="cw" :user="postAccount ?? $i"/>
	<div v-if="showingOptions" style="padding: 8px 16px;">
	</div>
	<footer ref="footerEl" :class="$style.footer">
		<div :class="$style.footerLeft">
			<button v-tooltip="i18n.ts.attachFile + ' (' + i18n.ts.upload + ')'" class="_button" :class="$style.footerButton" @click="chooseFileFromPc"><i class="ti ti-photo-plus"></i></button>
			<button v-tooltip="i18n.ts.attachFile + ' (' + i18n.ts.fromDrive + ')'" class="_button" :class="$style.footerButton" @click="chooseFileFromDrive"><i class="ti ti-cloud-download"></i></button>
			<button v-tooltip="i18n.ts.poll" class="_button" :class="[$style.footerButton, { [$style.footerButtonActive]: poll }]" @click="togglePoll"><i class="ti ti-chart-arrows"></i></button>
			<button v-tooltip="i18n.ts.useCw" class="_button" :class="[$style.footerButton, { [$style.footerButtonActive]: useCw }]" @click="useCw = !useCw"><i class="ti ti-eye-off"></i></button>
			<button v-tooltip="i18n.ts.hashtags" class="_button" :class="[$style.footerButton, { [$style.footerButtonActive]: withHashtags }]" @click="withHashtags = !withHashtags"><i class="ti ti-hash"></i></button>
			<button v-if="$i.policies.canScheduleNote && $i.policies.scheduleNoteLimit > 0" v-tooltip="i18n.ts.schedulePost" class="_button" :class="$style.footerButton" @click="schedule"><i class="ti ti-calendar-clock"></i></button>
			<button v-tooltip="i18n.ts.mention" class="_button" :class="$style.footerButton" @click="insertMention"><i class="ti ti-at"></i></button>
			<button v-if="showAddMfmFunction" v-tooltip="i18n.ts.addMfmFunction" :class="['_button', $style.footerButton]" @click="insertMfmFunction"><i class="ti ti-palette"></i></button>
			<button v-if="postFormActions.length > 0" v-tooltip="i18n.ts.plugins" class="_button" :class="$style.footerButton" @click="showActions"><i class="ti ti-plug"></i></button>
		</div>
		<div :class="$style.footerRight">
			<button v-tooltip="i18n.ts.emoji" :class="['_button', $style.footerButton]" @click="insertEmoji"><i class="ti ti-mood-happy"></i></button>
		</div>
	</footer>
	<datalist id="hashtags">
		<option v-for="hashtag in recentHashtags" :key="hashtag" :value="hashtag"></option>
	</datalist>
</div>
</template>

<script lang="ts" setup>
import { watch, nextTick, onMounted, onUnmounted, defineAsyncComponent, provide, shallowRef, ref, reactive, computed, useTemplateRef } from 'vue';
import * as mfm from 'mfm-js';
import * as Misskey from 'misskey-js';
import insertTextAtCursor from 'insert-text-at-cursor';
import { toASCII } from 'punycode.js';
import { host, url } from '@@/js/config.js';
import MkUploaderItems from './MkUploaderItems.vue';
import type { ShallowRef } from 'vue';
import type { PostFormProps } from '@/types/post-form.js';
import type { MenuItem } from '@/types/menu.js';
import type { PollEditorModelValue } from '@/components/MkPollEditor.vue';
import type { UploaderItem } from '@/composables/use-uploader.js';
import MkNotePreview from '@/components/MkNotePreview.vue';
import XPostFormAttaches from '@/components/MkPostFormAttaches.vue';
import MkPollEditor from '@/components/MkPollEditor.vue';
import XTextCounter from '@/components/MkPostForm.TextCounter.vue';
import MkNoteSimple from '@/components/MkNoteSimple.vue';
import { erase, unique } from '@/utility/array.js';
import { extractMentions } from '@/utility/extract-mentions.js';
import { formatTimeString } from '@/utility/format-time-string.js';
import { Autocomplete } from '@/utility/autocomplete.js';
import * as os from '@/os.js';
import { misskeyApi } from '@/utility/misskey-api.js';
import { chooseDriveFile } from '@/utility/drive.js';
import { store } from '@/store.js';
import MkInfo from '@/components/MkInfo.vue';
import { i18n } from '@/i18n.js';
import { instance } from '@/instance.js';
import { ensureSignin, notesCount, incNotesCount } from '@/i.js';
import { getAccounts, getAccountMenu } from '@/accounts.js';
import { deepClone } from '@/utility/clone.js';
import MkRippleEffect from '@/components/MkRippleEffect.vue';
import { miLocalStorage } from '@/local-storage.js';
import { claimAchievement } from '@/utility/achievements.js';
import { mfmFunctionPicker } from '@/utility/mfm-function-picker.js';
import { langmap } from '@/utility/langmap.js';
import type { PostingLanguage } from '@/utility/langmap.js';
import { isDimensionEnabled, selectDimension } from '@/utility/dimension.js';
import { appendHashtagsToText } from '@/utility/post-form-hashtags.js';
import { clampVisibility, isAnyTargetLocalOnly, narrowestTargetVisibility } from '@/utility/post-form-constraints.js';
import type { NoteVisibility } from '@/utility/post-form-constraints.js';
import { selectPostingLanguage } from '@/utility/posting-language.js';
import { prefer } from '@/preferences.js';
import { getPluginHandlers } from '@/plugin.js';
import { DI } from '@/di.js';
import { checkDragDataType, getDragData } from '@/drag-and-drop.js';
import { useUploader } from '@/composables/use-uploader.js';
import { startTour } from '@/utility/tour.js';
import { closeTip } from '@/tips.js';

const $i = ensureSignin();

const props = withDefaults(defineProps<PostFormProps & {
	fixed?: boolean;
	autofocus?: boolean;
	freezeAfterPosted?: boolean;
	mock?: boolean;
}>(), {
	initialVisibleUsers: () => [],
	autofocus: true,
	mock: false,
	initialLocalOnly: undefined,
});

provide(DI.mock, props.mock);

const emit = defineEmits<{
	(ev: 'posting'): void;
	(ev: 'posted'): void;
	(ev: 'postError'): void;
	(ev: 'cancel'): void;
	(ev: 'esc'): void;

	// Mock用
	(ev: 'fileChangeSensitive', fileId: string, to: boolean): void;
}>();

const textareaEl = useTemplateRef('textareaEl');
const cwInputEl = useTemplateRef('cwInputEl');
const hashtagsInputEl = useTemplateRef('hashtagsInputEl');
const visibilityButton = useTemplateRef('visibilityButton');
const otherSettingsButton = useTemplateRef('otherSettingsButton');
const accountMenuEl = useTemplateRef('accountMenuEl');
const footerEl = useTemplateRef('footerEl');
const submitButtonEl = useTemplateRef('submitButtonEl');

const posting = ref(false);
const posted = ref(false);
const text = ref(props.initialText ?? '');
const files = ref(props.initialFiles ?? []);
const poll = ref<PollEditorModelValue | null>(null);
const useCw = ref<boolean>(!!props.initialCw);
const showPreview = ref(store.s.showPreview);
watch(showPreview, () => store.set('showPreview', showPreview.value));
const showAddMfmFunction = ref(prefer.s.enableQuickAddMfmFunction);
watch(showAddMfmFunction, () => prefer.commit('enableQuickAddMfmFunction', showAddMfmFunction.value));
const cw = ref<string | null>(props.initialCw ?? null);
const localOnly = ref(props.initialLocalOnly ?? (prefer.s.rememberNoteVisibility ? store.s.localOnly : prefer.s.defaultNoteLocalOnly));
const dimension = ref<number>(props.initialDimension ?? store.r.tl.value?.dimensionBySrc?.[store.r.tl.value.src] ?? prefer.s.dimension);
// 次元が1つしかないサーバーでは次元を選べず、非公開次元にもならない
const isPrivateDimension = computed(() => isDimensionEnabled.value && dimension.value >= 1000);
const postingLang = ref<PostingLanguage | null>(null);
const visibility = ref(props.initialVisibility ?? (prefer.s.rememberNoteVisibility ? store.s.visibility : prefer.s.defaultNoteVisibility));
const visibleUsers = ref<Misskey.entities.UserDetailed[]>([]);
const initialNoteRecipients = shallowRef<Promise<void> | null>(null);
if (props.initialVisibleUsers) {
	props.initialVisibleUsers.forEach(u => pushVisibleUser(u));
}
const reactionAcceptance = ref(store.s.reactionAcceptance);
const scheduledAt = ref<number | null>(null);
const noExtractMentions = ref(false);
const noExtractHashtags = ref(false);
const noExtractEmojis = ref(false);
const scheduledTimeExceededPolicy = computed(() =>
	scheduledAt.value != null ? (scheduledAt.value - Date.now()) / 86_400_000 > $i.policies.scheduleNoteMaxDays : false
);
const autocompleteTextareaInput = ref<Autocomplete | null>(null);
const autocompleteCwInput = ref<Autocomplete | null>(null);
const autocompleteHashtagsInput = ref<Autocomplete | null>(null);
const draghover = ref(false);
const quoteId = ref<string | null>(null);
const hasNotSpecifiedMentions = ref(false);
const recentHashtags = computed<string[]>(() => props.mock ? [] : JSON.parse(miLocalStorage.getItem('hashtags') ?? '[]'));
const imeText = ref('');
const hashtagsImeText = ref('');
const showingOptions = ref(false);
const textAreaReadOnly = ref(false);
const justEndedComposition = ref(false);
const renoteTargetNote: ShallowRef<PostFormProps['renote'] | null> = shallowRef(props.renote ?? null);
const replyTargetNote: ShallowRef<PostFormProps['reply'] | null> = shallowRef(props.reply ?? null);
const targetChannel = shallowRef(props.channel ?? null);

// 返信先・引用元より広い公開範囲や連合ありで投稿しても、サーバーが黙って狭めるのでフォームでも選ばせない
const minTargetVisibility = computed<NoteVisibility>(() =>
	targetChannel.value != null ? 'public' : narrowestTargetVisibility([replyTargetNote.value, renoteTargetNote.value]),
);
const isForcedLocalOnly = computed(() =>
	targetChannel.value != null
	|| isPrivateDimension.value
	|| isAnyTargetLocalOnly([replyTargetNote.value, renoteTargetNote.value]),
);

const serverDraftId = ref<string | null>(null);
const draftProcessing = ref(false);
const postFormActions = getPluginHandlers('post_form_action');

let textAutocomplete: Autocomplete | null = null;
let cwAutocomplete: Autocomplete | null = null;
let hashtagAutocomplete: Autocomplete | null = null;

const uploader = useUploader({
	multiple: true,
});

onUnmounted(() => {
	uploader.dispose();
});

uploader.events.on('itemUploaded', ctx => {
	if (!uploader.items.value.includes(ctx.item)) return;
	files.value.push(ctx.item.uploaded!);
	uploader.removeItem(ctx.item);
});

const placeholder = computed((): string => {
	if (renoteTargetNote.value) {
		return i18n.ts._postForm.quotePlaceholder;
	} else if (replyTargetNote.value) {
		return i18n.ts._postForm.replyPlaceholder;
	} else if (targetChannel.value) {
		return i18n.ts._postForm.channelPlaceholder;
	} else {
		const xs = [
			i18n.ts._postForm._placeholders.a,
			i18n.ts._postForm._placeholders.b,
			i18n.ts._postForm._placeholders.c,
			i18n.ts._postForm._placeholders.d,
			i18n.ts._postForm._placeholders.e,
			i18n.ts._postForm._placeholders.f,
		];
		return xs[Math.floor(Math.random() * xs.length)];
	}
});

const submitText = computed((): string => {
	return scheduledAt.value != null
		? i18n.ts.schedule
		: renoteTargetNote.value
			? i18n.ts.quote
			: replyTargetNote.value
				? i18n.ts.reply
				: i18n.ts.note;
});

const submitIcon = computed((): string => {
	return posted.value ? 'ti ti-check' : scheduledAt.value != null ? 'ti ti-calendar-time' : replyTargetNote.value ? 'ti ti-arrow-back-up' : renoteTargetNote.value ? 'ti ti-quote' : 'ti ti-send';
});

const initialHashtags = props.initialHashtags;
const withHashtags = initialHashtags == null ? store.model('postFormWithHashtags') : ref(true);
const hashtags = initialHashtags == null ? store.model('postFormHashtags') : ref(initialHashtags);

// 本文欄に何か書かれているか
const rawTextLength = computed((): number => {
	return (text.value + imeText.value).length;
});

// 送信時にハッシュタグ欄を結合した本文の長さ。上限はこちらで判定する
const textLength = computed((): number => {
	return appendHashtagsToText(text.value + imeText.value, hashtags.value + hashtagsImeText.value, withHashtags.value).length;
});

const maxTextLength = computed((): number => {
	return instance ? instance.maxNoteTextLength : 1000;
});

const cwTextLength = computed((): number => {
	return cw.value?.length ?? 0;
});

const maxCwTextLength = 100;

const canPost = computed((): boolean => {
	return !props.mock
		&& !posting.value
		&& !posted.value
		&& !draftProcessing.value
		&& initialNoteRecipients.value == null
		&& !uploader.uploading.value
		&& (uploader.items.value.length === 0 || uploader.readyForUpload.value)
		&& (
			1 <= rawTextLength.value ||
			1 <= files.value.length ||
			1 <= uploader.items.value.length ||
			poll.value != null ||
			renoteTargetNote.value != null ||
			(replyTargetNote.value != null && quoteId.value != null)
		)
		&& (
			useCw.value ?
				(
					cw.value != null && cw.value.trim() !== '' &&
					cwTextLength.value <= maxCwTextLength
				) : true
		)
		&& (textLength.value <= maxTextLength.value)
		&& (files.value.length <= 16)
		&& (!poll.value || poll.value.choices.length >= 2)
		&& !scheduledTimeExceededPolicy.value
	;
});

// cannot save pure renote as draft
const canSaveAsServerDraft = computed((): boolean => {
	return canPost.value && (rawTextLength.value > 0 || files.value.length > 0 || uploader.items.value.length > 0 || poll.value != null);
});

watch(text, () => {
	checkMissingMention();
}, { immediate: true });

// 既定値の保存（store.set）はしない
watch([isForcedLocalOnly, localOnly], ([forced, localOnlyValue]) => {
	if (forced && !localOnlyValue) {
		localOnly.value = true;
	}
}, { immediate: true });

watch(visibility, () => {
	checkMissingMention();
}, { immediate: true });

watch(visibleUsers, () => {
	checkMissingMention();
}, {
	deep: true,
});

watch(() => props.initialDimension, (value) => {
	const resolved = value ?? store.r.tl.value?.dimensionBySrc?.[store.r.tl.value.src] ?? prefer.s.dimension;
	if (dimension.value !== resolved) {
		dimension.value = resolved;
	}
}, { immediate: true });

if (props.mention) {
	text.value = props.mention.host ? `@${props.mention.username}@${toASCII(props.mention.host)}` : `@${props.mention.username}`;
	text.value += ' ';
}

if (replyTargetNote.value && (replyTargetNote.value.user.username !== $i.username || (replyTargetNote.value.user.host != null && replyTargetNote.value.user.host !== host))) {
	text.value = `@${replyTargetNote.value.user.username}${replyTargetNote.value.user.host != null ? '@' + toASCII(replyTargetNote.value.user.host) : ''} `;
}

if (replyTargetNote.value && replyTargetNote.value.text != null) {
	const ast = mfm.parse(replyTargetNote.value.text);
	const otherHost = replyTargetNote.value.user.host;

	for (const x of extractMentions(ast)) {
		const mention = x.host ?
			`@${x.username}@${toASCII(x.host)}` :
			(otherHost == null || otherHost === host) ?
				`@${x.username}` :
				`@${x.username}@${toASCII(otherHost)}`;

		// 自分は除外
		if ($i.username === x.username && (x.host == null || x.host === host)) continue;

		// 重複は除外
		if (text.value.includes(`${mention} `)) continue;

		text.value += `${mention} `;
	}
}

if ($i.isSilenced && visibility.value === 'public') {
	visibility.value = 'home';
}

if (targetChannel.value) {
	visibility.value = 'public';
	localOnly.value = true; // TODO: チャンネルが連合するようになった折には消す
}

// 公開以外へのリプライ・引用時は元の公開範囲以下に狭める。消去や下書きの復元後も保つ。既定値の保存（store.set）はしない
watch([minTargetVisibility, visibility], ([min, current]) => {
	const clamped = clampVisibility(current, min);
	if (clamped !== current) visibility.value = clamped;
}, { immediate: true });

// 返信先の宛先は消去後にも戻すので、取得した分を控えておく
const replyRecipients: Misskey.entities.UserDetailed[] = [];

function pushReplyRecipient(user: Misskey.entities.UserDetailed) {
	replyRecipients.push(user);
	pushVisibleUser(user);
}

if (replyTargetNote.value && replyTargetNote.value.visibility !== 'public') {
	if (visibility.value === 'specified') {
		if (replyTargetNote.value.visibleUserIds) {
			misskeyApi('users/show', {
				userIds: replyTargetNote.value.visibleUserIds.filter(uid => uid !== $i.id && uid !== replyTargetNote.value?.userId),
			}).then(users => {
				users.forEach(u => pushReplyRecipient(u));
			});
		}

		if (replyTargetNote.value.userId !== $i.id) {
			misskeyApi('users/show', { userId: replyTargetNote.value.userId }).then(user => {
				pushReplyRecipient(user);
			});
		}
	}
}

if (props.specified) {
	visibility.value = 'specified';
	pushVisibleUser(props.specified);
}

// keep cw when reply
if (prefer.s.keepCw && replyTargetNote.value && replyTargetNote.value.cw) {
	useCw.value = true;
	cw.value = replyTargetNote.value.cw;
}

function checkMissingMention() {
	if (visibility.value === 'specified') {
		const ast = mfm.parse(text.value);

		for (const x of extractMentions(ast)) {
			if (!visibleUsers.value.some(u => (u.username === x.username) && ((u.host === x.host) || (x.host === host && u.host == null)))) {
				hasNotSpecifiedMentions.value = true;
				return;
			}
		}
	}
	hasNotSpecifiedMentions.value = false;
}

function addMissingMention() {
	const ast = mfm.parse(text.value);

	for (const x of extractMentions(ast)) {
		if (!visibleUsers.value.some(u => (u.username === x.username) && (u.host === x.host))) {
			misskeyApi('users/show', { username: x.username, host: x.host }).then(user => {
				pushVisibleUser(user);
			});
		}
	}
}

function togglePoll() {
	if (poll.value) {
		poll.value = null;
	} else {
		poll.value = {
			choices: ['', ''],
			multiple: false,
			expiresAt: null,
			expiredAfter: null,
		};
	}
}

function addTag(tag: string) {
	if (textareaEl.value) insertTextAtCursor(textareaEl.value, ` #${tag} `);
}

function focus() {
	if (textareaEl.value) {
		textareaEl.value.focus();
		textareaEl.value.setSelectionRange(textareaEl.value.value.length, textareaEl.value.value.length);
	}
}

function chooseFileFromPc(ev: PointerEvent) {
	if (props.mock) return;

	os.chooseFileFromPc({ multiple: true }).then(files => {
		if (files.length === 0) return;
		uploader.addFiles(files);
	});
}

function chooseFileFromDrive(ev: PointerEvent) {
	if (props.mock) return;

	chooseDriveFile({ multiple: true }).then(driveFiles => {
		files.value.push(...driveFiles);
	});
}

function detachFile(id: Misskey.entities.DriveFile['id']) {
	files.value = files.value.filter(x => x.id !== id);
}

function updateFileSensitive(file: Misskey.entities.DriveFile, isSensitive: boolean) {
	if (props.mock) {
		emit('fileChangeSensitive', file.id, isSensitive);
	}
	files.value[files.value.findIndex(x => x.id === file.id)].isSensitive = isSensitive;
}

function updateFileName(file: Misskey.entities.DriveFile, name: Misskey.entities.DriveFile['name']) {
	files.value[files.value.findIndex(x => x.id === file.id)].name = name;
}

async function setVisibility() {
	if (targetChannel.value) {
		visibility.value = 'public';
		localOnly.value = true; // TODO: チャンネルが連合するようになった折には消す
		return;
	}

	await os.popup(defineAsyncComponent(() => import('@/components/MkVisibilityPicker.vue')), {
		currentVisibility: visibility.value,
		isSilenced: $i.isSilenced,
		anchorElement: visibilityButton.value ?? undefined,
		minVisibility: minTargetVisibility.value,
	}, {
		changeVisibility: v => {
			visibility.value = v;
			if (prefer.s.rememberNoteVisibility) {
				store.set('visibility', visibility.value);
			}
		},
	}, 'closed');
}

async function toggleLocalOnly() {
	if (targetChannel.value) {
		visibility.value = 'public';
		localOnly.value = true; // TODO: チャンネルが連合するようになった折には消す
		return;
	}
	if (isForcedLocalOnly.value) return;

	const neverShowInfo = props.mock || miLocalStorage.getItem('neverShowLocalOnlyInfo') === 'true';

	if (!localOnly.value && !neverShowInfo) {
		const confirm = await os.actions({
			type: 'question',
			title: i18n.ts.disableFederationConfirm,
			text: i18n.ts.disableFederationConfirmWarn,
			actions: [
				{
					value: 'yes' as const,
					text: i18n.ts.disableFederationOk,
					primary: true,
				},
				{
					value: 'neverShow' as const,
					text: `${i18n.ts.disableFederationOk} (${i18n.ts.neverShow})`,
					danger: true,
				},
				{
					value: 'no' as const,
					text: i18n.ts.cancel,
				},
			],
		});
		if (confirm.canceled) return;
		if (confirm.result === 'no') return;

		if (confirm.result === 'neverShow') {
			miLocalStorage.setItem('neverShowLocalOnlyInfo', 'true');
		}
	}

	localOnly.value = !localOnly.value;
	if (prefer.s.rememberNoteVisibility) {
		store.set('localOnly', localOnly.value);
	}
}

async function toggleReactionAcceptance() {
	const select = await os.select({
		title: i18n.ts.reactionAcceptance,
		items: [
			{ value: null, label: i18n.ts.all },
			{ value: 'likeOnlyForRemote' as const, label: i18n.ts.likeOnlyForRemote },
			{ value: 'nonSensitiveOnly' as const, label: i18n.ts.nonSensitiveOnly },
			{ value: 'nonSensitiveOnlyForLocalLikeOnlyForRemote' as const, label: i18n.ts.nonSensitiveOnlyForLocalLikeOnlyForRemote },
			{ value: 'likeOnly' as const, label: i18n.ts.likeOnly },
		],
		default: reactionAcceptance.value,
	});
	if (select.canceled) return;
	reactionAcceptance.value = select.result;
}

async function pickPostingLanguage() {
	const selected = await selectPostingLanguage(postingLang.value ?? null);
	if (selected === undefined) return;
	postingLang.value = selected;
}

async function pickDimension() {
	const selected = await selectDimension(dimension.value);
	if (selected === undefined) return;
	dimension.value = selected;
}

//#region その他の設定メニューpopup
function showOtherSettings() {
	let reactionAcceptanceIcon = 'ti ti-icons';
	let reactionAcceptanceCaption = '';

	switch (reactionAcceptance.value) {
		case 'likeOnly':
			reactionAcceptanceIcon = 'ti ti-heart _love';
			reactionAcceptanceCaption = i18n.ts.likeOnly;
			break;

		case 'likeOnlyForRemote':
			reactionAcceptanceIcon = 'ti ti-heart-plus';
			reactionAcceptanceCaption = i18n.ts.likeOnlyForRemote;
			break;

		case 'nonSensitiveOnly':
			reactionAcceptanceCaption = i18n.ts.nonSensitiveOnly;
			break;

		case 'nonSensitiveOnlyForLocalLikeOnlyForRemote':
			reactionAcceptanceCaption = i18n.ts.nonSensitiveOnlyForLocalLikeOnlyForRemote;
			break;

		default:
			reactionAcceptanceCaption = i18n.ts.all;
			break;
	}

	const postingLangCaption = postingLang.value != null
		? (postingLang.value === 'other' ? i18n.ts.other : langmap[postingLang.value]?.nativeName ?? postingLang.value)
		: i18n.ts.default;

	const menuItems = [{
		type: 'component',
		component: XTextCounter,
		props: {
			textLength: textLength,
		},
	}, { type: 'divider' }, ...(isDimensionEnabled.value ? [{
		icon: 'ti ti-cube',
		text: i18n.tsx.dimensionWithNumber({ dimension: dimension.value }),
		action: pickDimension,
	}] : []), {
		icon: 'ti ti-language',
		text: i18n.ts.postingLanguage,
		caption: postingLangCaption,
		action: pickPostingLanguage,
	}, { type: 'divider' }, {
		icon: reactionAcceptanceIcon,
		text: i18n.ts.reactionAcceptance,
		caption: reactionAcceptanceCaption,
		action: () => {
			toggleReactionAcceptance();
		},
	}, { type: 'divider' }, {
		type: 'button',
		text: i18n.ts._drafts.saveToDraft,
		icon: 'ti ti-cloud-upload',
		action: async () => {
			if (!canSaveAsServerDraft.value) {
				return os.alert({
					type: 'error',
					text: i18n.ts._drafts.cannotCreateDraft,
				});
			}
			// 失敗はダイアログで知らせ済み
			saveServerDraft().catch((err: unknown) => console.error(err));
		},
	}, ...($i.policies.canScheduleNote && $i.policies.scheduleNoteLimit > 0 ? [{
		icon: 'ti ti-calendar-time',
		text: i18n.ts.schedulePost + '...',
		action: () => {
			schedule();
		},
	}] : []), { type: 'divider' }, {
		type: 'switch',
		icon: 'ti ti-eye',
		text: i18n.ts.preview,
		ref: showPreview,
	}, {
		icon: 'ti ti-trash',
		text: i18n.ts.reset,
		danger: true,
		action: async () => {
			if (props.mock) return;
			const { canceled } = await os.confirm({
				type: 'question',
				text: i18n.ts.resetAreYouSure,
			});
			if (canceled) return;
			clear();
		},
	}] satisfies MenuItem[];

	os.popupMenu(menuItems, otherSettingsButton.value);
}
//#endregion

function pushVisibleUser(user: Misskey.entities.UserDetailed) {
	if (!visibleUsers.value.some(u => u.username === user.username && u.host === user.host)) {
		visibleUsers.value.push(user);
	}
}

function addVisibleUser() {
	os.selectUser().then(user => {
		pushVisibleUser(user);

		if (!text.value.toLowerCase().includes(`@${user.username.toLowerCase()}`)) {
			text.value = `@${Misskey.acct.toString(user)} ${text.value}`;
		}
	});
}

function removeVisibleUser(id: string) {
	visibleUsers.value = visibleUsers.value.filter(u => u.id !== id);
}

function clear({ preserveHashtags = false } = {}) {
	removeFormState();
	initialNoteRecipients.value = null;
	formStateReady = false;
	formStateChanged = false;
	text.value = '';
	useCw.value = false;
	cw.value = null;
	// 下書きの復元で差し替わっていても、フォームを開いたときの投稿先に戻す
	renoteTargetNote.value = props.renote ?? null;
	replyTargetNote.value = props.reply ?? null;
	targetChannel.value = props.channel ?? null;
	visibility.value = props.specified != null
		? 'specified'
		: (prefer.s.rememberNoteVisibility ? store.s.visibility : prefer.s.defaultNoteVisibility);
	localOnly.value = prefer.s.rememberNoteVisibility ? store.s.localOnly : prefer.s.defaultNoteLocalOnly;
	postingLang.value = null;
	dimension.value = props.initialDimension ?? store.r.tl.value?.dimensionBySrc?.[store.r.tl.value.src] ?? prefer.s.dimension;
	files.value = [];
	poll.value = null;
	visibleUsers.value = [...replyRecipients];
	if (props.specified != null) {
		pushVisibleUser(props.specified);
	}
	if (!preserveHashtags) {
		hashtags.value = '';
		withHashtags.value = false;
	}
	scheduledAt.value = null;
	noExtractMentions.value = false;
	noExtractHashtags.value = false;
	noExtractEmojis.value = false;
	quoteId.value = null;
	serverDraftId.value = null;
	uploader.reset();
	nextTick(() => { formStateReady = true; });
}

function onKeydown(ev: KeyboardEvent) {
	if (ev.key === 'Enter' && (ev.ctrlKey || ev.metaKey) && canPost.value) post();

	// justEndedComposition.value is for Safari, which keyDown occurs after compositionend.
	// ev.isComposing is for another browsers.
	if (ev.key === 'Escape' && !justEndedComposition.value && !ev.isComposing) emit('esc');
}

function onKeyup(ev: KeyboardEvent) {
	justEndedComposition.value = false;
}

function onCompositionUpdate(ev: CompositionEvent) {
	imeText.value = ev.data;
}

function onCompositionEnd(ev: CompositionEvent) {
	imeText.value = '';
	justEndedComposition.value = true;
}

function onHashtagsCompositionUpdate(ev: CompositionEvent) {
	hashtagsImeText.value = ev.data;
}

function onHashtagsCompositionEnd() {
	hashtagsImeText.value = '';
}

const pastedFileName = 'yyyy-MM-dd HH-mm-ss [{{number}}]';

async function onPaste(ev: ClipboardEvent) {
	if (props.mock) return;
	if (ev.clipboardData == null) return;
	if (textareaEl.value == null) return;

	let pastedFiles: File[] = [];
	for (const { item, i } of Array.from(ev.clipboardData.items, (data, x) => ({ item: data, i: x }))) {
		if (item.kind === 'file') {
			const file = item.getAsFile();
			if (!file) continue;
			const lio = file.name.lastIndexOf('.');
			const ext = lio >= 0 ? file.name.slice(lio) : '';
			const formattedName = `${formatTimeString(new Date(file.lastModified), pastedFileName).replace(/{{number}}/g, `${i + 1}`)}${ext}`;
			const renamedFile = new File([file], formattedName, { type: file.type });
			pastedFiles.push(renamedFile);
		}
	}
	if (pastedFiles.length > 0) {
		ev.preventDefault();
		uploader.addFiles(pastedFiles);
		return;
	}

	const paste = ev.clipboardData.getData('text');

	if (!renoteTargetNote.value && !quoteId.value && paste.startsWith(url + '/notes/')) {
		ev.preventDefault();

		const { canceled } = await os.confirm({
			type: 'info',
			text: i18n.ts.quoteQuestion,
		});

		if (canceled) {
			insertTextAtCursor(textareaEl.value, paste);
			return;
		}

		quoteId.value = paste.substring(url.length).match(/^\/notes\/(.+?)\/?$/)?.[1] ?? null;
	}

	if (paste.length > 1000) {
		ev.preventDefault();

		const { canceled } = await os.confirm({
			type: 'info',
			text: i18n.ts.attachAsFileQuestion,
		});

		if (canceled) {
			insertTextAtCursor(textareaEl.value, paste);
			return;
		}

		const fileName = formatTimeString(new Date(), pastedFileName).replace(/{{number}}/g, '0');
		const file = new File([paste], `${fileName}.txt`, { type: 'text/plain' });
		uploader.addFiles([file]);
	}
}

function onDragover(ev: DragEvent) {
	if (ev.dataTransfer == null) return;
	if (ev.dataTransfer.items[0] == null) return;

	const isFile = ev.dataTransfer.items[0].kind === 'file';
	if (isFile || checkDragDataType(ev, ['driveFiles'])) {
		ev.preventDefault();
		draghover.value = true;
		switch (ev.dataTransfer.effectAllowed) {
			case 'all':
			case 'uninitialized':
			case 'copy':
			case 'copyLink':
			case 'copyMove':
				ev.dataTransfer.dropEffect = 'copy';
				break;
			case 'linkMove':
			case 'move':
				ev.dataTransfer.dropEffect = 'move';
				break;
			default:
				ev.dataTransfer.dropEffect = 'none';
				break;
		}
	}
}

function onDragenter() {
	draghover.value = true;
}

function onDragleave() {
	draghover.value = false;
}

function onDrop(ev: DragEvent): void {
	draghover.value = false;

	// ファイルだったら
	if (ev.dataTransfer && ev.dataTransfer.files.length > 0) {
		ev.preventDefault();
		uploader.addFiles(Array.from(ev.dataTransfer.files));
		return;
	}

	//#region ドライブのファイル
	{
		const droppedData = getDragData(ev, 'driveFiles');
		if (droppedData != null) {
			files.value.push(...droppedData);
			ev.preventDefault();
		}
	}
	//#endregion
}

async function saveServerDraft(options: {
	isActuallyScheduled?: boolean;
} = {}) {
	if (draftProcessing.value) return;
	draftProcessing.value = true;
	try {
		if (uploader.items.value.some(x => x.uploaded == null)) {
			await uploadFiles();
			if (uploader.items.value.some(x => x.uploaded == null)) return;
		}

		const data = {
			text: text.value,
			cw: useCw.value ? cw.value : null,
			visibility: visibility.value,
			localOnly: localOnly.value,
			hashtag: withHashtags.value && hashtags.value.trim() !== '' ? hashtags.value : null,
			fileIds: files.value.map(f => f.id),
			poll: poll.value,
			visibleUserIds: visibility.value === 'specified' ? visibleUsers.value.map(x => x.id) : [],
			renoteId: renoteTargetNote.value?.id ?? quoteId.value ?? null,
			replyId: replyTargetNote.value?.id ?? null,
			channelId: targetChannel.value?.id ?? null,
			reactionAcceptance: reactionAcceptance.value,
			dimension: dimension.value,
			lang: postingLang.value,
			scheduledAt: scheduledAt.value,
			isActuallyScheduled: options.isActuallyScheduled ?? false,
			noExtractMentions: noExtractMentions.value,
			noExtractHashtags: noExtractHashtags.value,
			noExtractEmojis: noExtractEmojis.value,
		};

		const submittedFormState = snapshotServerDraftFormState();
		if (serverDraftId.value == null) {
			const result = await os.apiWithDialog('notes/drafts/create', data);
			serverDraftId.value = result.createdDraft.id;
		} else {
			serverDraftId.value = await updateServerDraft(serverDraftId.value, data);
		}
		lastServerSavedFormState = submittedFormState;

		// 予約投稿は呼び出し元が消去する
		if (options.isActuallyScheduled) return;

		// 保存した下書きとの紐付けを残すと、次に書いた内容で上書きしたり、投稿時に削除したりしてしまう
		if (snapshotServerDraftFormState() === submittedFormState) {
			clear({ preserveHashtags: true });
		} else {
			// 保存中に書き足した内容は残す
			serverDraftId.value = null;
		}
	} finally {
		draftProcessing.value = false;
	}
}

function isNoSuchNoteDraftError(err: unknown): boolean {
	return typeof err === 'object' && err != null && 'id' in err && err.id === '49cd6b9d-848e-41ee-b0b9-adaca711a6b1';
}

// 別の画面や端末で削除済みの下書きなら、新しい下書きとして保存する
async function updateServerDraft(draftId: string, data: Omit<Misskey.Endpoints['notes/drafts/update']['req'], 'draftId'>): Promise<string> {
	let endpoint: 'notes/drafts/update' | 'notes/drafts/create' = 'notes/drafts/update';
	const saving = misskeyApi('notes/drafts/update', { ...data, draftId }).then(result => result.updatedDraft.id, async (err: unknown) => {
		if (!isNoSuchNoteDraftError(err)) throw err;
		endpoint = 'notes/drafts/create';
		const result = await misskeyApi('notes/drafts/create', data);
		return result.createdDraft.id;
	});
	return os.promiseDialog(saving, null, err => os.apiErrorHandler(err, endpoint));
}

function detachServerDraft() {
	serverDraftId.value = null;
}

function isAnnoying(text: string): boolean {
	return text.includes('$[x2') ||
		text.includes('$[x3') ||
		text.includes('$[x4') ||
		text.includes('$[scale') ||
		text.includes('$[position');
}

async function uploadFiles() {
	await uploader.upload();

	for (const uploadedItem of uploader.items.value.filter(x => x.uploaded != null)) {
		files.value.push(uploadedItem.uploaded!);
		uploader.removeItem(uploadedItem);
	}
}

async function post(ev?: PointerEvent) {
	if (ev != null) {
		const el = (ev.currentTarget ?? ev.target) as HTMLElement | null;

		if (el && prefer.s.animation) {
			const rect = el.getBoundingClientRect();
			const x = rect.left + (el.offsetWidth / 2);
			const y = rect.top + (el.offsetHeight / 2);
			os.popup(MkRippleEffect, { x, y }, {}, 'end');
		}
	}

	if (scheduledAt.value != null) {
		if (uploader.items.value.some(x => x.uploaded == null)) {
			await uploadFiles();

			// アップロード失敗したものがあったら中止
			if (uploader.items.value.some(x => x.uploaded == null)) {
				return;
			}
		}

		await postAsScheduled();
		clear({ preserveHashtags: true });
		emit('posting');
		emit('posted');
		return;
	}

	if (props.mock) return;

	if (visibility.value === 'public' && (
		(useCw.value && cw.value != null && cw.value.trim() !== '' && isAnnoying(cw.value)) || // CWが迷惑になる場合
		((!useCw.value || cw.value == null || cw.value.trim() === '') && text.value != null && text.value.trim() !== '' && isAnnoying(text.value)) // CWが無い かつ 本文が迷惑になる場合
	)) {
		const { canceled, result } = await os.actions({
			type: 'warning',
			text: i18n.ts.thisPostMayBeAnnoying,
			actions: [{
				value: 'home',
				text: i18n.ts.thisPostMayBeAnnoyingHome,
				primary: true,
			}, {
				value: 'cancel',
				text: i18n.ts.thisPostMayBeAnnoyingCancel,
			}, {
				value: 'ignore',
				text: i18n.ts.thisPostMayBeAnnoyingIgnore,
			}],
		});

		if (canceled) return;
		if (result === 'cancel') return;
		if (result === 'home') {
			visibility.value = 'home';
		}
	}

	if (uploader.items.value.some(x => x.uploaded == null)) {
		await uploadFiles();

		// アップロード失敗したものがあったら中止
		if (uploader.items.value.some(x => x.uploaded == null)) {
			return;
		}
	}

	const textWithHashtags = appendHashtagsToText(text.value, hashtags.value, withHashtags.value);
	let postData = {
		text: textWithHashtags === '' ? null : textWithHashtags,
		// eslint-disable-next-line @typescript-eslint/no-unnecessary-condition
		fileIds: files.value.length > 0 ? files.value.filter(f => f?.id).map(f => f.id) : undefined,
		replyId: replyTargetNote.value ? replyTargetNote.value.id : undefined,
		renoteId: renoteTargetNote.value ? renoteTargetNote.value.id : quoteId.value ? quoteId.value : undefined,
		channelId: targetChannel.value ? targetChannel.value.id : undefined,
		poll: poll.value,
		cw: useCw.value ? cw.value ?? '' : null,
		localOnly: visibility.value === 'specified' ? false : localOnly.value,
		dimension: dimension.value,
		visibility: visibility.value,
		visibleUserIds: visibility.value === 'specified' ? visibleUsers.value.map(u => u.id) : undefined,
		reactionAcceptance: reactionAcceptance.value,
		lang: postingLang.value ?? undefined,
		noExtractMentions: noExtractMentions.value,
		noExtractHashtags: noExtractHashtags.value,
		noExtractEmojis: noExtractEmojis.value,
		noCreatedNote: true,
	};

	// plugin
	const notePostInterruptors = getPluginHandlers('note_post_interruptor');
	if (notePostInterruptors.length > 0) {
		for (const interruptor of notePostInterruptors) {
			try {
				postData = await interruptor.handler(deepClone(postData)) as typeof postData;
			} catch (err) {
				console.error(err);
			}
		}
	}

	let token: string | undefined = undefined;

	if (postAccount.value) {
		const storedAccounts = await getAccounts();
		const storedAccount = storedAccounts.find(x => x.id === postAccount.value?.id);
		if (storedAccount && storedAccount.token != null) {
			token = storedAccount.token;
		} else {
			await os.alert({
				type: 'error',
				text: 'cannot find the token of the selected account.',
			});
			return;
		}
	}

	const draftToDelete = serverDraftId.value;
	saveFormState();
	const submittedFormState = lastSavedFormState;
	posting.value = true;
	misskeyApi('notes/create', postData, token).then(() => {
		removeFormState(submittedFormState);
		if (props.freezeAfterPosted) {
			posted.value = true;
		} else {
			clear({ preserveHashtags: true });
		}

		nextTick(async () => {
			emit('posted');
			if (postData.text && postData.text !== '') {
				const hashtags_ = mfm.parse(postData.text).map(x => x.type === 'hashtag' && x.props.hashtag).filter(x => x) as string[];
				const history = JSON.parse(miLocalStorage.getItem('hashtags') ?? '[]') as string[];
				miLocalStorage.setItem('hashtags', JSON.stringify(unique(hashtags_.concat(history))));
			}
			posting.value = false;
			postAccount.value = null;

			incNotesCount();
			if (notesCount === 1) {
				claimAchievement('notes1');
			}

			const text = postData.text ?? '';
			const lowerCase = text.toLowerCase();
			if ((lowerCase.includes('love') || lowerCase.includes('❤')) && lowerCase.includes('misskey')) {
				claimAchievement('iLoveMisskey');
			}
			if ([
				'https://youtu.be/Efrlqw8ytg4',
				'https://www.youtube.com/watch?v=Efrlqw8ytg4',
				'https://m.youtube.com/watch?v=Efrlqw8ytg4',

				'https://youtu.be/XVCwzwxdHuA',
				'https://www.youtube.com/watch?v=XVCwzwxdHuA',
				'https://m.youtube.com/watch?v=XVCwzwxdHuA',

				'https://open.spotify.com/track/3Cuj0mZrlLoXx9nydNi7RB',
				'https://open.spotify.com/track/7anfcaNPQWlWCwyCHmZqNy',
				'https://open.spotify.com/track/5Odr16TvEN4my22K9nbH7l',
				'https://open.spotify.com/album/5bOlxyl4igOrp2DwVQxBco',
			].some(url => text.includes(url))) {
				claimAchievement('brainDiver');
			}

			if (renoteTargetNote.value && (renoteTargetNote.value.userId === $i.id) && text.length > 0) {
				claimAchievement('selfQuote');
			}

			const date = new Date();
			const h = date.getHours();
			const m = date.getMinutes();
			const s = date.getSeconds();
			if (h >= 0 && h <= 3) {
				claimAchievement('postedAtLateNight');
			}
			if (m === 0 && s === 0) {
				claimAchievement('postedAt0min0sec');
			}

			if (draftToDelete != null) {
				try {
					await misskeyApi('notes/drafts/delete', { draftId: draftToDelete });
				} catch (err) {
					console.error(err);
				}
			}
			serverDraftId.value = null;
		});
	}).catch(err => {
		posting.value = false;
		os.alert({
			type: 'error',
			text: err.message + '\n' + (err as any).id,
		});
		emit('postError');
	});
	emit('posting');
}

async function postAsScheduled() {
	if (props.mock) return;

	await saveServerDraft({
		isActuallyScheduled: true,
	});
}

function cancel() {
	emit('cancel');
}

function insertMention() {
	os.selectUser({ localOnly: localOnly.value, includeSelf: true }).then(user => {
		if (textareaEl.value) insertTextAtCursor(textareaEl.value, '@' + Misskey.acct.toString(user) + ' ');
	});
}

async function insertEmoji(ev: MouseEvent) {
	os.openEmojiPicker(
		(ev.currentTarget ?? ev.target) as HTMLElement,
		{ asReactionPicker: false },
		textareaEl.value,
	);
}

// async function insertEmoji(ev: MouseEvent) { TODO
// 	textAreaReadOnly.value = true;
// 	const target = ev.currentTarget ?? ev.target;
// 	if (target == null) return;
//
// 	// emojiPickerはダイアログが閉じずにtextareaとやりとりするので、
// 	// focustrapをかけているとinsertTextAtCursorが効かない
// 	// そのため、投稿フォームのテキストに直接注入する
// 	// See: https://github.com/misskey-dev/misskey/pull/14282
// 	//      https://github.com/misskey-dev/misskey/issues/14274
//
// 	let pos = textareaEl.value?.selectionStart ?? 0;
// 	let posEnd = textareaEl.value?.selectionEnd ?? text.value.length;
// 	emojiPicker.show(
// 		target as HTMLElement,
// 		emoji => {
// 			const textBefore = text.value.substring(0, pos);
// 			const textAfter = text.value.substring(posEnd);
// 			text.value = textBefore + emoji + textAfter;
// 			pos += emoji.length;
// 			posEnd += emoji.length;
// 		},
// 		() => {
// 			textAreaReadOnly.value = false;
// 			nextTick(() => focus());
// 		},
// 	);
// }

async function insertMfmFunction(ev: MouseEvent) {
	if (textareaEl.value == null) return;
	let pos = textareaEl.value.selectionStart ?? 0;
	let posEnd = textareaEl.value.selectionEnd ?? text.value.length;
	mfmFunctionPicker(
		ev.currentTarget ?? ev.target,
		(tag) => {
			if (pos === posEnd) {
				text.value = `${text.value.substring(0, pos)}$[${tag} ]${text.value.substring(pos)}`;
				pos += tag.length + 3;
				posEnd = pos;
			} else {
				text.value = `${text.value.substring(0, pos)}$[${tag} ${text.value.substring(pos, posEnd)}]${text.value.substring(posEnd)}`;
				pos += tag.length + 3;
				posEnd = pos;
			}
		},
		() => {
			nextTick(() => {
				if (textareaEl.value) {
					textareaEl.value.focus();
					textareaEl.value.setSelectionRange(pos, posEnd);
				}
			});
		},
	);
}

function showActions(ev: PointerEvent) {
	os.popupMenu(postFormActions.map(action => ({
		text: action.title,
		action: () => {
			action.handler({
				text: text.value,
				cw: cw.value,
			}, (key, value) => {
				if (typeof key !== 'string' || typeof value !== 'string') return;
				if (key === 'text') { text.value = value; }
				if (key === 'cw') { useCw.value = value !== null; cw.value = value; }
			});
		},
	})), ev.currentTarget ?? ev.target);
}

const postAccount = ref<Misskey.entities.UserDetailed | null>(null);

// 明示保存の下書きとは別に、この端末の書きかけを保持する。
const formState = reactive({
	text, useCw, cw, visibility, localOnly, files, poll, visibleUsers,
	quoteId, renoteTargetNote, replyTargetNote, targetChannel, reactionAcceptance,
	dimension, postingLang, scheduledAt, noExtractMentions, noExtractHashtags, noExtractEmojis,
	withHashtags, hashtags, serverDraftId,
	postAccountId: computed(() => postAccount.value?.id ?? null),
});
const formStateKey = `postFormState:${JSON.stringify([
	$i.id, props.channel?.id ?? null, props.reply?.id ?? null, props.renote?.id ?? null,
])}` as const;
const retainFormState = !props.instant && !props.mock && !props.mention && !props.specified
	&& props.initialText == null && props.initialCw == null && props.initialFiles == null
	&& props.initialVisibility == null && props.initialLocalOnly == null && props.initialVisibleUsers.length === 0;
const shouldRestoreFormState = retainFormState && !props.initialNote;
let formStateReady = false;
let formStateChanged = false;
let lastSavedFormState: string | null = null;
let lastServerSavedFormState: string | null = null;

function snapshotServerDraftFormState() {
	// 新規保存の応答で割り当てられる ID は編集内容に含めない。
	return JSON.stringify({ ...formState, serverDraftId: undefined });
}

function hasFormStateContent(state: Partial<Pick<typeof formState, 'text' | 'useCw' | 'cw' | 'files' | 'poll' | 'scheduledAt'>>): boolean {
	return (typeof state.text === 'string' && state.text.trim() !== '')
		|| (state.useCw === true && typeof state.cw === 'string' && state.cw.trim() !== '')
		|| (Array.isArray(state.files) && state.files.length > 0)
		|| (state.poll != null && typeof state.poll === 'object')
		|| typeof state.scheduledAt === 'number';
}

function hasSavedFormState(): boolean {
	const saved = miLocalStorage.getItem(formStateKey);
	if (saved == null) return false;
	try {
		const state = JSON.parse(saved) as Partial<typeof formState> | null;
		return state != null && hasFormStateContent(state);
	} catch {
		return false;
	}
}

function saveFormState() {
	if (!shouldRestoreFormState || !formStateReady || !formStateChanged || posted.value || draftProcessing.value) return;
	try {
		const value = JSON.stringify(formState);
		if (value === lastSavedFormState) return;
		miLocalStorage.setItem(formStateKey, value);
		lastSavedFormState = value;
	} catch {
		console.warn('投稿フォームの書きかけを保持できませんでした。');
	}
}

function removeFormState(expected = lastSavedFormState) {
	if (!shouldRestoreFormState || expected == null) return;
	try {
		// 送信待ちの間に別のフォームで書いた内容は消さない。
		if (miLocalStorage.getItem(formStateKey) === expected) miLocalStorage.removeItem(formStateKey);
		if (expected === lastSavedFormState) lastSavedFormState = null;
	} catch {
		console.warn('投稿フォームの保持内容を消去できませんでした。');
	}
}

async function restoreFormState() {
	if (!shouldRestoreFormState) return;
	try {
		const saved = miLocalStorage.getItem(formStateKey);
		if (saved == null) return;
		const { postAccountId, ...state } = JSON.parse(saved) as typeof formState;
		if (typeof state.text !== 'string' || !Array.isArray(state.files) || !Array.isArray(state.visibleUsers)
			|| !Misskey.noteVisibilities.includes(state.visibility) || typeof state.localOnly !== 'boolean'
			|| typeof state.dimension !== 'number') return;
		let account: Misskey.entities.UserDetailed | null = null;
		if (postAccountId != null) {
			const stored = (await getAccounts()).find(x => x.host === host && x.id === postAccountId && x.token != null);
			if (!stored?.user) return;
			account = stored.user;
		}
		// タグページから指定されたタグ欄は、書きかけの値で上書きしない。
		Object.assign(formState, initialHashtags == null ? state : { ...state, withHashtags: withHashtags.value, hashtags: hashtags.value });
		postAccount.value = account;
		lastSavedFormState = saved;
	} catch {
		console.warn('投稿フォームの書きかけを復元できませんでした。');
	}
}

watch(formState, () => {
	if (!shouldRestoreFormState || !formStateReady) return;
	formStateChanged = true;
	saveFormState();
}, { deep: true });
watch(draftProcessing, (processing) => { if (!processing) saveFormState(); });

async function openAccountMenu(ev: PointerEvent) {
	if (props.mock) return;

	const items = await getAccountMenu({
		withExtraOperation: false,
		includeCurrentAccount: true,
		active: postAccount.value != null ? postAccount.value.id : $i.id,
		onChoose: (account) => {
			if (account.id === $i.id) {
				postAccount.value = null;
			} else {
				serverDraftId.value = null;
				postAccount.value = account;
			}
		},
	});

	os.popupMenu(items, (ev.currentTarget ?? ev.target ?? undefined) as HTMLElement | undefined);
}

function showPerUploadItemMenu(item: UploaderItem, ev: MouseEvent) {
	const menu = uploader.getMenu(item);
	os.popupMenu(menu, ev.currentTarget ?? ev.target);
}

function showPerUploadItemMenuViaContextmenu(item: UploaderItem, ev: PointerEvent) {
	const menu = uploader.getMenu(item);
	os.contextMenu(menu, ev);
}

async function restoreServerDraft(draft: Misskey.entities.NoteDraft) {
	if (draftProcessing.value) return;
	draftProcessing.value = true;
	try {
		const users = draft.visibleUserIds?.length
			? await os.apiWithDialog('users/show', { userIds: draft.visibleUserIds })
			: [];

		uploader.abortAll();
		for (const item of [...uploader.items.value]) {
			uploader.removeItem(item);
		}

		serverDraftId.value = null;
		text.value = '';
		useCw.value = false;
		cw.value = null;
		visibility.value = prefer.s.defaultNoteVisibility;
		localOnly.value = prefer.s.defaultNoteLocalOnly;
		postingLang.value = null;
		dimension.value = props.initialDimension ?? prefer.s.dimension;
		files.value = [];
		poll.value = null;
		visibleUsers.value = [];
		hashtags.value = '';
		withHashtags.value = false;
		scheduledAt.value = null;
		noExtractMentions.value = false;
		noExtractHashtags.value = false;
		noExtractEmojis.value = false;
		quoteId.value = null;
		renoteTargetNote.value = null;
		replyTargetNote.value = null;
		targetChannel.value = null;
		reactionAcceptance.value = store.s.reactionAcceptance;

		text.value = draft.text ?? '';
		useCw.value = draft.cw != null;
		cw.value = draft.cw ?? null;
		visibility.value = draft.visibility;
		localOnly.value = draft.localOnly ?? false;
		files.value = draft.files ?? [];
		if (draft.hashtag) {
			hashtags.value = draft.hashtag;
			withHashtags.value = true;
		}
		if (draft.poll) {
			await nextTick();
			poll.value = {
				choices: draft.poll.choices,
				multiple: draft.poll.multiple,
				expiresAt: draft.poll.expiredAfter == null && draft.poll.expiresAt ? new Date(draft.poll.expiresAt).getTime() : null,
				expiredAfter: draft.poll.expiredAfter ?? null,
			};
		}
		users.forEach(user => pushVisibleUser(user));
		quoteId.value = draft.renoteId ?? null;
		renoteTargetNote.value = draft.renote;
		replyTargetNote.value = draft.reply;
		reactionAcceptance.value = draft.reactionAcceptance;
		targetChannel.value = (draft.channel as Misskey.entities.Channel | null | undefined) ?? null;
		dimension.value = draft.dimension ?? prefer.s.dimension;
		postingLang.value = draft.lang as PostingLanguage | null;
		scheduledAt.value = draft.scheduledAt != null && draft.scheduledAt >= Date.now() ? draft.scheduledAt : null;
		noExtractMentions.value = draft.noExtractMentions;
		noExtractHashtags.value = draft.noExtractHashtags;
		noExtractEmojis.value = draft.noExtractEmojis;
		serverDraftId.value = draft.id;
	} finally {
		draftProcessing.value = false;
	}
}

function showDraftMenu(ev: MouseEvent) {
	function showDraftsDialog(scheduled: boolean) {
		const { dispose } = os.popup(defineAsyncComponent(() => import('@/components/MkNoteDraftsDialog.vue')), {
			scheduled,
		}, {
			restore: async (draft: Misskey.entities.NoteDraft) => {
				await restoreServerDraft(draft);
			},
			deleted: (draftId: string) => {
				// 削除した下書きを更新しようとして保存できなくなるのを防ぐ
				if (serverDraftId.value === draftId) serverDraftId.value = null;
			},
			cancel: () => {

			},
			closed: () => {
				dispose();
			},
		});
	}

	os.popupMenu([{
		type: 'button',
		text: i18n.ts._drafts.listDrafts,
		icon: 'ti ti-cloud-download',
		action: () => {
			showDraftsDialog(false);
		},
	}, {
		type: 'button',
		text: i18n.ts._drafts.listScheduledNotes,
		icon: 'ti ti-clock-down',
		action: () => {
			showDraftsDialog(true);
		},
	}], (ev.currentTarget ?? ev.target ?? undefined) as HTMLElement | undefined);
}

async function schedule() {
	const { canceled, result } = await os.inputDatetime({
		title: i18n.ts.schedulePost,
	});
	if (canceled) return;
	if (result.getTime() <= Date.now()) return;

	scheduledAt.value = result.getTime();
}

function cancelSchedule() {
	scheduledAt.value = null;
}

function showTour() {
	if (textareaEl.value == null ||
		footerEl.value == null ||
		accountMenuEl.value == null ||
		visibilityButton.value == null ||
		otherSettingsButton.value == null ||
		submitButtonEl.value == null) {
		return;
	}

	startTour([{
		element: textareaEl.value,
		title: i18n.ts._postForm._howToUse.content_title,
		description: i18n.ts._postForm._howToUse.content_description,
	}, {
		element: footerEl.value,
		title: i18n.ts._postForm._howToUse.toolbar_title,
		description: i18n.ts._postForm._howToUse.toolbar_description,
	}, {
		element: accountMenuEl.value,
		title: i18n.ts._postForm._howToUse.account_title,
		description: i18n.ts._postForm._howToUse.account_description,
	}, {
		element: visibilityButton.value,
		title: i18n.ts._postForm._howToUse.visibility_title,
		description: i18n.ts._postForm._howToUse.visibility_description,
	}, {
		element: otherSettingsButton.value,
		title: i18n.ts._postForm._howToUse.menu_title,
		description: i18n.ts._postForm._howToUse.menu_description,
	}, {
		element: submitButtonEl.value,
		title: i18n.ts._postForm._howToUse.submit_title,
		description: i18n.ts._postForm._howToUse.submit_description,
	}]).then(() => {
		closeTip('postForm');
	});
}

// 削除して編集では、元のノートの内容をフォームに引き継ぐ。
if (props.initialNote) {
	const init = props.initialNote;
	text.value = init.text ?? '';
	// eslint-disable-next-line @typescript-eslint/no-unnecessary-condition
	files.value = init.files?.filter(f => f?.id && f.type && f.name) ?? [];
	cw.value = init.cw ?? null;
	useCw.value = init.cw != null;
	visibility.value = init.visibility;
	localOnly.value = init.localOnly ?? false;
	postingLang.value = init.lang ?? null;
	dimension.value = init.dimension ?? dimension.value;
	if (init.poll) {
		poll.value = {
			choices: init.poll.choices.map(x => x.text),
			multiple: init.poll.multiple,
			expiresAt: init.poll.expiresAt ? new Date(init.poll.expiresAt).getTime() : null,
			expiredAfter: null,
		};
	}
	if (init.visibleUserIds?.length) {
		const recipients = misskeyApi('users/show', { userIds: init.visibleUserIds }).then(users => {
			if (initialNoteRecipients.value === recipients) users.forEach(u => pushVisibleUser(u));
		}).catch(err => {
			console.error(err);
		}).finally(() => {
			if (initialNoteRecipients.value === recipients) initialNoteRecipients.value = null;
		});
		initialNoteRecipients.value = recipients;
	}
	quoteId.value = init.renote?.id ?? null;
	reactionAcceptance.value = init.reactionAcceptance;
}

onMounted(() => {
	if (props.autofocus) {
		focus();

		nextTick(() => {
			focus();
		});
	}

	if (textareaEl.value) autocompleteTextareaInput.value = new Autocomplete(textareaEl.value, text);
	if (cwInputEl.value) autocompleteCwInput.value = new Autocomplete(cwInputEl.value, cw);
	if (hashtagsInputEl.value) autocompleteHashtagsInput.value = new Autocomplete(hashtagsInputEl.value, hashtags);

	if (!props.initialNote) {
		nextTick(async () => {
			await restoreFormState();
			await nextTick();
			formStateReady = true;
		});
	}
});

onUnmounted(() => {
	autocompleteTextareaInput.value?.detach();
	autocompleteTextareaInput.value = null;
	autocompleteCwInput.value?.detach();
	autocompleteCwInput.value = null;
	autocompleteHashtagsInput.value?.detach();
	autocompleteHashtagsInput.value = null;
});

let closeRequest: Promise<boolean> | null = null;

function canClose() {
	return closeRequest ??= checkCanClose().finally(() => { closeRequest = null; });
}

async function checkCanClose() {
	if (draftProcessing.value) return false;
	if (props.mock) return true;
	if (!uploader.allItemsUploaded.value) {
		const { canceled } = await os.confirm({
			type: 'question',
			text: i18n.ts._postForm.quitInspiteOfThereAreUnuploadedFilesConfirm,
			okText: i18n.ts.yes,
			cancelText: i18n.ts.no,
		});
		if (canceled) return false;
	}

	if (!props.initialNote) {
		saveFormState();
		return true;
	}

	if (!retainFormState || posted.value) return true;
	if (initialNoteRecipients.value) await initialNoteRecipients.value;
	if (!hasFormStateContent(formState)) return true;
	if (lastServerSavedFormState != null && lastServerSavedFormState === snapshotServerDraftFormState()) return true;

	let hasExistingDraft = false;
	try {
		if (!hasSavedFormState()) {
			miLocalStorage.setItem(formStateKey, JSON.stringify(formState));
			return true;
		}
		hasExistingDraft = true;
	} catch {
		console.warn('投稿フォームの書きかけを保持できませんでした。');
	}

	const { canceled } = await os.confirm({
		type: 'warning',
		text: hasExistingDraft ? i18n.ts._postForm.discardDeleteAndEditWithExistingDraftConfirm : i18n.ts.discardChangesConfirm,
		okText: i18n.ts.yes,
		cancelText: i18n.ts.no,
	});
	return !canceled;
}

defineExpose({
	clear,
	abortUploader: () => uploader.abortAll(),
	canClose,
});
</script>

<style lang="scss" module>
.root {
	position: relative;
	container-type: inline-size;
}

//#region header
.header {
	z-index: 1000;
	min-height: 50px;
	display: flex;
	flex-wrap: nowrap;
	gap: 4px;
}

.headerLeft {
	display: flex;
	flex: 1;
	flex-wrap: nowrap;
	align-items: center;
	gap: 6px;
	padding-left: 12px;
}

.cancel {
	padding: 8px;
}

.avatar {
	display: block;
	width: 28px;
	height: 28px;
	margin: auto;
	object-fit: cover;
}

.headerRight {
	display: flex;
	min-height: 48px;
	font-size: 0.9em;
	flex-wrap: nowrap;
	align-items: center;
	margin-left: auto;
	gap: 4px;
	overflow: clip;
	padding-left: 4px;
}

.submit {
	margin: 12px 12px 12px 6px;
	vertical-align: bottom;

	&:focus-visible {
		outline: none;

		> .submitInner {
			outline: 2px solid var(--MI_THEME-fgOnAccent);
			outline-offset: -4px;
		}
	}

	&:disabled {
		opacity: 0.7;
	}

	&.posting {
		cursor: wait;
	}

	&:not(:disabled):hover {
		> .submitInner {
			background: linear-gradient(90deg, hsl(from var(--MI_THEME-accent) h s calc(l + 5)), hsl(from var(--MI_THEME-accent) h s calc(l + 5)));
		}
	}

	&:not(:disabled):active {
		> .submitInner {
			background: linear-gradient(90deg, hsl(from var(--MI_THEME-accent) h s calc(l + 5)), hsl(from var(--MI_THEME-accent) h s calc(l + 5)));
		}
	}
}

.colorBar {
	position: absolute;
	top: 0px;
	left: 12px;
	width: 5px;
	height: 100% ;
	border-radius: 999px;
	pointer-events: none;
}

.submitInner {
	padding: 0 12px;
	line-height: 34px;
	font-weight: bold;
	border-radius: 6px;
	min-width: 90px;
	box-sizing: border-box;
	color: var(--MI_THEME-fgOnAccent);
	background: linear-gradient(90deg, var(--MI_THEME-buttonGradateA), var(--MI_THEME-buttonGradateB));
	display: flex;
	gap: 6px;
	align-items: center;
	justify-content: center;
}

.submitButtonIcon {
	margin-left: 6px;
}

.headerRightItem {
	margin: 0;
	padding: 8px;
	border-radius: 6px;

	&:hover {
		background: light-dark(rgba(0, 0, 0, 0.05), rgba(255, 255, 255, 0.05));
	}

	&:disabled {
		background: none;
	}

	&.danger {
		color: #ff2a2a;
	}
}

.headerRightButtonText {
	padding-left: 6px;
}

.visibility {
	overflow: clip;
	text-overflow: ellipsis;
	white-space: nowrap;
	max-width: 210px;

	&:enabled {
		> .headerRightButtonText {
			opacity: 0.8;
		}
	}
}
//#endregion

.preview {
	padding: 16px 20px 0 20px;
	min-height: 75px;
	max-height: 150px;
	overflow: auto;
	background-size: auto auto;
}

html[data-color-scheme=dark] .preview {
	background-image: repeating-linear-gradient(135deg, transparent, transparent 5px, #0004 5px, #0004 10px);
}

html[data-color-scheme=light] .preview {
	background-image: repeating-linear-gradient(135deg, transparent, transparent 5px, #00000005 5px, #00000005 10px);
}

.targetNote {
	padding: 0 20px 16px 20px;
}

.withQuote {
	margin: 0 0 8px 0;
	color: var(--MI_THEME-accent);
}

.toSpecified {
	padding: 6px 24px;
	margin-bottom: 8px;
	overflow: auto;
	white-space: nowrap;
}

.visibleUsers {
	display: inline;
	top: -1px;
	font-size: 14px;
}

.visibleUser {
	margin-right: 14px;
	padding: 8px 0 8px 8px;
	border-radius: 8px;
	background: light-dark(rgba(0, 0, 0, 0.1), rgba(255, 255, 255, 0.1));
}

.hasNotSpecifiedMentions {
	margin: 0 20px 16px 20px;
}

.scheduledAt {
	margin: 0 20px 16px 20px;
}

.editingServerDraft {
	margin: 0 20px 16px 20px;
}

.showHowToUse {
	margin: 0 20px 16px 20px;
}

.cw,
.hashtags,
.text {
	display: block;
	box-sizing: border-box;
	padding: 0 24px;
	margin: 0;
	width: 100%;
	font-size: 110%;
	border: none;
	border-radius: 0;
	background: transparent;
	color: var(--MI_THEME-fg);
	font-family: inherit;

	&:focus {
		outline: none;
	}

	&:disabled {
		opacity: 0.5;
	}
}

.cwOuter {
	width: 100%;
	position: relative;
}

.cw {
	z-index: 1;
	padding-bottom: 8px;
	border-bottom: solid 0.5px var(--MI_THEME-divider);
}

.cwTextCount {
	position: absolute;
	top: 0;
	right: 2px;
	padding: 2px 6px;
	font-size: .9em;
	color: var(--MI_THEME-warn);
	border-radius: 6px;
	max-width: 100%;
	min-width: 1.6em;
	text-align: center;

	&.cwTextOver {
		color: #ff2a2a;
	}
}

.hashtags {
	z-index: 1;
	padding-top: 8px;
	padding-bottom: 8px;
	border-top: solid 0.5px var(--MI_THEME-divider);
}

.textOuter {
	width: 100%;
	position: relative;

	&.withCw {
		padding-top: 8px;
	}
}

.text {
	max-width: 100%;
	min-width: 100%;
	width: 100%;
	min-height: 90px;
	max-height: 500px;
	field-sizing: content;
}

.textCount {
	position: absolute;
	top: 0;
	right: 2px;
	padding: 4px 6px;
	font-size: .9em;
	color: var(--MI_THEME-warn);
	border-radius: 6px;
	min-width: 1.6em;
	text-align: center;

	&.textOver {
		color: #ff2a2a;
	}
}

.footer {
	display: flex;
	padding: 0 16px 16px 16px;
	font-size: 1em;
}

.footerLeft {
	flex: 1;
	display: grid;
	grid-auto-flow: row;
	grid-template-columns: repeat(auto-fill, minmax(42px, 1fr));
	grid-auto-rows: 40px;
}

.footerRight {
	flex: 0;
	margin-left: auto;
	display: grid;
	grid-auto-flow: row;
	grid-template-columns: repeat(auto-fill, minmax(42px, 1fr));
	grid-auto-rows: 40px;
	direction: rtl;
}

.footerButton {
	display: inline-block;
	padding: 0;
	margin: 0;
	font-size: 1em;
	width: auto;
	height: 100%;
	border-radius: 6px;

	&:hover {
		background: light-dark(rgba(0, 0, 0, 0.05), rgba(255, 255, 255, 0.05));
	}

	&.footerButtonActive {
		color: var(--MI_THEME-accent);
	}
}

.previewButtonActive {
	color: var(--MI_THEME-accent);
}

@container (max-width: 500px) {
	.headerRight {
		font-size: .9em;
	}

	.headerRightButtonText {
		display: none;
	}

	.visibility {
		overflow: initial;
	}

	.submit {
		margin: 8px 8px 8px 4px;
	}

	.toSpecified {
		padding: 6px 16px;
	}

	.preview {
		padding: 16px 14px 0 14px;
	}
	.cw,
	.hashtags,
	.text {
		padding: 0 16px;
	}

	.text {
		min-height: 80px;
	}

	.footer {
		padding: 0 8px 8px 8px;
	}
}

@container (max-width: 375px) {
	.submitInner {
		min-width: 34px;
		height: 34px;
		padding: 0;
	}

	.submitButtonText {
		display: none;
	}

	.submitButtonIcon {
		margin-left: 0;
	}
}

@container (max-width: 350px) {
	.footer {
		font-size: 0.9em;
	}

	.footerLeft {
		grid-template-columns: repeat(auto-fill, minmax(38px, 1fr));
	}

	.footerRight {
		grid-template-columns: repeat(auto-fill, minmax(38px, 1fr));
	}

	.headerRight {
		gap: 0;
	}
}
</style>
