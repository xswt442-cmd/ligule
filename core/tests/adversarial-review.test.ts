import test from 'node:test';
import assert from 'node:assert/strict';
import http from 'node:http';
import { mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { parseAdversarialReviewReply, runAdversarialReview } from '../dist/host/adversarial-review.js';
import { createChatCompletionsProvider } from '../dist/model/chat-completions.js';
import { discoverTemplates, expandTemplate, findTemplate, templateDirectories } from '../dist/kernel/templates.js';

interface RecordedRequest {
  readonly messages: readonly { readonly role: string; readonly content: string }[];
}

function startSseModelServer(
  handler: (req: RecordedRequest, callIndex: number) => { readonly text: string; readonly promptTokens: number; readonly completionTokens: number },
): Promise<{ readonly url: string; readonly requests: RecordedRequest[]; close(): Promise<void> }> {
  const requests: RecordedRequest[] = [];
  let callIndex = 0;
  const server = http.createServer((req, res) => {
    const chunks: Buffer[] = [];
    req.on('data', (chunk: Buffer) => chunks.push(chunk));
    req.on('end', () => {
      const parsed = JSON.parse(Buffer.concat(chunks).toString('utf8')) as RecordedRequest;
      requests.push(parsed);
      const reply = handler(parsed, callIndex++);
      res.writeHead(200, { 'content-type': 'text/event-stream' });
      const delta = JSON.stringify({
        choices: [{ index: 0, delta: { content: reply.text }, finish_reason: null }],
      });
      const finish = JSON.stringify({
        choices: [{ index: 0, delta: {}, finish_reason: 'stop' }],
        usage: {
          prompt_tokens: reply.promptTokens,
          completion_tokens: reply.completionTokens,
          total_tokens: reply.promptTokens + reply.completionTokens,
        },
      });
      res.write(`data: ${delta}\n\n`);
      res.write(`data: ${finish}\n\n`);
      res.write('data: [DONE]\n\n');
      res.end();
    });
  });
  return new Promise((resolve) => {
    server.listen(0, '127.0.0.1', () => {
      const address = server.address();
      if (address === null || typeof address === 'string') {
        throw new Error('unexpected server address');
      }
      resolve({
        url: `http://127.0.0.1:${address.port}/v1`,
        requests,
        close: () => new Promise<void>((done) => server.close(() => done())),
      });
    });
  });
}

test('shipped /grill template is discovered and expands arguments', async () => {
  const tempRoot = mkdtempSync(join(tmpdir(), 'ligule-grill-'));
  try {
    const registry = await discoverTemplates(templateDirectories(tempRoot, tempRoot));
    const grill = findTemplate(registry, 'grill');
    assert.ok(grill, 'expected shipped grill template to be discovered');
    assert.equal(grill.layer, 'shipped');
    const expanded = await expandTemplate(grill, 'design auth refresh flow');
    assert.ok(expanded.text.includes('design auth refresh flow'));
    assert.ok(expanded.text.includes('questions'));
  } finally {
    rmSync(tempRoot, { recursive: true, force: true });
  }
});

test('parseAdversarialReviewReply rejects invalid JSON or missing required fields (fail-closed)', () => {
  assert.throws(
    () => parseAdversarialReviewReply('not json at all'),
    (error: { code?: string }) => error.code === 'adversarial_review_reply_invalid',
  );
  assert.throws(
    () => parseAdversarialReviewReply(JSON.stringify({
      findings: [{ id: 'f1', severity: 'critical', summary: 'x', problem: 'y', fix: 'z', riskIfSkipped: 'w' }],
    })),
    (error: { code?: string }) => error.code === 'adversarial_review_reply_invalid',
  );
});

test('runAdversarialReview uses isolated fresh reviewer over HTTP, forwards dismissedFindings, and tracks reviewer usage', async () => {
  const mainServer = await startSseModelServer(() => ({
    text: 'MAIN_CHAT_SECRET_HISTORY',
    promptTokens: 10,
    completionTokens: 5,
  }));
  const reviewerServer = await startSseModelServer((_req, index) => {
    if (index === 0) {
      return {
        text: JSON.stringify({
          findings: [
            {
              id: 'bug-1',
              severity: 'must_fix',
              file: 'src/auth.ts',
              line: 42,
              summary: 'Missing null guard',
              problem: 'token may be undefined',
              fix: 'check token before decoding',
              riskIfSkipped: 'runtime crash',
            },
            {
              id: 'nit-1',
              severity: 'nit',
              summary: 'Rename local variable',
              problem: 'short name t',
              fix: 'rename to token',
              riskIfSkipped: 'slightly harder to read',
            },
          ],
        }),
        promptTokens: 120,
        completionTokens: 45,
      };
    }
    return {
      text: JSON.stringify({ findings: [] }),
      promptTokens: 130,
      completionTokens: 12,
    };
  });

  const usageRecords: { purpose: string; input: number | null; output: number | null }[] = [];
  const previousKey = process.env.TEST_REVIEWER_API_KEY;
  process.env.TEST_REVIEWER_API_KEY = 'test-reviewer-secret';
  try {
    const reviewerProvider = createChatCompletionsProvider({
      baseUrl: reviewerServer.url,
      model: 'reviewer-model',
      apiKeyEnv: 'TEST_REVIEWER_API_KEY',
    });

    const result = await runAdversarialReview({
      objective: 'Add token validation guard',
      initialDiff: '+ decode(token)\n',
      testSummary: '1 passed, 0 failed',
      maxRounds: 4,
      provider: () => reviewerProvider,
      onUsage(event) {
        if (event !== null) {
          usageRecords.push({
            purpose: event.purpose,
            input: event.input,
            output: event.output,
          });
        }
      },
      async resolveFindings(findings, round) {
        assert.equal(round, 1);
        assert.equal(findings.length, 2);
        return {
          resolutions: [
            { id: 'bug-1', action: 'fixed' },
            { id: 'nit-1', action: 'rejected', reason: 'Matches surrounding naming style', evidence: 'lines 38-41' },
          ],
          nextDiff: '+ if (!token) throw new Error("missing");\n+ decode(token)\n',
          nextTestSummary: '2 passed, 0 failed',
        };
      },
    });

    assert.equal(result.converged, true);
    assert.equal(result.roundsCompleted, 2);
    assert.equal(result.unresolvedFindings.length, 0);
    assert.equal(result.dismissedFindings.length, 1);
    assert.equal(result.dismissedFindings[0]?.id, 'nit-1');

    // Main server was never touched; reviewer received zero main-agent history
    assert.equal(mainServer.requests.length, 0);
    assert.equal(reviewerServer.requests.length, 2);
    for (const req of reviewerServer.requests) {
      assert.equal(req.messages.filter((m) => m.role === 'user').length, 1);
      const joined = req.messages.map((m) => m.content).join('\n');
      assert.ok(!joined.includes('MAIN_CHAT_SECRET_HISTORY'));
    }
    // Round 2 includes dismissedFindings from round 1
    const round2Content = reviewerServer.requests[1]!.messages.map((m) => m.content).join('\n');
    assert.ok(round2Content.includes('nit-1'));
    assert.ok(round2Content.includes('Matches surrounding naming style'));

    // Usage is tracked independently as purpose: 'reviewer'
    assert.equal(usageRecords.length, 2);
    assert.ok(usageRecords.every((entry) => entry.purpose === 'reviewer'));
    assert.equal(usageRecords[0]?.input, 120);
    assert.equal(usageRecords[1]?.output, 12);
  } finally {
    if (previousKey === undefined) delete process.env.TEST_REVIEWER_API_KEY;
    else process.env.TEST_REVIEWER_API_KEY = previousKey;
    await mainServer.close();
    await reviewerServer.close();
  }
});

test('runAdversarialReview stops at maxRounds and returns unresolved must_fix findings', async () => {
  const result = await runAdversarialReview({
    objective: 'Always failing check',
    initialDiff: '+ bad()\n',
    maxRounds: 2,
    provider: () => ({
      async *stream() {
        yield {
          type: 'text' as const,
          text: JSON.stringify({
            findings: [{
              id: 'persistent-bug',
              severity: 'must_fix',
              summary: 'Still broken',
              problem: 'bad() throws',
              fix: 'fix bad()',
              riskIfSkipped: 'failure',
            }],
          }),
        };
        yield { type: 'finish' as const, reason: 'stop' as const };
      },
    }),
    async resolveFindings() {
      return {
        resolutions: [{ id: 'persistent-bug', action: 'fixed' }],
        nextDiff: '+ bad2()\n',
      };
    },
  });

  assert.equal(result.converged, false);
  assert.equal(result.roundsCompleted, 2);
  assert.equal(result.unresolvedFindings.length, 1);
  assert.equal(result.unresolvedFindings[0]?.id, 'persistent-bug');
});

test('runAdversarialReview fails closed on tool-call events or missing finish event', async () => {
  await assert.rejects(
    () => runAdversarialReview({
      objective: 'Reject tool calls',
      initialDiff: '+ a()\n',
      provider: () => ({
        async *stream() {
          yield { type: 'tool-call' as const, id: 'c1', name: 'exec', args: { cmd: 'whoami' } };
          yield { type: 'finish' as const, reason: 'tool_calls' as const };
        },
      }),
    }),
    (error: { code?: string }) => error.code === 'adversarial_review_tool_call_forbidden',
  );

  await assert.rejects(
    () => runAdversarialReview({
      objective: 'Reject incomplete stream',
      initialDiff: '+ a()\n',
      provider: () => ({
        async *stream() {
          yield { type: 'text' as const, text: '{"findings":[]}' };
        },
      }),
    }),
    (error: { code?: string }) => error.code === 'adversarial_review_incomplete',
  );
});
