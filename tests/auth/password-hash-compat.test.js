import assert from 'node:assert/strict';
import { describe, it } from 'node:test';

import { hashPassword, verifyPassword } from '@hellodeploy/auth';

// Made by argon2 0.41.1 with the production options (argon2id, m=19456, t=2, p=1).
// Stored user hashes look like this; every argon2 upgrade must keep verifying them.
const HASH_FROM_ARGON2_0_41 =
  '$argon2id$v=19$m=19456,t=2,p=1$/tWNv3v9weAEjBvgFFCLNw$V5WW1+S5vwzZLYSut8HED8TdikIhYY+dMMHyV979DX0';
const FIXTURE_PHRASE = 'hash-compat-fixture-phrase';

describe('password hashes across argon2 upgrades', () => {
  it('verifies a hash stored by argon2 0.41', async () => {
    assert.equal(await verifyPassword(HASH_FROM_ARGON2_0_41, FIXTURE_PHRASE), true);
  });

  it('rejects the wrong phrase against a hash stored by argon2 0.41', async () => {
    assert.equal(await verifyPassword(HASH_FROM_ARGON2_0_41, 'not-the-phrase'), false);
  });

  it('keeps writing argon2id hashes with the production cost settings', async () => {
    const hash = await hashPassword(FIXTURE_PHRASE);
    assert.match(hash, /^\$argon2id\$v=19\$m=19456,t=2,p=1\$/);
  });

  it('verifies a hash it has just written', async () => {
    const hash = await hashPassword(FIXTURE_PHRASE);
    assert.equal(await verifyPassword(hash, FIXTURE_PHRASE), true);
  });
});
