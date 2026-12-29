# WifiAktar

Telefon ile bilgisayar arasında, aynı Wi-Fi ağında, internete çıkmadan dosya aktarır.

- `apps/desktop`: Electron uygulaması. Aktarım sunucusu da bunun içinde (`src/hub.ts`).
- `apps/mobile`: React Native (Expo) uygulaması.
- `packages/shared`: iki tarafın ortak mesaj biçimi ve aktarım istemcisi.

## Çalıştırma

    npm install
    npm run desktop
    npm run mobile

Telefonda Expo Go'yu aç, terminaldeki QR ile uygulamayı başlat, sonra uygulamanın içinden bilgisayar ekranındaki QR'ı okut.

## Denetim

    npm test
    npm run typecheck

## Nasıl çalışır

- QR kodda bilgisayarın adresi ve tek kullanımlık bir anahtar bulunur. Eşleşince telefona kalıcı, ayrı bir anahtar verilir.
- Bütün istek ve yanıtlar AES-256-GCM ile şifrelenir. Dosya adları da şifrelidir.
- Dosyalar 1 MB'lık parçalarla gider. Bağlantı koparsa aktarım kaldığı parçadan sürer.
- Bilgisayara gelenler `İndirilenler/WifiAktar` klasörüne kaydedilir. Uygulamadan değiştirilebilir.
- Varsayılan port 48620.
