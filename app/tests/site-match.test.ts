import { describe, it, expect } from 'vitest';
import { parseSiteTarget, entryUrlMatchesSite } from '../src/lib/site-match';

function matches(entryUrl: string, currentUrl: string): boolean {
  const site = parseSiteTarget(currentUrl);
  return site != null && entryUrlMatchesSite(entryUrl, site);
}

describe('entryUrlMatchesSite', () => {
  it('同源命中', () => {
    expect(matches('https://example.com', 'https://example.com/login?next=/')).toBe(true);
  });

  it('条目只存裸域时按 https 解析', () => {
    expect(matches('example.com', 'https://example.com/')).toBe(true);
  });

  it('条目存裸域、登录页带 www 子域也命中', () => {
    expect(matches('https://example.com', 'https://www.example.com/login')).toBe(true);
    expect(matches('http://localhost:8080', 'http://sub.localhost:8080/login.html')).toBe(true);
  });

  it('反向不命中：子域条目不能匹配裸域', () => {
    expect(matches('https://www.example.com', 'https://example.com/')).toBe(false);
  });

  it('不能靠前缀/后缀相似的域名混过去', () => {
    expect(matches('https://example.com', 'https://evil-example.com/')).toBe(false);
    expect(matches('https://example.com', 'https://notexample.com/')).toBe(false);
    expect(matches('https://example.com', 'https://example.com.evil.test/')).toBe(false);
  });

  it('http 与 https 同主机命中（填充本来就允许）', () => {
    expect(matches('https://example.com', 'http://example.com/')).toBe(true);
  });

  it('非法 URL 不命中', () => {
    expect(matches('https://example.com', 'not a url')).toBe(false);
    expect(matches('', 'https://example.com/')).toBe(false);
  });
});

describe('parseSiteTarget', () => {
  it('返回小写主机名与 origin', () => {
    expect(parseSiteTarget('https://EXAMPLE.com:8443/a?b=1')).toEqual({
      origin: 'https://example.com:8443',
      hostname: 'example.com',
    });
  });

  it('解析失败返回 null', () => {
    expect(parseSiteTarget('not a url')).toBeNull();
  });
});