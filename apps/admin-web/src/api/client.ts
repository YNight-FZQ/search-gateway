const PREFIX = '/gateway-admin/api';

interface RequestOptions {
  method?: 'GET' | 'POST' | 'PUT' | 'DELETE';
  json?: unknown;
  upload?: { body: Blob | string; type: string };
}

export class AdminError extends Error {
  constructor(public readonly status: number, message: string) {
    super(message);
  }
}

export async function adminRequest<T>(token: string, path: string, { method = 'GET', json, upload }: RequestOptions = {}) {
  const headers = new Headers({ Authorization: 'Bearer ' + token });
  const body = upload ? upload.body : JSON.stringify(json);
  if (body !== undefined) headers.set('Content-Type', upload?.type ?? 'application/json');
  let response: Response;
  try {
    response = await fetch(PREFIX + path, { method, headers, body, cache: 'no-store', redirect: 'error' });
  } catch {
    throw new Error('无法连接网关，请检查连接后重试');
  }
  const data = await response.json().catch(() => null);
  if (!response.ok || !data) {
    throw new AdminError(response.status, data?.error?.message || '后台请求失败，请检查连接');
  }
  return data as T;
}

export function errorMessage(error: unknown) {
  return error instanceof Error ? error.message : '操作失败，请重试';
}

export type WorkspaceRequest = <T>(path: string, options?: RequestOptions) => Promise<T>;
