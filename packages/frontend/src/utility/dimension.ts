import * as os from '@/os.js';
import { i18n } from '@/i18n.js';
import { fetchInstance, instance } from '@/instance.js';
import { prefer } from '@/preferences.js';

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
