export type WatchStatus = 'unwatched' | 'watched' | 'watch_later';
export type SavedMediaType = 'reel' | 'post';
export type SavedCollectionSource = 'instagram' | 'bot';
export type ReminderDeliveryStatus =
  | 'idle'
  | 'scheduled'
  | 'due'
  | 'dispatching'
  | 'delivered'
  | 'window_blocked'
  | 'retry_scheduled'
  | 'failed'
  | 'ambiguous';

export type WebhookEventStatus = 'pending' | 'processing' | 'processed' | 'failed' | 'dead_letter';

export interface WebhookEventRecord {
  id: string;
  event_key: string;
  object_type: string;
  sender_id?: string | null;
  message_id?: string | null;
  payload: unknown;
  status: WebhookEventStatus;
  attempts: number;
  next_attempt_at: string;
  claimed_at?: string | null;
  claim_expires_at?: string | null;
  claim_token?: string | null;
  last_error?: string | null;
  processed_at?: string | null;
  seq?: number;
  created_at: string;
  updated_at: string;
}

export interface WebhookOperationCheckpoint {
  op_id: string;
  sender_id: string;
  state_mutated: boolean;
  mutation_committed_at?: string | null;
  pending_replies?: Record<string, unknown> | null;
  reply_expires_at?: string | null;
  created_at: string;
  updated_at: string;
}

export interface VaultOtpRecord {
  code_hash: string;
  issuance_id: string;
  principal_key: string;
  role: 'admin' | 'user';
  sender_id?: string | null;
  expires_at: string;
  created_at: string;
  prev_code_hash?: string | null;
  prev_issuance_id?: string | null;
  prev_role?: 'admin' | 'user' | null;
  prev_sender_id?: string | null;
  prev_expires_at?: string | null;
}

export interface VaultTokenRevocationRecord {
  sender_id: string;
  revoked_at: string;
  updated_at: string;
}

export interface VaultRateLimitRecord {
  bucket_key: string;
  attempt_count: number;
  reset_at: string;
  updated_at: string;
}

export interface VaultRateLimitAttemptRecord {
  id: string;
  bucket_key: string;
  expires_at: string;
  created_at: string;
}

export interface Creator {
  id: string;
  instagram_user_id: string;
  username: string;
  display_name?: string | null;
  profile_picture_url?: string | null;
  created_at: string;
  updated_at: string;
  saved_count?: number;
}

export interface SavedReel {
  id: string;
  instagram_media_id: string;
  shortcode: string;
  reel_url: string;
  media_type?: SavedMediaType;
  creator_id: string;
  caption?: string | null;
  thumbnail_url?: string | null;
  taken_at: string;
  saved_at?: string | null;
  first_detected_at: string;
  effective_saved_at?: string | null;
  save_order_rank: number;
  watch_status: WatchStatus;
  duration_seconds?: number | null;
  reminder_interval_hours?: number | null;
  reminder_interval_seconds?: number | null;
  reminders_sent_count?: number;
  last_reminded_at?: string | null;
  next_reminder_at?: string | null;
  schedule_revision?: string | number;
  awaiting_reminder_choice_until?: string | null;
  reminder_delivery_status?: ReminderDeliveryStatus | null;
  reminder_claim_token?: string | null;
  reminder_claimed_at?: string | null;
  reminder_claim_expires_at?: string | null;
  reminder_attempt_count?: number | null;
  reminder_last_error_category?: string | null;
  reminder_last_error?: string | null;
  is_saved_on_instagram?: boolean;
  instagram_sender_id?: string | null;
  is_staging_test?: boolean;
  encrypted_note?: string | null;
  is_unavailable: boolean;
  created_at: string;
  updated_at: string;
  creator?: Creator;
}

export type DateFilterPreset =
  'all' | 'today' | 'yesterday' | '7d' | '30d' | '3m' | '6m' | 'year' | 'custom';

export interface ReelQueryFilters {
  creatorId?: string;
  instagramSenderId?: string | null;
  datePreset?: DateFilterPreset;
  startDate?: string;
  endDate?: string;
  watchStatus?: WatchStatus | 'all';
  mediaType?: SavedMediaType | 'all';
  source?: SavedCollectionSource | 'all';
  search?: string;
  sortBy?: 'newest_saved' | 'oldest_saved' | 'newest_published' | 'oldest_published';
  page?: number;
  limit?: number;
}

export interface LibraryStats {
  totalReels: number;
  savedOnInstagramCount: number;
  botSentCount: number;
  reelsCount: number;
  postsCount: number;
  totalCreators: number;
  savedThisWeek: number;
  savedThisMonth: number;
  unwatchedCount: number;
  watchedCount: number;
  watchLaterCount: number;
  topCreators: {
    id: string;
    username: string;
    display_name?: string | null;
    profile_picture_url?: string | null;
    count: number;
  }[];
}

export interface RawInstagramSavedItem {
  media: {
    id: string;
    code: string;
    taken_at: number;
    product_type?: string;
    media_type?: number;
    caption?: { text: string };
    user: {
      pk: string | number;
      username: string;
      full_name?: string;
      profile_pic_url?: string;
    };
    image_versions2?: {
      candidates?: { url: string; width: number; height: number }[];
    };
    video_duration?: number;
  };
}

export type Result<T, E = Error> = { success: true; data: T } | { success: false; error: E };

export type NotificationTokenType = 'notification_messages' | 'one_time_notif';
export type NotificationTokenStatus = 'ACTIVE' | 'USED' | 'EXPIRED' | 'REVOKED';

export interface SenderNotificationToken {
  id: string;
  instagram_sender_id: string;
  token: string;
  token_type: NotificationTokenType;
  payload?: string | null;
  frequency?: string | null;
  status: NotificationTokenStatus;
  expires_at?: string | null;
  last_used_at?: string | null;
  created_at: string;
  updated_at: string;
}

export function ok<T>(data: T): Result<T, never> {
  return { success: true, data };
}

export function err<E>(error: E): Result<never, E> {
  return { success: false, error };
}

export interface BatchReelsResult {
  newlyImported: number;
  alreadyPresent: number;
  savedAtBackfilled: number;
  promotedToSaved: number;
  failedCount: number;
  failedShortcodes: string[];
}

export interface CalendarExportToken {
  token_hash: string;
  saved_reel_id: string;
  instagram_sender_id: string;
  reminder_target_at: string;
  timezone: string;
  event_uid: string;
  schedule_revision?: string | number;
  revoked_at: string | null;
  expires_at: string;
  created_at: string;
}
