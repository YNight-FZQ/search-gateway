export interface RequestSummary {
  id: number;
  request_id: string;
  time_ms: number;
  method: string;
  route: string;
  status_code: number | null;
  error_status_code: number | null;
  outcome: 'success' | 'error' | 'aborted';
  duration_ms: number;
  client_ip: string | null;
  authorization: string | null;
  protocol: string | null;
  streaming: number | null;
  error_code: string | null;
  providers: string[];
}

export interface LogPage {
  items: (RequestSummary & { has_preview: boolean })[];
  nextCursor: number | null;
  enabled: boolean;
  bodyEnabled: boolean;
  retentionDays: number;
  dropped: number;
}

export interface BodyPreview {
  text: string;
  format: 'json' | 'markdown';
  truncated: boolean;
}

export interface LogEvent {
  event: string;
  time_ms: number;
  operation?: string;
  provider?: string;
  next_provider?: string;
  outcome?: string;
  status_code?: number;
  upstream_status_code?: number;
  duration_ms?: number;
  key_slot?: number;
  attempt?: number;
  model_round?: number;
  error_code?: string;
  system_error_code?: string;
  cooldown_ms?: number;
  result_count?: number;
  item_count?: number;
  failed_count?: number;
  upstream_stream?: boolean;
  format?: string;
  truncated?: boolean;
}

export interface LogDetail extends RequestSummary {
  events: LogEvent[];
  events_truncated: number;
  request_bytes: number | null;
  decoded_request_bytes: number | null;
  system_error_code: string | null;
  requestPreview: BodyPreview | null;
  responsePreview: BodyPreview | null;
}
