import { CameraView, useCameraPermissions } from 'expo-camera';
import { useEffect, useRef, useState } from 'react';
import { ActivityIndicator, KeyboardAvoidingView, Linking, Platform, ScrollView, Text, TextInput, View } from 'react-native';
import { Button } from './Button';
import { engine } from './engine';
import { useTheme } from './theme';

export function PairScreen({ onClose }: { onClose?: () => void }) {
  const c = useTheme();
  const [permission, ask] = useCameraPermissions();
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState('');
  const [manual, setManual] = useState(false);
  const [link, setLink] = useState('');
  const last = useRef('');
  const working = useRef(false);

  async function connect(url: string) {
    if (working.current || url === last.current) return;
    working.current = true;
    last.current = url;
    setBusy(true);
    setError('');
    try {
      await engine.pair(url);
      onClose?.();
    } catch (e) {
      setError((e as Error).message);
      // Aynı kod birkaç saniye sonra yeniden denenebilsin.
      setTimeout(() => { last.current = ''; }, 3000);
    } finally {
      working.current = false;
      setBusy(false);
    }
  }

  // Kopyalanan bağlantı telefonda açılırsa doğrudan eşleş.
  useEffect(() => {
    void Linking.getInitialURL().then((u) => { if (u?.startsWith('wifiaktar://pair')) void connect(u); });
    const s = Linking.addEventListener('url', ({ url }) => { if (url.startsWith('wifiaktar://pair')) void connect(url); });
    return () => s.remove();
  }, []);

  return (
    <KeyboardAvoidingView style={{ flex: 1 }} behavior={Platform.OS === 'ios' ? 'padding' : undefined}>
      <ScrollView contentContainerStyle={{ padding: 20, gap: 18, flexGrow: 1 }} keyboardShouldPersistTaps="handled">
        <View style={{ gap: 6 }}>
          <Text accessibilityRole="header" style={{ fontSize: 30, fontWeight: '700', color: c.ink }}>Bilgisayarını bağla</Text>
          <Text style={{ fontSize: 16, lineHeight: 23, color: c.soft }}>
            Bilgisayarda WifiAktar uygulamasını aç, ekrandaki QR kodu okut. İki cihaz da aynı Wi-Fi ağında olmalı.
          </Text>
        </View>

        {!manual && (
          <View style={{ aspectRatio: 1, borderRadius: 20, overflow: 'hidden', backgroundColor: c.card, justifyContent: 'center' }}>
            {permission?.granted ? (
              <CameraView
                style={{ flex: 1 }} barcodeScannerSettings={{ barcodeTypes: ['qr'] }}
                onBarcodeScanned={({ data }) => void connect(data)}
              />
            ) : permission && (
              <View style={{ padding: 24, gap: 14 }}>
                <Text style={{ fontSize: 16, lineHeight: 23, textAlign: 'center', color: c.ink }}>QR kodu okutmak için kameraya izin ver.</Text>
                <Button
                  kind="primary" title={permission.canAskAgain ? 'Kamerayı aç' : 'Ayarları aç'}
                  onPress={() => void (permission.canAskAgain ? ask() : Linking.openSettings())}
                />
              </View>
            )}
          </View>
        )}

        {manual && (
          <View style={{ gap: 12 }}>
            <TextInput
              value={link} onChangeText={setLink} placeholder="wifiaktar://pair?…" placeholderTextColor={c.soft} accessibilityLabel="Eşleşme bağlantısı"
              autoCapitalize="none" autoCorrect={false} multiline
              style={{ minHeight: 96, borderWidth: 1, borderColor: c.line, borderRadius: 12, padding: 14, fontSize: 16, color: c.ink, textAlignVertical: 'top' }}
            />
            <Button kind="primary" title="Bağlan" disabled={!link.trim() || busy} onPress={() => { last.current = ''; void connect(link); }} />
          </View>
        )}

        {busy && <ActivityIndicator color={c.accent} accessibilityLabel="Bağlanıyor" />}
        {!!error && <Text accessibilityLiveRegion="polite" style={{ fontSize: 16, lineHeight: 23, color: c.bad }}>{error}</Text>}
        <Button kind="quiet" title={manual ? 'QR kodu okut' : 'Bağlantıyı elle yapıştır'} onPress={() => { setManual(!manual); setError(''); }} />
        {onClose && <Button kind="quiet" title="Geri dön" onPress={onClose} />}
      </ScrollView>
    </KeyboardAvoidingView>
  );
}
