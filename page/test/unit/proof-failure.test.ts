// The page's account of a failed proof (src/proof-failure.ts), from the errors midnight-js's proof provider throws.

import assert from 'node:assert/strict';
import { test } from 'node:test';

import { ProofServerError } from '@midnight-ntwrk/midnight-js-types';

import { describeProofFailure } from '../../src/proof-failure.ts';

const SERVER = 'https://proof-server.preview.midnight.network';
const HOUR = 60 * 60 * 1000;
const url = `${SERVER}/prove`;

/** What makeHttpRequest throws when fetch itself fails, with `cause` the browser's own error. */
const noAnswer = (cause: unknown) => new ProofServerError(`Proof Server request failed: url="${url}"`, undefined, { cause });
const answered = (status: number) => new ProofServerError(`Failed Proof Server response: url="${url}", code="${status}", status=""`, status);

test('a gateway error page without CORS headers reads as a failure with no answer, and says what it looks like', () => {
  const f = describeProofFailure(noAnswer(new TypeError('Failed to fetch')), SERVER, 'withdraw_shielded_with_evm_k256', HOUR);
  assert.match(f.message, /proof request for withdraw_shielded_with_evm_k256 to proof-server\.preview\.midnight\.network failed/);
  assert.match(f.message, /CORS error/);
  assert.match(f.message, /about 570 MB/);
  assert.match(f.message, /http:\/\/localhost:6300/);
  assert.equal(f.dockerLine, 'docker run --rm -p 127.0.0.1:6300:6300 midnightntwrk/proof-server:9.0.2');
});

test('the page\'s own time limit is named, in minutes', () => {
  const timeout = new DOMException('signal timed out', 'TimeoutError');
  const f = describeProofFailure(noAnswer(timeout), SERVER, 'withdraw_shielded_with_evm_k256', HOUR);
  assert.match(f.message, /had not answered the proof of withdraw_shielded_with_evm_k256 after 60 minutes/);
});

test('an HTTP status is read from the error, from a cause, or from the redacted message midnight-js passes on', () => {
  assert.match(describeProofFailure(answered(502), SERVER, 'withdraw_shielded_with_evm_k256', HOUR).message, /gateway in front of .* gave up .*HTTP 502.*570 MB/);
  const wrapped = new Error('proveTx rejected the transaction', { cause: answered(500) });
  assert.match(describeProofFailure(wrapped, SERVER, 'register', HOUR).message, /failed while proving register \(HTTP 500\)\. Proof servers before 9\.0\.2/);
  const redacted = new Error('proveTx rejected', { cause: new Error('ProofServerError: Failed Proof Server response: url="<redacted>", code="403", status=""') });
  assert.match(describeProofFailure(redacted, SERVER, 'register', HOUR).message, /refused the proof request for register as too large \(HTTP 403\)/);
});

test('only a withdrawal is said to carry a large prover key', () => {
  assert.doesNotMatch(describeProofFailure(answered(502), SERVER, 'append_inbox_with_evm_k256', HOUR).message, /570 MB/);
});
