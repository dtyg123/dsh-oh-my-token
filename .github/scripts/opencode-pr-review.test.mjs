import assert from 'node:assert/strict';
import test from 'node:test';
import { extractReview, publishReview } from './opencode-pr-review.mjs';

const marker = '<!-- opencode-pr-review -->';
const context = {
  repo: { owner: 'owner', repo: 'repo' },
  serverUrl: 'https://github.com',
  runId: 42,
  payload: { pull_request: { number: 7, head: { sha: 'abcdef123456' } } },
};

function fakeGithub(comments = [], current = { state: 'open', head: { sha: 'abcdef123456' } }) {
  const writes = [];
  const write = async (kind, input) => {
    writes.push({ kind, ...input });
    if (kind === 'create') {
      comments.push({ id: 100 + comments.length, user: { login: 'github-actions[bot]' }, body: input.body });
    } else {
      comments.find((comment) => comment.id === input.comment_id).body = input.body;
    }
    return { data: { html_url: 'https://github.com/owner/repo/pull/7#issuecomment-1' } };
  };
  const github = {
    rest: {
      pulls: { get: async () => ({ data: current }) },
      issues: {
        listComments() {},
        createComment: (input) => write('create', input),
        updateComment: (input) => write('update', input),
      },
    },
    paginate: async (_method, input) => {
      assert.equal(input.issue_number, 7);
      assert.equal(input.per_page, 100);
      return comments;
    },
  };
  return { github, writes };
}

test('extracts the final answer, joins deltas, and excludes tools and reasoning', () => {
  const raw = [
    { type: 'text', part: { messageID: 'first', text: 'I will inspect the diff' } },
    { type: 'tool_use', part: { text: 'tool output' } },
    { type: 'reasoning', part: { text: 'private reasoning' } },
    { type: 'text', part: { messageID: 'final', text: '发现' } },
    { type: 'text', part: { messageID: 'final', text: '问题。' } },
  ].map(JSON.stringify).join('\r\n') + '\n';
  assert.equal(extractReview(raw), '发现问题。');
});

test('rejects empty, malformed, and failed model reports', () => {
  assert.throws(() => extractReview(''), /no review text/);
  assert.throws(() => extractReview('not JSON'));
  assert.throws(() => extractReview('{"type":"error"}'), /returned an error/);
});

test('creates a review comment and does not overwrite a user spoofing the marker', async () => {
  const { github, writes } = fakeGithub([{ id: 1, user: { login: 'someone' }, body: marker }]);
  const url = await publishReview(github, context, '未发现明确问题。 @someone');
  assert.ok(url.includes('issuecomment'));
  assert.equal(writes.length, 1);
  assert.equal(writes[0].kind, 'create');
  assert.equal(writes[0].issue_number, 7);
  assert.ok(writes[0].body.startsWith(marker));
  assert.ok(writes[0].body.includes('abcdef1'));
  assert.ok(writes[0].body.includes('未执行 PR 代码或测试'));
  assert.ok(!writes[0].body.includes('@someone'));
});

test('updates the existing workflow comment instead of adding a duplicate', async () => {
  const { github, writes } = fakeGithub([
    { id: 1, user: { login: 'github-actions[bot]' }, body: 'unrelated comment' },
    { id: 2, user: { login: 'github-actions[bot]' }, body: marker + '\nold review' },
  ]);
  await publishReview(github, context, '更新后的审查');
  assert.equal(writes.length, 1);
  assert.equal(writes[0].kind, 'update');
  assert.equal(writes[0].comment_id, 2);
});

test('does not publish stale results or comment on a closed PR', async () => {
  for (const current of [
    { state: 'open', head: { sha: 'new-sha' } },
    { state: 'closed', head: { sha: 'abcdef123456' } },
  ]) {
    const { github, writes } = fakeGithub([], current);
    assert.equal(await publishReview(github, context, '旧结果'), null);
    assert.equal(writes.length, 0);
  }
});

test('repeated PR pushes keep one comment containing only the latest review', async () => {
  const comments = [];
  const current = { state: 'open', head: { sha: '' } };
  const { github, writes } = fakeGithub(comments, current);
  for (const sha of ['first-sha', 'second-sha', 'latest-sha']) {
    current.head.sha = sha;
    const event = { ...context, payload: { pull_request: { number: 7, head: { sha } } } };
    await publishReview(github, event, 'review for ' + sha);
  }
  assert.deepEqual(writes.map((write) => write.kind), ['create', 'update', 'update']);
  assert.equal(comments.length, 1);
  assert.ok(comments[0].body.includes('review for latest-sha'));
  assert.ok(!comments[0].body.includes('review for first-sha'));
  assert.ok(!comments[0].body.includes('review for second-sha'));
});

test('keeps oversized reports within the GitHub comment limit', async () => {
  const { github, writes } = fakeGithub();
  await publishReview(github, context, '长'.repeat(70000));
  assert.ok(writes[0].body.length < 65536);
  assert.ok(writes[0].body.includes('完整结果请查看工作流 Summary'));
});
