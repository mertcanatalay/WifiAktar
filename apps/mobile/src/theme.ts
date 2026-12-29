import { useColorScheme } from 'react-native';

const light = { bg: '#ffffff', card: '#eef2f4', line: '#d5dde1', ink: '#152028', soft: '#51616b', accent: '#00695f', onAccent: '#ffffff', tint: '#e0f2ef', bad: '#b3261e' };
const dark: typeof light = { bg: '#16191d', card: '#1f252a', line: '#343b42', ink: '#e9eef1', soft: '#a2b0b9', accent: '#4fd1bf', onAccent: '#06231f', tint: '#17332f', bad: '#ff9d94' };
export type Theme = typeof light;
export const useTheme = () => (useColorScheme() === 'dark' ? dark : light);
