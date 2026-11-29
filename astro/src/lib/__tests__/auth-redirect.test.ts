import { describe, expect, it } from 'vitest';
import {
  buildLoginRedirectUrl,
  readLoginRedirectParam,
  resolveSafePostLoginRedirect,
} from '../auth-redirect';

/**
 * R5 · 登录回跳纯函数契约。
 *
 * 这一层是开放重定向的唯一防线：组件只负责把「当前位置」和「目标锚点」交给它，
 * 所有 URL 判定必须在这里完成，任何人都不允许在组件里自行拼 `?redirect=`。
 *
 * 锁定三组行为：
 *   1. buildLoginRedirectUrl：只把**站内相对路径**写进 redirect，协议/主机/循环入口一律
 *      回退成裸 `/login`；锚点只接受受控白名单；
 *   2. resolveSafePostLoginRedirect：登录后只允许站内相对路径 + 合法 query + 白名单锚点，
 *      其余（协议相对、反斜杠、协议头、javascript:、/login、/register 循环）全部回退默认落点；
 *   3. readLoginRedirectParam：PasswordLoginForm / MagicLinkForm 共用的参数解析。
 */

const POST_PATH = '/posts/orbital-reading-fixture';

describe('buildLoginRedirectUrl · 只生成站内回跳', () => {
  it('把当前文章路径编码进 redirect', () => {
    expect(buildLoginRedirectUrl(`https://hlydwz.com${POST_PATH}`)).toBe(
      `/login?redirect=${encodeURIComponent(POST_PATH)}`,
    );
  });

  it('支持 Location 形态并保留合法 query', () => {
    expect(buildLoginRedirectUrl({ pathname: POST_PATH, search: '?page=2' })).toBe(
      `/login?redirect=${encodeURIComponent(`${POST_PATH}?page=2`)}`,
    );
  });

  it('追加受控锚点 #comments / #post-actions', () => {
    expect(buildLoginRedirectUrl({ pathname: POST_PATH }, '#comments')).toBe(
      `/login?redirect=${encodeURIComponent(`${POST_PATH}#comments`)}`,
    );
    expect(buildLoginRedirectUrl({ pathname: POST_PATH }, 'post-actions')).toBe(
      `/login?redirect=${encodeURIComponent(`${POST_PATH}#post-actions`)}`,
    );
  });

  it('丢弃非白名单锚点，绝不把任意 hash 传进登录页', () => {
    expect(buildLoginRedirectUrl({ pathname: POST_PATH, hash: '#heading-7' }, '#evil')).toBe(
      `/login?redirect=${encodeURIComponent(POST_PATH)}`,
    );
  });

  it('当前已在 /login 或 /register 时不嵌套 redirect，避免登录循环', () => {
    expect(buildLoginRedirectUrl('/login?redirect=%2Fposts%2Ffoo')).toBe('/login');
    expect(buildLoginRedirectUrl({ pathname: '/register' })).toBe('/login');
  });

  it('拒绝协议相对、反斜杠、协议头与空值，回退裸 /login', () => {
    for (const unsafe of [
      '//evil.com/posts/x',
      '/\\evil.com',
      'javascript:alert(1)',
      'javascript://evil.com/posts/x',
      '',
      null,
      undefined,
    ]) {
      const href = buildLoginRedirectUrl(unsafe as unknown as string, '#comments');
      expect(href, `不安全的当前位置 ${String(unsafe)} 不得生成 redirect`).toBe('/login');
    }
  });

  it('外部主机的绝对 URL 只取路径，绝不带出主机', () => {
    const href = buildLoginRedirectUrl('https://evil.com/posts/foo?page=2');
    expect(href.startsWith('/login?redirect=')).toBe(true);
    expect(href).not.toContain('evil.com');
    expect(new URL(href, 'https://hlydwz.com').searchParams.get('redirect')).toBe('/posts/foo?page=2');
  });

  it('丢弃当前位置自带的 redirect/next 参数，避免层层嵌套', () => {
    const href = buildLoginRedirectUrl({
      pathname: POST_PATH,
      search: '?page=2&redirect=https%3A%2F%2Fevil.com&next=%2Flogin',
    });
    expect(new URL(href, 'https://hlydwz.com').searchParams.get('redirect')).toBe(`${POST_PATH}?page=2`);
  });
});

describe('resolveSafePostLoginRedirect · 开放重定向防护', () => {
  it.each([
    ['https://evil.com', '绝对外站 URL'],
    ['http://evil.com/posts', 'http 外站 URL'],
    ['//evil.com', '协议相对 URL'],
    ['//evil.com/posts/foo#comments', '带路径的协议相对 URL'],
    ['/\\evil.com', '反斜杠伪造主机'],
    ['\\\\evil.com', '双反斜杠'],
    ['javascript:alert(1)', 'javascript 协议'],
    ['data:text/html,<script>alert(1)</script>', 'data 协议'],
    ['/posts/foo\\@evil.com', '路径中夹反斜杠'],
    ['/login', '登录页自身'],
    ['/login?redirect=%2Fposts%2Ffoo', '登录页嵌套 redirect'],
    ['/login/', '登录页尾斜杠'],
    ['/register', '注册页'],
    ['/register?next=/login', '注册页嵌套 next'],
    ['/%2F%2Fevil.com', '编码后的协议相对 URL'],
    ['/%6Cogin', '编码后的登录页'],
    ['evil.com', '无前导斜杠'],
    ['', '空串'],
    [null, 'null'],
    [undefined, 'undefined'],
    [42, '非字符串'],
  ])('拒绝 %s（%s）并回退默认落点 /', (raw, _label) => {
    expect(resolveSafePostLoginRedirect(raw, 'reader')).toBe('/');
  });

  it('正常文章路径 + 受控锚点原样返回', () => {
    expect(resolveSafePostLoginRedirect(`${POST_PATH}#comments`, 'reader')).toBe(`${POST_PATH}#comments`);
    expect(resolveSafePostLoginRedirect(`${POST_PATH}#post-actions`, 'reader')).toBe(
      `${POST_PATH}#post-actions`,
    );
  });

  it('保留合法 query，丢弃非白名单锚点', () => {
    expect(resolveSafePostLoginRedirect(`${POST_PATH}?page=2`, 'reader')).toBe(`${POST_PATH}?page=2`);
    expect(resolveSafePostLoginRedirect(`${POST_PATH}?page=2#comments`, 'reader')).toBe(
      `${POST_PATH}?page=2#comments`,
    );
    expect(resolveSafePostLoginRedirect(`${POST_PATH}#heading-3`, 'reader')).toBe(POST_PATH);
  });

  it('丢弃目标自带的 redirect/next 参数', () => {
    expect(resolveSafePostLoginRedirect(`${POST_PATH}?page=2&redirect=https%3A%2F%2Fevil.com`, 'reader')).toBe(
      `${POST_PATH}?page=2`,
    );
  });

  it('管理员/作者角色仍然强制回后台，redirect 参数不能改变这条路径', () => {
    for (const role of ['admin', 'super_admin', 'author']) {
      expect(resolveSafePostLoginRedirect(POST_PATH, role)).toBe('/admin');
      expect(resolveSafePostLoginRedirect('https://evil.com', role)).toBe('/admin');
    }
  });

  it('读者没有 redirect 参数时保持既有默认落点 /', () => {
    expect(resolveSafePostLoginRedirect(undefined, 'reader')).toBe('/');
    expect(resolveSafePostLoginRedirect('', 'reader')).toBe('/');
    expect(resolveSafePostLoginRedirect(null, undefined)).toBe('/');
  });
});

describe('readLoginRedirectParam · 登录表单共用解析', () => {
  it('从 query string 读取并解码 redirect', () => {
    expect(readLoginRedirectParam(`?redirect=${encodeURIComponent(`${POST_PATH}#comments`)}`)).toBe(
      `${POST_PATH}#comments`,
    );
  });

  it('支持 Location 形态，缺字段时安全返回空串', () => {
    expect(readLoginRedirectParam({ search: `?redirect=${encodeURIComponent(POST_PATH)}` })).toBe(POST_PATH);
    expect(readLoginRedirectParam({ href: '/login' })).toBe('');
    expect(readLoginRedirectParam({})).toBe('');
    expect(readLoginRedirectParam(null)).toBe('');
    expect(readLoginRedirectParam(undefined)).toBe('');
  });
});
