const assert = require('node:assert/strict');
const sinon = require('sinon');
const config = require('../../../../core/shared/config');
const bsmAdminProxy = require('../../../../core/server/services/bsm-admin-proxy');

// rbtnn 独自の server-side admin proxy のユニットテスト。
// DB/MySQL を使わず、config(config.get) と global fetch を sinon でスタブし、
// 「Admin メンバーの uuid のみが Admin API を呼べる」ことを検証する。
describe('bsm-admin-proxy (unit)', function () {
  const originalConfigGet = config.get.bind(config);
  const adminKey =
    'aaaaaaaaaaaaaaaaaaaaaaaa:bbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbb';

  const state = {
    proxyConfig: {
      adminKey,
      memberUuids: ['admin-uuid-1', 'admin-uuid-2'],
      authorRoleId: 'role-author',
    },
  };

  beforeEach(function () {
    sinon.stub(config, 'get').callsFake((key) => {
      if (key === 'bsmAdminProxy') {
        return state.proxyConfig;
      }
      return originalConfigGet(key);
    });
  });

  afterEach(function () {
    sinon.restore();
  });

  function makeRes() {
    const res = {
      json: sinon.stub(),
      status: sinon.stub(),
    };
    res.status.callsFake(() => res);
    return res;
  }

  function stubFetch(overrides = {}) {
    const jsonBody = overrides.jsonBody || {};
    return sinon.stub(globalThis, 'fetch').resolves({
      ok: overrides.ok !== false,
      status: overrides.status || 200,
      json: async () => jsonBody,
      text: async () => JSON.stringify(jsonBody),
    });
  }

  /**
   * createInvite は Admin API を最大3回叩く（users 照会 → invites 照会 → invites 作成）。
   * URL ごとに応答を差し替えられるスタブ。既定は「未登録・招待なし・作成成功」。
   */
  function stubFetchByUrl({
    user = null,
    invite = null,
    create = { ok: true, status: 201, body: { invites: [{ id: 'i1' }] } },
  } = {}) {
    return sinon.stub(globalThis, 'fetch').callsFake(async (url) => {
      const respond = (ok, status, body) => ({
        ok,
        status,
        json: async () => body,
        text: async () => JSON.stringify(body),
      });
      if (/\/users\//.test(url)) {
        return respond(true, 200, { users: user ? [user] : [] });
      }
      if (/\/invites\/\?/.test(url)) {
        return respond(true, 200, { invites: invite ? [invite] : [] });
      }
      if (/\/invites\/$/.test(url)) {
        return respond(create.ok, create.status, create.body);
      }
      return respond(true, 200, {});
    });
  }

  describe('createPost', function () {
    it('403 for a non-admin member', async function () {
      const req = { member: { uuid: 'someone-else' } };
      const res = makeRes();
      await bsmAdminProxy.createPost(req, res);
      assert.equal(res.status.lastCall.args[0], 403);
      assert.equal(res.json.lastCall.args[0].ok, false);
    });

    it('403 when no member session is present', async function () {
      const req = { member: null };
      const res = makeRes();
      await bsmAdminProxy.createPost(req, res);
      assert.equal(res.status.lastCall.args[0], 403);
    });

    it('400 when body is missing a post', async function () {
      const req = { member: { uuid: 'admin-uuid-1' }, body: {} };
      const res = makeRes();
      await bsmAdminProxy.createPost(req, res);
      assert.equal(res.status.lastCall.args[0], 400);
    });

    it('calls the Admin API with a signed JWT and returns the created post', async function () {
      const fetchStub = stubFetch({ jsonBody: { posts: [{ id: 'post-1', slug: 'x' }] } });
      const req = { member: { uuid: 'admin-uuid-2' }, body: { post: { slug: 'x', title: 'X' } } };
      const res = makeRes();

      await bsmAdminProxy.createPost(req, res);

      assert.equal(res.status.called, false);
      assert.equal(res.json.called, true);
      const payload = res.json.lastCall.args[0];
      assert.equal(payload.ok, true);
      assert.equal(payload.post.id, 'post-1');

      assert.equal(fetchStub.calledOnce, true);
      const [url, opts] = fetchStub.firstCall.args;
      assert.match(url, /\/ghost\/api\/admin\/posts\/$/);
      assert.match(opts.headers.Authorization, /^Ghost \S+$/);
      assert.deepEqual(JSON.parse(opts.body).posts[0], { slug: 'x', title: 'X' });
    });

    it('falls back to a slug lookup when the create response omits the post', async function () {
      // 1st call: create returns 2xx but no posts in the body
      let calls = 0;
      sinon.stub(globalThis, 'fetch').callsFake(async (_url, _opts) => {
        calls += 1;
        if (calls === 1) {
          return { ok: true, status: 201, json: async () => ({}), text: async () => '{}' };
        }
        // 2nd call: slug lookup returns the created post
        return {
          ok: true,
          status: 200,
          json: async () => ({ posts: [{ id: 'post-slug-found', slug: 'x' }] }),
          text: async () => JSON.stringify({ posts: [{ id: 'post-slug-found', slug: 'x' }] }),
        };
      });

      const req = { member: { uuid: 'admin-uuid-1' }, body: { post: { slug: 'x', title: 'X' } } };
      const res = makeRes();
      await bsmAdminProxy.createPost(req, res);

      assert.equal(calls, 2);
      assert.equal(res.json.lastCall.args[0].ok, true);
      assert.equal(res.json.lastCall.args[0].post.id, 'post-slug-found');
    });
  });

  describe('createInvite', function () {
    beforeEach(function () {
      // レート制限はモジュールスコープの Map に溜まるため、テストごとにリセットする。
      bsmAdminProxy.resetInviteRateLimit();
    });

    it('allows a logged-out visitor to create an invite (public form)', async function () {
      // 2026-12-06: `/invite-author/` は公開フォームのため、未ログイン（req.member なし）
      // でも招待を作成できる。以前は 403 で拒否していた。
      const fetchStub = stubFetchByUrl();
      const req = { body: { email: 'visitor@example.com' }, headers: {}, ip: '203.0.113.10' };
      const res = makeRes();

      await bsmAdminProxy.createInvite(req, res);

      assert.equal(res.json.lastCall.args[0].ok, true);
      const createCall = fetchStub.getCalls().find((c) => /\/invites\/$/.test(c.args[0]));
      assert.ok(createCall, 'invites 作成が呼ばれること');
    });

    it('allows a non-admin member to create an invite', async function () {
      const fetchStub = stubFetchByUrl();
      const req = {
        member: { uuid: 'someone-else' },
        body: { email: 'a@b.com' },
        headers: {},
        ip: '203.0.113.11',
      };
      const res = makeRes();

      await bsmAdminProxy.createInvite(req, res);

      assert.equal(res.json.lastCall.args[0].ok, true);
      assert.ok(fetchStub.getCalls().some((c) => /\/invites\/$/.test(c.args[0])));
    });

    it('429 once the per-IP rate limit is exhausted', async function () {
      stubFetchByUrl();
      const req = { body: { email: 'x@example.com' }, headers: {}, ip: '198.51.100.7' };
      // 既定の上限（5回）までは通す。
      for (let i = 0; i < 5; i++) {
        const res = makeRes();
        await bsmAdminProxy.createInvite(req, res);
        assert.equal(res.json.lastCall.args[0].ok, true, `attempt ${i + 1} should pass`);
      }
      const res = makeRes();
      await bsmAdminProxy.createInvite(req, res);
      assert.equal(res.status.lastCall.args[0], 429);
      assert.equal(res.json.lastCall.args[0].reason, 'rate-limited');
    });

    it('applies the rate limit per client IP (X-Forwarded-For)', async function () {
      stubFetchByUrl();
      // 1つの IP で上限まで使い切る。
      for (let i = 0; i < 5; i++) {
        const res = makeRes();
        await bsmAdminProxy.createInvite(
          {
            body: { email: `a${i}@example.com` },
            headers: { 'x-forwarded-for': '192.0.2.1, 10.0.0.1' },
            ip: '10.0.0.1',
          },
          res,
        );
      }
      const blocked = makeRes();
      await bsmAdminProxy.createInvite(
        {
          body: { email: 'more@example.com' },
          headers: { 'x-forwarded-for': '192.0.2.1, 10.0.0.1' },
          ip: '10.0.0.1',
        },
        blocked,
      );
      assert.equal(blocked.status.lastCall.args[0], 429);

      // 別 IP は制限に引っかからない。
      const other = makeRes();
      await bsmAdminProxy.createInvite(
        {
          body: { email: 'other@example.com' },
          headers: { 'x-forwarded-for': '192.0.2.99, 10.0.0.1' },
          ip: '10.0.0.1',
        },
        other,
      );
      assert.equal(other.json.lastCall.args[0].ok, true);
    });

    it('400 for an invalid email', async function () {
      const req = { member: { uuid: 'admin-uuid-1' }, body: { email: 'not-an-email' } };
      const res = makeRes();
      await bsmAdminProxy.createInvite(req, res);
      assert.equal(res.status.lastCall.args[0], 400);
    });

    it('409 when the email already belongs to a registered staff user', async function () {
      const fetchStub = stubFetchByUrl({
        user: { email: 'author@example.com', name: 'Existing', status: 'active' },
      });
      const req = { member: { uuid: 'admin-uuid-1' }, body: { email: 'author@example.com' } };
      const res = makeRes();

      await bsmAdminProxy.createInvite(req, res);

      assert.equal(res.status.lastCall.args[0], 409);
      const body = res.json.lastCall.args[0];
      assert.equal(body.ok, false);
      assert.equal(body.reason, 'already-registered');
      assert.match(body.error, /すでに登録済み/);
      // 招待作成は呼ばれない（users 照会のみ）。
      const urls = fetchStub.getCalls().map((c) => c.args[0]);
      assert.equal(urls.length, 1);
      assert.match(urls[0], /\/users\//);
    });

    it('quotes the email in the NQL filter so a `+` does not break the query', async function () {
      // 回帰防止: クォートなしだと `email:naru+test@gmail.com` が NQL の
      // パースエラーになり、既存ユーザーの検出が失敗していた。
      const fetchStub = stubFetchByUrl();
      const req = {
        member: { uuid: 'admin-uuid-1' },
        body: { email: 'naru123456789+test@gmail.com' },
      };
      const res = makeRes();

      await bsmAdminProxy.createInvite(req, res);

      assert.equal(res.json.lastCall.args[0].ok, true);
      const urls = fetchStub.getCalls().map((c) => c.args[0]);
      const usersUrl = urls.find((u) => /\/users\//.test(u));
      assert.ok(usersUrl, 'users 照会が行われること');
      // encodeURIComponent 後の値に、クォートを含む NQL リテラルが入っていること。
      const decoded = decodeURIComponent(usersUrl.split('filter=')[1].split('&')[0]);
      assert.equal(decoded, "email:'naru123456789+test@gmail.com'");
    });

    it('quotes the email in the invite lookup filter as well', async function () {
      const fetchStub = stubFetchByUrl();
      const req = { member: { uuid: 'admin-uuid-1' }, body: { email: 'a+b+c@example.com' } };
      const res = makeRes();

      await bsmAdminProxy.createInvite(req, res);

      const urls = fetchStub.getCalls().map((c) => c.args[0]);
      const inviteLookup = urls.find((u) => /\/invites\/\?/.test(u));
      assert.ok(inviteLookup, 'invites 照会が行われること');
      const decoded = decodeURIComponent(inviteLookup.split('filter=')[1].split('&')[0]);
      assert.equal(decoded, "email:'a+b+c@example.com'");
    });

    it('calls the Admin API to create an invite for an authorised admin member', async function () {
      const fetchStub = stubFetchByUrl();
      const req = { member: { uuid: 'admin-uuid-1' }, body: { email: 'author@example.com' } };
      const res = makeRes();

      await bsmAdminProxy.createInvite(req, res);

      const body = res.json.lastCall.args[0];
      assert.equal(body.ok, true);
      assert.equal(body.resent, false);

      const createCall = fetchStub.getCalls().find((c) => /\/invites\/$/.test(c.args[0]));
      assert.ok(createCall, 'invites 作成が呼ばれること');
      const sent = JSON.parse(createCall.args[1].body);
      assert.deepEqual(sent.invites[0], { email: 'author@example.com', role_id: 'role-author' });
    });

    it('reports resent=true when a pending invite already exists', async function () {
      stubFetchByUrl({
        invite: { email: 'author@example.com', status: 'sent', expires: 1234567890 },
      });
      const req = { member: { uuid: 'admin-uuid-1' }, body: { email: 'author@example.com' } };
      const res = makeRes();

      await bsmAdminProxy.createInvite(req, res);

      const body = res.json.lastCall.args[0];
      assert.equal(body.ok, true);
      assert.equal(body.resent, true);
      assert.equal(body.previousInvite.status, 'sent');
    });

    it('propagates an Admin API error status', async function () {
      stubFetchByUrl({
        create: { ok: false, status: 422, body: { errors: [{ message: 'nope' }] } },
      });
      const req = { member: { uuid: 'admin-uuid-1' }, body: { email: 'author@example.com' } };
      const res = makeRes();
      await bsmAdminProxy.createInvite(req, res);
      assert.equal(res.status.lastCall.args[0], 422);
      const body = res.json.lastCall.args[0];
      assert.equal(body.ok, false);
      assert.equal(body.reason, 'admin-api-error');
      assert.match(body.error, /nope/);
    });
  });
});
