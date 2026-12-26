import assert from 'node:assert/strict';
import test from 'node:test';
import { redactMemoryText } from '../dist/memory/redact.js';
import { hasCode } from './helpers/assertions.ts';

test('redactMemoryText removes API keys, GitHub tokens, Slack tokens, Bearer, Basic, URL passwords, PEM keys, and secret env vars', () => {
  const fakeOpenAi = ['sk', 'proj', '1234567890abcdefghij'].join('-');
  const fakeGemini = ['AIzaSyA', '1234567890abcdefg'].join('');
  const fakeGithub = ['ghp', '1234567890abcdefghijklmnop'].join('_');
  const fakeSlack = ['xoxb', '1234567890', 'abcdefgh'].join('-');
  const fakeBearer = ['eyJhbGciOiJIUzI1NiIsInR5cCI6IkpXVCJ9'].join('');
  const fakeBasic = ['dXNlcjpwYXNz'].join('');
  const fakePemBegin = ['-----BEGIN', 'RSA', 'PRIVATE KEY-----'].join(' ');
  const fakePemEnd = ['-----END', 'RSA', 'PRIVATE KEY-----'].join(' ');
  const input = [
    `OpenAI key: ${fakeOpenAi}`,
    `Gemini key: ${fakeGemini}`,
    `GitHub token: ${fakeGithub}`,
    `Slack token: ${fakeSlack}`,
    `Header: Bearer ${fakeBearer}`,
    `Auth: Basic ${fakeBasic}`,
    `Repo: https://alice:supersecret@git.example.com/org/repo.git`,
    `OPENAI_API_KEY="my-secret-value"`,
    `DB_PASSWORD=topsecretpass`,
    `${fakePemBegin}\nMIIEpAIBAAKCAQEA\n${fakePemEnd}`,
    'Keep normal text: build with pnpm run build',
  ].join('\n');

  const result = redactMemoryText(input);
  assert.equal(result.text.includes(fakeOpenAi), false);
  assert.equal(result.text.includes(fakeGemini), false);
  assert.equal(result.text.includes(fakeGithub), false);
  assert.equal(result.text.includes(fakeSlack), false);
  assert.equal(result.text.includes(fakeBearer), false);
  assert.equal(result.text.includes(fakeBasic), false);
  assert.equal(result.text.includes('supersecret'), false);
  assert.equal(result.text.includes('my-secret-value'), false);
  assert.equal(result.text.includes('topsecretpass'), false);
  assert.equal(result.text.includes('MIIEpAIBAAKCAQEA'), false);
  assert.match(result.text, /\[REDACTED:api_key\]/);
  assert.match(result.text, /\[REDACTED:bearer_token\]/);
  assert.match(result.text, /\[REDACTED:basic_auth\]/);
  assert.match(result.text, /\[REDACTED:url_credentials\]/);
  assert.match(result.text, /\[REDACTED:secret_env\]/);
  assert.match(result.text, /\[REDACTED:private_key\]/);
  assert.match(result.text, /Keep normal text: build with pnpm run build/);
  assert.ok(result.redactedCount >= 10);
});

test('redactMemoryText fails closed on invalid non-string input', () => {
  assert.throws(() => redactMemoryText(null as unknown as string), (err) => hasCode(err, 'memory_redaction_failed'));
});
