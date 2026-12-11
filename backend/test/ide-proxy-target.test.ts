import { describe, it, expect } from 'vitest';
import { resolveIdeTargetUrl } from '../src/services/ide-proxy.service.js';

// Pure per-VM target resolution — the routing precedence that decides WHICH
// guest a tenant's IDE session lands on. A regression here is the "every IDE
// opens the same VM" incident, so it's worth pinning down explicitly.
const vmA = { ipAddress: '192.168.1.222' };
const vmB = { ipAddress: '192.168.1.40' };
const vmNone = { ipAddress: null };

describe('resolveIdeTargetUrl', () => {
  it('the rig override wins over everything (test-only escape hatch)', () => {
    expect(resolveIdeTargetUrl(vmA, { IDE_TARGET_OVERRIDE: 'http://stand-in:18080' })).toBe(
      'http://stand-in:18080',
    );
  });

  it('targets the guest LAN IP on port 8080 by default', () => {
    expect(resolveIdeTargetUrl(vmA, {})).toBe('http://192.168.1.222:8080');
  });

  it('honours IDE_GUEST_PORT', () => {
    expect(resolveIdeTargetUrl(vmA, { IDE_GUEST_PORT: '9000' })).toBe('http://192.168.1.222:9000');
  });

  it('returns null when the guest has no known IP', () => {
    expect(resolveIdeTargetUrl(vmNone, {})).toBeNull();
  });

  it('two different VMs resolve to two different targets (no global clobber)', () => {
    expect(resolveIdeTargetUrl(vmA, {})).not.toBe(resolveIdeTargetUrl(vmB, {}));
  });
});

// The address comes from the guest agent, which the guest's root user controls.
// It must never be able to steer the proxy at another host or port.
describe('resolveIdeTargetUrl — guest-reported address is untrusted', () => {
  it('refuses hostnames, ports, fragments and paths smuggled into the address', () => {
    for (const ipAddress of [
      'rebind.example:2375#',
      'evil.example',
      'localhost',
      '10.0.0.5:2375',
      '10.0.0.5#',
      '10.0.0.5/x',
      '[10.0.0.5]',
      ' 10.0.0.5 :22',
    ]) {
      expect(resolveIdeTargetUrl({ ipAddress }, {}), ipAddress).toBeNull();
    }
  });

  it('refuses loopback, metadata, multicast and non-canonical IPv4 forms', () => {
    for (const ipAddress of ['127.0.0.1', '0.0.0.0', '169.254.169.254', '224.0.0.1', '255.255.255.255', '0177.0.0.1', '2130706433', '0x7f.1']) {
      expect(resolveIdeTargetUrl({ ipAddress }, {}), ipAddress).toBeNull();
    }
  });

  it('refuses IPv6 loopback, link-local, multicast, zones and embedded IPv4', () => {
    for (const ipAddress of ['::1', '::', 'fe80::1', 'fe80::1%eth0', 'ff02::1', '::ffff:127.0.0.1', '::ffff:7f00:1', '64:ff9b::7f00:1']) {
      expect(resolveIdeTargetUrl({ ipAddress }, {}), ipAddress).toBeNull();
    }
  });

  it('brackets a global or ULA IPv6 literal so the URL is valid', () => {
    expect(resolveIdeTargetUrl({ ipAddress: 'fd00::10' }, {})).toBe('http://[fd00::10]:8080');
    expect(resolveIdeTargetUrl({ ipAddress: '2001:DB8:0:0::5' }, {})).toBe('http://[2001:db8::5]:8080');
  });
});
