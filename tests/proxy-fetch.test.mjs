import test from 'node:test';
import assert from 'node:assert/strict';
import {
  normalizeProxyCandidate,
  parseMacScutilProxy,
  parseWindowsRegProxy
} from '../lib/proxy-fetch.mjs';

test('parseWindowsRegProxy parses enabled single and multi-protocol Windows system proxy entries', () => {
  const regSingle = [
    'HKEY_CURRENT_USER\\Software\\Microsoft\\Windows\\CurrentVersion\\Internet Settings',
    '    ProxyEnable    REG_DWORD    0x1',
    '    ProxyServer    REG_SZ    127.0.0.1:10808'
  ].join('\r\n');
  const parsed = parseWindowsRegProxy(regSingle);
  assert.equal(parsed.length, 1);
  assert.equal(parsed[0].protocol, 'http:');
  assert.equal(parsed[0].host, '127.0.0.1');
  assert.equal(parsed[0].port, 10808);

  const regDisabled = regSingle.replace('0x1', '0x0');
  assert.deepEqual(parseWindowsRegProxy(regDisabled), []);

  const regMulti = [
    '    ProxyEnable    REG_DWORD    0x1',
    '    ProxyServer    REG_SZ    http=127.0.0.1:7890;https=127.0.0.1:7890;socks=127.0.0.1:7891'
  ].join('\r\n');
  const multi = parseWindowsRegProxy(regMulti);
  assert.equal(multi.length, 3);
  assert.equal(multi[2].protocol, 'socks5:');
  assert.equal(multi[2].port, 7891);
});

test('parseMacScutilProxy and normalizeProxyCandidate handle macOS scutil and socks aliases', () => {
  const scutil = [
    '<dictionary> {',
    '  HTTPSEnable : 1',
    '  HTTPSPort : 7897',
    '  HTTPSProxy : 127.0.0.1',
    '  SOCKSEnable : 1',
    '  SOCKSPort : 7898',
    '  SOCKSProxy : 127.0.0.1',
    '}'
  ].join('\n');
  const list = parseMacScutilProxy(scutil);
  assert.equal(list.length, 2);
  assert.equal(list[0].port, 7897);
  assert.equal(list[1].protocol, 'socks5:');
  assert.equal(list[1].port, 7898);

  const socksAlias = normalizeProxyCandidate('socks://127.0.0.1:1080');
  assert.equal(socksAlias.protocol, 'socks5:');
  assert.equal(socksAlias.port, 1080);
});
