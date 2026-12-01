import assert from 'node:assert/strict';
import test from 'node:test';
import { ExpressionEvaluator } from '../src/utils/PreprocessorExpression';

test('C++ expression tokens retain precedence and exact identifier boundaries', () => {
  const cpp = new ExpressionEvaluator(new Map(), true);
  for (const condition of [
    '1 or 0 and 0', 'not 1 == 0', '(6 bitand 3) == 2', '(4 bitor 1) == 5',
    '(6 xor 2) == 4', '(compl 0) not_eq 0', "'o' == 111 and not origin",
  ]) assert.deepEqual(cpp.evaluateDetailed(condition), {kind: 'known', value: true}, condition);
  for (const assignment of ['and_eq', 'or_eq', 'xor_eq']) {
    assert.equal(cpp.evaluateDetailed('1 ' + assignment + ' 1').kind, 'indeterminate');
  }
  const c = new ExpressionEvaluator(new Map());
  assert.equal(c.evaluateDetailed('0 or 0').kind, 'indeterminate');
  assert.equal(c.evaluate('not +1'), true);
  assert.equal(cpp.evaluate('not +1'), false);
});
