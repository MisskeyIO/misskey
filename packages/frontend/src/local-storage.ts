/*
 * SPDX-FileCopyrightText: syuilo and misskey-project
 * SPDX-License-Identifier: AGPL-3.0-only
 */

export type Keys = (
	'id' |
	'v' |
	'lastVersion' |
	'instance' |
	'instanceCachedAt' |
	'account' |
	'latestDonationInfoShownAt' |
	'neverShowDonationInfo' |
	'neverShowLocalOnlyInfo' |
	'modifiedVersionMustProminentlyOfferInAgplV3Section13Read' |
	'lastUsed' |
	'lang' |
	'drafts' |
	`postFormState:${string}` |
	'hashtags' |
	'colorScheme' |
	'useSystemFont' |
	'fontSize' |
	'ui' |
	'ui_temp' |
	'bootloaderLocales' |
	'theme' |
	'themeId' |
	'themeCachedVersion' |
	'customCss' |
	'chatMessageDrafts' |
	'scratchpad' |
	'debug' |
	'preferences' |
	'latestPreferencesUpdate' |
	'hidePreferencesRestoreSuggestion' |
	'isSafeMode' |
	`miux:${string}` |
	`ui:folder:${string}` |
	`themes:${string}` | // DEPRECATED
	`aiscript:${string}` |
	'lastEmojisFetchedAt' | // DEPRECATED, stored in indexeddb (13.9.0~)
	'emojis' | // DEPRECATED, stored in indexeddb (13.9.0~);
	`channelLastReadedAt:${string}` |
	`idbfallback::${string}` |
	'kawaii' |
	'gaConsent' |
	'gtagConsent' |
	'sensitiveContentConsent' |
	'postingLangAutoDetected' |
	'postingLangAutoDetectBase'
);

// セッション毎に廃棄されるLocalStorage代替（セーフモードなどで使用できそう）
//const safeSessionStorage = new Map<Keys, string>();

const gtagConsentListeners = new Set<(value: string | null) => void>();

function notifyGtagConsentChange(value: string | null): void {
	for (const listener of gtagConsentListeners) listener(value);
}

export function onGtagConsentChange(listener: (value: string | null) => void): void {
	if (gtagConsentListeners.size === 0) {
		window.addEventListener('storage', event => {
			if (event.key !== 'gtagConsent' && event.key !== null) return;
			if (event.storageArea !== window.localStorage) return;

			// 再許可がすでに保存されていても、通知された撤回を反映する。
			notifyGtagConsentChange(event.newValue);
		});
	}
	gtagConsentListeners.add(listener);
}

export const miLocalStorage = {
	getItem: (key: Keys): string | null => {
		return window.localStorage.getItem(key);
	},
	setItem: (key: Keys, value: string): void => {
		window.localStorage.setItem(key, value);
		if (key === 'gtagConsent') notifyGtagConsentChange(value);
	},
	removeItem: (key: Keys): void => {
		window.localStorage.removeItem(key);
		if (key === 'gtagConsent') notifyGtagConsentChange(null);
	},
	getItemAsJson: (key: Keys): any | undefined => {
		const item = miLocalStorage.getItem(key);
		if (item === null) {
			return undefined;
		}
		return JSON.parse(item);
	},
	setItemAsJson: (key: Keys, value: any): void => {
		miLocalStorage.setItem(key, JSON.stringify(value));
	},
};
