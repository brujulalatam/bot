import { describe, expect, it } from 'vitest';
import { emptyState, encodeState } from '@/dashboard/state';
import { parseRecord } from '@/ledger/stellar';
import { ledgerEntryFor, ledgerKey, stateDigest } from '@/ledger/types';

describe('ledger keys and entries', () => {
  it('derives a private, case-insensitive key per pull request', () => {
    const key = ledgerKey({ owner: 'Acme', repo: 'App', number: 7 }, 'secret');
    expect(key).toHaveLength(32);
    expect(key.equals(ledgerKey({ owner: 'acme', repo: 'app', number: 7 }, 'secret'))).toBe(true);
    expect(key.equals(ledgerKey({ owner: 'acme', repo: 'app', number: 8 }, 'secret'))).toBe(false);
    expect(key.equals(ledgerKey({ owner: 'acme', repo: 'app', number: 7 }, 'other'))).toBe(false);
    expect(key.toString('hex')).not.toContain(Buffer.from('acme').toString('hex'));
  });

  it('summarizes the state for the contract', () => {
    const state = emptyState();
    expect(ledgerEntryFor(state, 'token', 'not-a-sha')).toEqual({
      digest: stateDigest('token'),
      head: '0'.repeat(40),
      verdict: 0,
      openFindings: 0,
    });

    state.review = {
      sha: 'a'.repeat(40),
      at: '',
      verdict: 'request_changes',
      summary: '',
      findings: [
        { status: 'open' },
        { status: 'applied' },
        { status: 'open' },
      ] as never,
      resolvedSinceLast: 0,
      checks: [],
      usage: null,
      error: null,
      note: null,
    };
    const token = encodeState(state, 'secret');
    expect(ledgerEntryFor(state, token, 'A'.repeat(40))).toEqual({
      digest: stateDigest(token),
      head: 'a'.repeat(40),
      verdict: 3,
      openFindings: 2,
    });
  });
});

describe('parseRecord', () => {
  it('decodes the contract struct as the SDK returns it', () => {
    expect(
      parseRecord({
        seq: 4n,
        digest: Buffer.alloc(32, 1),
        head: Buffer.alloc(20, 2),
        verdict: 2,
        open_findings: 1,
        ledger: 123,
        timestamp: 1_800_000_000n,
      }),
    ).toEqual({ seq: 4, digest: '01'.repeat(32), head: '02'.repeat(20), verdict: 2, openFindings: 1 });
  });

  it('rejects anything else', () => {
    expect(() => parseRecord(null)).toThrow();
    expect(() => parseRecord({ seq: 1n, digest: Buffer.alloc(31), head: Buffer.alloc(20) })).toThrow();
  });
});
