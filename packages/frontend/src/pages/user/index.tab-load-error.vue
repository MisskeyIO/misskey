<!--
SPDX-FileCopyrightText: syuilo and misskey-project
SPDX-License-Identifier: AGPL-3.0-only
-->

<template>
<MkResult type="error" :text="i18n.ts.pageLoadError">
	<MkButton style="margin: 0 auto;" rounded @click="reload">{{ i18n.ts.reload }}</MkButton>
</MkResult>
</template>

<script lang="ts" setup>
import MkButton from '@/components/MkButton.vue';
import { i18n } from '@/i18n.js';

defineOptions({ inheritAttrs: false });

function reload() {
	window.location.reload();
}
</script>
