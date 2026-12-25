import { useMemo, useState } from 'react';
import {
    SafeAreaView,
    Platform,
    Button,
    Text,
    View,
    ScrollView,
    useColorScheme
} from 'react-native';
import KindeSDK from '../src/SDK/KindeSDK';

// ⚠️ IMPORTANT: Update these values before running the example!
// 1. Set your Kinde domain (e.g., https://yourapp.kinde.com)
// 2. Set your Kinde client ID from the Kinde dashboard
// 3. The redirect URI scheme (before ://) must match CFBundleURLSchemes in example/ios/KindeSDKRN/Info.plist
// 4. Add both redirect URIs to your Kinde application's "Allowed callback URLs"
const kindeConfig = {
    domain: 'https://YOUR_SUBDOMAIN.kinde.com',
    clientId: 'YOUR_CLIENT_ID',
    redirectUri: 'com.kindesdkrn://kinde_callback',
    logoutRedirectUri: 'com.kindesdkrn://kinde_logout',
    scope: 'openid profile email offline'
};

export default function App() {
    const [status, setStatus] = useState<string>('Not authenticated');
    const [error, setError] = useState<string | null>(null);
    const isDarkMode = useColorScheme() === 'dark';
    const colors = isDarkMode
        ? {
              background: '#111827',
              text: '#f9fafb',
              errorBackground: '#7f1d1d',
              errorText: '#fee2e2',
              button: Platform.OS === 'android' ? '#1d4ed8' : '#93c5fd'
          }
        : {
              background: '#ffffff',
              text: '#111827',
              errorBackground: '#fee2e2',
              errorText: '#991b1b',
              button: '#2563eb'
          };

    const client = useMemo(() => {
        // KindeSDK constructor signature (issuer, redirectUri, clientId, logoutRedirectUri, scope?)
        return new KindeSDK(
            kindeConfig.domain,
            kindeConfig.redirectUri,
            kindeConfig.clientId,
            kindeConfig.logoutRedirectUri,
            kindeConfig.scope
        );
    }, []);

    const onLogin = async () => {
        setError(null);
        setStatus('Logging in…');
        try {
            const token = await client.login();
            if (!token) {
                setStatus('Login cancelled / failed');
                return;
            }
            setStatus(`Logged in. Expires: ${token.expires_in ?? 'n/a'}`);
        } catch (e: any) {
            setStatus('Login error');
            setError(e?.message ?? String(e));
        }
    };

    const onLogout = async () => {
        setError(null);
        setStatus('Logging out…');
        try {
            const ok = await client.logout(false);
            setStatus(
                ok
                    ? 'Local session cleared; logout return URL received'
                    : 'Local session cleared; logout return not received'
            );
        } catch (e: any) {
            setStatus('Logout error');
            setError(e?.message ?? String(e));
        }
    };

    return (
        <SafeAreaView style={{ flex: 1, backgroundColor: colors.background }}>
            <ScrollView contentContainerStyle={{ padding: 16 }}>
                <Text
                    style={{
                        color: colors.text,
                        fontSize: 20,
                        fontWeight: '600'
                    }}
                >
                    KindeSDKRN sample
                </Text>
                <Text style={{ color: colors.text }}>Status: {status}</Text>
                {error ? (
                    <View
                        style={{
                            padding: 12,
                            backgroundColor: colors.errorBackground
                        }}
                    >
                        <Text style={{ color: colors.errorText }}>{error}</Text>
                    </View>
                ) : null}
                <Button title="Login" color={colors.button} onPress={onLogin} />
                <Button
                    title="Logout"
                    color={colors.button}
                    onPress={onLogout}
                />
                <Text
                    style={{
                        color: colors.text,
                        marginTop: 12,
                        opacity: 0.7
                    }}
                >
                    Set kindeConfig in example/App.tsx before testing.
                </Text>
            </ScrollView>
        </SafeAreaView>
    );
}
