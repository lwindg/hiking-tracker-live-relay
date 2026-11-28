#!/usr/bin/env node
// A stand-in for the CWA file API serving fixtures/cwa-F-B0053-033-sample.json and the 新竹縣 township sample
// fixtures/cwa-F-D0047-011-sample.json with ETags, and the four rain map answers fixtures/cwa-F-C0035-*.json, for weather conformance against `wrangler dev`. Usage: node fake-cwa.mjs [port]; GET /hits returns how many times the file was requested.
import { createServer } from 'node:http';
import { readFileSync } from 'node:fs';
import { fileURLToPath } from 'node:url';

const body = readFileSync(fileURLToPath(new URL('fixtures/cwa-F-B0053-033-sample.json', import.meta.url)));
const etag = '"fake-cwa-1"';
const rainMaps = Object.fromEntries(['015', '017', '023', '024'].map((n) => [`F-C0035-${n}`,
  readFileSync(fileURLToPath(new URL(`fixtures/cwa-F-C0035-${n}.json`, import.meta.url)))]));
const township = readFileSync(fileURLToPath(new URL('fixtures/cwa-F-D0047-011-sample.json', import.meta.url)));
let hits = 0;
createServer((request, response) => {
  const url = new URL(request.url, 'http://localhost');
  if (url.pathname === '/hits') return response.end(String(hits));
  const rainMap = rainMaps[url.pathname.replace('/fileapi/v1/opendataapi/', '')];
  if (rainMap !== undefined && url.searchParams.get('Authorization') === 'test-key') {
    response.writeHead(200, { 'content-type': 'binary/octet-stream' });
    return response.end(rainMap);
  }
  if (url.pathname === '/fileapi/v1/opendataapi/F-D0047-011' && url.searchParams.get('Authorization') === 'test-key') {
    response.writeHead(200, { etag: '"fake-cwa-township-1"', 'content-type': 'binary/octet-stream' });
    return response.end(township);
  }
  if (url.pathname !== '/fileapi/v1/opendataapi/F-B0053-033' || url.searchParams.get('Authorization') !== 'test-key') {
    response.writeHead(401);
    return response.end();
  }
  hits += 1;
  if (request.headers['if-none-match'] === etag) {
    response.writeHead(304, { etag });
    return response.end();
  }
  response.writeHead(200, { etag, 'content-type': 'binary/octet-stream' });
  response.end(body);
}).listen(Number(process.argv[2] ?? 8799));
