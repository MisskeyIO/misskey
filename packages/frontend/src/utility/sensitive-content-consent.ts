import { defineAsyncComponent, ref } from 'vue';
import { miLocalStorage } from '@/local-storage.js';
import * as os from '@/os.js';

const SENSITIVE_CONTENT_CONSENT_KEY = 'sensitiveContentConsent';

function readSensitiveContentConsent(): boolean | null {
	const v = miLocalStorage.getItem(SENSITIVE_CONTENT_CONSENT_KEY);
	if (v === 'true') return true;
	if (v === 'false') return false;
	return null;
}

export const sensitiveContentConsent = ref<boolean | null>(readSensitiveContentConsent());

export function setSensitiveContentConsent(value: boolean): void {
	const v = value ? 'true' : 'false';
	miLocalStorage.setItem(SENSITIVE_CONTENT_CONSENT_KEY, v);
	sensitiveContentConsent.value = value;
}

function openSensitiveContentConsent(onDecided?: () => void): Promise<boolean> {
	return new Promise<boolean>((resolve) => {
		os.popup(defineAsyncComponent(() => import('@/components/MkSensitiveContentConsent.vue')), {}, {
			decided: (allowed: boolean) => {
				resolve(allowed);
				// The dialog has committed the preferences, but Vue has not replaced the opener yet.
				onDecided?.();
			},
		}, 'closed');
	});
}

export function requestSensitiveContentConsent(onDecided?: () => void): Promise<boolean> {
	if (sensitiveContentConsent.value !== null) return Promise.resolve(sensitiveContentConsent.value);

	return openSensitiveContentConsent(onDecided);
}

export function configureSensitiveContentConsent(): Promise<boolean> {
	return openSensitiveContentConsent();
}
