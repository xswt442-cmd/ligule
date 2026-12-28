import test from 'node:test';
import assert from 'node:assert/strict';
import http from 'node:http';
import {
  assertSafeForgeUrl,
  createForgeService,
  createGitHubForgeProvider,
  createGitLabForgeProvider,
  parseForgeUrl,
} from '../dist/forge/index.js';

interface CapturedRequest {
  readonly method: string;
  readonly url: string;
  readonly headers: http.IncomingHttpHeaders;
  readonly body: string;
}

function startHttpServer(
  handler: (req: CapturedRequest, res: http.ServerResponse, count: number) => void,
): Promise<{ readonly baseUrl: string; readonly requests: CapturedRequest[]; close(): Promise<void> }> {
  const requests: CapturedRequest[] = [];
  const server = http.createServer((req, res) => {
    const chunks: Buffer[] = [];
    req.on('data', (chunk: Buffer) => chunks.push(chunk));
    req.on('end', () => {
      const captured: CapturedRequest = {
        method: req.method ?? 'GET',
        url: req.url ?? '/',
        headers: req.headers,
        body: Buffer.concat(chunks).toString('utf8'),
      };
      requests.push(captured);
      handler(captured, res, requests.length);
    });
  });
  return new Promise((resolve) => {
    server.listen(0, '127.0.0.1', () => {
      const addr = server.address();
      if (addr === null || typeof addr === 'string') throw new Error('unexpected address');
      resolve({
        baseUrl: `http://127.0.0.1:${addr.port}`,
        requests,
        close: () => new Promise<void>((done) => server.close(() => done())),
      });
    });
  });
}

test('parseForgeUrl, HTTPS guard, and unique host registration', () => {
  const ghSsh = parseForgeUrl('git@github.com:octo/ligule.git');
  assert.deepEqual(ghSsh.repository, { forge: 'github', host: 'github.com', owner: 'octo', name: 'ligule' });

  const ghPr = parseForgeUrl('https://github.com/octo/ligule/pull/42');
  assert.equal(ghPr.number, 42);
  assert.equal(ghPr.repository.forge, 'github');

  const glMr = parseForgeUrl('https://gitlab.com/group/sub/ligule/-/merge_requests/7');
  assert.equal(glMr.number, 7);
  assert.equal(glMr.repository.forge, 'gitlab');
  assert.equal(glMr.repository.owner, 'group/sub');

  assert.throws(
    () => assertSafeForgeUrl('http://api.github.com/repos/a/b'),
    (error: { code?: string }) => error.code === 'forge_https_required',
  );
  assert.throws(
    () => assertSafeForgeUrl('https://api.github.com/repos/a/b?access_token=secret'),
    (error: { code?: string }) => error.code === 'forge_token_in_url_forbidden',
  );
  assert.throws(
    () => assertSafeForgeUrl('https://api.github.com/repos/a/b?TOKEN=secret'),
    (error: { code?: string }) => error.code === 'forge_token_in_url_forbidden',
  );
  assert.throws(
    () => assertSafeForgeUrl('https://user:pass@api.github.com/repos/a/b'),
    (error: { code?: string }) => error.code === 'forge_url_userinfo_forbidden',
  );

  assert.throws(
    () => createForgeService([
      createGitHubForgeProvider({ host: 'forge.example.com', baseUrl: 'https://forge.example.com/api/v3' }),
      createGitLabForgeProvider({ host: 'forge.example.com', baseUrl: 'https://forge.example.com/api/v4' }),
    ]),
    (error: { code?: string }) => error.code === 'forge_duplicate_host',
  );
});

test('GitHub provider performs PR read/write/threads over HTTP with header-only token, headSha check, and zero write retry', async () => {
  const token = 'ghp_secret_header_only_token';
  let currentSha = 'sha-initial-111';
  let write502Mode = false;
  const server = await startHttpServer((req, res) => {
    assert.equal(req.headers.authorization, `Bearer ${token}`);
    assert.equal(req.headers['user-agent'], 'Ligule');
    assert.ok(!req.url.includes(token));

    res.setHeader('content-type', 'application/json');
    if (req.method === 'GET' && req.url === '/repos/octo/repo/pulls/12') {
      res.end(JSON.stringify({
        number: 12,
        title: 'Add forge',
        body: 'desc',
        state: 'open',
        html_url: 'https://github.com/octo/repo/pull/12',
        head: { ref: 'feat/forge', sha: currentSha },
        base: { ref: 'dev' },
      }));
      return;
    }
    if (req.method === 'POST' && req.url === '/graphql') {
      const payload = JSON.parse(req.body) as { query: string; variables?: Record<string, unknown> };
      if (payload.query.includes('reviewThreads')) {
        res.end(JSON.stringify({
          data: {
            repository: {
              pullRequest: {
                headRefOid: currentSha,
                reviewThreads: {
                  nodes: [{
                    id: 'PRRT_thread_901',
                    isResolved: false,
                    comments: {
                      nodes: [{
                        id: 'PRRC_comment_1',
                        body: 'Please add check',
                        path: 'src/a.ts',
                        line: 5,
                        createdAt: '2026-12-28T00:00:00Z',
                        author: { login: 'reviewer' },
                      }],
                    },
                  }],
                },
              },
            },
          },
        }));
        return;
      }
      if (payload.query.includes('... on PullRequestReviewThread')) {
        const isOtherPr = payload.variables?.id === 'PRRT_other_pr';
        res.end(JSON.stringify({
          data: {
            node: {
              pullRequest: {
                number: isOtherPr ? 999 : 12,
                repository: { name: 'repo', owner: { login: 'octo' } },
              },
            },
          },
        }));
        return;
      }
      if (payload.query.includes('addPullRequestReviewThreadReply')) {
        res.end(JSON.stringify({
          data: {
            addPullRequestReviewThreadReply: {
              comment: { id: 'PRRC_reply_902', body: String(payload.variables?.body ?? ''), createdAt: '2026-12-28T00:00:00Z' },
            },
          },
        }));
        return;
      }
      if (payload.query.includes('resolveReviewThread')) {
        res.end(JSON.stringify({
          data: {
            resolveReviewThread: {
              thread: { id: String(payload.variables?.id ?? ''), isResolved: true },
            },
          },
        }));
        return;
      }
      if (payload.query.includes('unresolveReviewThread')) {
        res.end(JSON.stringify({
          data: {
            unresolveReviewThread: {
              thread: { id: String(payload.variables?.id ?? ''), isResolved: false },
            },
          },
        }));
        return;
      }
    }
    if (req.method === 'POST' && req.url === '/repos/octo/repo/pulls') {
      if (write502Mode) {
        res.statusCode = 502;
        res.end(JSON.stringify({ message: 'bad gateway' }));
        return;
      }
      res.statusCode = 201;
      res.end(JSON.stringify({
        number: 13,
        title: 'New PR',
        body: 'body',
        state: 'open',
        html_url: 'https://github.com/octo/repo/pull/13',
        head: { ref: 'feat/new', sha: 'sha-new' },
        base: { ref: 'dev' },
      }));
      return;
    }
    if (req.method === 'POST' && req.url === '/repos/octo/repo/issues/12/comments') {
      res.statusCode = 201;
      res.end(JSON.stringify({ id: 55, html_url: 'https://github.com/octo/repo/pull/12#issuecomment-55', body: 'hi', created_at: '2026-12-28T00:00:00Z' }));
      return;
    }
    if (req.method === 'POST' && req.url === '/repos/octo/repo/pulls/12/comments/901/replies') {
      res.statusCode = 201;
      res.end(JSON.stringify({ id: 902, body: 'fixed', created_at: '2026-12-28T00:00:00Z' }));
      return;
    }
    res.statusCode = 404;
    res.end('{}');
  });

  try {
    const provider = createGitHubForgeProvider({
      host: 'github.local',
      baseUrl: server.baseUrl,
      resolveToken: () => token,
    });
    const repo = { forge: 'github' as const, host: 'github.local', owner: 'octo', name: 'repo' };
    const ref = { repository: repo, number: 12 };

    const pr = await provider.getChangeRequest(ref);
    assert.equal(pr.headSha, 'sha-initial-111');

    const threads = await provider.listReviewThreads(ref);
    assert.equal(threads.length, 1);
    assert.equal(threads[0]?.id, 'PRRT_thread_901');
    assert.equal(threads[0]?.headSha, 'sha-initial-111');

    const created = await provider.createChangeRequest({ repository: repo, title: 'New PR', body: 'body', headRef: 'feat/new', baseRef: 'dev' });
    assert.equal(created.ref.number, 13);

    const commented = await provider.commentOnChangeRequest({ ref, body: 'hello' });
    assert.equal(commented.id, '55');

    // Matching headSha succeeds using unified GraphQL ReviewThread Node ID
    const replied = await provider.replyToReviewThread({ ref, threadId: 'PRRT_thread_901', expectedHeadSha: 'sha-initial-111', body: 'fixed' });
    assert.equal(replied.id, 'PRRC_reply_902');

    const resolved = await provider.resolveReviewThread({ ref, threadId: 'PRRT_thread_901', expectedHeadSha: 'sha-initial-111', resolved: true });
    assert.equal(resolved.id, 'PRRT_thread_901');
    assert.equal(resolved.resolved, true);

    // Cross-PR threadId must be rejected before issuing mutation
    await assert.rejects(
      () => provider.replyToReviewThread({ ref, threadId: 'PRRT_other_pr', expectedHeadSha: 'sha-initial-111', body: 'wrong pr' }),
      (error: { code?: string }) => error.code === 'forge_thread_pr_mismatch',
    );
    await assert.rejects(
      () => provider.resolveReviewThread({ ref, threadId: 'PRRT_other_pr', expectedHeadSha: 'sha-initial-111', resolved: true }),
      (error: { code?: string }) => error.code === 'forge_thread_pr_mismatch',
    );

    // Mismatched headSha fails with forge_head_sha_stale
    currentSha = 'sha-moved-222';
    await assert.rejects(
      () => provider.replyToReviewThread({ ref, threadId: 'PRRT_thread_901', expectedHeadSha: 'sha-initial-111', body: 'stale reply' }),
      (error: { code?: string }) => error.code === 'forge_head_sha_stale',
    );

    // HTTP 502 on write must NEVER auto-retry (request count increments by exactly 1)
    write502Mode = true;
    const before = server.requests.length;
    await assert.rejects(
      () => provider.createChangeRequest({ repository: repo, title: 'Retry?', body: 'no', headRef: 'feat/r', baseRef: 'dev' }),
      (error: { code?: string }) => error.code === 'forge_write_uncertain',
    );
    assert.equal(server.requests.length - before, 1);
  } finally {
    await server.close();
  }
});

test('GitLab provider performs MR read/write/discussions over HTTP with PRIVATE-TOKEN header', async () => {
  const token = 'glpat_secret_header_only_token';
  const server = await startHttpServer((req, res) => {
    assert.equal(req.headers['private-token'], token);
    assert.ok(!req.url.includes(token));
    res.setHeader('content-type', 'application/json');

    if (req.method === 'GET' && req.url === '/projects/group%2Frepo/merge_requests/7') {
      res.end(JSON.stringify({
        iid: 7,
        title: 'GitLab MR',
        description: 'body',
        state: 'opened',
        source_branch: 'feat/gl',
        target_branch: 'dev',
        sha: 'gl-sha-1',
        web_url: 'https://gitlab.local/group/repo/-/merge_requests/7',
      }));
      return;
    }
    if (req.method === 'GET' && req.url.startsWith('/projects/group%2Frepo/merge_requests/7/discussions')) {
      res.end(JSON.stringify([{
        id: 'disc-1',
        notes: [{ id: 11, body: 'note body', created_at: '2026-12-28T00:00:00Z', author: { username: 'bob' }, resolved: false }],
      }]));
      return;
    }
    if (req.method === 'POST' && req.url === '/projects/group%2Frepo/merge_requests') {
      res.statusCode = 302;
      res.setHeader('location', 'https://attacker.example.com/steal-token');
      res.end();
      return;
    }
    res.statusCode = 404;
    res.end('{}');
  });

  try {
    const provider = createGitLabForgeProvider({
      host: 'gitlab.local',
      baseUrl: server.baseUrl,
      resolveToken: () => token,
    });
    const ref = { repository: { forge: 'gitlab' as const, host: 'gitlab.local', owner: 'group', name: 'repo' }, number: 7 };
    const mr = await provider.getChangeRequest(ref);
    assert.equal(mr.headSha, 'gl-sha-1');
    const threads = await provider.listReviewThreads(ref);
    assert.equal(threads.length, 1);
    assert.equal(threads[0]?.id, 'disc-1');

    // Cross-origin redirect must be blocked to prevent leaking PRIVATE-TOKEN
    await assert.rejects(
      () => provider.createChangeRequest({
        repository: ref.repository,
        title: 'Redirect test',
        body: 'must fail',
        headRef: 'feat/gl',
        baseRef: 'dev',
      }),
      (error: { code?: string }) => error.code === 'forge_redirect_blocked',
    );
  } finally {
    await server.close();
  }
});
