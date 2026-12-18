import type { SpreadTargetStatus } from '../shared/crm/spread/spreadRules';

export type { SpreadTargetStatus };

export interface AudienceList {
  id: number;
  name: string;
  source_zalo_id: string;
  source_group_ids: string[];
  member_count: number;
  created_at: number;
  updated_at: number;
}

/** global_id is the cross-account token returned by zca-js encryptGlobalID. */
export interface AudienceMember {
  global_id: string;
  display_name: string;
  avatar: string;
  source_uid: string;
  group_ids: string[];
}

export interface SpreadCampaign {
  id: number;
  name: string;
  list_id: number;
  template_message: string;
  /** Photo paths sent with the message (empty = text only). */
  images: string[];
  opt_out_enabled: boolean;
  opt_out_line: string;
  daily_limit: number;
  delay_min: number;
  delay_max: number;
  daily_start_time: string;
  skip_already_sent: boolean;
  status: 'active' | 'paused' | 'done';
  created_at: number;
}

export interface SpreadTarget {
  id: number;
  spread_id: number;
  global_id: string;
  display_name: string;
  status: SpreadTargetStatus;
  claimed_by: string;
  claimed_uid: string;
  claimed_at: number;
  sent_at: number;
  error: string;
}
