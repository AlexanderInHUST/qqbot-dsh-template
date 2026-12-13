import { isIP } from 'node:net';
import { ensure, fields } from './machine.js';
import { SENSITIVE_RE } from '../sensitive.js';

export function permissions(spec, policy = {}) {
  const grants = [];
  for (const [action, definition] of Object.entries(spec.actions)) {
    if (!Object.hasOwn(definition, 'feed')) continue;
    ensure(spec.source && policy.publicRead !== false && grants.length < 4, '未开放联网或超过数据源上限');
    fields(definition.feed, ['url', 'sample']);
    const { url, sample } = definition.feed;
    ensure(typeof url === 'string' && url.length <= 512 && !SENSITIVE_RE.test(url)
      && typeof sample === 'string' && Buffer.byteLength(sample) <= 4096, '需要固定地址及合成样本');
    const target = new URL(url);
    const host = target.hostname;
    ensure(target.href === url && target.protocol === 'https:' && !target.port && !target.username && !target.password
      && !target.hash && !isIP(host) && /^[a-z0-9.-]+\.[a-z]{2,}$/.test(host)
      && !/(^|\.)(localhost|local|internal|ptt\.cc)$/.test(host), '只允许规范的公开 HTTPS 域名地址');
    ensure(policy.domains === undefined || (Array.isArray(policy.domains) && policy.domains.includes(host)), '未授权该域名');
    grants.push({ action, url });
  }
  return grants;
}
