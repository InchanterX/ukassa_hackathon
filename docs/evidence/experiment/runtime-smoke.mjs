// Run after the configured build and npm prune --omit=dev in an isolated checkout.
import assert from 'node:assert/strict';
import { createRequire } from 'node:module';
import { fixture } from '../../../server/dist/modules/plan/test-fixtures.js';
import { InvalidPlan, sha256, validatePlan, withValidatedPlan } from '../../../server/dist/modules/plan/index.js';

assert.throws(() => createRequire(import.meta.url).resolve('yaml'), { code: 'MODULE_NOT_FOUND' });
const f = fixture();
const valid = validatePlan(JSON.stringify(f.plan), f.context);
assert.equal(valid.valid, true, JSON.stringify(valid.diagnostics));
f.context.openapi = 'openapi: 3.1.0\npaths: {}\n';
f.plan.openapi_sha256 = sha256(f.context.openapi);
const invalid = validatePlan(JSON.stringify(f.plan), f.context);
assert.equal(invalid.valid, false);
assert.ok(invalid.diagnostics.some(d => d.message.includes('YAML decoder unavailable')));
let effects = 0;
assert.throws(() => withValidatedPlan(JSON.stringify(f.plan), f.context, () => { effects++; }), InvalidPlan);
assert.equal(effects, 0);
console.log(JSON.stringify({ runtime: process.version, json_validation: 'pass', yaml_dependency: 'absent', yaml_failure_before_effect: 'pass', effects }));
