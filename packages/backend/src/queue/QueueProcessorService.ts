/*
 * SPDX-FileCopyrightText: syuilo and misskey-project
 * SPDX-License-Identifier: AGPL-3.0-only
 */

import { Inject, Injectable, OnApplicationShutdown } from '@nestjs/common';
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
import { ImportAntennasProcessorService } from './processors/ImportAntennasProcessorService.js';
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

type WorkerFamily = typeof workerFamilies[number];

function parseWorkerAllowlist(value: string | undefined): ReadonlySet<string> | undefined {
	if (!value?.trim()) return undefined;

	const families = new Set(value.split(',').map(name => name.trim().toLowerCase()).filter(Boolean));
	for (const name of families) {
		if (!workerFamilies.some(family => family === name)) {
			throw new Error(`Unknown worker family "${name}" in MK_QUEUE_WORKERS. Supported families: ${workerFamilies.join(', ')}`);
		}
	}
	return families;
}

@Injectable()
export class QueueProcessorService implements OnApplicationShutdown {
	private logger: Logger;
	private readonly workers: Bull.Worker[] = [];
	private readonly runsSystemWorkers: boolean;

	constructor(
		@Inject(DI.config)
		private config: Config,
		private queueLoggerService: QueueLoggerService,
		private telemetryService: TelemetryService,
		private userWebhookDeliverProcessorService: UserWebhookDeliverProcessorService,
		private systemWebhookDeliverProcessorService: SystemWebhookDeliverProcessorService,
		private endedPollNotificationProcessorService: EndedPollNotificationProcessorService,
		private postScheduledNoteProcessorService: PostScheduledNoteProcessorService,
		private deliverProcessorService: DeliverProcessorService,
		private inboxProcessorService: InboxProcessorService,
		private deleteDriveFilesProcessorService: DeleteDriveFilesProcessorService,
		private exportCustomEmojisProcessorService: ExportCustomEmojisProcessorService,
		private exportNotesProcessorService: ExportNotesProcessorService,
		private exportClipsProcessorService: ExportClipsProcessorService,
		private exportFavoritesProcessorService: ExportFavoritesProcessorService,
		private exportFollowingProcessorService: ExportFollowingProcessorService,
		private exportMutingProcessorService: ExportMutingProcessorService,
		private exportBlockingProcessorService: ExportBlockingProcessorService,
		private exportUserListsProcessorService: ExportUserListsProcessorService,
		private exportAntennasProcessorService: ExportAntennasProcessorService,
		private importFollowingProcessorService: ImportFollowingProcessorService,
		private importMutingProcessorService: ImportMutingProcessorService,
		private importBlockingProcessorService: ImportBlockingProcessorService,
		private importUserListsProcessorService: ImportUserListsProcessorService,
		private importCustomEmojisProcessorService: ImportCustomEmojisProcessorService,
		private importAntennasProcessorService: ImportAntennasProcessorService,
		private userSuspendProcessorService: UserSuspendProcessorService,
		private deleteAccountProcessorService: DeleteAccountProcessorService,
		private deleteFileProcessorService: DeleteFileProcessorService,
		private cleanRemoteFilesProcessorService: CleanRemoteFilesProcessorService,
		private relationshipProcessorService: RelationshipProcessorService,
		private reportAbuseProcessorService: ReportAbuseProcessorService,
		private resyncChartsProcessorService: ResyncChartsProcessorService,
		private scheduledNoteProcessorService: ScheduledNoteProcessorService,
		private tickChartsProcessorService: TickChartsProcessorService,
		private cleanChartsProcessorService: CleanChartsProcessorService,
		private aggregateRetentionProcessorService: AggregateRetentionProcessorService,
		private checkExpiredMutingsProcessorService: CheckExpiredMutingsProcessorService,
		private bakeBufferedReactionsProcessorService: BakeBufferedReactionsProcessorService,
		private checkModeratorsActivityProcessorService: CheckModeratorsActivityProcessorService,
		private checkMissingScheduledNoteProcessorService: CheckMissingScheduledNoteProcessorService,
		private cleanProcessorService: CleanProcessorService,
		private sendEmailProcessorService: SendEmailProcessorService,
		private cleanBlockedRemoteCustomEmojisProcessorService: CleanBlockedRemoteCustomEmojisProcessorService,
		private cleanRemoteNotesProcessorService: CleanRemoteNotesProcessorService,
	) {
		this.logger = this.queueLoggerService.logger;
		const allowlist = parseWorkerAllowlist(process.env.MK_QUEUE_WORKERS);
		const enabled = (family: WorkerFamily) => allowlist?.has(family) ?? true;
		this.runsSystemWorkers = enabled('system');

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
			const processor = (job: Bull.Job) => {
				switch (job.name) {
					case 'scheduledNote':
						return this.scheduledNoteProcessorService.process(job);
					case 'tickCharts':
						return this.tickChartsProcessorService.process();
					case 'resyncCharts':
						return this.resyncChartsProcessorService.process();
					case 'cleanCharts':
						return this.cleanChartsProcessorService.process();
					case 'aggregateRetention':
						return this.aggregateRetentionProcessorService.process();
					case 'checkExpiredMutings':
						return this.checkExpiredMutingsProcessorService.process();
					case 'checkMissingScheduledNote':
						return this.checkMissingScheduledNoteProcessorService.process();
					case 'bakeBufferedReactions':
						return this.bakeBufferedReactionsProcessorService.process();
					case 'checkModeratorsActivity':
						return this.checkModeratorsActivityProcessorService.process();
					case 'clean':
						return this.cleanProcessorService.process();
					case 'sendEmail':
						return this.sendEmailProcessorService.process(job);
					case 'cleanRemoteNotes':
						return this.cleanRemoteNotesProcessorService.process(job);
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
			const processor = (job: Bull.Job) => {
				switch (job.name) {
					case 'deleteDriveFiles':
						return this.deleteDriveFilesProcessorService.process(job);
					case 'exportCustomEmojis':
						return this.exportCustomEmojisProcessorService.process(job);
					case 'exportNotes':
						return this.exportNotesProcessorService.process(job);
					case 'exportClips':
						return this.exportClipsProcessorService.process(job);
					case 'exportFavorites':
						return this.exportFavoritesProcessorService.process(job);
					case 'exportFollowing':
						return this.exportFollowingProcessorService.process(job);
					case 'exportMuting': return this.exportMutingProcessorService.process(job);
					case 'exportBlocking': return this.exportBlockingProcessorService.process(job);
					case 'exportUserLists': return this.exportUserListsProcessorService.process(job);
					case 'exportAntennas': return this.exportAntennasProcessorService.process(job);
					case 'importFollowing': return this.importFollowingProcessorService.process(job);
					case 'importFollowingToDb': return this.importFollowingProcessorService.processDb(job);
					case 'importMuting': return this.importMutingProcessorService.process(job);
					case 'importBlocking': return this.importBlockingProcessorService.process(job);
					case 'importBlockingToDb': return this.importBlockingProcessorService.processDb(job);
					case 'importUserLists': return this.importUserListsProcessorService.process(job);
					case 'importCustomEmojis': return this.importCustomEmojisProcessorService.process(job);
					case 'importAntennas': return this.importAntennasProcessorService.process(job);
					case 'deleteAccount': return this.deleteAccountProcessorService.process(job);
					case 'userSuspend': return this.userSuspendProcessorService.process(job);
					case 'reportAbuse': return this.reportAbuseProcessorService.process(job);
					case 'cleanBlockedRemoteCustomEmojis': return this.cleanBlockedRemoteCustomEmojisProcessorService.process(job);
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
			this.config.redisForDeliverQueues
				.filter((_, index) => process.env.QUEUE_WORKER_INDEX == null || index === Number.parseInt(process.env.QUEUE_WORKER_INDEX, 10))
				.forEach((config, index) => {
					const logger = this.logger.createSubLogger(`deliver-${index}`);
					const worker = new Bull.Worker(formatQueueName(config, QUEUE.DELIVER), (job) => runQueueJob(
						this.telemetryService,
						'Queue: Deliver',
						() => this.deliverProcessorService.process(job),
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
			this.config.redisForInboxQueues
				.filter((_, index) => process.env.QUEUE_WORKER_INDEX == null || index === Number.parseInt(process.env.QUEUE_WORKER_INDEX, 10))
				.forEach((config, index) => {
					const logger = this.logger.createSubLogger(`inbox-${index}`);
					const worker = new Bull.Worker(formatQueueName(config, QUEUE.INBOX), (job) => runQueueJob(
						this.telemetryService,
						'Queue: Inbox',
						() => this.inboxProcessorService.process(job),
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
			const logger = this.logger.createSubLogger('user-webhook');

			const worker = new Bull.Worker(QUEUE.USER_WEBHOOK_DELIVER, (job) => {
				return runQueueJob(
					this.telemetryService,
					'Queue: UserWebhookDeliver',
					() => this.userWebhookDeliverProcessorService.process(job),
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
			const logger = this.logger.createSubLogger('system-webhook');

			const worker = new Bull.Worker(QUEUE.SYSTEM_WEBHOOK_DELIVER, (job) => {
				return runQueueJob(
					this.telemetryService,
					'Queue: SystemWebhookDeliver',
					() => this.systemWebhookDeliverProcessorService.process(job),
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
			const processor = (job: Bull.Job) => {
				switch (job.name) {
					case 'follow': return this.relationshipProcessorService.processFollow(job);
					case 'unfollow': return this.relationshipProcessorService.processUnfollow(job);
					case 'block': return this.relationshipProcessorService.processBlock(job);
					case 'unblock': return this.relationshipProcessorService.processUnblock(job);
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
			const processor = (job: Bull.Job) => {
				switch (job.name) {
					case 'deleteFile': return this.deleteFileProcessorService.process(job);
					case 'cleanRemoteFiles': return this.cleanRemoteFilesProcessorService.process(job);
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
			const logger = this.logger.createSubLogger('ended-poll-notification');

			const worker = new Bull.Worker(QUEUE.ENDED_POLL_NOTIFICATION, (job) => {
				return runQueueJob(
					this.telemetryService,
					'Queue: EndedPollNotification',
					() => this.endedPollNotificationProcessorService.process(job),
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
			const logger = this.logger.createSubLogger('post-scheduled-note');

			const worker = new Bull.Worker(QUEUE.POST_SCHEDULED_NOTE, (job) => {
				return runQueueJob(
					this.telemetryService,
					'Queue: PostScheduledNote',
					() => this.postScheduledNoteProcessorService.process(job),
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
