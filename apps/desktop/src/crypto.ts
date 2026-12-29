import { createCipheriv, createDecipheriv, randomBytes } from 'node:crypto';
import type { Crypto } from '@wifi-aktar/shared';

export const nodeCrypto: Crypto = {
  async seal(key, data, aad) {
    const iv = randomBytes(12);
    const c = createCipheriv('aes-256-gcm', key, iv).setAAD(aad);
    return new Uint8Array(Buffer.concat([iv, c.update(data), c.final(), c.getAuthTag()]));
  },
  async open(key, sealed, aad) {
    if (sealed.length < 28) throw new Error('Kısa mesaj');
    const d = createDecipheriv('aes-256-gcm', key, sealed.subarray(0, 12), { authTagLength: 16 }).setAAD(aad);
    d.setAuthTag(sealed.subarray(-16));
    return new Uint8Array(Buffer.concat([d.update(sealed.subarray(12, -16)), d.final()]));
  },
  random: (n) => new Uint8Array(randomBytes(n)),
};
