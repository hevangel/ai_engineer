import {test} from 'node:test';
import assert from 'node:assert/strict';
import {parseResponse, retryDelay, planRepository} from './dump-github-issues.mjs';

test('parseResponse reads status, headers and JSON body', () => {
  const parsed = parseResponse('HTTP/2.0 200 OK\r\nX-RateLimit-Remaining: 4999\r\nContent-Type: application/json\r\n\r\n[{"number":1}]');
  assert.equal(parsed.status, 200);
  assert.equal(parsed.headers['x-ratelimit-remaining'], '4999');
  assert.deepEqual(parsed.body, [{number: 1}]);
});

test('parseResponse keeps error bodies and tolerates an empty body', () => {
  assert.equal(parseResponse('HTTP/2.0 404 Not Found\r\n\r\n{"message":"Not Found"}').body.message, 'Not Found');
  assert.equal(parseResponse('HTTP/2.0 204 No Content\r\n\r\n').body, null);
});

test('retryDelay honours Retry-After on rate limits', () => {
  const response = {status: 429, headers: {'retry-after': '30'}, body: {}};
  assert.equal(retryDelay(response, 1), 31000);
});

test('retryDelay waits for the reset when the core budget is exhausted', () => {
  const now = 1_000_000;
  const response = {status: 403, headers: {'x-ratelimit-remaining': '0', 'x-ratelimit-reset': '1060'}, body: {message: 'API rate limit exceeded'}};
  assert.equal(retryDelay(response, 1, now), 61000);
});

test('retryDelay backs off on secondary limits without headers and on server errors', () => {
  assert.equal(retryDelay({status: 403, headers: {}, body: {message: 'You have exceeded a secondary rate limit'}}, 3), 8000);
  assert.equal(retryDelay({status: 502, headers: {}, body: null}, 2), 4000);
});

test('retryDelay does not retry ordinary client errors', () => {
  assert.equal(retryDelay({status: 404, headers: {}, body: {message: 'Not Found'}}, 1), null);
  assert.equal(retryDelay({status: 403, headers: {}, body: {message: 'Resource not accessible'}}, 1), null);
});

const issue = (number, updatedAt) => ({number, updated_at: updatedAt});
const cached = (number, updatedAt) => ({number, issue: issue(number, updatedAt)});

test('planRepository refreshes only changed, new or event-named issues', () => {
  const listed = new Map([[1, issue(1, 'a')], [2, issue(2, 'b-new')], [3, issue(3, 'c')], [4, issue(4, 'd')]]);
  const previous = new Map([[1, cached(1, 'a')], [2, cached(2, 'b')], [3, cached(3, 'c')], [5, cached(5, 'e')]]);
  const plan = planRepository({listed, previous, eventNumbers: new Set([3, 99])});
  assert.deepEqual(plan.refresh.sort(), [2, 3, 4]);
  assert.deepEqual(plan.carried, [1]);
  assert.deepEqual(plan.removed, [5]);
});

test('planRepository treats an empty cache as all new', () => {
  const listed = new Map([[7, issue(7, 'x')]]);
  const plan = planRepository({listed, previous: new Map()});
  assert.deepEqual(plan.refresh, [7]);
  assert.deepEqual(plan.carried, []);
  assert.deepEqual(plan.removed, []);
});

test('planRepository keeps cached issues missing from a date-filtered list', () => {
  const listed = new Map([[1, issue(1, 'a-new')]]);
  const previous = new Map([[1, cached(1, 'a')], [2, cached(2, 'b')]]);
  const plan = planRepository({listed, previous, removeMissing: false});
  assert.deepEqual(plan.refresh, [1]);
  assert.deepEqual(plan.removed, []);
  assert.deepEqual(plan.carried, [2]);
});
