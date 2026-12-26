import { HostClient, browserSendFn, type ConflictInfo, type HostHead } from '../lib/host';
import {
  createVault, openVault, changeMasterPassword, resetWithRecovery,
  parseEnvelope, type Envelope, type VaultData, type VaultEntry, VaultError,
} from '../lib/vault';
import { decryptWithDek, encryptPayloadWithDek } from '../lib/payload';
import { commitOps, type VaultOp, type VaultStore, type CommitResult } from '../lib/commit';
import { buildPayloadV2, readAllV2, type PayloadV2 } from '../lib/vault-v2';
import * as hv from '../lib/host-vault';
import { isHostLikeTitle } from '../lib/site-name';
import { parseSiteTarget, entryUrlMatchesSite } from '../lib/site-match';
import {
  saveUnlockedState, loadSessionEnvelope, loadSessionDek, setCachedData,
  getCachedData, lock, currentLockState, setupIdleLock, setVaultExistsProbe, setLockExecutor,
  markHostUnlocked, markHostLocked, isHostUnlockedFlag,
  getSessionRevision, markUnlocked, isRememberEnabled, shouldAttemptBootRestore,
  recordFailedAttempt, resetFailedAttempts, lockoutRemainingMs,
  setRememberUnlock, getRememberedDek, setRememberHost,
  getIdentities, clearLegacyIdentities,
  getIdleLockMinutes, setIdleLockMinutes,
} from '../lib/session';

const VERSION = '0.4.0';
const host = new HostClient(browserSendFn());
// 会话模块包钥匙必须用这一个客户端：connectNative 每次都拉新进程，新进程里没有 DEK
setRememberHost(host);
// host 空闲清掉内存 DEK 后（会话槽仍在有效期内），下一次操作收到 locked 时自动恢复并重试
host.setLockedRetry(async () => {
  if (!(await isHostUnlockedFlag())) return false;
  try { return await hv.resumeWithHost(host); } catch { return false; }
});

/** 「记住解锁」最近一次放钥匙失败的原因（便于界面提示，不含密钥） */
let rememberKeyError: string | null = null;

/** 菜单要用的常用身份。v2 起身份存在保险库里；只有旧版（≤0.2）在 storage.local
 *  留一份，读到就顺手搬进保险库并清掉，避免两套来源各说各话。 */
async function identitiesForFill(): Promise<Array<{ id: string; label: string; value: string }>> {
  const current = await host.getIdentities().catch(() => ({ identities: [] as Array<{ id: string; label: string; value: string }> }));
  if (current.identities.length) return current.identities;
  const legacy = await getIdentities();
  if (!legacy.length) return [];
  try {
    await host.setIdentities(legacy);
    await clearLegacyIdentities();
  } catch { /* 锁定态：先照常返回旧值，解锁后再搬 */ }
  return legacy;
}

export default defineBackground(() => {
  setupIdleLock();
  // v2：解锁态存 storage.session（跨 SW 回收），session 触发的锁定（空闲/锁屏/绝对超时）
  // 也要同步清掉 host 进程的钥匙
  setLockExecutor(async () => {
    await host.hostLock().catch(() => undefined);
    hv.resetState();
  });
  // 磁盘上有没有保险库由 host 说了算（session 重启即清空，不能作为存在性依据）
  setVaultExistsProbe(async () => {
    const r = await host.read().catch(() => null);
    return !!r && parseEnvelope(r.ciphertext) !== null;
  });

  // 闹钟：绝对超时强制上锁 + 到点清空剪贴板里的密码。
  // 用闹钟而不是 setTimeout：service worker 会被回收，定时器跟着死。
  try {
    chrome.alarms?.onAlarm?.addListener((alarm) => {
      if (alarm.name === 'lv:absolute-lock') void lockAll();
      if (alarm.name === 'lv:clip-clear') void clearClipboard();
    });
  } catch { /* 构建期预执行没有 alarms */ }
});

const CLIP_HASH_KEY = 'lv:clipHash';

/** 清空剪贴板：SW 没有剪贴板权限，要靠一个 offscreen 文档代劳。
 *  把复制时的内容哈希带过去，由 offscreen 比对：用户已经复制了别的内容时不误清。 */
async function clearClipboard(): Promise<void> {
  let hash = '';
  try {
    const bag = await chrome.storage.session.get(CLIP_HASH_KEY);
    hash = String(bag[CLIP_HASH_KEY] ?? '');
    await chrome.storage.session.remove(CLIP_HASH_KEY);
  } catch { /* 读不到哈希就退化为无条件清空 */ }
  try {
    const off = chrome.offscreen;
    if (!off?.createDocument) return;
    if (!(await off.hasDocument())) {
      await off.createDocument({
        url: 'offscreen.html',
        reasons: [off.Reason.CLIPBOARD],
        justification: '到点清空复制过的密码，避免留在系统剪贴板里',
      });
    }
    await chrome.runtime.sendMessage({ type: 'lv-clear-clipboard', hash });
    setTimeout(() => { void off.closeDocument().catch(() => undefined); }, 1500);
  } catch { /* 清不掉也不能影响别的功能 */ }
}

// E2E 后门：SW 自发 sendMessage 不会触发自身 onMessage（MV3 行为），
// 自动化测试经 sw.evaluate 调用这个全局函数来驱动 background 逻辑。
// 生产无影响：外部页面无法访问 SW 作用域。
declare global {
  // eslint-disable-next-line no-var
  var __lvRoute: ((req: Req, sender: chrome.runtime.MessageSender) => Promise<Record<string, unknown>>) | undefined;
}
globalThis.__lvRoute = route;

// ---------- 内部工具 ----------

interface VaultFileState {
  envelope: Envelope | null;
  revision: number;
}

/** 读当前 vault 文件 → envelope + revision。
 *  损坏内容经 parseEnvelope 判 null，按「无库」处理（见其注释）。 */
async function readVaultFile(): Promise<VaultFileState> {
  const r = await host.read();
  return { envelope: parseEnvelope(r.ciphertext), revision: r.revision };
}

/** CAS 写 envelope：conflict 时**基于最新文件重新生成** envelope 再写，绝不把旧 envelope 原样重放。
 *  build 每次拿到的是最新读到的文件状态（envelope + revision），因此
 *  「改主密码 / 重置 / 建库」这类读-改-写操作在并发冲突后不会用旧 payload 覆盖别人刚写的条目。 */
async function writeVaultFileFrom<T>(
  build: (file: VaultFileState) => Promise<{ envelope: Envelope; result: T }>,
  attempts = 3,
): Promise<{ revision: number; result: T }> {
  let lastErr: unknown;
  for (let i = 0; i < attempts; i++) {
    const file = await readVaultFile();
    const { envelope, result } = await build(file);
    try {
      const w = await host.write(JSON.stringify(envelope), file.revision);
      return { revision: w.revision, result };
    } catch (e) {
      if ((e as { code?: string }).code !== 'conflict') throw e;
      lastErr = e;
    }
  }
  throw lastErr;
}

function errPayload(e: unknown): { ok: false; code: string; message: string; retryAfterMs?: number } {  if (e instanceof VaultError) {
    return { ok: false, code: e.code, message: e.message };
  }
  const he = e as { code?: string; message?: string };
  const out: { ok: false; code: string; message: string; retryAfterMs?: number } = {
    ok: false,
    code: he.code ?? 'internal',
    message: he.message ?? String(e),
  };
  return out;
}

// ---------- 消息路由 ----------

type Req = Record<string, unknown> & { type: string };

/** 明文 HTTP 页面不返回任何凭据。localhost 例外，本地开发要用。
 *  content script 侧也拦了一次——这里是权威判定，页面里的脚本改不了。 */
function isInsecureUrl(raw: string): boolean {
  try {
    const u = new URL(raw);
    if (u.protocol !== 'http:') return false;
    const h = u.hostname.toLowerCase();
    return !(h === 'localhost' || h === '127.0.0.1' || h === '::1' || h === '[::1]' || h.endsWith('.localhost'));
  } catch {
    return false; // 解析失败交给原逻辑（按无匹配处理）
  }
}

/** 页面侧消息的权威 URL：内容脚本一定带 sender.url（该帧真实 URL，页面脚本伪造不了）；
 *  req.url 只是消息体字段，不能作为凭据匹配的依据。测试直驱（sender 无 url）时回落到 req.url。 */
function authoritativePageUrl(req: Req, sender: chrome.runtime.MessageSender): string {
  const su = sender?.url && /^https?:/i.test(sender.url) ? sender.url : '';
  return su || String(req.url ?? '');
}

/** 消息是否来自扩展自己的页面（popup / options）。内容脚本一定带 http(s) 的 sender.url；
 *  内部直驱 / 测试（sender 没有 url）也按扩展页面放行。 */
function isExtensionPageSender(sender: chrome.runtime.MessageSender): boolean {
  const u = sender?.url ?? '';
  if (!u) return true;
  try {
    return u.startsWith(chrome.runtime.getURL(''));
  } catch {
    return true;
  }
}

const PAGE_ONLY_ERR = { ok: false as const, code: 'forbidden', message: '仅限扩展页面调用' };

/** 跨站跳转后的「补弹保存」：上一站捕获的表单凭据只能交给同一源的页面。
 *  否则攻击者用一个开放重定向把用户从 A 站跳到 B 站，B 站页面就能读到 A 站的账号密码。 */
function lastSubmitAllowedForSender(v: LastSubmit | null, sender: chrome.runtime.MessageSender): boolean {
  if (!v) return false;
  const pageUrl = sender?.url ?? '';
  if (!/^https?:/i.test(pageUrl)) return true; // 扩展页面 / 直驱
  const pageSite = parseSiteTarget(pageUrl);
  const fromSite = v.url ? parseSiteTarget(v.url) : null;
  return !!pageSite && !!fromSite && pageSite.origin === fromSite.origin;
}

const INSECURE_ERR = {
  ok: false as const,
  code: 'insecure-http',
  message: '此页面使用 HTTP 明文传输，为安全起见不填充凭据',
};

// 内容脚本的每标签页状态：表单识别上报（纯展示用，丢了会重报）/ 提交捕获（跳转后要补弹）
const formReports = new Map<number, { url: string; origin: string; forms: Array<Record<string, unknown>>; isTop: boolean; at: number }>();

// 提交捕获必须跨页面跳转存活：登录页 POST 跳走时内容脚本随文档销毁，
// service worker 也可能被回收——存内存等于把「要不要保存」这件事弄丢。
// storage.session 是内存态（浏览器关闭清空、内容脚本不可读），与原先的内存 Map 同级安全，
// 但能挺过 SW 回收；按 tab 分键，不跨标签泄漏。
const LAST_SUBMIT_PREFIX = 'lv:lastSubmit:';
const LAST_SUBMIT_TTL_MS = 120_000;
type LastSubmit = { username?: string; password?: string; url?: string; title?: string; _at?: number; _from?: string };

async function putLastSubmit(tabId: number, value: Record<string, unknown>): Promise<void> {
  const k = LAST_SUBMIT_PREFIX + tabId;
  try {
    await chrome.storage.session.set({ [k]: { ...value, _at: Date.now() } });
  } catch { /* session 不可用：退化为不补弹，不影响保存 */ }
}

async function peekLastSubmit(tabId: number): Promise<LastSubmit | null> {
  const k = LAST_SUBMIT_PREFIX + tabId;
  try {
    const bag = await chrome.storage.session.get(k);
    const v = bag[k] as LastSubmit | undefined;
    if (!v) return null;
    if (!v._at || Date.now() - v._at > LAST_SUBMIT_TTL_MS) {
      await chrome.storage.session.remove(k);
      return null;
    }
    return v;
  } catch {
    return null;
  }
}

async function dropLastSubmit(tabId: number): Promise<void> {
  try { await chrome.storage.session.remove(LAST_SUBMIT_PREFIX + tabId); } catch { /* ignore */ }
}

/** 查询已保存凭据前，确保内存里的解锁态与 heads 可用。
 *  SW 被浏览器回收后模块内存归零，但 session 标志与 host 密钥槽还在——
 *  不先恢复就当「没解锁」，会把库里已有的密码误判成没保存过。 */
async function ensureUnlockedForLookup(): Promise<boolean> {
  if (hv.isUnlocked()) return true;
  if (!(await isHostUnlockedFlag())) return false;
  const resumed = await hv.resumeWithHost(host).catch(() => false);
  if (!resumed) {
    await markHostLocked();
    return false;
  }
  return hv.isUnlocked();
}

/** 密码与站点条目完全一致时，视为已经保存，不再重复提示。 */
async function hasSavedCredential(c: LastSubmit | null): Promise<boolean> {
  if (!c?.password || !c.url) return false;
  if (!(await ensureUnlockedForLookup())) return false;
  const site = parseSiteTarget(c.url);
  if (!site) return false;
  const matching = () => hv.getHeads().filter((head) =>
    (head.urls ?? []).some((url) => entryUrlMatchesSite(url, site)));
  let candidates = matching();
  if (!candidates.length) {
    // heads 可能是解锁时的旧快照（另一浏览器刚存过）：刷新一次再查
    await hv.refreshHeads(host).catch(() => undefined);
    candidates = matching();
  }
  // 账号与密码都与库中条目一致才算已保存；同站不同账号（哪怕密码相同）仍需提示保存。
  // 页面读不到账号时（c.username 为空）退化为只比密码。
  const candUser = (c.username ?? '').trim();
  for (const head of candidates) {
    if (candUser && head.username && head.username.trim() !== candUser) continue;
    try {
      const secret = await hv.getEntrySecret(host, head.id);
      if (secret.password === c.password) return true;
    } catch { /* 单条损坏不影响其它条目 */ }
  }
  return false;
}

chrome.tabs.onRemoved.addListener((tabId) => {
  formReports.delete(tabId);
  void dropLastSubmit(tabId);
});

chrome.runtime.onMessage.addListener((req: Req, sender, sendResponse) => {
  void (async () => {
    try {
      sendResponse(await route(req, sender));
    } catch (e) {
      sendResponse(errPayload(e));
    }
  })();
  return true; // async response
});

/** 内容脚本按「站点密码规则」算好的生成参数；页面输入不可信，后台再 clamp 一次 */
function genParamsFrom(req: Req): { length?: number; symbols?: boolean } {
  const raw = req.genOpts as { length?: unknown; symbols?: unknown } | undefined;
  if (!raw || typeof raw !== 'object') return {};
  const n = Number(raw.length);
  const length = Number.isFinite(n) && n > 0 ? Math.max(4, Math.min(64, Math.round(n))) : undefined;
  const symbols = typeof raw.symbols === 'boolean' ? raw.symbols : undefined;
  return { length, symbols };
}

async function route(req: Req, sender: chrome.runtime.MessageSender): Promise<Record<string, unknown>> {
  switch (req.type) {
    // ---- 状态 ----
    case 'status': {
      // SW 回收后的会话恢复：session 标志说"已解锁"但 hv 内存是空的（SW 刚冷启动）
      // → host 从密钥槽把 DEK 拿回来。失败（槽过期/换库）则清标志，回到真锁定。
      if ((await isHostUnlockedFlag()) && !hv.isUnlocked()) {
        const resumed = await hv.resumeWithHost(host);
        if (!resumed) await markHostLocked();
      }
      // 「记住解锁」：SW/浏览器冷启动时自动恢复会话（用户显式开启过才生效）
      // 每个浏览器会话只尝试一次自动恢复：空闲锁刚删掉钥匙后，别再被 status 自动解开
      if ((await currentLockState()) === 'locked'
          && await isRememberEnabled()
          && await shouldAttemptBootRestore()) {
        const remembered = await getRememberedDek();
        const file = await readVaultFile();
        if (remembered && file.envelope) {
          try {
            await unlockViaHost(remembered);
          } catch {
            // 记住的 DEK 与磁盘库不匹配（改过主密码/文件被动过）：作废记忆
            await setRememberUnlock(false);
          }
        }
      }
      const state = await currentLockState();
      // v2 版的 syncFromDisk：解锁态下重开弹窗（status）即刷新 heads 缓存，
      // 另一浏览器刚写的条目立即可见
      if (state === 'unlocked' && !hv.isUnlocked()) {
        await hv.resumeWithHost(host).catch(() => false);
      } else if (state === 'unlocked') {
        await hv.refreshHeads(host).catch(() => undefined);
      }
      const hello = await host.hello().catch(() => null);
      return {
        ok: true,
        data: {
          state,
          hostOk: !!hello,
          vaultPath: hello?.vaultPath ?? null,
          lockoutMs: lockoutRemainingMs(),
          rememberEnabled: await isRememberEnabled(),
          rememberKeyError,
          idleMinutes: await getIdleLockMinutes(),
          failedAttempts: 0, // 不外泄具体次数，只给退避时间
        },
      };
    }

    // ---- 诊断（设置页用）：host 侧的路径/版本/备份 + 会话状态 ----
    case 'diag': {
      const hostInfo = await host.diag().catch((e) => ({
        error: (e as { message?: string }).message ?? String(e),
      }));
      return {
        ok: true,
        data: {
          host: hostInfo,
          state: await currentLockState(),
          entryCount: hv.isUnlocked() ? hv.getHeads().length : null,
          rememberEnabled: await isRememberEnabled(),
          idleMinutes: await getIdleLockMinutes(),
        },
      };
    }

    // ---- 自动锁定时间 ----
    case 'set-idle': {
      const min = Number(req.minutes);
      if (![0, 5, 15, 30, 60].includes(min)) {
        return { ok: false, code: 'bad-request', message: '不支持的锁定时长' };
      }
      await setIdleLockMinutes(min);
      return { ok: true, data: { minutes: min } };
    }

    // ---- 记住解锁开关 ----
    // rememberKeyError 只用于诊断提示（为什么开关开着却没有自动解锁），不含密钥材料
    case 'set-remember': {
      const enabled = !!req.enabled;
      if (enabled) {
        if (!hv.isUnlocked()) return { ok: false, code: 'locked', message: '先解锁再开启' };
        try {
          await setRememberUnlock(true);
        } catch {
          return {
            ok: false,
            code: 'host-unavailable',
            message: '本机助手未连接，暂时不能记住解锁（不会把密钥明文写盘）',
          };
        }
      } else {
        await setRememberUnlock(false);
      }
      return { ok: true };
    }

    // ---- 创建 ----
    case 'create-vault': {
      const masterPassword = String(req.masterPassword);
      if (masterPassword.length < 8) {
        return { ok: false, code: 'weak-password', message: '主密码至少 8 位' };
      }
      // 先看有没有库（避免白跑一次 Argon2id）；真正落盘用 CAS 重试，冲突时整套重建
      if ((await readVaultFile()).envelope) {
        return { ok: false, code: 'vault-exists', message: '本机已有保险库；如需重建请先在设置里删除或导出' };
      }
      const written = await writeVaultFileFrom(async (file) => {
        // 冲突重试期间别人可能已经建好了库：不能覆盖，按 vault-exists 处理
        if (file.envelope) {
          throw Object.assign(new Error('本机已有保险库；如需重建请先在设置里删除或导出'), { code: 'vault-exists' });
        }
        const { envelope, dek, recoveryKey } = await createVault(masterPassword, VERSION);
        // v2：建库时 payload 段里直接装 v2 payload
        const payloadV2 = await buildPayloadV2(dek, { entries: [], meta: { createdAt: new Date().toISOString(), generatorVersion: VERSION } });
        const envelopeNext = await encryptPayloadWithDek(envelope, dek, payloadV2 as unknown as VaultData);
        return { envelope: envelopeNext, result: { dek, recoveryKey } };
      });
      const { dek, recoveryKey } = written.result;
      await unlockViaHost(dek); // 统一走 hv 层：host 持钥匙 + 扩展解锁状态置位
      await markUnlocked();
      resetFailedAttempts();
      return { ok: true, data: { recoveryKey } };
    }

    // ---- 解锁 ----
    case 'unlock': {
      const wait = lockoutRemainingMs();
      if (wait > 0) {
        return { ok: false, code: 'lockout', message: `尝试过于频繁，${Math.ceil(wait / 1000)} 秒后重试`, retryAfterMs: wait };
      }
      const file = await readVaultFile();
      if (!file.envelope) return { ok: false, code: 'no-vault', message: '尚未创建保险库' };
      try {
        // v2：只需要 DEK 交给 host；payload 完整性与损坏由 host.unlock 校验，
        // 这里不再解一遍整库（避免所有条目明文在扩展 SW 内存里过一次）
        const { dek } = await openVault(file.envelope, String(req.password), false, { skipPayload: true });
        let r;
        try { r = await unlockViaHost(dek); }
        catch (inner) { const ie = inner as Error & { code?: string }; throw Object.assign(new Error('unlockViaHost: ' + ie.message), { code: 'inner-' + (ie.code ?? '?'), cause: inner }); }
        await markUnlocked();
        // 开着「记住解锁」的话，这次解锁顺手把钥匙放回去，下次开机能自动解锁。
        // 包不上（host 不在）就跳过：绝不明文落盘，也不能让解锁本身失败
        if (await isRememberEnabled()) {
          try { await setRememberUnlock(true, dek); rememberKeyError = null; }
          catch (e) { rememberKeyError = (e as Error)?.message ?? 'wrap-failed'; }
        }
        resetFailedAttempts();
        return { ok: true, data: { entries: r.entries, migrated: r.migrated } };
      } catch (e) {
        if (e instanceof VaultError && e.code === 'wrong-password') {
          const backoff = recordFailedAttempt();
          return {
            ok: false,
            code: 'wrong-password',
            message: '密码错误',
            retryAfterMs: backoff,
          };
        }
        if ((e as { code?: string }).code === 'migrate-verify') {
          return errPayload(e);
        }
        throw e;
      }
    }

    // ---- 填充审计上报（内容脚本填充完成后调；只记元数据，绝不含密码）----
    case 'report-fill': {
      try {
        const ua = typeof navigator !== 'undefined' ? navigator.userAgent : '';
        await host.reportFill({
          site: String(req.site ?? ''),
          tab: String(req.tab ?? ''),
          method: String(req.method ?? 'click'),
          entryId: String(req.entryId ?? ''),
          app: /Edg\//.test(ua) ? 'Microsoft Edge'
            : /OPR\//.test(ua) ? 'Opera'
            : /Chrome\//.test(ua) ? 'Google Chrome' : '浏览器扩展',
        });
      } catch { /* 审计失败绝不影响填充本身 */ }
      return { ok: true };
    }

    // ---- 站点中文名自动补全 ----
    case 'fetch-site-info': {
      try {
        const r = await host.fetchSiteInfo(String(req.url ?? ''), String(req.title ?? ''));
        return { ok: true, data: r };
      } catch (e) {
        return errPayload(e);
      }
    }

    // ---- 打开本地管理后台 ----
    case 'open-ui': {
      try {
        // 后台 API 要令牌；扩展是唯一能经 native messaging 拿到它的地方。
        const tk = await host.uiToken();
        const port = Number(tk?.port);
        if (port > 0 && tk?.token) {
          await chrome.tabs.create({ url: `http://127.0.0.1:${port}/?t=${encodeURIComponent(tk.token)}` });
          return { ok: true };
        }
      } catch { /* 落到下面的提示 */ }
      return { ok: false, message: '本地后台未就绪：请先打开扩展（host 由扩展拉起），或双击 vault-ui.cmd' };
    }

    // ---- 内容脚本：请求凭据（点击才填，绝不自动）----
    // signup 表单：总是生成新密码（注册场景要的是新账号，即使同站已有旧账号）；
    //   落库延迟到注册提交后的「保存提示」确认。
    // login 表单：有匹配填已存；无匹配返回 null（由 popup 引导）。
    case 'get-or-generate': {
      if (!(await ensureUnlockedForLookup())) return { ok: false, code: 'locked', message: '保险库已锁定' };
      const url = authoritativePageUrl(req, sender);
      const formType = String(req.formType ?? 'login');
      if (isInsecureUrl(url)) return INSECURE_ERR;

      if (formType === 'signup') {
        const { generatePassword } = await import('../lib/generator');
        return { ok: true, data: { username: '', password: generatePassword(genParamsFrom(req)), generated: true } };
      }

      const credRes = (await route({ type: 'get-credentials', url } as Req, sender)) as {
        ok: boolean;
        data?: { username: string; password: string; matches?: Array<{ id: string; title: string; username: string; password: string }> } | null;
      };
      if (credRes.ok && credRes.data) return { ok: true, data: credRes.data };
      // login 表单无匹配：给出生成密码 + 身份列表，由内容脚本弹菜单（第二层保险，
      // 覆盖识别器把注册页误判为 login 的场景——用户永远有生成出路）
      const { generatePassword } = await import('../lib/generator');
      return { ok: true, data: { username: '', password: generatePassword(genParamsFrom(req)), generated: true, identities: await identitiesForFill() } };
    }

    // ---- 内容脚本：请求当前站点凭据（同 get-or-generate 的 login 分支）----
    case 'get-credentials': {
      if (!(await ensureUnlockedForLookup())) return { ok: false, code: 'locked', message: '保险库已锁定' };
      const url = authoritativePageUrl(req, sender);
      if (isInsecureUrl(url)) return INSECURE_ERR;
      const site = parseSiteTarget(url);
      if (!site) return { ok: true, data: null };

      // 域匹配（只碰 head，不碰密码）：与「是否已保存」共用同一套站点匹配规则
      const matches = hv.getHeads().filter((h) =>
        (h.urls ?? []).some((raw) => entryUrlMatchesSite(raw, site)));
      if (matches.length === 0) return { ok: true, data: null };

      // 多条：只返回 head 列表——内容脚本用它弹「选哪个账号」，密码在用户选定后按条取（get-secret）。
      // 第一条的密码也不提前解密下发：与「密码只在选定后按条取」的约定严格一致。
      if (matches.length > 1) {
        return {
          ok: true,
          data: {
            username: '',
            password: '',
            title: '',
            matchCount: matches.length,
            matches: matches.map((x) => ({
              id: x.id, title: x.title, username: x.username, password: '' as string,
            })),
          },
        };
      }
      const m = matches[0]!;
      const secret = await hv.getEntrySecret(host, m.id);
      return {
        ok: true,
        data: {
          username: m.username,
          password: secret.password,
          title: m.title,
          matchCount: 1,
          matches: [{ id: m.id, title: m.title, username: m.username, password: '' as string }],
        },
      };
    }

    // ---- 内容脚本：表单识别上报（保存提示与 popup「当前网站」卡片用）----
    case 'lv-forms-report': {
      const tab = sender.tab?.id;
      if (typeof tab !== 'number') return { ok: false, code: 'no-tab', message: '无法识别来源标签页' };
      formReports.set(tab, {
        url: String(req.url ?? ''),
        origin: String(req.origin ?? ''),
        forms: (req.forms as Array<Record<string, unknown>>) ?? [],
        isTop: req.isTop !== false,
        at: Date.now(),
      });
      return { ok: true };
    }

    case 'get-tab-forms': {
      // content script 只能查自己所在标签页；popup/options（无 sender.tab）可指定
      const tab = sender.tab?.id ?? Number(req.tabId);
      return { ok: true, data: { forms: formReports.get(tab)?.forms ?? [] } };
    }

    // ---- 页面内提交捕获（save float 与 popup 共用）----
    case 'lv-store-last-submit': {
      const tab = sender.tab?.id;
      if (typeof tab === 'number') {
        const submit = (req.submit as Record<string, unknown>) ?? {};
        if (await hasSavedCredential(submit as LastSubmit)) {
          await dropLastSubmit(tab);
          return { ok: true };
        }
        await putLastSubmit(tab, { ...submit, _from: String((submit as { _from?: string })._from ?? '') });
      }
      return { ok: true };
    }
    case 'lv-check-saved': {
      const candidate = (req.candidate as LastSubmit) ?? null;
      // 优先用发消息这一帧的 URL（登录框在 iframe 里时它才是真正的页面源）
      const tabUrl = sender.url || sender.tab?.url;
      const tabSite = tabUrl ? parseSiteTarget(tabUrl) : null;
      const candSite = candidate?.url ? parseSiteTarget(candidate.url) : null;
      if (!tabSite || !candSite || tabSite.origin !== candSite.origin) {
        return { ok: true, data: { saved: false } };
      }
      return { ok: true, data: { saved: await hasSavedCredential(candidate) } };
    }
    case 'lv-take-last-submit': {
      // lastSubmit 里是捕获到的表单提交（含密码），绝不允许跨标签读取；跨站跳转也不交
      const tab = sender.tab?.id ?? Number(req.tabId);
      const v = await peekLastSubmit(tab);
      if (v && !lastSubmitAllowedForSender(v, sender)) return { ok: true, data: null };
      if (await hasSavedCredential(v)) {
        await dropLastSubmit(tab);
        return { ok: true, data: null };
      }
      await dropLastSubmit(tab);
      return { ok: true, data: v };
    }
    case 'lv-clear-last-submit': {
      const tab = sender.tab?.id ?? Number(req.tabId);
      await dropLastSubmit(tab);
      return { ok: true };
    }
    case 'lv-peek-last-submit': {
      // 真实调用来自 content script：以 sender.tab.id 为准；e2e 直驱时用 req.tabId
      const tab = sender?.tab?.id ?? Number(req.tabId);
      const v = await peekLastSubmit(tab);
      // 跨站跳转（开放重定向 / OAuth 跳走）后，绝不让新页面的内容脚本读到上一站的账号密码
      if (!lastSubmitAllowedForSender(v, sender)) return { ok: true, data: null };
      if (await hasSavedCredential(v)) {
        await dropLastSubmit(tab);
        return { ok: true, data: null };
      }
      return { ok: true, data: v };
    }

    // ---- 常用身份：现在由 host 读写（payload meta 段，与条目同等加密强度）----
    case 'get-identities': {
      // 不能只在 !hv.isUnlocked() 时返回 ok:true + 空数组：SW 被回收重拉后 hv 内存标志丢失，
      // 但 host 会话仍在，此时返回空列表会让页面浮窗误报「还没有常用身份」；
      // 真锁定时也必须回 locked，让内容脚本走页内解锁后重试，而不是直接弹空身份菜单。
      if (!(await ensureUnlockedForLookup())) return { ok: false, code: 'locked', message: '保险库已锁定' };
      return { ok: true, data: { identities: await identitiesForFill() } };
    }

    case 'set-identities': {
      if (!isExtensionPageSender(sender)) return PAGE_ONLY_ERR;
      if (!(await ensureUnlockedForLookup())) return { ok: false, code: 'locked', message: '保险库已锁定' };
      await host.setIdentities((req.identities as hvHostIdentity[]) ?? []);
      return { ok: true };
    }

    case 'get-signup-options': {
      if (!(await ensureUnlockedForLookup())) return { ok: false, code: 'locked', message: '保险库已锁定' };
      const { generatePassword } = await import('../lib/generator');
      return {
        ok: true,
        data: {
          password: generatePassword(genParamsFrom(req)),
          identities: await identitiesForFill(),
        },
      };
    }

    // ---- 页面内浮窗确认保存（提交捕获 → 用户点「保存」）----
    case 'save-from-float': {
      if (!hv.isUnlocked()) return { ok: false, code: 'locked', message: '保险库已锁定' };
      const c = req.candidate as { username: string; password: string; url: string; title?: string };
      if (!c?.password) return { ok: false, code: 'no-password', message: '没有可保存的密码' };
      // 内容脚本只能保存它自己所在站点的提交（防止被页面诱导把 A 站的密码存到 B 站条目上）
      const senderUrl = sender?.url && /^https?:/i.test(sender.url) ? sender.url : '';
      if (senderUrl) {
        const sp = parseSiteTarget(senderUrl);
        if (!sp || !c.url || !entryUrlMatchesSite(c.url, sp)) {
          return { ok: false, code: 'forbidden', message: '来源与待保存站点不一致' };
        }
      }
      // 存成功就把「上次提交」清掉，否则跳转后的新页面还会再问一次
      const tab = sender.tab?.id;
      const done = (data: Record<string, unknown>) => {
        if (typeof tab === 'number') void dropLastSubmit(tab);
        return { ok: true, data };
      };

      // 同站同名账号 → 更新（密码历史由 host 在锁内合并）
      // 覆盖判定与填充/保存检查共用站点匹配：字符串 includes 会被
      // "https://evil.com/?ref=https://bank.com" 这类 URL 骗过，
      // 导致攻击者页面的保存覆盖用户 bank.com 的真实条目；而严格同源又会漏掉
      // www 与裸域互通的条目，造成重复条目。
      const candidateSite = parseSiteTarget(c.url);
      const existing = hv.getHeads().find(
        (h) => c.username && h.username === c.username && candidateSite != null &&
          (h.urls ?? []).some((u) => entryUrlMatchesSite(u, candidateSite)),
      );
      if (existing) {
        // 历史与备注都由 host 保留：这里不传 notes 键（传空串会把用户写的备注抹掉）
        await host.upsert({
          id: existing.id,
          title: existing.title,
          username: existing.username,
          urls: [...new Set([...(existing.urls ?? []), c.url])],
          createdAt: existing.createdAt,
          password: c.password,
          passwordHistory: [],
        });
        await hv.refreshHeads(host);
        return done({ action: 'updated' });
      }
      // 名称：内置映射 → 页面标题 → 域名（全程零联网）
      let newTitle = '';
      try {
        const info = await host.fetchSiteInfo(c.url, c.title ?? '');
        newTitle = info?.name ?? '';
      } catch { /* 识别失败不影响保存 */ }
      await host.upsert({
        id: crypto.randomUUID(),
        title: newTitle || (c.url.replace(/^https?:\/\//, '').split('/')[0] ?? c.url),
        username: c.username,
        password: c.password,
        urls: [c.url],
        notes: '', createdAt: '', updatedAt: '', passwordHistory: [],
      });
      await hv.refreshHeads(host);
      return done({ action: 'created' });
    }

    case 'reset-with-recovery': {
      if (!isExtensionPageSender(sender)) return PAGE_ONLY_ERR;
      // CAS 冲突时基于最新文件重做（不能把旧 envelope 原样重放，否则覆盖别人刚写的条目）
      const written = await writeVaultFileFrom(async (file) => {
        if (!file.envelope) throw Object.assign(new Error('尚未创建保险库'), { code: 'no-vault' });
        const { envelope, dek } = await resetWithRecovery(
          file.envelope, String(req.recoveryKey), String(req.newPassword),
        );
        return { envelope, result: dek };
      });
      await unlockViaHost(written.result); // v2：host 持钥匙 + 扩展解锁状态置位（老库会自动迁移）
      resetFailedAttempts();
      return { ok: true };
    }

    // ---- TPM / Windows Hello ----
    // ---- 加密程度（导出包裹模式）----
    case 'get-export-mode': {
      try {
        const r = await host.getExportMode();
        return { ok: true, data: r };
      } catch (e) {
        return errPayload(e);
      }
    }

    case 'set-export-mode': {
      if (!isExtensionPageSender(sender)) return PAGE_ONLY_ERR;
      if (!hv.isUnlocked()) return { ok: false, code: 'locked', message: '先解锁再调整' };
      try {
        const r = await host.setExportMode(String(req.mode) as 'host' | 'none' | 'strict');
        return { ok: true, data: r };
      } catch (e) {
        return errPayload(e);
      }
    }

    case 'tpm-status': {
      const r = await host.tpmStatus().catch(() => ({ available: false }));
      return { ok: true, data: r };
    }

    case 'tpm-enable': {
      if (!isExtensionPageSender(sender)) return PAGE_ONLY_ERR;
      if (!hv.isUnlocked()) return { ok: false, code: 'locked', message: '先解锁再开启' };
      try {
        const r = await host.tpmEnable();
        return { ok: true, data: r };
      } catch (e) {
        return errPayload(e);
      }
    }

    case 'tpm-disable': {
      if (!isExtensionPageSender(sender)) return PAGE_ONLY_ERR;
      try {
        const r = await host.tpmDisable();
        return { ok: true, data: r };
      } catch (e) {
        return errPayload(e);
      }
    }

    case 'unlock-tpm': {
      try {
        const r = await host.unlockTpm();
        await hv.setHeadsForResume(host);
        await markHostUnlocked();
        resetFailedAttempts();
        return { ok: true, data: { entries: r.entries, method: r.method } };
      } catch (e) {
        return errPayload(e); // tpm-cancelled / tpm-not-configured / tpm-stale / wrong… 原样透传
      }
    }

    // ---- 锁定 ----
    // 复制密码后安排一次清空（具体清空由 offscreen 文档执行）
    case 'schedule-clipboard-clear': {
      const seconds = Math.max(5, Math.min(300, Number(req.seconds ?? 30)));
      try {
        // 哈希存 storage.session：SW 被回收后闹钟触发时还能拿到（不含剪贴板明文）
        if (req.hash) await chrome.storage.session.set({ [CLIP_HASH_KEY]: String(req.hash) });
        else await chrome.storage.session.remove(CLIP_HASH_KEY).catch(() => undefined);
      } catch { /* 忽略 */ }
      try {
        chrome.alarms?.create('lv:clip-clear', { delayInMinutes: seconds / 60 });
      } catch { /* 没有 alarms 就退化为不清，不影响复制本身 */ }
      return { ok: true, data: { seconds } };
    }

    case 'lock': {
      await lockAll();
      return { ok: true };
    }

    // ---- 条目 CRUD（要求已解锁；head 常驻，secret 按需）----
    case 'entries': {
      if (!isExtensionPageSender(sender)) return PAGE_ONLY_ERR;
      if (!hv.isUnlocked()) return { ok: false, code: 'locked', message: '保险库已锁定' };
      return { ok: true, data: { entries: hv.headsAsEntries() } };
    }

    case 'get-entry-secret': {
      if (!hv.isUnlocked()) return { ok: false, code: 'locked', message: '保险库已锁定' };
      const id = String(req.id);
      // 内容脚本只能在「条目确实属于它所在站点」时按 id 取密码（多账号选择菜单用）；
      // 扩展页面（popup/options）不限制。
      const senderUrl = sender?.url && /^https?:/i.test(sender.url) ? sender.url : '';
      if (senderUrl) {
        const site = parseSiteTarget(senderUrl);
        const head = hv.getHeads().find((h) => h.id === id);
        if (!site || !head || !(head.urls ?? []).some((u) => entryUrlMatchesSite(u, site))) {
          return PAGE_ONLY_ERR;
        }
      }
      const secret = await hv.getEntrySecret(host, id);
      return { ok: true, data: secret };
    }

    case 'totp': {
      if (sender.tab || sender.url !== chrome.runtime.getURL('popup.html')) {
        return { ok: false, code: 'forbidden', message: '仅限扩展弹窗' };
      }
      if (!hv.isUnlocked()) return { ok: false, code: 'locked', message: '保险库已锁定' };
      const result = await host.authenticator(String(req.entryId), String(req.action), req.config);
      return { ok: true, data: result };
    }

    case 'save-entry': {
      if (!isExtensionPageSender(sender)) return PAGE_ONLY_ERR;
      if (!hv.isUnlocked()) return { ok: false, code: 'locked', message: '保险库已锁定' };
      const entry = req.entry as VaultEntry;
      // 保存时零延迟补上站点名（内置映射 + 页面标题，全程零联网）。
      const firstUrl = (entry.urls ?? [])[0];
      if (firstUrl && !/[\u4e00-\u9fff]/.test(entry.title ?? '')) {
        try {
          const info = await host.fetchSiteInfo(firstUrl, String(req.title ?? ''));
          if (info?.name) entry.title = info.name;
        } catch { /* 识别失败不影响保存 */ }
      }
      const oldHead = hv.getHeads().find((h) => h.id === entry.id) ?? null;
      // v2：密码历史由 host 在文件锁内合并（并发安全），扩展只传新值。
      // notes：只有调用方显式带了 notes 字段才传给 host（空串 = 用户清空备注）；
      // 调用方不带时 host 保留旧备注（快速补存/只改密码不会抹掉备注）。
      const upsertEntry: Record<string, unknown> = {
        id: entry.id,
        title: entry.title ?? '',
        username: entry.username ?? '',
        urls: entry.urls ?? [],
        createdAt: entry.createdAt || oldHead?.createdAt || '',
        password: entry.password ?? '',
        passwordHistory: [],
      };
      if (typeof entry.notes === 'string') upsertEntry.notes = entry.notes;
      const res = await host.upsert(upsertEntry);
      await hv.refreshHeads(host);
      // 保存不阻塞：内置映射没命中时，异步用标签页标题再补一次（零联网）
      void autoNameEntry(entry.id, firstUrl, entry.title ?? '', String(req.title ?? ''));
      const secret = await hv.getEntrySecret(host, entry.id);
      return {
        ok: true,
        data: {
          entry: {
            ...entry,
            createdAt: entry.createdAt || oldHead?.createdAt || '',
            updatedAt: oldHead?.updatedAt ?? '',
            password: secret.password,
            passwordHistory: secret.passwordHistory,
            notes: secret.notes,
          },
          revision: res.revision,
        },
      };
    }

    case 'delete-entry': {
      if (!isExtensionPageSender(sender)) return PAGE_ONLY_ERR;
      if (!hv.isUnlocked()) return { ok: false, code: 'locked', message: '保险库已锁定' };
      await host.remove(String(req.id));
      await hv.refreshHeads(host);
      return { ok: true };
    }

    // ---- 改主密码（v2：改的只是 wrappers，条目密文不动；host 持有的 DEK 不变）----
    case 'change-password': {
      if (!isExtensionPageSender(sender)) return PAGE_ONLY_ERR;
      // 旧密码验证也是「验密」通道：必须共享同一份失败退避，否则它是一条无退避的猜测入口
      const wait = lockoutRemainingMs();
      if (wait > 0) {
        return { ok: false, code: 'lockout', message: `尝试过于频繁，${Math.ceil(wait / 1000)} 秒后重试`, retryAfterMs: wait };
      }
      const newPassword = String(req.newPassword);
      if (newPassword.length < 8) {
        return { ok: false, code: 'weak-password', message: '新主密码至少 8 位' };
      }
      try {
        // CAS 冲突时基于最新文件重做：只重包 wrapper，payload 永远取最新文件里的那份，
        // 不会出现「改密期间另一浏览器新增的条目被旧 envelope 覆盖」。
        await writeVaultFileFrom(async (file) => {
          if (!file.envelope) throw Object.assign(new Error('尚未创建保险库'), { code: 'no-vault' });
          const { dek } = await openVault(file.envelope, String(req.oldPassword), false, { skipPayload: true });
          const next = await changeMasterPassword(file.envelope, dek, newPassword);
          return { envelope: next, result: true };
        });
        resetFailedAttempts();
        return { ok: true };
      } catch (e) {
        if (e instanceof VaultError && e.code === 'wrong-password') {
          const backoff = recordFailedAttempt();
          return { ok: false, code: 'wrong-password', message: '旧主密码错误', retryAfterMs: backoff };
        }
        return errPayload(e);
      }
    }

    // ---- 导出明文（危险操作：绕过一切加密，只在迁移/纸质备份时用）----
    // 只返回结构与值，不做文件格式；由设置页生成 CSV 并读屏确认。
    case 'export-plaintext': {
      if (!isExtensionPageSender(sender)) return PAGE_ONLY_ERR;
      if (!hv.isUnlocked()) return { ok: false, code: 'locked', message: '保险库已锁定' };
      const headsList = hv.getHeads();
      const rows = [];
      for (const h of headsList) {
        const secret = await hv.getEntrySecret(host, h.id);
        rows.push({
          title: h.title ?? '',
          username: h.username ?? '',
          password: secret.password ?? '',
          urls: (h.urls ?? []).join(' '),
          notes: secret.notes ?? '',
          createdAt: h.createdAt ?? '',
          updatedAt: h.updatedAt ?? '',
        });
      }
      return { ok: true, data: { exportedAt: new Date().toISOString(), rows } };
    }

    // ---- 导出/导入（加密 envelope 原样导出）----
    case 'export-envelope': {
      const file = await readVaultFile();
      if (!file.envelope) return { ok: false, code: 'no-vault', message: '尚未创建保险库' };
      return { ok: true, data: { envelope: file.envelope } };
    }

    case 'import-envelope': {
      if (!isExtensionPageSender(sender)) return PAGE_ONLY_ERR;
      const incoming = req.envelope as Envelope;
      if (incoming?.format !== 'localvault/v1') {
        return { ok: false, code: 'format', message: '不是合法的 LocalVault 导出文件' };
      }
      // 导入前先解开验证（可以是 v1 整包，也可以是 payload 段里装 v2 的）
      let dek: Uint8Array;
      try {
        ({ dek } = await openVault(incoming, String(req.verifyPassword)));
      } catch (e) {
        return errPayload(e);
      }
      // 冲突时重读 revision 重试即可：写入的是完整的 incoming，不依赖旧文件内容
      await writeVaultFileFrom(async () => ({ envelope: incoming, result: true }));
      try {
        await unlockViaHost(dek); // 老格式会自动迁移成 v2
      } catch (e) {
        return errPayload(e);
      }
      await markUnlocked();
      return { ok: true };
    }

    default:
      return { ok: false, code: 'unknown-type', message: '未知消息类型 ' + req.type };
  }
}

type hvHostIdentity = { id: string; label: string; value: string };

/** 保存后补站点名（零联网）：优先用标签页标题，其次内置映射。
 *  只处理「名字还是域名/URL/空」的条目，已有真名的不动。 */
async function autoNameEntry(id: string, url: string | undefined, currentTitle: string, tabTitle = ''): Promise<void> {
  if (!url) return;
  if (!isHostLikeTitle(currentTitle)) return;
  try {
    const info = await host.fetchSiteInfo(url, tabTitle);
    if (!info?.name) return;
    await host.setSiteName(id, info.name, '');
    await hv.refreshHeads(host);
  } catch { /* 识别失败不影响保存 */ }
}

/** 解锁（扩展解出 DEK → 交给 host → 扩展丢掉）。含 v1 → v2 自动迁移。 */
async function unlockViaHost(dek: Uint8Array): Promise<{ entries: number; migrated: boolean }> {
  const r = await hv.unlockWithHost(
    host,
    dek,
    async (env, base) => {
      const w = await host.write(JSON.stringify(env), base);
      return w.revision;
    },
    readVaultFile,
  );
  await markHostUnlocked(); // 跨 SW 回收的解锁标志（session 存储，浏览器关闭即清）
  return r;
}

/** 锁定：host 清 DEK + 扩展清状态 */
async function lockAll(): Promise<void> {
  await host.hostLock().catch(() => undefined); // host 可能本来就没解锁
  hv.resetState();
  await markHostLocked();
  await lock();
}

// 防止 tree-shake 移除未直接使用的导入
void HostClient; type _C = ConflictInfo;
