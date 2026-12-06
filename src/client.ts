// The API this process should call: API_BASE_URL when set, otherwise this host on the same PORT
// the server reads, so the CLI inside the container follows a non-default PORT.
export function apiBaseUrl(env: NodeJS.ProcessEnv = process.env): string {
  return (env.API_BASE_URL || `http://127.0.0.1:${env.PORT || 8080}`).replace(/\/$/, '');
}

export async function apiRequest(path: string, body?: unknown, method?: string): Promise<any> {
  const token = process.env.API_TOKEN;
  if (!token) throw new Error('API_TOKEN is required');
  const url = apiBaseUrl();
  const response = await fetch(`${url}${path}`, {
    method: method || (body === undefined ? 'GET' : 'POST'),
    headers: { authorization: `Bearer ${token}`, 'content-type': 'application/json' },
    body: body === undefined ? undefined : JSON.stringify(body), signal: AbortSignal.timeout(600000),
  });
  const data = await response.json();
  if (!response.ok) throw new Error(`Family Brief API: HTTP ${response.status}. ${data.error || ''}`);
  return data;
}
