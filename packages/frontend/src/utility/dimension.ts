import { computed } from 'vue';
import * as os from '@/os.js';
import { i18n } from '@/i18n.js';
import { fetchInstance, instance } from '@/instance.js';
import { prefer } from '@/preferences.js';

// 次元数が未取得の間は表示しておき、selectDimension() 側でサーバー情報を取り直す
export const isDimensionEnabled = computed(() => instance.dimensions == null || instance.dimensions > 1);

// 有効な次元は 0 以上 dimensions - 1 以下
export const maxDimension = computed(() => instance.dimensions == null ? undefined : Math.max(instance.dimensions - 1, 0));

export async function selectDimension(current?: number | null): Promise<number | undefined> {
	const dimensions = instance.dimensions ?? (await fetchInstance(true).catch(() => undefined))?.dimensions;
	if (dimensions == null) {
		await os.alert({ type: 'error', title: i18n.ts.somethingHappened, text: i18n.ts.tryAgain });
		return undefined;
	}
	const max = Math.max(dimensions, 1) - 1;
	const { canceled, result } = await os.inputNumber({
		title: i18n.ts.dimension,
		default: current ?? prefer.r.dimension.value,
		min: 0,
		max,
		step: 1,
	});
	if (canceled || result == null) return undefined;
	return result;
}
