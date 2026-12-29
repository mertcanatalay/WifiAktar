import { StatusBar } from 'expo-status-bar';
import { useEffect, useState, useSyncExternalStore } from 'react';
import { SafeAreaProvider, SafeAreaView } from 'react-native-safe-area-context';
import { engine } from './src/engine';
import { HomeScreen } from './src/HomeScreen';
import { PairScreen } from './src/PairScreen';
import { useTheme } from './src/theme';

export default function App() {
  const c = useTheme();
  const state = useSyncExternalStore(engine.subscribe, engine.get);
  const [repairing, setRepairing] = useState(false);
  useEffect(() => { void engine.start(); }, []);
  return (
    <SafeAreaProvider>
      <StatusBar style="auto" />
      <SafeAreaView style={{ flex: 1, backgroundColor: c.bg }}>
        {state.ready && (state.computer && !repairing
          ? <HomeScreen state={state} onRepair={() => setRepairing(true)} />
          : <PairScreen onClose={repairing ? () => setRepairing(false) : undefined} />)}
      </SafeAreaView>
    </SafeAreaProvider>
  );
}
