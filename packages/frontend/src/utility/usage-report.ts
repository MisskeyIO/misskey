/* eslint-disable id-denylist */
// send usage report data to the server
// POST /api/usage [ { t: number, e: string, i: string, a: string } ]
// t: timestamp
// e: event type
// i: event initiator
// a: action

import type { GtagConsentParams } from '@/types/gtag.js';
import { generateClientTransactionId } from '@/utility/misskey-api.js';
import { miLocalStorage, onGtagConsentChange } from '@/local-storage.js';
import { instance } from '@/instance.js';

export interface UsageReport {
	t: number;
	e: string;
	i: string;
	a: string;
}

const analyticsEnabled = !!instance.googleAnalyticsId;

const USAGE_REPORT_BUFFER_MS = 1000;
const usageReportBuffer: UsageReport[] = [];
let pendingUsageReport: UsageReport[] | null = null;
let usageReportBufferTimer: number | null = null;

function hasAdUserDataConsent(readConsent: () => GtagConsentParams | undefined): boolean {
	try {
		return readConsent()?.ad_user_data === 'granted';
	} catch (error) {
		// Invalid or inaccessible consent must not interrupt ad display or navigation.
		if (error instanceof SyntaxError || (error instanceof DOMException && error.name === 'SecurityError')) return false;
		throw error;
	}
}

function isUsageReportAllowed(): boolean {
	return analyticsEnabled && hasAdUserDataConsent(() => miLocalStorage.getItemAsJson('gtagConsent') as GtagConsentParams | undefined);
}

function clearUsageReportTimer(): void {
	if (usageReportBufferTimer !== null) window.clearTimeout(usageReportBufferTimer);
	usageReportBufferTimer = null;
}

if (analyticsEnabled) {
	onGtagConsentChange(value => {
		if (value !== null && hasAdUserDataConsent(() => JSON.parse(value) as GtagConsentParams)) return;

		clearUsageReportTimer();
		usageReportBuffer.length = 0;
		if (pendingUsageReport) pendingUsageReport.length = 0;
		pendingUsageReport = null;
	});
}

export function usageReport(data: UsageReport) {
	if (!isUsageReportAllowed()) return;

	usageReportBuffer.push(data);
	// 通常のリンク遷移でページが閉じる前に、広告クリックを送信経路へ渡す。
	if (data.e === 'a' && data.a === 'c') {
		sendUsageReport(true);
		return;
	}
	usageReportBufferTimer ??= window.setTimeout(() => sendUsageReport(), USAGE_REPORT_BUFFER_MS);
}

export function sendUsageReport(beforeNavigation = false) {
	if (usageReportBuffer.length === 0) return;
	const payload = usageReportBuffer.splice(0, usageReportBuffer.length);
	clearUsageReportTimer();

	if (!isUsageReportAllowed()) return;

	const fallback = () => {
		window.fetch('/api/usage', {
			method: 'POST',
			body: JSON.stringify(payload),
			cache: 'no-cache',
			credentials: 'include',
			keepalive: true,
			headers: {
				'Content-Type': 'application/json',
				'X-Client-Transaction-Id': generateClientTransactionId('misskey'),
			},
		});
	};

	if ('serviceWorker' in navigator) {
		if (navigator.serviceWorker.controller) {
			navigator.serviceWorker.controller.postMessage({
				type: 'usage-report',
				payload,
			});
			return;
		}

		// ready may never resolve. Avoid queuing another batch behind it.
		if (beforeNavigation || pendingUsageReport != null) {
			fallback();
			return;
		}

		pendingUsageReport = payload;
		const canSend = () => payload.length > 0 && isUsageReportAllowed();
		navigator.serviceWorker.ready
			.then(registration => {
				if (!canSend()) return;

				if (!registration.active) {
					fallback();
					return;
				}

				registration.active.postMessage({
					type: 'usage-report',
					payload,
				});
			})
			.catch(() => {
				if (canSend()) fallback();
			})
			.finally(() => {
				if (pendingUsageReport === payload) pendingUsageReport = null;
			});
		return;
	}

	fallback();
}
