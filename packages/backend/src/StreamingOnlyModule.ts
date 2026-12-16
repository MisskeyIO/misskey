/*
 * SPDX-FileCopyrightText: syuilo and misskey-project
 * SPDX-License-Identifier: AGPL-3.0-only
 */

import { Module } from '@nestjs/common';
import { GlobalModule } from '@/GlobalModule.js';
import { CoreModule } from '@/core/CoreModule.js';
import { QueueStatsService } from '@/daemons/QueueStatsService.js';
import { StreamingOnlyServerService } from '@/server/StreamingOnlyServerService.js';
import MainStreamConnection from '@/server/api/stream/Connection.js';
import { AuthenticateService } from './server/api/AuthenticateService.js';
import { StreamingApiServerService } from './server/api/StreamingApiServerService.js';
import { MainChannel } from './server/api/stream/channels/main.js';
import { AdminChannel } from './server/api/stream/channels/admin.js';
import { AntennaChannel } from './server/api/stream/channels/antenna.js';
import { ChannelChannel } from './server/api/stream/channels/channel.js';
import { DriveChannel } from './server/api/stream/channels/drive.js';
import { GlobalTimelineChannel } from './server/api/stream/channels/global-timeline.js';
import { HashtagChannel } from './server/api/stream/channels/hashtag.js';
import { HomeTimelineChannel } from './server/api/stream/channels/home-timeline.js';
import { HybridTimelineChannel } from './server/api/stream/channels/hybrid-timeline.js';
import { LocalTimelineChannel } from './server/api/stream/channels/local-timeline.js';
import { QueueStatsChannel } from './server/api/stream/channels/queue-stats.js';
import { UserListChannel } from './server/api/stream/channels/user-list.js';
import { RoleTimelineChannel } from './server/api/stream/channels/role-timeline.js';
import { ChatUserChannel } from './server/api/stream/channels/chat-user.js';
import { ChatRoomChannel } from './server/api/stream/channels/chat-room.js';
import { ReversiChannel } from './server/api/stream/channels/reversi.js';
import { ReversiGameChannel } from './server/api/stream/channels/reversi-game.js';
import { NoteStreamingHidingService } from './server/api/stream/NoteStreamingHidingService.js';

@Module({
	imports: [GlobalModule, CoreModule],
	providers: [
		StreamingOnlyServerService,
		MainStreamConnection,
		AuthenticateService,
		StreamingApiServerService,
		MainChannel,
		AdminChannel,
		AntennaChannel,
		ChannelChannel,
		DriveChannel,
		GlobalTimelineChannel,
		HashtagChannel,
		RoleTimelineChannel,
		ChatUserChannel,
		ChatRoomChannel,
		ReversiChannel,
		ReversiGameChannel,
		HomeTimelineChannel,
		HybridTimelineChannel,
		LocalTimelineChannel,
		QueueStatsService,
		QueueStatsChannel,
		UserListChannel,
		NoteStreamingHidingService,
	],
})
export class StreamingOnlyModule {}
