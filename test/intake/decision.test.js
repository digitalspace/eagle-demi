'use strict';

/** decide(): the outcome of each scan result text Defender for Storage writes. */

const test = require('node:test');
const assert = require('node:assert');

const { decide } = require('../../src/intake/decision');

// Coded texts: learn.microsoft.com/azure/defender-for-cloud/understand-malware-scan-results
const RESULTS = [
  ['No threats found', 'clean', null],
  ['Malicious', 'rejected', 'malicious'],
  ['SAM259201: Malicious', 'rejected', 'malicious'],
  ['SAM259201: Scan failed - internal service error.', 'rejected', 'scan-error'],
  ['SAM259207: Scan failed - scan exceeded time limitation.', 'rejected', 'scan-error'],
  ['SAM259210: Scan failed - blob is protected by password.', 'rejected', 'scan-error'],
  ['SAM259211: Scan failed - maximum archive nesting depth exceeded.', 'rejected', 'scan-error'],
  ['SAM259206: Not scanned - blob exceeded the maximum allowed size of 50GB.', 'rejected', 'not-scanned'],
  ['SAM259201: No threats found', 'rejected', 'unknown-result'],
  ['SAM259201: Something new', 'rejected', 'unknown-result'],
  ['Something new: Scan failed', 'rejected', 'unknown-result']
];

for (const [result, status, reason] of RESULTS) {
  test(`"${result}" is ${reason || status}`, () => {
    assert.deepStrictEqual(decide(result), { status, reason });
  });
}
