import {
  MarkAllReadResponse,
  NotificationPreferences,
  type UpdateNotificationPreferencesRequest,
} from "@orrery/contract";
import { patchJson, post, postNoContent } from "../../lib/api.ts";

export function markNotificationRead(id: string): Promise<void> {
  return postNoContent(`/api/notifications/${encodeURIComponent(id)}/read`, {});
}

export function markAllNotificationsRead(): Promise<MarkAllReadResponse> {
  return post("/api/notifications/read-all", (value) => MarkAllReadResponse.parse(value));
}

export function updateNotificationPreferences(
  input: UpdateNotificationPreferencesRequest,
): Promise<NotificationPreferences> {
  return patchJson("/api/account/notification-preferences", input, (value) =>
    NotificationPreferences.parse(value),
  );
}
