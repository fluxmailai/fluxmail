// A vitest reporter that records how long each test file took from start to finish: setting up its
// environment, importing its modules, collecting its tests, running its setup files, hooks and
// tests. CI balances its test shards by these times. Vitest's JSON report times only the tests
// themselves, which leaves out a slow beforeAll.
//
//   FILE_TIMES_OUTPUT=<file> vitest run --reporter=default --reporter=./scripts/ci/file-times-reporter.mjs
import { writeFileSync } from 'node:fs';
import path from 'node:path';

const ROOT = path.resolve(import.meta.dirname, '../..');

export function fileTime(diagnostic) {
  const { environmentSetupDuration, prepareDuration, collectDuration, setupDuration, duration } = diagnostic;
  return Math.max(
    0,
    Math.round(environmentSetupDuration + prepareDuration + collectDuration + setupDuration + duration),
  );
}

export default class FileTimesReporter {
  times = {};

  onTestModuleEnd(testModule) {
    this.times[path.relative(ROOT, testModule.moduleId)] = fileTime(testModule.diagnostic());
  }

  onTestRunEnd() {
    const output = process.env.FILE_TIMES_OUTPUT;
    if (!output) throw new Error('Set FILE_TIMES_OUTPUT to the file the test times go in.');
    const sorted = Object.fromEntries(Object.entries(this.times).toSorted(([a], [b]) => a.localeCompare(b)));
    writeFileSync(output, `${JSON.stringify(sorted, null, 2)}\n`);
  }
}
