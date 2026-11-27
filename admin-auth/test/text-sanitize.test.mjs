import test from 'node:test';
import assert from 'node:assert/strict';
import { createRequire } from 'node:module';

const require = createRequire(import.meta.url);

test('F39/L1: stripHtmlToFixedPoint 循环清洗至不动点，彻底阻断嵌套标签与残留尖括号', () => {
  const { stripHtmlToFixedPoint } = require('../../pb_hooks/lib/text_sanitize.js');

  const cases = [
    '<<b>script>alert(1)<</b>/script>',
    '<scr<script>ipt>alert(1)</scr</script>ipt>',
    '<<img src=x onerror=alert(1)>>',
    '<svg/onload=alert(1)>hello',
    '正常留言 1 < 2 > 0',
  ];

  for (const input of cases) {
    const out = stripHtmlToFixedPoint(input);
    assert.doesNotMatch(out, /<[a-z/!]/i, `残留 HTML 标签：${out}`);
    assert.ok(!out.includes('<'), `仍含残留 <：${out}`);
    assert.ok(!out.includes('>'), `仍含残留 >：${out}`);
  }

  assert.equal(stripHtmlToFixedPoint('<<b>script>alert(1)<</b>/script>'), 'alert(1)');
  assert.equal(stripHtmlToFixedPoint('  你好，世界  '), '你好，世界');
  assert.equal(stripHtmlToFixedPoint(null), '');
});
