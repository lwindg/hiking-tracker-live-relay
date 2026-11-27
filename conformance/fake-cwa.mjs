#!/usr/bin/env node
// A stand-in for the CWA file API serving fixtures/cwa-F-B0053-033-sample.json with an ETag, for weather conformance
// against `wrangler dev`. Usage: node fake-cwa.mjs [port]; GET /hits returns how many times the file was requested.
import { createServer } from 'node:http';
import { readFileSync } from 'node:fs';
import { fileURLToPath } from 'node:url';

const body = readFileSync(fileURLToPath(new URL('fixtures/cwa-F-B0053-033-sample.json', import.meta.url)));
const etag = '"fake-cwa-1"';
let hits = 0;
createServer((request, response) => {
  const url = new URL(request.url, 'http://localhost');
  if (url.pathname === '/hits') return response.end(String(hits));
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
