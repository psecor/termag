import { isIP } from 'net';

/** A described EC2 instance's primary private IPv4, or null when EC2 gave none (or not an address). Pure. */
export function primaryPrivateIp(inst: { PrivateIpAddress?: string | null } | null | undefined): string | null {
  const ip = inst?.PrivateIpAddress?.trim();
  return ip && isIP(ip) === 4 ? ip : null;
}
