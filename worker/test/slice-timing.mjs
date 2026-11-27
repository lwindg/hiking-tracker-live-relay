// Measures slicing the full CWA file; usage: node test/slice-timing.mjs <F-B0053-033.json>
import { readFileSync } from 'node:fs';
import { slicePoints, issueOf, envelope } from '../src/weather.js';
const bytes = readFileSync(process.argv[2]);
const runs = [];
let points;
for (let i = 0; i < 10; i += 1) {
  const t = process.hrtime.bigint();
  const text = new TextDecoder().decode(bytes);
  points = slicePoints(text);
  const issue = issueOf(text);
  points.map(([, location]) => envelope(issue, location));
  runs.push(Number(process.hrtime.bigint() - t) / 1e6);
}
const full = JSON.parse(bytes.toString('utf8')).cwaopendata.Dataset.Locations.Location;
const same = points.every(([id, location], i) => JSON.stringify(JSON.parse(location)) === JSON.stringify(full[i]) && full[i].ParameterSet.Parameter.ParameterValue === id);
console.log(`points ${points.length}/${full.length}, identical ${same}, ms ${runs.map((r) => r.toFixed(1)).join(',')}`);
