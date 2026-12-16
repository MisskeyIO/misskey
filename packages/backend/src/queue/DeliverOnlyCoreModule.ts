/*
 * SPDX-FileCopyrightText: syuilo and misskey-project
 * SPDX-License-Identifier: AGPL-3.0-only
 */

import { Module } from '@nestjs/common';
import { ApRequestService } from '@/core/activitypub/ApRequestService.js';
import { ChartLoggerService } from '@/core/chart/ChartLoggerService.js';
import { ChartManagementService } from '@/core/chart/ChartManagementService.js';
import ApRequestChart from '@/core/chart/charts/ap-request.js';
import FederationChart from '@/core/chart/charts/federation.js';
import InstanceChart from '@/core/chart/charts/instance.js';
import { FederatedInstanceService } from '@/core/FederatedInstanceService.js';
import { FetchInstanceMetadataService } from '@/core/FetchInstanceMetadataService.js';
import { HttpRequestService } from '@/core/HttpRequestService.js';
import { IdService } from '@/core/IdService.js';
import { LoggerService } from '@/core/LoggerService.js';
import { QueueModule } from '@/core/QueueModule.js';
import { TelemetryService } from '@/core/telemetry/TelemetryService.js';
import { UserKeypairService } from '@/core/UserKeypairService.js';
import { UtilityService } from '@/core/UtilityService.js';

@Module({
	imports: [QueueModule],
	providers: [
		ApRequestService,
		ApRequestChart,
		ChartLoggerService,
		ChartManagementService,
		FederatedInstanceService,
		FederationChart,
		FetchInstanceMetadataService,
		HttpRequestService,
		IdService,
		InstanceChart,
		LoggerService,
		TelemetryService,
		UserKeypairService,
		UtilityService,
	],
	exports: [
		ApRequestService,
		ApRequestChart,
		ChartManagementService,
		FederatedInstanceService,
		FederationChart,
		FetchInstanceMetadataService,
		InstanceChart,
		LoggerService,
		TelemetryService,
		UtilityService,
	],
})
export class DeliverOnlyCoreModule {}
