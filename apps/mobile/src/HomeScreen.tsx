import * as DocumentPicker from 'expo-document-picker';
import * as ImagePicker from 'expo-image-picker';
import * as Sharing from 'expo-sharing';
import { useState } from 'react';
import { ActivityIndicator, Alert, FlatList, Platform, Text, View } from 'react-native';
import { formatSize } from '@wifi-aktar/shared';
import { Button } from './Button';
import { engine, type Item, type State } from './engine';
import { useTheme } from './theme';

const fail = (e: unknown) => Alert.alert('Olmadı', String((e as Error)?.message ?? e));

function Row({ item }: { item: Item }) {
  const c = useTheme();
  const open = item.status === 'waiting' || item.status === 'active' || item.status === 'saving';
  const pct = item.size ? item.done / item.size : 0;
  const status = item.status === 'waiting' ? `${formatSize(item.size)}, sırada`
    : item.status === 'active' ? `${formatSize(item.done)} / ${formatSize(item.size)}`
      : item.status === 'saving' ? 'Kaydediliyor' : item.note;
  return (
    <View style={{ flexDirection: 'row', alignItems: 'center', gap: 12, paddingVertical: 12, borderTopWidth: 1, borderColor: c.line }}>
      <View
        accessible accessibilityLabel={item.dir === 'in' ? 'Bilgisayardan' : 'Bilgisayara'}
        style={{ width: 34, height: 34, borderRadius: 10, backgroundColor: c.tint, alignItems: 'center', justifyContent: 'center' }}
      >
        <Text style={{ color: c.accent, fontSize: 18, fontWeight: '700' }}>{item.dir === 'in' ? '↓' : '↑'}</Text>
      </View>
      <View style={{ flex: 1, gap: 3 }}>
        <Text numberOfLines={1} ellipsizeMode="middle" style={{ fontSize: 16, fontWeight: '600', color: c.ink }}>{item.name}</Text>
        <Text style={{ fontSize: 14, color: item.status === 'error' ? c.bad : c.soft, fontVariant: ['tabular-nums'] }}>{status}</Text>
        {open && (
          <View
            accessibilityRole="progressbar" accessibilityValue={{ min: 0, max: 100, now: Math.round(pct * 100) }}
            style={{ height: 5, borderRadius: 3, backgroundColor: c.line, overflow: 'hidden' }}
          >
            <View style={{ height: 5, width: `${pct * 100}%`, backgroundColor: c.accent }} />
          </View>
        )}
      </View>
      {(item.status === 'waiting' || item.status === 'active') && (
        <Button kind="quiet" title="İptal" label={`${item.name} aktarımını iptal et`} onPress={() => engine.cancel(item.id)} />
      )}
      {item.status === 'error' && <Button kind="quiet" title="Yeniden dene" onPress={() => engine.retry(item.id)} />}
      {item.uri && (
        <Button kind="quiet" title="Paylaş" label={`${item.name} dosyasını paylaş`} onPress={() => void Sharing.shareAsync(item.uri!, { mimeType: item.mime }).catch(fail)} />
      )}
    </View>
  );
}

export function HomeScreen({ state, onRepair }: { state: State; onRepair: () => void }) {
  const c = useTheme();
  const [preparing, setPreparing] = useState(false);

  async function pick(run: () => Promise<Parameters<typeof engine.send>[0]>) {
    setPreparing(true);
    try {
      const files = await run();
      if (files.length) engine.send(files);
    } catch (e) { fail(e); } finally { setPreparing(false); }
  }

  const photos = () => pick(async () => {
    const r = await ImagePicker.launchImageLibraryAsync({ mediaTypes: ['images', 'videos'], allowsMultipleSelection: true, quality: 1 });
    return (r.assets ?? []).map((a, i) => ({
      uri: a.uri, mime: a.mimeType ?? 'application/octet-stream', name: a.fileName ?? `Foto ${i + 1}.${a.uri.split('.').pop()}`,
    }));
  });
  const documents = () => pick(async () => {
    const r = await DocumentPicker.getDocumentAsync({ multiple: true, copyToCacheDirectory: true });
    return (r.assets ?? []).map((a) => ({ uri: a.uri, name: a.name, mime: a.mimeType ?? 'application/octet-stream' }));
  });

  const link = {
    online: 'Bağlı', connecting: 'Bağlanıyor', offline: 'Ulaşılamıyor. Bilgisayarda uygulama açık mı, aynı ağda mısınız?',
    unpaired: 'Bu telefonun eşleşmesi kaldırılmış.',
  }[state.link];
  const finished = state.items.some((i) => ['done', 'cancelled', 'error'].includes(i.status));

  return (
    <FlatList
      data={state.items} keyExtractor={(i) => i.id} renderItem={({ item }) => <Row item={item} />}
      contentContainerStyle={{ padding: 20, width: '100%', maxWidth: 720, alignSelf: 'center' }}
      ListHeaderComponent={
        <View style={{ gap: 18, paddingBottom: 6 }}>
          <View style={{ flexDirection: 'row', alignItems: 'flex-start' }}>
            <View style={{ flex: 1, gap: 4 }}>
              <Text accessibilityRole="header" style={{ fontSize: 28, fontWeight: '700', color: c.ink }}>{state.computer}</Text>
              <Text style={{ fontSize: 16, lineHeight: 22, color: state.link === 'online' ? c.accent : c.soft }}>{link}</Text>
            </View>
            <Button
              kind="quiet" title="Ayır" label="Bilgisayarı ayır"
              onPress={() => Alert.alert(`${state.computer} ayrılsın mı?`, 'Yeniden bağlanmak için QR kodu tekrar okutman gerekir.', [
                { text: 'Vazgeç', style: 'cancel' },
                { text: 'Ayır', style: 'destructive', onPress: () => void engine.unpair().catch(fail) },
              ])}
            />
          </View>
          {state.link === 'unpaired' ? <Button kind="primary" title="Yeniden eşleştir" onPress={onRepair} /> : (
            <View style={{ gap: 10 }}>
              <Button kind="primary" title="Fotoğraf veya video gönder" disabled={preparing} onPress={() => void photos()} />
              <Button title="Dosya gönder" disabled={preparing} onPress={() => void documents()} />
            </View>
          )}
          {preparing && <ActivityIndicator color={c.accent} accessibilityLabel="Dosyalar hazırlanıyor" />}
          {Platform.OS === 'android' && (
            <Button
              kind="quiet" title={state.folder ? 'Kayıt klasörünü değiştir' : 'Gelen dosyalar için klasör seç'}
              onPress={() => void engine.chooseFolder().catch(() => {})}
            />
          )}
          <View style={{ flexDirection: 'row', alignItems: 'center', justifyContent: 'space-between', minHeight: 40 }}>
            <Text accessibilityRole="header" style={{ fontSize: 18, fontWeight: '600', color: c.ink }}>Aktarımlar</Text>
            {finished && <Button kind="quiet" title="Bitenleri temizle" onPress={() => engine.clear()} />}
          </View>
        </View>
      }
      ListEmptyComponent={
        <Text style={{ fontSize: 16, lineHeight: 23, color: c.soft }}>
          Bilgisayardan gönderilenler burada görünür. Aktarım sürerken uygulamayı açık tut.
        </Text>
      }
    />
  );
}
