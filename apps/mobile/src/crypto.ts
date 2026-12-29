import { AESEncryptionKey, AESSealedData, aesDecryptAsync, aesEncryptAsync, getRandomBytes } from 'expo-crypto';
import type { Crypto } from '@wifi-aktar/shared';

// Aynı anahtar her parçada yeniden içe aktarılmasın.
const keys = new WeakMap<Uint8Array, Promise<AESEncryptionKey>>();
function imported(raw: Uint8Array) {
  let k = keys.get(raw);
  if (!k) keys.set(raw, k = AESEncryptionKey.import(raw) as Promise<AESEncryptionKey>);
  return k;
}

export const nativeCrypto: Crypto = {
  async seal(key, data, aad) {
    const sealed = await aesEncryptAsync(data, await imported(key), { additionalData: aad });
    return (await sealed.combined()) as Uint8Array;
  },
  async open(key, data, aad) {
    return aesDecryptAsync(AESSealedData.fromCombined(data), await imported(key), { additionalData: aad, output: 'bytes' });
  },
  random: (n) => getRandomBytes(n),
};
