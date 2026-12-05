import test from 'node:test';
import assert from 'node:assert/strict';
import { apiBaseUrl } from '../src/client.js';

test('apiBaseUrl: explicit URL wins, otherwise the server PORT on loopback', () => {
  const cases: Array<[NodeJS.ProcessEnv, string]> = [
    [{}, 'http://127.0.0.1:8080'],
    [{ PORT: '8081' }, 'http://127.0.0.1:8081'],
    [{ PORT: '' }, 'http://127.0.0.1:8080'],
    [{ API_BASE_URL: 'http://api.internal:9000' }, 'http://api.internal:9000'],
    [{ API_BASE_URL: 'http://api.internal:9000/', PORT: '8081' }, 'http://api.internal:9000'],
    [{ API_BASE_URL: '', PORT: '8081' }, 'http://127.0.0.1:8081'],
  ];
  for (const [env, expected] of cases) assert.equal(apiBaseUrl(env), expected, JSON.stringify(env));
});
