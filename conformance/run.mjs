#!/usr/bin/env node
// Runs live-relay/conformance/cases.json against a relay URL (live-report-v1 §5).
// Usage: node run.mjs <baseUrl> [--relaxed-headers] [--cases weather-cases.json] [--invite <code> [--revoked-invite <code>]]
//        e.g. node run.mjs http://localhost:8787 --invite <code>   (the Worker relay needs an invite to open mailboxes)
//        node run.mjs <baseUrl> --cases plan-link-cases.json --invite <code> [--revoked-invite <code>]   (plan-link-v1)
//        node run.mjs <baseUrl> --cases pairing-cases.json --invite <code>   (pairing-v1)
// Exit code 0 only when every case that does not need a virtual clock passes. Each case uses fresh random ids.
import { readFileSync } from 'node:fs';
import { createHash, randomBytes } from 'node:crypto';
import { fileURLToPath } from 'node:url';
import { dirname, join } from 'node:path';

const base = (process.argv[2] ?? '').replace(/\/$/, '');
// Apps Script cannot set response headers (live-report-v1 §5); --relaxed-headers skips the header checks for it.
const relaxedHeaders = process.argv.includes('--relaxed-headers');
if (!/^https?:\/\/.+/.test(base)) {
  console.error('usage: node run.mjs <baseUrl>');
  process.exit(2);
}

const option = (name) => (process.argv.includes(name) ? process.argv[process.argv.indexOf(name) + 1] : undefined);
// Cases list what they need in `requires`; one left out is skipped, e.g. an Apps Script relay has no invites.
const given = { invite: option('--invite'), revoked: option('--revoked-invite') };

// FR-PSL-016: a mailbox comes into being only with an invite, so with --invite every mailbox POST carries it unless the
// step sets its own authorization header ("" sends none). The Apps Script relay reads no headers and is run without it.
const mailboxInvite = (step) => (given.invite !== undefined && step.method === 'POST' && /^\/v1\/m\//.test(step.path)
  ? { authorization: `Invite ${given.invite}` } : {});

const here = dirname(fileURLToPath(import.meta.url));
const casesFile = process.argv.includes('--cases') ? process.argv[process.argv.indexOf('--cases') + 1] : 'cases.json';
const { cases } = JSON.parse(readFileSync(join(here, casesFile), 'utf8'));
const placeholder = /\{(mb2?|slot2?|share2?|inbox2?|tok2?|proofHash|proof2?|invite|revoked|dev(?::\d+|:i|2)?|now(?:[+-]\d+)?|i|rep:([^:}]+):(\d+))\}/g;
const idBytes = (name) => (name.startsWith('tok') || name.startsWith('proof') ? 32 : /^(mb|share|inbox)/.test(name) ? 16 : 8);
const base64url = (bytes) => randomBytes(bytes).toString('base64url');
const sleep = (ms) => new Promise((resolve) => setTimeout(resolve, ms));
const now = () => Math.floor(Date.now() / 1000);

const idsFor = () => {
  const values = new Map();
  return (name) => {
    if (!values.has(name)) values.set(name, base64url(idBytes(name)));
    return values.get(name);
  };
};

const substitute = (value, ids, index) => {
  if (Array.isArray(value)) return value.map((item) => substitute(item, ids, index));
  if (value !== null && typeof value === 'object') {
    if ('$repeat' in value) return Array.from({ length: value.$repeat }, (_, i) => substitute(value.item, ids, i + 1));
    return Object.fromEntries(Object.entries(value).map(([key, item]) => [key, substitute(item, ids, index)]));
  }
  if (typeof value !== 'string') return value;
  const whole = value.match(/^\{now([+-]\d+)?\}$/);
  if (whole) return now() + Number(whole[1] ?? 0);
  const repeatIndex = value.match(/^\{i([+-]\d+)?\}$/);
  if (repeatIndex) return index + Number(repeatIndex[1] ?? 0);
  return value.replace(placeholder, (_, name, text, count) => {
    if (name.startsWith('rep:')) return text.repeat(Number(count));
    if (name === 'dev:i') return ids(`dev:${index}`);
    if (name === 'dev') return ids('dev:1');
    if (name === 'invite' || name === 'revoked') return given[name];
    if (name === 'proofHash') return createHash('sha256').update(ids('proof')).digest('hex');
    return ids(name);
  });
};

const matches = (expected, actual) => {
  if (expected === '$num') return typeof actual === 'number';
  if (Array.isArray(expected)) {
    return Array.isArray(actual) && actual.length === expected.length && expected.every((item, i) => matches(item, actual[i]));
  }
  if (expected !== null && typeof expected === 'object') {
    return actual !== null && typeof actual === 'object' && Object.entries(expected).every(([key, item]) => key in actual && matches(item, actual[key]));
  }
  return expected === actual;
};

const runCase = async (testCase) => {
  const ids = idsFor();
  for (const step of testCase.steps) {
    if (step.advance) {
      await sleep(step.advance * 1000);
      continue;
    }
    for (let index = 1; index <= (step.repeat ?? 1); index += 1) {
      const path = substitute(step.path, ids, index);
      const body = step.rawBody ?? (step.body === undefined ? undefined : JSON.stringify(substitute(step.body, ids, index)));
      const headers = Object.fromEntries(Object.entries({ ...mailboxInvite(step), ...substitute(step.headers ?? {}, ids, index) })
        .filter(([, value]) => value !== ''));
      const response = await fetch(base + path, {
        method: step.method,
        body,
        headers: body === undefined ? headers : { 'content-type': 'application/json', ...headers },
        redirect: 'follow',
      });
      const text = await response.text();
      const fail = (why) => { throw new Error(`${step.method} ${path}: ${why}; body ${text.slice(0, 300)}`); };
      const bodyError = (() => { try { const e = JSON.parse(text).error; return Number.isInteger(e) ? e : undefined; } catch { return undefined; } })();
      const status = response.status >= 200 && response.status < 300 && bodyError !== undefined ? bodyError : response.status;
      if (status !== step.expect.status) fail(`status ${status}, expected ${step.expect.status}`);
      for (const [name, value] of Object.entries(relaxedHeaders ? {} : step.expect.headers ?? {})) {
        if (response.headers.get(name) !== value) fail(`header ${name} = ${response.headers.get(name)}`);
      }
      if (step.expect.bodyIncludes && !step.expect.bodyIncludes.every((part) => text.includes(part))) fail('body lacks an expected part');
      if (step.expect.emptyBody && text.length > 0) fail('body is not empty');
      if (step.expect.json && !matches(substitute(step.expect.json, ids, index), JSON.parse(text))) fail('body does not match');
      if (step.expect.jsonDevicesUnordered) {
        const devices = JSON.parse(text).devices;
        const wanted = substitute(step.expect.jsonDevicesUnordered, ids, index);
        if (devices.length !== wanted.length || !wanted.every((want) => devices.some((device) => matches(want, device)))) fail('devices do not match');
      }
      if (step.advanceAfter) await sleep(step.advanceAfter * 1000);
    }
  }
};

const runnable = cases.filter((testCase) => !testCase.virtualClockOnly && (testCase.requires ?? []).every((name) => given[name] !== undefined));
const results = await Promise.all(runnable.map(async (testCase) => {
  try {
    await runCase(testCase);
    return { name: testCase.name, ok: true };
  } catch (error) {
    return { name: testCase.name, ok: false, error: error.message };
  }
}));
results.forEach((result) => console.log(`${result.ok ? 'PASS' : 'FAIL'} ${result.name}${result.ok ? '' : `\n     ${result.error}`}`));
const skipped = cases.length - runnable.length;
console.log(`${results.filter((r) => r.ok).length}/${results.length} passed against ${base}; ${skipped} case(s) skipped (virtual clock or missing --invite/--revoked-invite)`);
process.exit(results.every((r) => r.ok) ? 0 : 1);
