/*
 * SPDX-FileCopyrightText: syuilo and misskey-project
 * SPDX-License-Identifier: AGPL-3.0-only
 */

import { Inject, Injectable, OnApplicationShutdown, OnModuleInit } from '@nestjs/common';
import { ModuleRef } from '@nestjs/core';
import * as Bull from 'bullmq';
import type { Config } from '@/config.js';
import { DI } from '@/di-symbols.js';
import type Logger from '@/logger.js';
import { bindThis } from '@/decorators.js';
import { TelemetryService } from '@/core/telemetry/TelemetryService.js';
import { CheckModeratorsActivityProcessorService } from '@/queue/processors/CheckModeratorsActivityProcessorService.js';
import { SendEmailProcessorService } from '@/queue/processors/SendEmailProcessor.js';
import { runQueueJob } from './queue-job-runner.js';
import { UserWebhookDeliverProcessorService } from './processors/UserWebhookDeliverProcessorService.js';
import { SystemWebhookDeliverProcessorService } from './processors/SystemWebhookDeliverProcessorService.js';
import { EndedPollNotificationProcessorService } from './processors/EndedPollNotificationProcessorService.js';
import { PostScheduledNoteProcessorService } from './processors/PostScheduledNoteProcessorService.js';
import { DeliverProcessorService } from './processors/DeliverProcessorService.js';
import { InboxProcessorService } from './processors/InboxProcessorService.js';
import { DeleteDriveFilesProcessorService } from './processors/DeleteDriveFilesProcessorService.js';
import { ExportCustomEmojisProcessorService } from './processors/ExportCustomEmojisProcessorService.js';
import { ExportNotesProcessorService } from './processors/ExportNotesProcessorService.js';
import { ExportClipsProcessorService } from './processors/ExportClipsProcessorService.js';
import { ExportFollowingProcessorService } from './processors/ExportFollowingProcessorService.js';
import { ExportMutingProcessorService } from './processors/ExportMutingProcessorService.js';
import { ExportBlockingProcessorService } from './processors/ExportBlockingProcessorService.js';
import { ExportUserListsProcessorService } from './processors/ExportUserListsProcessorService.js';
import { ExportAntennasProcessorService } from './processors/ExportAntennasProcessorService.js';
import { ImportFollowingProcessorService } from './processors/ImportFollowingProcessorService.js';
import { ImportMutingProcessorService } from './processors/ImportMutingProcessorService.js';
import { ImportBlockingProcessorService } from './processors/ImportBlockingProcessorService.js';
import { ImportUserListsProcessorService } from './processors/ImportUserListsProcessorService.js';
import { ImportCustomEmojisProcessorService } from './processors/ImportCustomEmojisProcessorService.js';
import { UserSuspendProcessorService } from './processors/UserSuspendProcessorService.js';
import { DeleteAccountProcessorService } from './processors/DeleteAccountProcessorService.js';
import { ExportFavoritesProcessorService } from './processors/ExportFavoritesProcessorService.js';
import { CleanRemoteFilesProcessorService } from './processors/CleanRemoteFilesProcessorService.js';
import { DeleteFileProcessorService } from './processors/DeleteFileProcessorService.js';
import { RelationshipProcessorService } from './processors/RelationshipProcessorService.js';
import { ReportAbuseProcessorService } from './processors/ReportAbuseProcessorService.js';
import { ResyncChartsProcessorService } from './processors/ResyncChartsProcessorService.js';
import { ScheduledNoteProcessorService } from './processors/ScheduledNoteProcessorService.js';
import { TickChartsProcessorService } from './processors/TickChartsProcessorService.js';
import { CleanChartsProcessorService } from './processors/CleanChartsProcessorService.js';
import { CheckExpiredMutingsProcessorService } from './processors/CheckExpiredMutingsProcessorService.js';
import { BakeBufferedReactionsProcessorService } from './processors/BakeBufferedReactionsProcessorService.js';
import { CheckMissingScheduledNoteProcessorService } from './processors/CheckMissingScheduledNoteProcessorService.js';
import { CleanProcessorService } from './processors/CleanProcessorService.js';
import { AggregateRetentionProcessorService } from './processors/AggregateRetentionProcessorService.js';
import { CleanRemoteNotesProcessorService } from './processors/CleanRemoteNotesProcessorService.js';
import { QueueLoggerService } from './QueueLoggerService.js';
import { QUEUE, baseWorkerOptions, formatQueueName } from './const.js';
import { CleanBlockedRemoteCustomEmojisProcessorService } from './processors/CleanBlockedRemoteCustomEmojisProcessorService.js';
import type { ImportAntennasProcessorService } from './processors/ImportAntennasProcessorService.js';

// ref. https://github.com/misskey-dev/misskey/pull/7635#issue-971097019
function httpRelatedBackoff(attemptsMade: number) {
	const baseDelay = 60 * 1000;	// 1min
	const maxBackoff = 8 * 60 * 60 * 1000;	// 8hours
	let backoff = (Math.pow(2, attemptsMade) - 1) * baseDelay;
	backoff = Math.min(backoff, maxBackoff);
	backoff += Math.round(backoff * Math.random() * 0.2);
	return backoff;
}

function getJobInfo(job: Bull.Job | undefined, increment = false): string {
	if (job == null) return '-';

	const age = Date.now() - job.timestamp;

	const formated = age > 60000 ? `${Math.floor(age / 1000 / 60)}m`
		: age > 10000 ? `${Math.floor(age / 1000)}s`
		: `${age}ms`;

	// onActiveとかonCompletedのattemptsMadeがなぜか0始まりなのでインクリメントする
	const currentAttempts = job.attemptsMade + (increment ? 1 : 0);
	const maxAttempts = job.opts.attempts ?? 0;

	return `id=${job.id} attempts=${currentAttempts}/${maxAttempts} age=${formated}`;
}

const workerFamilies = [
	'system',
	'endedpollnotification',
	'deliver',
	'inbox',
	'relationship',
	'objectstorage',
	'userwebhook',
	'systemwebhook',
	'db',
] as const;

export type WorkerFamily = typeof workerFamilies[number];

export function parseWorkerAllowlist(value: string | undefined): ReadonlySet<WorkerFamily> | undefined {
	if (!value?.trim()) return undefined;

	const names = new Set(value.split(',').map(name => name.trim().toLowerCase()).filter(Boolean));
	const families = new Set<WorkerFamily>();
	for (const name of names) {
		const family = workerFamilies.find(family => family === name);
		if (!family) {
			throw new Error(`Unknown worker family "${name}" in MK_QUEUE_WORKERS. Supported families: ${workerFamilies.join(', ')}`);
		}
		families.add(family);
	}
	return families;
}

export const IMPORT_ANTENNAS_PROCESSOR = Symbol('IMPORT_ANTENNAS_PROCESSOR');

@Injectable()
export class QueueProcessorService implements OnModuleInit, OnApplicationShutdown {
	private logger: Logger;
	private readonly workers: Bull.Worker[] = [];
	private readonly runsSystemWorkers: boolean;
	private checkMissingScheduledNoteProcessorService: CheckMissingScheduledNoteProcessorService;
	private readonly allowlist = parseWorkerAllowlist(process.env.MK_QUEUE_WORKERS);

	constructor(
		@Inject(DI.config)
		private config: Config,
		private queueLoggerService: QueueLoggerService,
		private telemetryService: TelemetryService,
		private moduleRef: ModuleRef,
	) {
		this.logger = this.queueLoggerService.logger;
		this.runsSystemWorkers = this.allowlist?.has('system') ?? true;
	}

	public onModuleInit(): void {
		const { allowlist, moduleRef } = this;
		const enabled = (family: WorkerFamily) => allowlist?.has(family) ?? true;

		function renderError(e?: Error) {
			// 何故かeがundefinedで来ることがある
			if (!e) return '?';

			if (e instanceof Bull.UnrecoverableError || e.name === 'AbortError') {
				return `${e.name}: ${e.message}`;
			}

			return {
				stack: e.stack,
				message: e.message,
				name: e.name,
			};
		}

		function renderJob(job?: Bull.Job) {
			if (!job) return '?';

			return {
				name: job.name || undefined,
				info: getJobInfo(job),
				failedReason: job.failedReason || undefined,
				data: job.data,
			};
		}

		// 以下の各 Worker はジョブの実処理全体を worker span で囲む。
		//#region system
		if (this.runsSystemWorkers) {
			const scheduledNoteProcessorService = moduleRef.get(ScheduledNoteProcessorService);
			const tickChartsProcessorService = moduleRef.get(TickChartsProcessorService);
			const resyncChartsProcessorService = moduleRef.get(ResyncChartsProcessorService);
			const cleanChartsProcessorService = moduleRef.get(CleanChartsProcessorService);
			const aggregateRetentionProcessorService = moduleRef.get(AggregateRetentionProcessorService);
			const checkExpiredMutingsProcessorService = moduleRef.get(CheckExpiredMutingsProcessorService);
			this.checkMissingScheduledNoteProcessorService = moduleRef.get(CheckMissingScheduledNoteProcessorService);
			const bakeBufferedReactionsProcessorService = moduleRef.get(BakeBufferedReactionsProcessorService);
			const checkModeratorsActivityProcessorService = moduleRef.get(CheckModeratorsActivityProcessorService);
			const cleanProcessorService = moduleRef.get(CleanProcessorService);
			const sendEmailProcessorService = moduleRef.get(SendEmailProcessorService);
			const cleanRemoteNotesProcessorService = moduleRef.get(CleanRemoteNotesProcessorService);

			const processor = (job: Bull.Job) => {
				switch (job.name) {
					case 'scheduledNote':
						return scheduledNoteProcessorService.process(job);
					case 'tickCharts':
						return tickChartsProcessorService.process();
					case 'resyncCharts':
						return resyncChartsProcessorService.process();
					case 'cleanCharts':
						return cleanChartsProcessorService.process();
					case 'aggregateRetention':
						return aggregateRetentionProcessorService.process();
					case 'checkExpiredMutings':
						return checkExpiredMutingsProcessorService.process();
					case 'checkMissingScheduledNote':
						return this.checkMissingScheduledNoteProcessorService.process();
					case 'bakeBufferedReactions':
						return bakeBufferedReactionsProcessorService.process();
					case 'checkModeratorsActivity':
						return checkModeratorsActivityProcessorService.process();
					case 'clean':
						return cleanProcessorService.process();
					case 'sendEmail':
						return sendEmailProcessorService.process(job);
					case 'cleanRemoteNotes':
						return cleanRemoteNotesProcessorService.process(job);
					default:
						throw new Error(`unrecognized job type ${job.name} for system`);
				}
			};
			const logger = this.logger.createSubLogger('system');

			const worker = new Bull.Worker(QUEUE.SYSTEM, (job) => {
				return runQueueJob(
					this.telemetryService,
					'Queue: System: ' + job.name,
					() => processor(job) as Promise<void>,
					err => {
						logger.error(`failed(${err.name}: ${err.message}) id=${job.id}`, { job: renderJob(job), e: renderError(err) });
						this.telemetryService.captureMessage(`Queue: System: ${job.name}: ${err.name}: ${err.message}`, {
							level: 'error',
							extra: { job, err },
						});
					},
				);
			}, {
				...baseWorkerOptions(this.config.redisForSystemQueue, this.config.bullmqWorkerOptions, QUEUE.SYSTEM),
				autorun: false,
			});

			worker
				.on('active', (job) => logger.debug(`active id=${job.id}`))
				.on('completed', (job, result) => logger.debug(`completed(${result}) id=${job.id}`))
				.on('error', (err: Error) => logger.error(`error ${err.name}: ${err.message}`, { e: renderError(err) }))
				.on('stalled', (jobId) => logger.warn(`stalled id=${jobId}`));
			this.workers.push(worker);
		}
		//#endregion

		//#region db
		if (enabled('db')) {
			const deleteDriveFilesProcessorService = moduleRef.get(DeleteDriveFilesProcessorService);
			const exportCustomEmojisProcessorService = moduleRef.get(ExportCustomEmojisProcessorService);
			const exportNotesProcessorService = moduleRef.get(ExportNotesProcessorService);
			const exportClipsProcessorService = moduleRef.get(ExportClipsProcessorService);
			const exportFavoritesProcessorService = moduleRef.get(ExportFavoritesProcessorService);
			const exportFollowingProcessorService = moduleRef.get(ExportFollowingProcessorService);
			const exportMutingProcessorService = moduleRef.get(ExportMutingProcessorService);
			const exportBlockingProcessorService = moduleRef.get(ExportBlockingProcessorService);
			const exportUserListsProcessorService = moduleRef.get(ExportUserListsProcessorService);
			const exportAntennasProcessorService = moduleRef.get(ExportAntennasProcessorService);
			const importFollowingProcessorService = moduleRef.get(ImportFollowingProcessorService);
			const importMutingProcessorService = moduleRef.get(ImportMutingProcessorService);
			const importBlockingProcessorService = moduleRef.get(ImportBlockingProcessorService);
			const importUserListsProcessorService = moduleRef.get(ImportUserListsProcessorService);
			const importCustomEmojisProcessorService = moduleRef.get(ImportCustomEmojisProcessorService);
			const importAntennasProcessorService = moduleRef.get<ImportAntennasProcessorService>(IMPORT_ANTENNAS_PROCESSOR);
			const deleteAccountProcessorService = moduleRef.get(DeleteAccountProcessorService);
			const userSuspendProcessorService = moduleRef.get(UserSuspendProcessorService);
			const reportAbuseProcessorService = moduleRef.get(ReportAbuseProcessorService);
			const cleanBlockedRemoteCustomEmojisProcessorService = moduleRef.get(CleanBlockedRemoteCustomEmojisProcessorService);

			const processor = (job: Bull.Job) => {
				switch (job.name) {
					case 'deleteDriveFiles':
						return deleteDriveFilesProcessorService.process(job);
					case 'exportCustomEmojis':
						return exportCustomEmojisProcessorService.process(job);
					case 'exportNotes':
						return exportNotesProcessorService.process(job);
					case 'exportClips':
						return exportClipsProcessorService.process(job);
					case 'exportFavorites':
						return exportFavoritesProcessorService.process(job);
					case 'exportFollowing':
						return exportFollowingProcessorService.process(job);
					case 'exportMuting': return exportMutingProcessorService.process(job);
					case 'exportBlocking': return exportBlockingProcessorService.process(job);
					case 'exportUserLists': return exportUserListsProcessorService.process(job);
					case 'exportAntennas': return exportAntennasProcessorService.process(job);
					case 'importFollowing': return importFollowingProcessorService.process(job);
					case 'importFollowingToDb': return importFollowingProcessorService.processDb(job);
					case 'importMuting': return importMutingProcessorService.process(job);
					case 'importBlocking': return importBlockingProcessorService.process(job);
					case 'importBlockingToDb': return importBlockingProcessorService.processDb(job);
					case 'importUserLists': return importUserListsProcessorService.process(job);
					case 'importCustomEmojis': return importCustomEmojisProcessorService.process(job);
					case 'importAntennas': return importAntennasProcessorService.process(job);
					case 'deleteAccount': return deleteAccountProcessorService.process(job);
					case 'userSuspend': return userSuspendProcessorService.process(job);
					case 'reportAbuse': return reportAbuseProcessorService.process(job);
					case 'cleanBlockedRemoteCustomEmojis': return cleanBlockedRemoteCustomEmojisProcessorService.process(job);
					default: throw new Error(`unrecognized job type ${job.name} for db`);
				}
			};
			const logger = this.logger.createSubLogger('db');

			const worker = new Bull.Worker(QUEUE.DB, (job) => {
				return runQueueJob(
					this.telemetryService,
					'Queue: DB: ' + job.name,
					() => processor(job),
					err => {
						logger.error(`failed(${err.name}: ${err.message}) id=${job.id}`, { job: renderJob(job), e: renderError(err) });
						this.telemetryService.captureMessage(`Queue: DB: ${job.name}: ${err.name}: ${err.message}`, {
							level: 'error',
							extra: { job, err },
						});
					},
				);
			}, {
				...baseWorkerOptions(this.config.redisForDbQueue, this.config.bullmqWorkerOptions, QUEUE.DB),
				autorun: false,
			});

			worker
				.on('active', (job) => logger.debug(`active id=${job.id}`))
				.on('completed', (job, result) => logger.debug(`completed(${result}) id=${job.id}`))
				.on('error', (err: Error) => logger.error(`error ${err.name}: ${err.message}`, { e: renderError(err) }))
				.on('stalled', (jobId) => logger.warn(`stalled id=${jobId}`));
			this.workers.push(worker);
		}
		//#endregion

		//#region deliver
		if (enabled('deliver')) {
			const deliverProcessorService = moduleRef.get(DeliverProcessorService);

			this.config.redisForDeliverQueues
				.filter((_, index) => process.env.QUEUE_WORKER_INDEX == null || index === Number.parseInt(process.env.QUEUE_WORKER_INDEX, 10))
				.forEach((config, index) => {
					const logger = this.logger.createSubLogger(`deliver-${index}`);
					const worker = new Bull.Worker(formatQueueName(config, QUEUE.DELIVER), (job) => runQueueJob(
						this.telemetryService,
						'Queue: Deliver',
						() => deliverProcessorService.process(job),
						err => {
							logger.error(`failed(${err.name}: ${err.message}) ${getJobInfo(job)} to=${job.data.to}`, { e: renderError(err) });
							this.telemetryService.captureMessage(`Queue: Deliver: ${err.name}: ${err.message}`, {
								level: 'error',
								extra: { job, err },
							});
						},
					), {
						...baseWorkerOptions(config, this.config.bullmqWorkerOptions, QUEUE.DELIVER),
						autorun: false,
						concurrency: this.config.deliverJobConcurrency ?? 128,
						limiter: {
							max: this.config.deliverJobPerSec ?? 128,
							duration: 1000,
						},
						settings: {
							backoffStrategy: httpRelatedBackoff,
						},
					});

					worker
						.on('active', (job) => logger.debug(`active ${getJobInfo(job, true)} to=${job.data.to}`))
						.on('completed', (job, result) => logger.debug(`completed(${result}) ${getJobInfo(job, true)} to=${job.data.to}`))
						.on('error', (err: Error) => logger.error(`error ${err.name}: ${err.message}`, { e: renderError(err) }))
						.on('stalled', (jobId) => logger.warn(`stalled id=${jobId}`));

					this.workers.push(worker);
				});
		}
		//#endregion

		//#region inbox
		if (enabled('inbox')) {
			const inboxProcessorService = moduleRef.get(InboxProcessorService);

			this.config.redisForInboxQueues
				.filter((_, index) => process.env.QUEUE_WORKER_INDEX == null || index === Number.parseInt(process.env.QUEUE_WORKER_INDEX, 10))
				.forEach((config, index) => {
					const logger = this.logger.createSubLogger(`inbox-${index}`);
					const worker = new Bull.Worker(formatQueueName(config, QUEUE.INBOX), (job) => runQueueJob(
						this.telemetryService,
						'Queue: Inbox',
						() => inboxProcessorService.process(job),
						err => {
							const activityId = job.data.activity ? job.data.activity.id : 'none';
							logger.error(`failed(${err.name}: ${err.message}) ${getJobInfo(job)} activity=${activityId}`, { job: renderJob(job), e: renderError(err) });
							this.telemetryService.captureMessage(`Queue: Inbox: ${err.name}: ${err.message}`, {
								level: 'error',
								extra: { job, err },
							});
						},
					), {
						...baseWorkerOptions(config, this.config.bullmqWorkerOptions, QUEUE.INBOX),
						autorun: false,
						concurrency: this.config.inboxJobConcurrency ?? 16,
						limiter: {
							max: this.config.inboxJobPerSec ?? 32,
							duration: 1000,
						},
						settings: {
							backoffStrategy: httpRelatedBackoff,
						},
					});

					worker
						.on('active', (job) => logger.debug(`active ${getJobInfo(job, true)}`))
						.on('completed', (job, result) => logger.debug(`completed(${result}) ${getJobInfo(job, true)}`))
						.on('error', (err: Error) => logger.error(`error ${err.name}: ${err.message}`, { e: renderError(err) }))
						.on('stalled', (jobId) => logger.warn(`stalled id=${jobId}`));

					this.workers.push(worker);
				});
		}
		//#endregion

		// #region user-webhook deliver
		if (enabled('userwebhook')) {
			const userWebhookDeliverProcessorService = moduleRef.get(UserWebhookDeliverProcessorService);

			const logger = this.logger.createSubLogger('user-webhook');

			const worker = new Bull.Worker(QUEUE.USER_WEBHOOK_DELIVER, (job) => {
				return runQueueJob(
					this.telemetryService,
					'Queue: UserWebhookDeliver',
					() => userWebhookDeliverProcessorService.process(job),
					err => {
						logger.error(`failed(${err.name}: ${err.message}) ${getJobInfo(job)} to=${job.data.to}`, { e: renderError(err) });
						this.telemetryService.captureMessage(`Queue: UserWebhookDeliver: ${err.name}: ${err.message}`, {
							level: 'error',
							extra: { job, err },
						});
					},
				);
			}, {
				...baseWorkerOptions(this.config.redisForWebhookDeliverQueue, this.config.bullmqWorkerOptions, QUEUE.USER_WEBHOOK_DELIVER),
				autorun: false,
				concurrency: 64,
				limiter: {
					max: 64,
					duration: 1000,
				},
				settings: {
					backoffStrategy: httpRelatedBackoff,
				},
			});

			worker
				.on('active', (job) => logger.debug(`active ${getJobInfo(job, true)} to=${job.data.to}`))
				.on('completed', (job, result) => logger.debug(`completed(${result}) ${getJobInfo(job, true)} to=${job.data.to}`))
				.on('error', (err: Error) => logger.error(`error ${err.name}: ${err.message}`, { e: renderError(err) }))
				.on('stalled', (jobId) => logger.warn(`stalled id=${jobId}`));
			this.workers.push(worker);
		}
		//#endregion

		//#region system-webhook deliver
		if (enabled('systemwebhook')) {
			const systemWebhookDeliverProcessorService = moduleRef.get(SystemWebhookDeliverProcessorService);

			const logger = this.logger.createSubLogger('system-webhook');

			const worker = new Bull.Worker(QUEUE.SYSTEM_WEBHOOK_DELIVER, (job) => {
				return runQueueJob(
					this.telemetryService,
					'Queue: SystemWebhookDeliver',
					() => systemWebhookDeliverProcessorService.process(job),
					err => {
						logger.error(`failed(${err.name}: ${err.message}) ${getJobInfo(job)} to=${job.data.to}`, { e: renderError(err) });
						this.telemetryService.captureMessage(`Queue: SystemWebhookDeliver: ${err.name}: ${err.message}`, {
							level: 'error',
							extra: { job, err },
						});
					},
				);
			}, {
				...baseWorkerOptions(this.config.redisForWebhookDeliverQueue, this.config.bullmqWorkerOptions, QUEUE.SYSTEM_WEBHOOK_DELIVER),
				autorun: false,
				concurrency: 64,
				limiter: {
					max: 64,
					duration: 1000,
				},
				settings: {
					backoffStrategy: httpRelatedBackoff,
				},
			});

			worker
				.on('active', (job) => logger.debug(`active ${getJobInfo(job, true)} to=${job.data.to}`))
				.on('completed', (job, result) => logger.debug(`completed(${result}) ${getJobInfo(job, true)} to=${job.data.to}`))
				.on('error', (err: Error) => logger.error(`error ${err.name}: ${err.message}`, { e: renderError(err) }))
				.on('stalled', (jobId) => logger.warn(`stalled id=${jobId}`));
			this.workers.push(worker);
		}
		//#endregion

		//#region relationship
		if (enabled('relationship')) {
			const relationshipProcessorService = moduleRef.get(RelationshipProcessorService);

			const processor = (job: Bull.Job) => {
				switch (job.name) {
					case 'follow': return relationshipProcessorService.processFollow(job);
					case 'unfollow': return relationshipProcessorService.processUnfollow(job);
					case 'block': return relationshipProcessorService.processBlock(job);
					case 'unblock': return relationshipProcessorService.processUnblock(job);
					default: throw new Error(`unrecognized job type ${job.name} for relationship`);
				}
			};
			this.config.redisForRelationshipQueues
				.filter((_, index) => process.env.QUEUE_WORKER_INDEX == null || index === Number.parseInt(process.env.QUEUE_WORKER_INDEX, 10))
				.forEach((config, index) => {
					const logger = this.logger.createSubLogger(`relationship-${index}`);
					const worker = new Bull.Worker(formatQueueName(config, QUEUE.RELATIONSHIP), (job) => runQueueJob(
						this.telemetryService,
						'Queue: Relationship: ' + job.name,
						() => processor(job),
						err => {
							logger.error(`failed(${err.name}: ${err.message}) id=${job.id}`, { job: renderJob(job), e: renderError(err) });
							this.telemetryService.captureMessage(`Queue: Relationship: ${job.name}: ${err.name}: ${err.message}`, {
								level: 'error',
								extra: { job, err },
							});
						},
					), {
						...baseWorkerOptions(config, this.config.bullmqWorkerOptions, QUEUE.RELATIONSHIP),
						autorun: false,
						concurrency: this.config.relationshipJobConcurrency ?? 16,
						limiter: {
							max: this.config.relationshipJobPerSec ?? 64,
							duration: 1000,
						},
					});

					worker
						.on('active', (job) => logger.debug(`active id=${job.id}`))
						.on('completed', (job, result) => logger.debug(`completed(${result}) id=${job.id}`))
						.on('error', (err: Error) => logger.error(`error ${err.name}: ${err.message}`, { e: renderError(err) }))
						.on('stalled', (jobId) => logger.warn(`stalled id=${jobId}`));

					this.workers.push(worker);
				});
		}
		//#endregion

		//#region object storage
		if (enabled('objectstorage')) {
			const deleteFileProcessorService = moduleRef.get(DeleteFileProcessorService);
			const cleanRemoteFilesProcessorService = moduleRef.get(CleanRemoteFilesProcessorService);

			const processor = (job: Bull.Job) => {
				switch (job.name) {
					case 'deleteFile': return deleteFileProcessorService.process(job);
					case 'cleanRemoteFiles': return cleanRemoteFilesProcessorService.process(job);
					default: throw new Error(`unrecognized job type ${job.name} for objectStorage`);
				}
			};
			const logger = this.logger.createSubLogger('objectStorage');

			const worker = new Bull.Worker(QUEUE.OBJECT_STORAGE, (job) => {
				return runQueueJob(
					this.telemetryService,
					'Queue: ObjectStorage: ' + job.name,
					() => processor(job) as Promise<void>,
					err => {
						logger.error(`failed(${err.name}: ${err.message}) id=${job.id}`, { job: renderJob(job), e: renderError(err) });
						this.telemetryService.captureMessage(`Queue: ObjectStorage: ${job.name}: ${err.name}: ${err.message}`, {
							level: 'error',
							extra: { job, err },
						});
					},
				);
			}, {
				...baseWorkerOptions(this.config.redisForObjectStorageQueue, this.config.bullmqWorkerOptions, QUEUE.OBJECT_STORAGE),
				autorun: false,
				concurrency: 16,
			});

			worker
				.on('active', (job) => logger.debug(`active id=${job.id}`))
				.on('completed', (job, result) => logger.debug(`completed(${result}) id=${job.id}`))
				.on('error', (err: Error) => logger.error(`error ${err.name}: ${err.message}`, { e: renderError(err) }))
				.on('stalled', (jobId) => logger.warn(`stalled id=${jobId}`));
			this.workers.push(worker);
		}
		//#endregion

		//#region ended poll notification
		if (enabled('endedpollnotification')) {
			const endedPollNotificationProcessorService = moduleRef.get(EndedPollNotificationProcessorService);

			const logger = this.logger.createSubLogger('ended-poll-notification');

			const worker = new Bull.Worker(QUEUE.ENDED_POLL_NOTIFICATION, (job) => {
				return runQueueJob(
					this.telemetryService,
					'Queue: EndedPollNotification',
					() => endedPollNotificationProcessorService.process(job),
					err => {
						logger.error(`failed(${err.name}: ${err.message}) id=${job.id}`, { job: renderJob(job), e: renderError(err) });
						this.telemetryService.captureMessage(`Queue: EndedPollNotification: ${err.name}: ${err.message}`, {
							level: 'error',
							extra: { job, err },
						});
					},
				);
			}, {
				...baseWorkerOptions(this.config.redisForEndedPollNotificationQueue, this.config.bullmqWorkerOptions, QUEUE.ENDED_POLL_NOTIFICATION),
				autorun: false,
			});
			this.workers.push(worker);
		}
		//#endregion

		//#region post scheduled note (system family)
		if (this.runsSystemWorkers) {
			const postScheduledNoteProcessorService = moduleRef.get(PostScheduledNoteProcessorService);

			const logger = this.logger.createSubLogger('post-scheduled-note');

			const worker = new Bull.Worker(QUEUE.POST_SCHEDULED_NOTE, (job) => {
				return runQueueJob(
					this.telemetryService,
					'Queue: PostScheduledNote',
					() => postScheduledNoteProcessorService.process(job),
					err => {
						logger.error(`failed(${err.name}: ${err.message}) id=${job.id}`, { job: renderJob(job), e: renderError(err) });
						this.telemetryService.captureMessage(`Queue: PostScheduledNote: ${err.name}: ${err.message}`, {
							level: 'error',
							extra: { job, err },
						});
					},
				);
			}, {
				...baseWorkerOptions(this.config.redisForSystemQueue, this.config.bullmqWorkerOptions, QUEUE.POST_SCHEDULED_NOTE),
				autorun: false,
			});
			this.workers.push(worker);
		}
		//#endregion
		if (allowlist && this.workers.length === 0) {
			throw new Error('MK_QUEUE_WORKERS selected no workers. Check the family list and QUEUE_WORKER_INDEX against the configured shards.');
		}
	}

	@bindThis
	public async start(waitUntilReady = false, onWorkerFailure?: () => void): Promise<void> {
		if (this.runsSystemWorkers) {
			await this.checkMissingScheduledNoteProcessorService.process();
		}

		const running = Promise.all(this.workers.map(worker => worker.run()));
		if (waitUntilReady) {
			// run() stays pending until the workers stop. Reject startup if it fails
			// before readiness, and keep reporting run errors after startup.
			const ready = Promise.all(this.workers.map(worker => worker.waitUntilReady()));
			const observedRun = running.catch(error => {
				onWorkerFailure?.();
				this.logger.error(error as Error);
				throw error;
			});
			// The race handles both rejections even after the first promise settles.
			await Promise.race([ready, observedRun]);
		} else {
			await running;
		}
	}

	@bindThis
	public async stop(): Promise<void> {
		await Promise.all(this.workers.map(worker => worker.close()));
	}

	@bindThis
	public async onApplicationShutdown(): Promise<void> {
		await this.stop();
	}
}
