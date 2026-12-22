// GENERATED CODE! DO NOT MODIFY BY HAND!

import type { AgentMessageDeltaNotification } from "./v2/AgentMessageDeltaNotification";
import type { ErrorNotification } from "./v2/ErrorNotification";
import type { ItemCompletedNotification } from "./v2/ItemCompletedNotification";
import type { ItemStartedNotification } from "./v2/ItemStartedNotification";
import type { ReasoningSummaryTextDeltaNotification } from "./v2/ReasoningSummaryTextDeltaNotification";
import type { ThreadTokenUsageUpdatedNotification } from "./v2/ThreadTokenUsageUpdatedNotification";
import type { TurnCompletedNotification } from "./v2/TurnCompletedNotification";

export type ServerNotification =
  { "method": "error", "params": ErrorNotification } |
  { "method": "item/started", "params": ItemStartedNotification } |
  { "method": "item/completed", "params": ItemCompletedNotification } |
  { "method": "item/agentMessage/delta", "params": AgentMessageDeltaNotification } |
  { "method": "item/reasoning/summaryTextDelta", "params": ReasoningSummaryTextDeltaNotification } |
  { "method": "thread/tokenUsage/updated", "params": ThreadTokenUsageUpdatedNotification } |
  { "method": "turn/completed", "params": TurnCompletedNotification };
