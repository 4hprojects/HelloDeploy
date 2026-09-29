import assert from 'node:assert/strict';
import { describe, it, beforeEach, afterEach } from 'node:test';
import { generateKeyPairSync } from 'node:crypto';

const { privateKey } = generateKeyPairSync('rsa', {
  modulusLength: 2048,
  privateKeyEncoding: { type: 'pkcs1', format: 'pem' },
  publicKeyEncoding: { type: 'spki', format: 'pem' },
});

process.env.GITHUB_APP_ID = '99999';
process.env.GITHUB_APP_NAME = 'test-app';
process.env.GITHUB_APP_PRIVATE_KEY = privateKey;
// A developer .env may set a PATH, which env.js would otherwise prefer over the
// inline key above.
process.env.GITHUB_APP_PRIVATE_KEY_PATH = '';

const { listBranches } = await import('../../apps/web/src/services/github.service.js');
const { findAuthorizedRepository } =
  await import('../../apps/web/src/services/repository-connect.service.js');

const INSTALLATION_ID = 4242;
const realFetch = globalThis.fetch;

/** Requested URLs, newest last, for asserting what actually went to GitHub. */
let requested = [];

/**
 * Answers the two GitHub endpoints these paths touch: the installation token
 * mint, and whatever resource the code under test asked for.
 */
function stubGitHub({ repositories = [], branches = [] } = {}) {
  requested = [];
  globalThis.fetch = async (url) => {
    requested.push(String(url));
    const body = String(url).includes('/access_tokens')
      ? { token: 'ghs_stub' }
      : String(url).includes('/installation/repositories')
        ? { repositories }
        : branches;
    return { ok: true, status: 200, json: async () => body, text: async () => '' };
  };
}

function repo(fullName) {
  const [ownerLogin, name] = fullName.split('/');
  return {
    id: 1,
    node_id: 'n1',
    full_name: fullName,
    name,
    owner: { login: ownerLogin },
    default_branch: 'main',
    visibility: 'private',
    private: true,
  };
}

describe('authorizing a repository against its installation', () => {
  beforeEach(() => {
    stubGitHub();
  });
  afterEach(() => {
    globalThis.fetch = realFetch;
  });

  it('returns the listing entry for a repository the installation holds', async () => {
    stubGitHub({ repositories: [repo('acme/site')] });

    const authorized = await findAuthorizedRepository(INSTALLATION_ID, 'acme/site');

    assert.equal(authorized.fullName, 'acme/site');
  });

  it('returns null for a repository absent from the listing', async () => {
    stubGitHub({ repositories: [repo('acme/site')] });

    const authorized = await findAuthorizedRepository(INSTALLATION_ID, 'victim/private-app');

    assert.equal(authorized, null);
  });

  it('returns null for a non-string repository name', async () => {
    stubGitHub({ repositories: [repo('acme/site')] });

    const authorized = await findAuthorizedRepository(INSTALLATION_ID, { $ne: null });

    assert.equal(authorized, null);
  });
});

describe('building GitHub API paths from a repository name', () => {
  beforeEach(() => {
    stubGitHub({ branches: [] });
  });
  afterEach(() => {
    globalThis.fetch = realFetch;
  });

  it('builds the plain repository path for a well-formed name', async () => {
    await listBranches(INSTALLATION_ID, 'acme/site');

    const branchesUrl = requested.find((url) => url.includes('/branches'));
    assert.equal(branchesUrl, 'https://api.github.com/repos/acme/site/branches?per_page=100');
  });

  it('refuses a name carrying extra path segments', async () => {
    await assert.rejects(() => listBranches(INSTALLATION_ID, 'acme/site/../../installation'), {
      code: 'INVALID_REPOSITORY_NAME',
    });
  });

  it('refuses a traversal segment that URL encoding would leave intact', async () => {
    await assert.rejects(() => listBranches(INSTALLATION_ID, '../installation'), {
      code: 'INVALID_REPOSITORY_NAME',
    });
  });

  it('sends no request at all when the name is malformed', async () => {
    await listBranches(INSTALLATION_ID, '../installation').catch(() => {});

    assert.equal(requested.length, 0);
  });
});
