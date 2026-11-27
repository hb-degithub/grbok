import { describe, expect, it } from 'vitest';
import {
  GEO_CN_REGION_CODES,
  mergeGeoCountryLevels,
  normalizeGeoCountryCode,
} from '../statsService';

/**
 * 地理归一化的唯一规则来源（设计 §8）：
 * world-zh.json 已把香港 / 台湾 / 澳门并入中国要素，统计口径必须一致，
 * GeoObservatory 与 StatsDashboard 共用这里的 helper，不得各自复制规则。
 */

describe('normalizeGeoCountryCode · HK/TW/MO 统一并入 CN', () => {
  it('大小写与空白无关地把 HK/TW/MO 收敛到 CN', () => {
    expect(normalizeGeoCountryCode('HK')).toBe('CN');
    expect(normalizeGeoCountryCode('tw')).toBe('CN');
    expect(normalizeGeoCountryCode(' Mo ')).toBe('CN');
    expect(normalizeGeoCountryCode('cn')).toBe('CN');
  });

  it('其他代码只统一为大写，不被改写', () => {
    expect(normalizeGeoCountryCode('us')).toBe('US');
    expect(normalizeGeoCountryCode('jp')).toBe('JP');
  });

  it('非法输入返回空串，不猜测国家', () => {
    expect(normalizeGeoCountryCode(undefined)).toBe('');
    expect(normalizeGeoCountryCode(null)).toBe('');
    expect(normalizeGeoCountryCode(123)).toBe('');
    expect(normalizeGeoCountryCode('   ')).toBe('');
  });

  it('合并集合只包含这三个地区', () => {
    expect([...GEO_CN_REGION_CODES].sort()).toEqual(['HK', 'MO', 'TW']);
  });
});

describe('mergeGeoCountryLevels · 合并后取最高档', () => {
  it('CN low + HK high 合并为 CN high，只出现一次', () => {
    expect(mergeGeoCountryLevels([
      { key: 'CN', level: 'low' },
      { key: 'HK', level: 'high' },
      { key: 'MO', level: 'medium' },
    ])).toEqual([{ key: 'CN', level: 'high' }]);
  });

  it('兼容 { country, level } 旧形状，并保留首次出现顺序', () => {
    expect(mergeGeoCountryLevels([
      { country: 'US', level: 'medium' },
      { country: 'TW', level: 'high' },
      { country: 'CN', level: 'low' },
    ])).toEqual([
      { key: 'US', level: 'medium' },
      { key: 'CN', level: 'high' },
    ]);
  });

  it('未知等级与非法代码被丢弃，不回退到较低档', () => {
    expect(mergeGeoCountryLevels([
      { key: 'CN', level: 'high' },
      { key: 'CN', level: 'low' },
      { key: 'US', level: 'unknown' },
      { key: '', level: 'medium' },
      null,
      { key: 'JP' },
    ])).toEqual([
      { key: 'CN', level: 'high' },
    ]);
  });

  it('空输入返回空数组', () => {
    expect(mergeGeoCountryLevels(undefined)).toEqual([]);
    expect(mergeGeoCountryLevels(null)).toEqual([]);
    expect(mergeGeoCountryLevels([])).toEqual([]);
  });
});
