import { isIP } from 'node:net';
import ipaddr from 'ipaddr.js';

function parseIp(value) {
  return value && !value.includes('%') && isIP(value) ? ipaddr.process(value) : null;
}

export function readTrustedProxies(value = '') {
  if (value.trim().toLowerCase() === 'none') return [];
  return value.split(',').map((entry) => entry.trim()).filter(Boolean).map((entry) => {
    const [address, prefix, extra] = entry.split('/');
    const ip = parseIp(address);
    const width = isIP(address) === 4 ? 32 : 128;
    const mappedBits = width === 128 && ip?.kind() === 'ipv4' ? 96 : 0;
    const bits = prefix === undefined ? width : /^\d+$/.test(prefix) ? Number(prefix) : NaN;
    if (!ip || extra !== undefined || !(bits >= mappedBits && bits <= width)) {
      throw new Error('GATEWAY_TRUSTED_PROXIES 必须填写逗号分隔的 IP 地址或 CIDR');
    }
    return [ip, bits - mappedBits];
  });
}

function socketIp(req) {
  return parseIp(req.socket.remoteAddress?.split('%', 1)[0]);
}

function isTrusted(ip, trustedProxies) {
  return trustedProxies.some(([network, bits]) => ip.kind() === network.kind() && ip.match(network, bits));
}

export function isTrustedProxy(req, trustedProxies) {
  const peer = socketIp(req);
  return Boolean(peer && isTrusted(peer, trustedProxies));
}

export function clientIpFor(req, trustedProxies) {
  const peer = socketIp(req);
  if (!peer) return '';
  const forwarded = req.headers['x-forwarded-for'];
  if (!isTrusted(peer, trustedProxies) || typeof forwarded !== 'string' || !forwarded.trim()) return peer.toString();

  // 仅越过名单中的代理，取从网关向外遇到的第一个客户端地址。
  let client = peer;
  for (const address of forwarded.split(',').reverse()) {
    client = parseIp(address.trim());
    if (!client) return peer.toString();
    if (!isTrusted(client, trustedProxies)) break;
  }
  return client.toString();
}
