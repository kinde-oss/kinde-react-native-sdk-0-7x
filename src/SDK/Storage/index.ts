import { jwtDecode } from 'jwt-decode';
import { TokenPersistenceError } from '../../common/exceptions/token-persistence.exception';
import {
    AccessTokenDecoded,
    IdTokenDecoded,
    TokenResponse,
    UserProfile
} from '../../types/KindeSDK';
import { TokenType } from '../Enums/TokenType.enum';
import BaseStore from './Base';

type StorageDriver = {
    getItem: () => Promise<unknown>;
    setItem: (value: string) => Promise<boolean>;
    clear: () => Promise<boolean>;
};

class Storage extends BaseStore {
    /** Increases every time `clearAll()` runs. See `getSessionGeneration()`. */
    private sessionGeneration = 0;

    constructor() {
        super();
    }

    /**
     * A number that changes whenever the stored session is cleared: any
     * `clearAll()`, including `logout()`, the clean-up `login()`/`register()`
     * do before opening the browser, and a failed refresh. Code that writes tokens
     * after waiting on something can compare it before and after to tell that
     * the user signed out meanwhile.
     */
    getSessionGeneration(): number {
        return this.sessionGeneration;
    }

    async getStorage(): Promise<StorageDriver> {
        const builder = await import('./RNStorage');
        const StorageBuilder =
            (builder as { default?: { default?: new () => StorageDriver } })
                .default?.default ??
            (builder as { default?: new () => StorageDriver }).default ??
            (builder as unknown as new () => StorageDriver);
        return new (StorageBuilder as new () => StorageDriver)();
    }

    async getToken(): Promise<TokenResponse | null> {
        const storage = await this.getStorage();
        const cred = await storage.getItem();
        try {
            if (typeof cred === 'object') {
                // RNStorage (KeyChain)
                return cred
                    ? JSON.parse((cred as { password: string }).password)
                    : null;
            }
            // Expo Secure Store
            return cred ? JSON.parse(cred as string) : null;
        } catch (_) {
            return null;
        }
    }

    async setToken(token: string | TokenResponse): Promise<void> {
        const storage = await this.getStorage();
        const serializedToken = this.convertString(token);
        const expected = JSON.parse(serializedToken) as TokenResponse;

        const written = await storage.setItem(serializedToken);
        if (!written) {
            throw new TokenPersistenceError(
                'Secure storage rejected the token write'
            );
        }

        const stored = await this.getToken();
        if (!stored?.access_token) {
            throw new TokenPersistenceError(
                'Access token was not found in secure storage after persist'
            );
        }

        if (
            expected.access_token &&
            stored.access_token !== expected.access_token
        ) {
            throw new TokenPersistenceError(
                'Persisted access token does not match the expected value'
            );
        }
    }

    async hasAccessToken(): Promise<boolean> {
        return Boolean(await this.getAccessToken());
    }

    async getTokenType(type: TokenType) {
        const token = await this.getToken();
        const newType =
            type === TokenType.ID_TOKEN ? type : TokenType.ACCESS_TOKEN;
        return token?.[newType] ?? null;
    }

    async getAccessToken() {
        return this.getTokenType(TokenType.ACCESS_TOKEN);
    }

    async getIdToken(): Promise<string | null> {
        return this.getTokenType(TokenType.ID_TOKEN);
    }

    async getExpiredAt() {
        const token = await this.getAccessToken();
        return token ? jwtDecode<AccessTokenDecoded>(token)?.['exp'] : 0;
    }

    getState() {
        return this.getItem('state');
    }

    setState(newState: string): void {
        this.setItem('state', this.convertString(newState));
    }

    getCodeVerifier() {
        return this.getItem('codeVerifier');
    }

    setCodeVerifier(newCodeVerifier: string): void {
        this.setItem('codeVerifier', this.convertString(newCodeVerifier));
    }

    getNonce() {
        return this.getItem('nonce');
    }

    setNonce(newNonce: string): void {
        this.setItem('nonce', this.convertString(newNonce));
    }

    getCodeChallenge() {
        return this.getItem('codeChallenge');
    }

    setCodeChallenge(newCodeChallenge: string): void {
        this.setItem('codeChallenge', this.convertString(newCodeChallenge));
    }

    async clearAll() {
        this.sessionGeneration += 1;
        this.clear();
        const storage = await this.getStorage();
        return storage.clear();
    }

    async getUserProfile(): Promise<UserProfile> {
        const token = await this.getIdToken();
        const payload = (token ? jwtDecode(token) : {}) as IdTokenDecoded;
        return {
            id: payload['sub'] ?? '',
            given_name: payload['given_name'] ?? '',
            family_name: payload['family_name'] ?? '',
            email: payload['email'] ?? '',
            picture: payload['picture'] ?? ''
        };
    }

    convertString(str: string | object): string {
        return typeof str === 'string' ? str : JSON.stringify(str);
    }
}

const sessionStorage = (globalThis.__kindeSdkStorage =
    globalThis.__kindeSdkStorage ?? new Storage());

export default sessionStorage;
