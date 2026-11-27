import { describe, expect, it } from 'vitest';
import { formatCommentTime, getCommentAvatarLetter } from '../commentFormat';

describe('commentFormat', () => {
  it('getCommentAvatarLetter 返回大写首字符，空串安全兜底', () => {
    expect(getCommentAvatarLetter('alice')).toBe('A');
    expect(getCommentAvatarLetter('胡巴')).toBe('胡');
    expect(getCommentAvatarLetter('')).toBe('?');
  });

  it('formatCommentTime 格式化相对时间与历史日期', () => {
    const now = new Date('2026-11-27T12:00:00Z');
    expect(formatCommentTime('2026-11-27T11:59:40Z', now)).toBe('刚刚');
    expect(formatCommentTime('2026-11-27T11:50:00Z', now)).toBe('10 分钟前');
    expect(formatCommentTime('2026-11-27T09:00:00Z', now)).toBe('3 小时前');
    expect(formatCommentTime('2026-11-25T12:00:00Z', now)).toBe('2 天前');
  });
});
