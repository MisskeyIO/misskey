/*
 * SPDX-FileCopyrightText: syuilo and misskey-project
 * SPDX-License-Identifier: AGPL-3.0-only
 */

import { Module } from '@nestjs/common';
import { envOption } from '@/env.js';
import { GlobalModule } from '@/GlobalModule.js';
import { QueueLoggerService } from './QueueLoggerService.js';
import { IMPORT_ANTENNAS_PROCESSOR, parseWorkerAllowlist, QueueProcessorService } from './QueueProcessorService.js';
import { DeliverProcessorService } from './processors/DeliverProcessorService.js';
import { EndedPollNotificationProcessorService } from './processors/EndedPollNotificationProcessorService.js';
import { PostScheduledNoteProcessorService } from './processors/PostScheduledNoteProcessorService.js';
import { InboxProcessorService } from './processors/InboxProcessorService.js';
import { UserWebhookDeliverProcessorService } from './processors/UserWebhookDeliverProcessorService.js';
import { SystemWebhookDeliverProcessorService } from './processors/SystemWebhookDeliverProcessorService.js';
import { CheckExpiredMutingsProcessorService } from './processors/CheckExpiredMutingsProcessorService.js';
import { CheckMissingScheduledNoteProcessorService } from './processors/CheckMissingScheduledNoteProcessorService.js';
import { BakeBufferedReactionsProcessorService } from './processors/BakeBufferedReactionsProcessorService.js';
import { CleanChartsProcessorService } from './processors/CleanChartsProcessorService.js';
import { CleanProcessorService } from './processors/CleanProcessorService.js';
import { CheckModeratorsActivityProcessorService } from './processors/CheckModeratorsActivityProcessorService.js';
import { CleanRemoteNotesProcessorService } from './processors/CleanRemoteNotesProcessorService.js';
import { CleanRemoteFilesProcessorService } from './processors/CleanRemoteFilesProcessorService.js';
import { UserSuspendProcessorService } from './processors/UserSuspendProcessorService.js';
import { DeleteAccountProcessorService } from './processors/DeleteAccountProcessorService.js';
import { DeleteDriveFilesProcessorService } from './processors/DeleteDriveFilesProcessorService.js';
import { DeleteFileProcessorService } from './processors/DeleteFileProcessorService.js';
import { ExportBlockingProcessorService } from './processors/ExportBlockingProcessorService.js';
import { ExportCustomEmojisProcessorService } from './processors/ExportCustomEmojisProcessorService.js';
import { ExportFollowingProcessorService } from './processors/ExportFollowingProcessorService.js';
import { ExportMutingProcessorService } from './processors/ExportMutingProcessorService.js';
import { ExportNotesProcessorService } from './processors/ExportNotesProcessorService.js';
import { ExportClipsProcessorService } from './processors/ExportClipsProcessorService.js';
import { ExportUserListsProcessorService } from './processors/ExportUserListsProcessorService.js';
import { ExportAntennasProcessorService } from './processors/ExportAntennasProcessorService.js';
import { ImportBlockingProcessorService } from './processors/ImportBlockingProcessorService.js';
import { ImportCustomEmojisProcessorService } from './processors/ImportCustomEmojisProcessorService.js';
import { ImportFollowingProcessorService } from './processors/ImportFollowingProcessorService.js';
import { ImportMutingProcessorService } from './processors/ImportMutingProcessorService.js';
import { ImportUserListsProcessorService } from './processors/ImportUserListsProcessorService.js';
import { ResyncChartsProcessorService } from './processors/ResyncChartsProcessorService.js';
import { ReportAbuseProcessorService } from './processors/ReportAbuseProcessorService.js';
import { ScheduledNoteProcessorService } from './processors/ScheduledNoteProcessorService.js';
import { TickChartsProcessorService } from './processors/TickChartsProcessorService.js';
import { AggregateRetentionProcessorService } from './processors/AggregateRetentionProcessorService.js';
import { ExportFavoritesProcessorService } from './processors/ExportFavoritesProcessorService.js';
import { RelationshipProcessorService } from './processors/RelationshipProcessorService.js';
import { SendEmailProcessorService } from './processors/SendEmailProcessor.js';
import { CleanBlockedRemoteCustomEmojisProcessorService } from './processors/CleanBlockedRemoteCustomEmojisProcessorService.js';

import type { Provider } from '@nestjs/common';
import type { WorkerFamily } from './QueueProcessorService.js';

const allowlist = parseWorkerAllowlist(process.env.MK_QUEUE_WORKERS);
const coreModule = envOption.onlyQueue && allowlist?.size === 1 && allowlist.has('deliver')
	? (await import('./DeliverOnlyCoreModule.js')).DeliverOnlyCoreModule
	: (await import('@/core/CoreModule.js')).CoreModule;
const processorsByFamily: Record<WorkerFamily, Provider[]> = {
	system: [
		ScheduledNoteProcessorService,
		TickChartsProcessorService,
		ResyncChartsProcessorService,
		CleanChartsProcessorService,
		AggregateRetentionProcessorService,
		CheckExpiredMutingsProcessorService,
		CheckMissingScheduledNoteProcessorService,
		BakeBufferedReactionsProcessorService,
		CheckModeratorsActivityProcessorService,
		CleanProcessorService,
		SendEmailProcessorService,
		CleanRemoteNotesProcessorService,
		PostScheduledNoteProcessorService,
	],
	endedpollnotification: [EndedPollNotificationProcessorService],
	deliver: [DeliverProcessorService],
	inbox: [InboxProcessorService],
	relationship: [RelationshipProcessorService],
	objectstorage: [
		DeleteFileProcessorService,
		CleanRemoteFilesProcessorService,
	],
	userwebhook: [UserWebhookDeliverProcessorService],
	systemwebhook: [SystemWebhookDeliverProcessorService],
	db: [
		DeleteDriveFilesProcessorService,
		ExportCustomEmojisProcessorService,
		ExportNotesProcessorService,
		ExportClipsProcessorService,
		ExportFavoritesProcessorService,
		ExportFollowingProcessorService,
		ExportMutingProcessorService,
		ExportBlockingProcessorService,
		ExportUserListsProcessorService,
		ExportAntennasProcessorService,
		ImportFollowingProcessorService,
		ImportMutingProcessorService,
		ImportBlockingProcessorService,
		ImportUserListsProcessorService,
		ImportCustomEmojisProcessorService,
		DeleteAccountProcessorService,
		UserSuspendProcessorService,
		ReportAbuseProcessorService,
		CleanBlockedRemoteCustomEmojisProcessorService,
	],
};

// The antenna import processor compiles its schema when loaded.
if (allowlist?.has('db') ?? true) {
	const { ImportAntennasProcessorService } = await import('./processors/ImportAntennasProcessorService.js');
	processorsByFamily.db.push({ provide: IMPORT_ANTENNAS_PROCESSOR, useClass: ImportAntennasProcessorService });
}

@Module({
	imports: [
		GlobalModule,
		coreModule,
	],
	providers: [
		QueueLoggerService,
		QueueProcessorService,
		...Object.entries(processorsByFamily).flatMap(([family, processors]) =>
			allowlist && !allowlist.has(family as WorkerFamily) ? [] : processors),
	],
	exports: [
		QueueProcessorService,
	],
})
export class QueueProcessorModule {}
