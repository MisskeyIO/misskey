/*
 * SPDX-FileCopyrightText: syuilo and misskey-project
 * SPDX-License-Identifier: AGPL-3.0-only
 */

import { Inject, Injectable, Optional } from '@nestjs/common';

import { bindThis } from '@/decorators.js';
import { ChartLoggerService } from './ChartLoggerService.js';
import FederationChart from './charts/federation.js';
import NotesChart from './charts/notes.js';
import UsersChart from './charts/users.js';
import ActiveUsersChart from './charts/active-users.js';
import InstanceChart from './charts/instance.js';
import PerUserNotesChart from './charts/per-user-notes.js';
import PerUserPvChart from './charts/per-user-pv.js';
import DriveChart from './charts/drive.js';
import PerUserReactionsChart from './charts/per-user-reactions.js';
import PerUserFollowingChart from './charts/per-user-following.js';
import PerUserDriveChart from './charts/per-user-drive.js';
import ApRequestChart from './charts/ap-request.js';
import type { OnApplicationShutdown } from '@nestjs/common';

@Injectable()
export class ChartManagementService implements OnApplicationShutdown {
	private charts;
	private saveIntervalId: NodeJS.Timeout;

	// The dedicated deliver module provides only the charts it writes.
	constructor(
		federationChart: FederationChart,
		@Optional() @Inject(NotesChart) notesChart: NotesChart | undefined,
		@Optional() @Inject(UsersChart) usersChart: UsersChart | undefined,
		@Optional() @Inject(ActiveUsersChart) activeUsersChart: ActiveUsersChart | undefined,
		instanceChart: InstanceChart,
		@Optional() @Inject(PerUserNotesChart) perUserNotesChart: PerUserNotesChart | undefined,
		@Optional() @Inject(PerUserPvChart) perUserPvChart: PerUserPvChart | undefined,
		@Optional() @Inject(DriveChart) driveChart: DriveChart | undefined,
		@Optional() @Inject(PerUserReactionsChart) perUserReactionsChart: PerUserReactionsChart | undefined,
		@Optional() @Inject(PerUserFollowingChart) perUserFollowingChart: PerUserFollowingChart | undefined,
		@Optional() @Inject(PerUserDriveChart) perUserDriveChart: PerUserDriveChart | undefined,
		apRequestChart: ApRequestChart,
		private chartLoggerService: ChartLoggerService,
	) {
		this.charts = [
			federationChart,
			notesChart,
			usersChart,
			activeUsersChart,
			instanceChart,
			perUserNotesChart,
			perUserPvChart,
			driveChart,
			perUserReactionsChart,
			perUserFollowingChart,
			perUserDriveChart,
			apRequestChart,
		].filter(chart => chart !== undefined);
	}

	@bindThis
	private async saveCharts(): Promise<void> {
		for (const chart of this.charts) {
			try {
				await chart.save();
			} catch (error) {
				this.chartLoggerService.logger.error(error instanceof Error ? error : String(error));
			}
		}
	}

	@bindThis
	public async start() {
		// 20分おきにメモリ情報をDBに書き込み
		this.saveIntervalId = setInterval(this.saveCharts, 1000 * 60 * 20);
	}

	@bindThis
	public async dispose(): Promise<void> {
		clearInterval(this.saveIntervalId);
		if (process.env.NODE_ENV !== 'test') {
			await this.saveCharts();
		}
	}

	@bindThis
	async onApplicationShutdown(_signal: string): Promise<void> {
		await this.dispose();
	}
}
