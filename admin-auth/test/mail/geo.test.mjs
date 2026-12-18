import assert from 'node:assert/strict';
import { mkdtemp, rm, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import test from 'node:test';

import { createGeoService } from '../../src/mail/geo.mjs';

const METADATA_MARKER = Buffer.from('ABCDEF4D61784D696E642E636F6D', 'hex');

function encodeUint16(value) {
  return Buffer.from([0xa2, (value >> 8) & 0xff, value & 0xff]);
}

function encodeUint32(value) {
  return Buffer.from([0xc4, (value >>> 24) & 0xff, (value >>> 16) & 0xff, (value >>> 8) & 0xff, value & 0xff]);
}

function encodeString(value) {
  const bytes = Buffer.from(value, 'utf8');
  if (bytes.length >= 29) throw new Error('test helper only supports short strings');
  return Buffer.concat([Buffer.from([0x40 | bytes.length]), bytes]);
}

function encodeMap(entries) {
  if (entries.length >= 29) throw new Error('test helper only supports small maps');
  const parts = [Buffer.from([0xe0 | entries.length])];
  for (const [key, value] of entries) {
    parts.push(encodeString(key), value);
  }
  return Buffer.concat(parts);
}

function encodeArray(items) {
  if (items.length >= 29) throw new Error('test helper only supports small arrays');
  return Buffer.concat([Buffer.from([0x00 | items.length, 0x04]), ...items]);
}

/**
 * 构造一个符合 MaxMind DB v2.0 规范的最小真实 .mmdb 文件：
 * 1 个搜索树节点（record_size=24），左右分支都直接指向 data section 偏移 0 的记录，
 * 以便使用真实 maxmind@5.x 验证从文件路径加载与 lookup 解析。
 */
function buildMinimalCityMmdb({ country = 'CN', region = 'BJ', city = 'Beijing' } = {}) {
  // nodeCount=1, recordSize=24 -> node 0 has two 3-byte big-endian records.
  // Data pointer formula in MMDB: recordValue = nodeCount + 16 + dataOffset.
  // For dataOffset = 0, recordValue = 1 + 16 = 17 (0x000011).
  const searchTree = Buffer.from([0x00, 0x00, 0x11, 0x00, 0x00, 0x11]);
  const separator = Buffer.alloc(16, 0);

  const dataRecord = encodeMap([
    ['country', encodeMap([['iso_code', encodeString(country)]])],
    ['subdivisions', encodeArray([encodeMap([['iso_code', encodeString(region)]])])],
    ['city', encodeMap([['names', encodeMap([['en', encodeString(city)]])]])],
  ]);

  const metadata = encodeMap([
    ['binary_format_major_version', encodeUint16(2)],
    ['binary_format_minor_version', encodeUint16(0)],
    ['build_epoch', encodeUint32(1700000000)],
    ['database_type', encodeString('GeoLite2-City')],
    ['ip_version', encodeUint16(4)],
    ['node_count', encodeUint32(1)],
    ['record_size', encodeUint16(24)],
  ]);

  return Buffer.concat([searchTree, separator, dataRecord, METADATA_MARKER, metadata]);
}

test('createGeoService opens a real MMDB file path via maxmind and resolves country/region/city', async () => {
  const dir = await mkdtemp(join(tmpdir(), 'admin-auth-geo-'));
  const mmdbPath = join(dir, 'GeoLite2-City.mmdb');
  try {
    await writeFile(mmdbPath, buildMinimalCityMmdb({ country: 'CN', region: 'BJ', city: 'Beijing' }));
    const geo = createGeoService({ mmdbPath });

    assert.equal(await geo.available(), true);
    const result = await geo.lookup('1.2.3.4');
    assert.deepEqual(result, {
      ok: true,
      country: 'CN',
      region_code: 'bj',
      city: 'Beijing',
    });
  } finally {
    await rm(dir, { recursive: true, force: true });
  }
});

test('createGeoService degrades gracefully when MMDB path is missing and isolates per-instance state', async () => {
  const missing = createGeoService({ mmdbPath: '/nonexistent/path/GeoLite2-City.mmdb' });
  assert.equal(await missing.available(), false);
  assert.deepEqual(await missing.lookup('1.2.3.4'), {
    ok: true,
    country: '',
    region_code: '',
    city: '',
    degraded: true,
  });

  const dir = await mkdtemp(join(tmpdir(), 'admin-auth-geo-iso-'));
  const mmdbPath = join(dir, 'GeoLite2-City.mmdb');
  try {
    await writeFile(mmdbPath, buildMinimalCityMmdb({ country: 'US', region: 'CA', city: 'San Jose' }));
    const valid = createGeoService({ mmdbPath });
    assert.equal(await valid.available(), true);
    assert.deepEqual(await valid.lookup('8.8.8.8'), {
      ok: true,
      country: 'US',
      region_code: 'ca',
      city: 'San Jose',
    });
  } finally {
    await rm(dir, { recursive: true, force: true });
  }
});
