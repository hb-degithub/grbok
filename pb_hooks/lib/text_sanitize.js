'use strict';

/**
 * 循环剥离 HTML 标签至不动点（上限 16 轮防极端输入），并移除残留的尖括号，
 * 杜绝 `<<b>script>` / `<scr<script>ipt>` 等单趟正则绕过（F39 / L1）。
 */
function stripHtmlToFixedPoint(value) {
  var text = String(value || '');
  var prev;
  var guard = 0;
  do {
    prev = text;
    text = text.replace(/<[^<>]*>/g, '');
    guard += 1;
  } while (text !== prev && guard < 16);
  text = text.replace(/[<>]/g, '');
  return text.trim();
}

module.exports = {
  stripHtmlToFixedPoint: stripHtmlToFixedPoint,
};
