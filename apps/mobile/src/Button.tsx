import { Pressable, Text } from 'react-native';
import { useTheme } from './theme';

export function Button({ title, onPress, kind = 'plain', disabled, label }: {
  title: string; onPress: () => void; kind?: 'primary' | 'plain' | 'quiet'; disabled?: boolean; label?: string;
}) {
  const c = useTheme();
  return (
    <Pressable
      accessibilityRole="button" accessibilityLabel={label ?? title} disabled={disabled} onPress={onPress} hitSlop={6}
      style={({ pressed }) => ({
        minHeight: kind === 'quiet' ? 36 : 50, paddingHorizontal: kind === 'quiet' ? 8 : 18, borderRadius: 12,
        alignItems: 'center', justifyContent: 'center', opacity: disabled ? 0.45 : pressed ? 0.7 : 1,
        backgroundColor: kind === 'primary' ? c.accent : kind === 'plain' ? c.card : 'transparent',
      })}
    >
      <Text style={{ fontSize: kind === 'quiet' ? 15 : 17, fontWeight: '600', color: kind === 'primary' ? c.onAccent : kind === 'quiet' ? c.accent : c.ink }}>
        {title}
      </Text>
    </Pressable>
  );
}
