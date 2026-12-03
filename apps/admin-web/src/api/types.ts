export interface GatewayKey {
  id?: string;
  label: string;
  enabled: boolean;
  remark?: string;
  masked?: string;
  secret?: string;
  imported?: boolean;
  usageAdmin?: boolean;
  mcpOnly?: boolean;
  mcpCopyAvailable?: boolean;
  lastStatus?: string | number | null;
  lastAttemptAt?: string | null;
  cooldownUntil?: string | null;
}

export interface Channel {
  id: string;
  enabled: boolean;
  baseUrl: string;
  keyless: boolean;
  hasBaseUrl: boolean;
  allowsKeyless: boolean;
  active: boolean;
  keys: GatewayKey[];
}

export interface Configuration {
  revision: number;
  channels: Channel[];
  gatewayKeys: GatewayKey[];
  mcp: { enabled: boolean; path: string };
}

export interface ImportedKey {
  provider: string;
  secret: string;
  remark: string;
}

export interface McpExport {
  keyId: string;
  secret: string;
  config: Configuration;
}

export interface QuotaWindow {
  scope: string;
  window?: string;
  unit: string;
  remaining?: number | null;
  limit?: number | null;
  used?: number | null;
  plan_credits?: number | null;
  balance?: number | null;
}

export interface QuotaObservation {
  observed_at: string;
  windows: QuotaWindow[];
}

export type QuotaSource = 'headers' | 'endpoint';

export interface QuotaSnapshot {
  revision: number;
  readAt: string;
  sources: Record<string, QuotaSource | null>;
  channels: { quotas: { keyId: string | null; quota: QuotaObservation | null }[] }[];
}

export interface RuntimeStatus {
  startedAt: string;
  upstream: { lastStatus: string | number | null; lastMs: number };
  streamFirstEvent: { count: number; lastMs: number };
  channels: {
    provider: string;
    attempts: number;
    timeouts: number;
    quotaErrors: number;
    fallbacks: number;
    lastSuccessAt?: string | null;
  }[];
}

interface ExchangePreview {
  headers: Record<string, string>;
  body: string;
  truncated: boolean;
}

export interface TestExchange {
  request: ExchangePreview & { method: string; url: string };
  response: (ExchangePreview & { status: number }) | null;
}

export type ChannelTest = {
  elapsedMs: number;
  exchanges: TestExchange[];
} & ({ ok: true; results: number } | { ok: false; status: number; message: string });

export interface Notice {
  text: string;
  kind?: 'success' | 'error';
}
