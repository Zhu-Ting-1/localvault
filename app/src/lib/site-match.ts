/**
 * 条目 URL 与当前网站是否属于同一站点。
 *
 * 填充（get-credentials）和「是否已保存」必须共用同一套规则：
 *  - 同源（协议 + 主机 + 端口完全一致），或
 *  - 条目主机名等于当前主机名，或当前主机名是条目域的子域（www 与裸域互通）。
 * 若两边规则不一致，填充能命中、保存检查却命中不了，
 * 就会出现「库里明明有密码，登录后仍问要不要保存」。
 */
export interface SiteTarget {
  origin: string;
  hostname: string;
}

export function parseSiteTarget(raw: string): SiteTarget | null {
  try {
    const u = new URL(raw);
    return { origin: u.origin, hostname: u.hostname.toLowerCase() };
  } catch {
    return null;
  }
}

export function entryUrlMatchesSite(entryUrl: string, site: SiteTarget): boolean {
  try {
    const u = new URL(/^https?:\/\//i.test(entryUrl) ? entryUrl : 'https://' + entryUrl);
    if (u.origin === site.origin) return true;
    const eh = u.hostname.toLowerCase();
    // 只允许条目域及其子域：不允许反向匹配，否则 b.com 会命中 a.b.com 的条目
    return site.hostname === eh || site.hostname.endsWith('.' + eh);
  } catch {
    return false;
  }
}