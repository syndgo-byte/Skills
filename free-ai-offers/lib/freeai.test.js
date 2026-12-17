'use strict';
// node lib/freeai.test.js — self-check for the OmniRoute text parser.
const assert = require('assert');
const { parseOmni } = require('./freeai');
const sample = [
  '  // comment { provider: "x" }',
  '  { provider: "groq", modelId: "a", displayName: "Llama A", monthlyTokens: 0, freeType: "recurring-daily", poolKey: "g" },',
  '  { provider: "groq", modelId: "b", displayName: "Llama B", freeType: "recurring-daily" },',
  '  { provider: "agy", modelId: "old", displayName: "Old", freeType: "discontinued" },',
  '  { provider: "ai21", modelId: "j", freeType: "one-time-initial" },',
  '  { provider: "weird", modelId: "w", freeType: "new-kind" },',
].join('\n');
const out = parseOmni(sample);
assert.deepStrictEqual(out, [
  { group: 'renewable', provider: 'groq', models: ['Llama A', 'Llama B'] },
  { group: 'trial', provider: 'ai21', models: ['j'] },
]);
console.log('ok');
