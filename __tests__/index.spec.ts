// @ts-nocheck

const { KindeSDK } = require(process.cwd() + '/src/index');
import { jwtDecode } from 'jwt-decode';
import Url from 'url-parse';
import RNStorage from '../src/SDK/Storage/RNStorage';
import Storage from '../src/SDK/Storage';
import { authorize } from 'react-native-app-auth';
import { Linking } from 'react-native';

const crypto = require('crypto');

Object.defineProperty(globalThis, 'crypto', {
    value: {
        getRandomValues: (arr) => crypto.randomBytes(arr.length),
        subtle: {
            digest: (algorithm, data) => {
                return new Promise((resolve) => {
                    const hash = crypto.createHash(
                        algorithm.replace('-', '').toLowerCase()
                    );
                    hash.update(Buffer.from(data));
                    resolve(hash.digest());
                });
            }
        }
    }
});

const fakeTokenResponse = {
    access_token: 'this_is_access_token',
    refresh_token: 'this_is_refresh_token',
    id_token: 'this_is_id_token',
    scope: 'this_is_scope',
    token_type: 'this_is_token_type',
    expires_in: 86400 // 1 day
};

function FormDataMock() {
    this[Symbol.for('state')] = [] as Array<{
        name: string;
        value: string;
    }>;
}

FormDataMock.prototype.append = function (key: string, value: string) {
    this[Symbol.for('state')].push({ key, value });
};

jest.mock('react-native-keychain', () => ({
    setGenericPassword: jest.fn().mockResolvedValue(),
    getGenericPassword: jest.fn().mockResolvedValue(),
    resetGenericPassword: jest.fn().mockResolvedValue()
}));

jest.mock('react-native-app-auth', () => ({
    authorize: jest.fn().mockResolvedValue({}),
    logout: jest.fn().mockResolvedValue({})
}));

jest.mock('react-native', () => ({
    Linking: {
        canOpenURL: jest.fn().mockResolvedValue(true),
        openURL: jest.fn().mockResolvedValue(true),
        addEventListener: jest.fn((eventName, handler) => {
            // Default behavior: immediately simulate a redirect back into the app.
            if (eventName === 'url' && typeof handler === 'function') {
                setTimeout(() => {
                    try {
                        handler({
                            url: 'myapp://myhost.kinde.com/kinde_callback'
                        });
                    } catch (_) {
                        // ignore
                    }
                }, 0);
            }
            return { remove: jest.fn() };
        }),
        removeEventListener: jest.fn(),
        getInitialURL: jest
            .fn()
            .mockResolvedValue('myapp://myhost.kinde.com/kinde_callback')
    }
}));

global.FormData = FormDataMock;

const configuration = {
    issuer: 'https://myhost.kinde.com',
    redirectUri: 'myapp://myhost.kinde.com/kinde_callback',
    clientId: 'test@live',
    logoutRedirectUri: 'myapp://myhost.kinde.com/kinde_callback',
    scope: 'openid profile email offline',
    authorizationEndpoint: 'https://myhost.kinde.com/oauth2/auth',
    tokenEndpoint: 'https://myhost.kinde.com/oauth2/token',
    logoutEndpoint: 'https://myhost.kinde.com/logout',
    fakeState: 'uUj8nEDL-jxeDbS_si86i7UsFmG5ewf0axDu96pdHGc',
    fakeCodeVerifier: 'K9E0HqVA4oxGuJqFWoasgmGKzI3Uxehdr9nTF2jaLR8',
    fakeCodeChallenge: '3Aqg8_tu8aNwnxPmhE1b1ONsThy-b6hppET0knva9Kc'
};

const fakeUserDetail = {
    id: 'kp:58ece9f68a7c4c098efc1cf45c774e16',
    given_name: 'test',
    family_name: 'user',
    email: 'usertesting@yopmail.com',
    picture: ''
};

const fakePayloadFromDecodeToken = {
    azp: 'test@live',
    iss: 'https://myhost.kinde.com',
    org_code: 'org_e5f28e1676d',
    org_codes: ['org_e5f28e1676d'],
    permissions: ['read:profile', 'read:email']
};

const getValueByKey = (obj: Record<string, any>, key: string) => obj[key];

jest.mock(process.cwd() + '/src/SDK/Utils', () => {
    const actualUtils = jest.requireActual(process.cwd() + '/src/SDK/Utils');

    return {
        ...actualUtils,
        checkNotNull: jest.fn((reference, name) => {
            if (reference === null || reference === undefined) {
                throw new Error(`${name} cannot be empty`);
            }
            return reference;
        }),
        checkAdditionalParameters: jest.fn(
            actualUtils.checkAdditionalParameters
        ),
        addAdditionalParameters: jest.fn((target, additionalParameters) => {
            const keyExists = Object.keys(additionalParameters);
            if (keyExists.length) {
                keyExists.forEach((key) => {
                    target[key] = getValueByKey(additionalParameters, key);
                });
            }
            return target;
        }),
        convertObject2FormData: jest.fn((obj: Record<string, any>) => {
            const formData = new FormData();

            Object.keys(obj).forEach((k) => {
                formData.append(k, obj[k]);
            });

            return formData;
        })
    };
});

jest.mock(process.cwd() + '/src/ApiClient', () =>
    jest.requireActual(process.cwd() + '/src/ApiClient')
);

const dataDecoded = {
    azp: 'test@live',
    iss: 'https://myhost.kinde.com',
    org_code: 'org_e5f28e1676d',
    org_codes: ['org_e5f28e1676d'],
    permissions: ['read:profile', 'read:email'],
    exp: new Date().getTime() / 1000 + 1000 * 60 * 60,
    email: 'usertesting@yopmail.com',
    family_name: 'user',
    given_name: 'test',
    sub: 'kp:58ece9f68a7c4c098efc1cf45c774e16',
    preferred_email: 'usertesting@yopmail.com'
};

jest.mock('jwt-decode', () => ({ jwtDecode: jest.fn().mockReturnValue() }));

const createKeychainMock = (initialPassword = null) => {
    const storage = { password: initialPassword };
    return {
        storage,
        getItem: jest.fn(async () =>
            storage.password
                ? { username: 'kinde', password: storage.password }
                : false
        ),
        setItem: jest.fn(async (value) => {
            storage.password =
                typeof value === 'string' ? value : JSON.stringify(value);
            return true;
        })
    };
};

const flushPromises = () => new Promise(process.nextTick);

let keychainMock = createKeychainMock();
let globalClient;
describe('KindeSDK', () => {
    beforeEach(() => {
        jwtDecode.mockReturnValueOnce(dataDecoded);

        globalClient = new KindeSDK(
            configuration.issuer,
            configuration.redirectUri,
            configuration.clientId,
            configuration.logoutRedirectUri
        );

        keychainMock = createKeychainMock();
        RNStorage.prototype.getItem = keychainMock.getItem;
        RNStorage.prototype.setItem = keychainMock.setItem;

        global.fetch = jest.fn(() =>
            Promise.resolve({
                json: () => Promise.resolve(fakeTokenResponse)
            })
        );

        fetch.mockClear();
        jest.clearAllMocks();
    });

    describe('Initial', () => {
        test('throws an error when issuer is not passed', () => {
            expect(() => {
                new KindeSDK();
            }).toThrow('Issuer cannot be empty');
        });

        test('throws an error when redirectUrl is not passed', () => {
            expect(() => {
                new KindeSDK(configuration.issuer);
            }).toThrow('Redirect URI cannot be empty');
        });

        test('throws an error when Client ID is not passed', () => {
            expect(() => {
                new KindeSDK(configuration.issuer, configuration.redirectUri);
            }).toThrow('Client Id cannot be empty');
        });

        test('throws an error when logoutRedirectUri is not passed', () => {
            expect(() => {
                new KindeSDK(
                    configuration.issuer,
                    configuration.redirectUri,
                    configuration.clientId
                );
            }).toThrow('Logout Redirect URI');
        });

        test('Matching authorizationEndpoint', () => {
            expect(globalClient.authorizationEndpoint).toBe(
                configuration.authorizationEndpoint
            );
        });

        test('Matching tokenEndpoint', () => {
            expect(globalClient.tokenEndpoint).toBe(
                configuration.tokenEndpoint
            );
        });

        test('Matching logoutEndpoint', () => {
            expect(globalClient.logoutEndpoint).toBe(
                configuration.logoutEndpoint
            );
        });

        test('calls handleDeepLink with the initial URL when `Linking.getInitialURL` is called', async () => {
            Linking.getInitialURL.mockResolvedValueOnce('kinde.com');

            const handleDeepLinkSpy = jest.spyOn(
                KindeSDK.prototype,
                'handleDeepLink'
            );

            new KindeSDK(
                configuration.issuer,
                configuration.redirectUri,
                configuration.clientId,
                configuration.logoutRedirectUri
            );

            await new Promise(process.nextTick);

            expect(handleDeepLinkSpy).toHaveBeenCalledWith('kinde.com');

            handleDeepLinkSpy.mockRestore();
        });

        test.each([null, undefined])(
            'normalizes an absent initial URL (%s) without starting login',
            async (initialUrl) => {
                Linking.getInitialURL.mockResolvedValueOnce(initialUrl);
                const handleDeepLinkSpy = jest.spyOn(
                    KindeSDK.prototype,
                    'handleDeepLink'
                );
                const loginSpy = jest.spyOn(KindeSDK.prototype, 'login');

                new KindeSDK(
                    configuration.issuer,
                    configuration.redirectUri,
                    configuration.clientId,
                    configuration.logoutRedirectUri
                );

                await flushPromises();

                expect(handleDeepLinkSpy).toHaveBeenCalledWith(null);
                expect(loginSpy).not.toHaveBeenCalled();

                handleDeepLinkSpy.mockRestore();
                loginSpy.mockRestore();
            }
        );

        test('calls handleDeepLink with the URL when `Linking.addEventListener` is called', async () => {
            const handleDeepLinkSpy = jest.spyOn(
                KindeSDK.prototype,
                'handleDeepLink'
            );

            new KindeSDK(
                configuration.issuer,
                configuration.redirectUri,
                configuration.clientId,
                configuration.logoutRedirectUri
            );

            const urlListener = Linking.addEventListener.mock.calls.find(
                (call) => call[0] === 'url'
            );

            const urlListenerCallback = urlListener[1];

            urlListenerCallback({ url: 'kinde.com' });

            await new Promise(process.nextTick);

            expect(handleDeepLinkSpy).toHaveBeenCalledWith('kinde.com');

            handleDeepLinkSpy.mockRestore();
        });
    });

    describe('handleDeepLink', () => {
        test('does not call login when there is no url', async () => {
            const loginSpy = jest.spyOn(KindeSDK.prototype, 'login');

            globalClient.handleDeepLink(null);

            expect(loginSpy).not.toHaveBeenCalled();

            loginSpy.mockRestore();
        });

        test('does not call login when the url has no invitation code', async () => {
            const loginSpy = jest.spyOn(KindeSDK.prototype, 'login');

            const testUrls = [
                'test.com',
                'test.com/kinde_callback',
                'myapp://test.com/kinde_callback',
                'myapp://myhost.kinde.com/kinde_callback'
            ];

            for (const url of testUrls) {
                globalClient.handleDeepLink(url);
                expect(loginSpy).not.toHaveBeenCalled();
            }

            loginSpy.mockRestore();
        });

        test('calls login with "create" prompt and invitationCode when the url has an invitation code parameter', async () => {
            const loginSpy = jest.spyOn(KindeSDK.prototype, 'login');

            globalClient.handleDeepLink(
                'myapp://test.com/anything?invitation_code=random_code'
            );

            expect(loginSpy).toHaveBeenCalledWith({
                prompt: 'create',
                invitationCode: 'random_code'
            });

            loginSpy.mockRestore();
        });

        test.each([
            'myapp://user@kinde_logout?invitation_code=x',
            'myapp://kinde_logout/?invitation_code=x',
            'myapp://kinde_logout/other?invitation_code=x'
        ])(
            'does not start an invitation login from logout route %s',
            async (url) => {
                const loginSpy = jest.spyOn(KindeSDK.prototype, 'login');
                const client = new KindeSDK(
                    configuration.issuer,
                    configuration.redirectUri,
                    configuration.clientId,
                    'myapp://kinde_logout'
                );

                client.handleDeepLink(url);

                expect(loginSpy).not.toHaveBeenCalled();

                loginSpy.mockRestore();
            }
        );

        test('allows invitations on a distinct path that shares a logout prefix', async () => {
            const loginSpy = jest.spyOn(KindeSDK.prototype, 'login');
            const client = new KindeSDK(
                configuration.issuer,
                configuration.redirectUri,
                configuration.clientId,
                'myapp://myhost/logout'
            );

            client.handleDeepLink(
                'myapp://myhost/logout-invite?invitation_code=x'
            );

            expect(loginSpy).toHaveBeenCalledWith({
                prompt: 'create',
                invitationCode: 'x'
            });

            loginSpy.mockRestore();
        });

        test('allows invitations on a shared destination outside an active logout', async () => {
            const loginSpy = jest.spyOn(KindeSDK.prototype, 'login');

            globalClient.handleDeepLink(
                `${configuration.logoutRedirectUri}?invitation_code=x`
            );

            expect(loginSpy).toHaveBeenCalledWith({
                prompt: 'create',
                invitationCode: 'x'
            });

            loginSpy.mockRestore();
        });

        test('suppresses invitations across instances with differing logout URIs', async () => {
            const loginSpy = jest.spyOn(KindeSDK.prototype, 'login');
            const logoutRedirect = 'myapp://callback/logout-a';
            const otherClient = new KindeSDK(
                configuration.issuer,
                'myapp://callback/login',
                configuration.clientId,
                'myapp://callback/logout-b'
            );
            const pendingDestination =
                otherClient.redirectDestinationKey(logoutRedirect);
            KindeSDK.pendingLogouts.set(pendingDestination, 1);

            try {
                otherClient.handleDeepLink(
                    `${logoutRedirect}?invitation_code=x`
                );
                expect(loginSpy).not.toHaveBeenCalled();
            } finally {
                KindeSDK.pendingLogouts.delete(pendingDestination);
                loginSpy.mockRestore();
            }
        });

        test('suppresses invitations across the full logout event dispatch', async () => {
            const listeners: Array<(event: { url: string }) => void> = [];
            const subscribe = (
                _event: string,
                listener: (event: { url: string }) => void
            ) => {
                listeners.push(listener);
                return { remove: jest.fn() };
            };
            const destination = 'myapp://callback/logout';
            const redirect = `${destination}?source=logout`;
            const loginSpy = jest
                .spyOn(KindeSDK.prototype, 'login')
                .mockResolvedValue(null);
            Linking.addEventListener
                .mockImplementationOnce(subscribe)
                .mockImplementationOnce(subscribe)
                .mockImplementationOnce(subscribe);
            const client = new KindeSDK(
                configuration.issuer,
                destination,
                configuration.clientId,
                redirect
            );
            const returned = jest.fn();
            const returnEvent = { url: `${redirect}&invitation_code=x` };
            let secondClient: KindeSDK;
            Linking.openURL.mockImplementationOnce(async () => {
                secondClient = new KindeSDK(
                    configuration.issuer,
                    `${destination}/`,
                    configuration.clientId,
                    `${destination}/`
                );
                listeners[1]({ url: destination });
                listeners[1]({
                    url: 'myapp://user@callback/logout?source=logout'
                });
                listeners[1]({
                    url: 'myapp://callback/logout/other?source=logout'
                });
            });

            try {
                const logout = client.logout().then(returned);
                await flushPromises();
                expect(listeners).toHaveLength(3);
                expect(returned).not.toHaveBeenCalled();
                for (const listener of listeners) listener(returnEvent);
                await logout;
                expect(returned).toHaveBeenCalledWith(true);
                expect(loginSpy).not.toHaveBeenCalled();

                listeners[2](returnEvent);
                expect(loginSpy).toHaveBeenCalledTimes(1);
                expect(loginSpy.mock.contexts[0]).toBe(secondClient);
            } finally {
                loginSpy.mockRestore();
            }
        });

        test.each(['https://app.example.com/', 'https://app.example.com/?x=1'])(
            'completes a host-only HTTPS logout on normalized return %s',
            async (returnUrl) => {
                let listener: (event: { url: string }) => void = () => {};
                const client = new KindeSDK(
                    configuration.issuer,
                    configuration.redirectUri,
                    configuration.clientId,
                    'https://app.example.com'
                );
                Linking.addEventListener.mockImplementationOnce(
                    (_event: string, handler: typeof listener) => {
                        listener = handler;
                        return { remove: jest.fn() };
                    }
                );
                const returned = jest.fn();
                const opened = new Promise<void>((resolve) =>
                    Linking.openURL.mockImplementationOnce(async () =>
                        resolve()
                    )
                );
                const logout = client.logout().then(returned);
                await opened;

                listener({ url: 'https://app.example.com/other' });
                await flushPromises();
                expect(returned).not.toHaveBeenCalled();

                listener({ url: returnUrl });
                await logout;
                expect(returned).toHaveBeenCalledWith(true);
            }
        );
    });

    describe('Redirect', () => {
        test('[RNStorage] Open authenticate endpoint', async () => {
            authorize.mockResolvedValue({
                authorizationCode: 'random_code',
                codeVerifier: configuration.fakeCodeVerifier
            });
            await globalClient.login();
            expect(Storage.getCodeVerifier()).toEqual(
                configuration.fakeCodeVerifier
            );

            expect(authorize).toHaveBeenCalledWith(
                expect.objectContaining({
                    clientId: configuration.clientId,
                    redirectUrl: configuration.redirectUri,
                    scopes: configuration.scope.split(' '),
                    serviceConfiguration: {
                        authorizationEndpoint:
                            configuration.authorizationEndpoint,
                        tokenEndpoint: configuration.tokenEndpoint
                    },
                    skipCodeExchange: true,
                    usePKCE: true
                })
            );
        });

        test('[RNStorage] Open registration endpoint', async () => {
            authorize.mockResolvedValue({
                authorizationCode: 'random_code',
                codeVerifier: configuration.fakeCodeVerifier
            });
            await globalClient.register();

            expect(authorize).toHaveBeenCalledWith(
                expect.objectContaining({
                    clientId: configuration.clientId,
                    redirectUrl: configuration.redirectUri,
                    scopes: configuration.scope.split(' '),
                    serviceConfiguration: {
                        authorizationEndpoint:
                            configuration.authorizationEndpoint,
                        tokenEndpoint: configuration.tokenEndpoint
                    },
                    additionalParameters: expect.objectContaining({
                        prompt: 'create'
                    }),
                    skipCodeExchange: true,
                    usePKCE: true
                })
            );
        });

        test('[RNStorage] Logout', async () => {
            await globalClient.logout();
            // We don't have an idToken in storage by default here, so logout falls back to opening the logout URL.
            const { Linking } = require('react-native');
            expect(Linking.openURL).toHaveBeenCalledWith(
                `${configuration.logoutEndpoint}?${new URLSearchParams({
                    redirect: configuration.logoutRedirectUri
                }).toString()}`
            );
        });

        test('[RNStorage] User logged out', async () => {
            // Even if we have an idToken, we still use Kinde's /logout to clear the Kinde server session.
            RNStorage.prototype.getItem = jest.fn().mockReturnValue({
                password: JSON.stringify({
                    ...fakeTokenResponse,
                    id_token: 'this_is_id_token'
                })
            });

            const rs = await globalClient.logout();
            expect(rs).toEqual(true);

            const { Linking } = require('react-native');
            expect(Linking.openURL).toHaveBeenCalledWith(
                `${configuration.logoutEndpoint}?${new URLSearchParams({
                    redirect: configuration.logoutRedirectUri
                }).toString()}`
            );
        });

        test.each([
            [
                '[RNStorage] Logout returns false when URL cannot be opened',
                'resolves-false'
            ],
            [
                '[RNStorage] Logout handles canOpenURL rejection gracefully',
                'rejects'
            ]
        ])('%s', async (_name, scenario) => {
            const { Linking } = require('react-native');
            if (scenario === 'rejects') {
                // Simulate canOpenURL throwing an error
                Linking.canOpenURL = jest
                    .fn()
                    .mockRejectedValue(new Error('URL scheme not supported'));
            } else {
                // Simulate canOpenURL returning false (URL cannot be opened)
                Linking.canOpenURL = jest.fn().mockResolvedValue(false);
            }
            const rs = await globalClient.logout();
            expect(rs).toEqual(false);
        });

        test('[RNStorage] Create Organization', async () => {
            authorize.mockResolvedValue({
                authorizationCode: 'random_code',
                codeVerifier: configuration.fakeCodeVerifier
            });
            await globalClient.createOrg();

            expect(authorize).toHaveBeenCalledWith(
                expect.objectContaining({
                    additionalParameters: expect.objectContaining({
                        prompt: 'create',
                        is_create_org: 'true'
                    })
                })
            );
        });

        test('[RNStorage] Received token from login', async () => {
            authorize.mockResolvedValue({
                authorizationCode: 'random_code',
                codeVerifier: configuration.fakeCodeVerifier
            });
            RNStorage.prototype.getItem = jest.fn().mockReturnValue({
                password: JSON.stringify(fakeTokenResponse)
            });

            const token = await globalClient.login();
            expect(token).toEqual({
                access_token: 'this_is_access_token',
                refresh_token: 'this_is_refresh_token',
                id_token: 'this_is_id_token',
                scope: 'this_is_scope',
                token_type: 'this_is_token_type',
                expires_in: 86400
            });
        });

        test.each([
            ['user_cancelled', '[RNStorage] Dismiss web browser'],
            [
                'org.openid.appauth.general error -3',
                '[RNStorage] Cancel web browser (iOS AppAuth)'
            ]
        ])('%s: %s', async (errorMessage) => {
            authorize.mockRejectedValue(new Error(errorMessage));
            const token = await globalClient.login();
            expect(token).toEqual(null);
        });

        test('Logout Revoke Token', async () => {
            global.fetch = jest.fn(() =>
                Promise.resolve({
                    status: 200,
                    json: () => Promise.resolve(fakeTokenResponse)
                })
            );

            const rs = await globalClient.logout(true);

            expect(rs).toEqual(true);
        });
    });

    describe('Token', () => {
        test('Check not authenticated', async () => {
            const authenticated = await globalClient.isAuthenticated;
            expect(authenticated).toEqual(false);
        });

        test('Get Token instance without URL', async () => {
            let throwErr = null;

            try {
                await globalClient.getToken();
            } catch (error) {
                throwErr = error;
            }
            expect(throwErr?.message).toEqual('URL cannot be empty');
        });

        test('Get Token instance got an error from Kinde response', async () => {
            let throwErr = null;
            try {
                await globalClient.getToken(
                    `${configuration.redirectUri}?code=random_code&error=random_error&error_description=invalid`
                );
            } catch (error) {
                throwErr = error;
            }
            expect(throwErr?.message).toEqual('invalid');
        });

        test('Get Token instance', async () => {
            const token = await globalClient.getToken(
                `${configuration.redirectUri}?code=random_code`
            );
            expect(token).toEqual({
                access_token: 'this_is_access_token',
                refresh_token: 'this_is_refresh_token',
                id_token: 'this_is_id_token',
                scope: 'this_is_scope',
                token_type: 'this_is_token_type',
                expires_in: 86400
            });
        });
        test('[RNStorage] Check authenticated in the case access_token still valid ', async () => {
            RNStorage.prototype.getItem = jest.fn().mockReturnValue({
                password: JSON.stringify(fakeTokenResponse)
            });

            const authenticated = await globalClient.isAuthenticated;
            expect(authenticated).toEqual(true);
        });

        test('[RNStorage] Check authenticated use refresh_token', async () => {
            keychainMock.storage.password = JSON.stringify({
                ...fakeTokenResponse,
                access_token: '',
                expires_in: 0
            });

            const authenticated = await globalClient.isAuthenticated;
            expect(authenticated).toEqual(true);
            expect(keychainMock.storage.password).toBe(
                JSON.stringify(fakeTokenResponse)
            );
        });

        test('[RNStorage] returns the stored access token when it is still valid', async () => {
            RNStorage.prototype.getItem = jest.fn().mockReturnValue({
                password: JSON.stringify(fakeTokenResponse)
            });

            const accessToken = await globalClient.getValidAccessToken();

            expect(accessToken).toEqual(fakeTokenResponse.access_token);
            expect(global.fetch).not.toHaveBeenCalled();
        });

        test('[RNStorage] clears the stored session when refresh is rejected with invalid_grant during isAuthenticated', async () => {
            keychainMock.storage.password = JSON.stringify({
                ...fakeTokenResponse,
                access_token: '',
                expires_in: 0
            });
            const clearSpy = jest
                .spyOn(Storage, 'clearAll')
                .mockImplementation(async () => {
                    keychainMock.storage.password = null;
                    return true;
                });
            global.fetch = jest.fn(() =>
                Promise.resolve({
                    json: () =>
                        Promise.resolve({
                            error: 'invalid_grant',
                            error_description: 'refresh token expired'
                        })
                })
            );

            try {
                const authenticated = await globalClient.isAuthenticated;

                expect(authenticated).toEqual(false);
                expect(clearSpy).toHaveBeenCalledTimes(1);
                expect(keychainMock.storage.password).toBe(null);
            } finally {
                clearSpy.mockRestore();
            }
        });

        test('[RNStorage] refreshes before returning a valid access token', async () => {
            keychainMock.storage.password = JSON.stringify({
                ...fakeTokenResponse,
                access_token: '',
                expires_in: 0
            });

            const refreshedTokensResponse = {
                ...fakeTokenResponse,
                access_token: 'this_is_new_access_token',
                refresh_token: 'this_is_new_refresh_token',
                id_token: 'this_is_new_id_token'
            };
            global.fetch = jest.fn(() =>
                Promise.resolve({
                    json: () => Promise.resolve(refreshedTokensResponse)
                })
            );

            const accessToken = await globalClient.getValidAccessToken();

            expect(accessToken).toEqual(refreshedTokensResponse.access_token);
            expect(keychainMock.storage.password).toBe(
                JSON.stringify(refreshedTokensResponse)
            );
        });

        test('[RNStorage] Check not authenticated when JWT valid but access token missing from storage', async () => {
            keychainMock.storage.password = JSON.stringify({
                ...fakeTokenResponse,
                access_token: '',
                refresh_token: ''
            });

            const authenticated = await globalClient.isAuthenticated;
            expect(authenticated).toEqual(false);
        });

        test('[RNStorage] clears storage when a valid access token cannot be produced', async () => {
            keychainMock.storage.password = JSON.stringify({
                ...fakeTokenResponse,
                access_token: '',
                expires_in: 0
            });
            const clearSpy = jest
                .spyOn(RNStorage.prototype, 'clear')
                .mockImplementation(async () => {
                    keychainMock.storage.password = null;
                    return true;
                });
            global.fetch = jest.fn(() =>
                Promise.resolve({
                    json: () => Promise.resolve({ error: 'error' })
                })
            );

            try {
                const accessToken = await globalClient.getValidAccessToken();

                expect(accessToken).toBe(null);
                expect(clearSpy).toHaveBeenCalledTimes(1);
                expect(keychainMock.storage.password).toBe(null);
            } finally {
                clearSpy.mockRestore();
            }
        });

        test('[RNStorage] Get Token instance when user is authenticated', async () => {
            RNStorage.prototype.getItem = jest.fn().mockReturnValue({
                password: JSON.stringify({
                    ...fakeTokenResponse
                })
            });
            const token = await globalClient.getToken();
            expect(token).toEqual({
                access_token: 'this_is_access_token',
                refresh_token: 'this_is_refresh_token',
                id_token: 'this_is_id_token',
                scope: 'this_is_scope',
                token_type: 'this_is_token_type',
                expires_in: 86400
            });
        });
    });

    describe('Payload', () => {
        test('[RNStorage] Get claim via access token', async () => {
            RNStorage.prototype.getItem = jest.fn().mockReturnValue({
                password: JSON.stringify(fakeTokenResponse)
            });

            expect((await globalClient.getClaim('iss')).value).toBe(
                fakePayloadFromDecodeToken.iss
            );
            expect((await globalClient.getClaim('iss')).name).toBe('iss');
        });

        test('[RNStorage] Get claim via id token', async () => {
            RNStorage.prototype.getItem = jest.fn().mockReturnValue({
                password: JSON.stringify(fakeTokenResponse)
            });

            expect((await globalClient.getClaim('azp', 'id_token')).value).toBe(
                fakePayloadFromDecodeToken.azp
            );

            expect((await globalClient.getClaim('azp', 'id_token')).name).toBe(
                'azp'
            );
        });

        test('[RNStorage] Get permissions', async () => {
            RNStorage.prototype.getItem = jest.fn().mockReturnValue({
                password: JSON.stringify(fakeTokenResponse)
            });
            expect(await globalClient.getPermissions()).toEqual({
                orgCode: fakePayloadFromDecodeToken.org_code,
                permissions: fakePayloadFromDecodeToken.permissions
            });
        });

        test('[RNStorage] Get existed permission', async () => {
            RNStorage.prototype.getItem = jest.fn().mockReturnValue({
                password: JSON.stringify(fakeTokenResponse)
            });
            expect(await globalClient.getPermission('read:profile')).toEqual({
                orgCode: fakePayloadFromDecodeToken.org_code,
                isGranted: true
            });
        });

        test('[RNStorage] Get non-existed permission', async () => {
            RNStorage.prototype.getItem = jest.fn().mockReturnValue({
                password: JSON.stringify(fakeTokenResponse)
            });
            expect(await globalClient.getPermission('write:profile')).toEqual({
                orgCode: fakePayloadFromDecodeToken.org_code,
                isGranted: false
            });
        });

        test('[RNStorage] Get organization', async () => {
            RNStorage.prototype.getItem = jest.fn().mockReturnValue({
                password: JSON.stringify(fakeTokenResponse)
            });
            expect(await globalClient.getOrganization()).toEqual({
                orgCode: fakePayloadFromDecodeToken.org_code
            });
        });

        test('[RNStorage] Get organizations', async () => {
            RNStorage.prototype.getItem = jest.fn().mockReturnValue({
                password: JSON.stringify(fakeTokenResponse)
            });
            expect(await globalClient.getUserOrganizations()).toEqual({
                orgCodes: fakePayloadFromDecodeToken.org_codes
            });
        });

        test('[RNStorage] Get User Details', async () => {
            RNStorage.prototype.getItem = jest.fn().mockReturnValue({
                password: JSON.stringify(fakeTokenResponse)
            });
            expect(await globalClient.getUserDetails()).toEqual(fakeUserDetail);
        });
    });

    describe('Get Boolean Flag', () => {
        test('[RNStorage] Get Value', async () => {
            RNStorage.prototype.getItem = jest.fn().mockReturnValue({
                password: JSON.stringify(fakeTokenResponse)
            });

            expect(
                await globalClient.getBooleanFlag('is_dark_mode', true)
            ).toEqual(true);
        });

        test('[RNStorage] Throw an error in the case no default value provided', async () => {
            RNStorage.prototype.getItem = jest.fn().mockReturnValue({
                password: JSON.stringify(fakeTokenResponse)
            });

            await expect(
                globalClient.getBooleanFlag('is_dark_mode')
            ).rejects.toThrow(
                "This flag 'is_dark_mode' was not found, and no default value has been provided"
            );
        });
    });

    describe('Get Integer Flag', () => {
        test('[RNStorage] Get Value', async () => {
            RNStorage.prototype.getItem = jest.fn().mockReturnValue({
                password: JSON.stringify(fakeTokenResponse)
            });

            expect(await globalClient.getIntegerFlag('limit', 1)).toEqual(1);
        });

        test('[RNStorage] Throw an error in the case no default value provided', async () => {
            RNStorage.prototype.getItem = jest.fn().mockReturnValue({
                password: JSON.stringify(fakeTokenResponse)
            });

            await expect(globalClient.getIntegerFlag('limit')).rejects.toThrow(
                "This flag 'limit' was not found, and no default value has been provided"
            );
        });
    });

    describe('Get String Flag', () => {
        test('[RNStorage] Get Value', async () => {
            RNStorage.prototype.getItem = jest.fn().mockReturnValue({
                password: JSON.stringify(fakeTokenResponse)
            });

            expect(await globalClient.getStringFlag('theme', 'blue')).toEqual(
                'blue'
            );
        });

        test('[RNStorage] Throw an error in the case no default value provided', async () => {
            RNStorage.prototype.getItem = jest.fn().mockReturnValue({
                password: JSON.stringify(fakeTokenResponse)
            });

            await expect(globalClient.getStringFlag('theme')).rejects.toThrow(
                "This flag 'theme' was not found, and no default value has been provided"
            );
        });
    });

    describe('token persistence', () => {
        test('[RNStorage] setToken throws when secure storage write is rejected', async () => {
            RNStorage.prototype.setItem = jest.fn().mockResolvedValue(false);

            await expect(
                Storage.setToken(fakeTokenResponse)
            ).rejects.toMatchObject({
                name: 'TokenPersistenceError',
                message: 'Secure storage rejected the token write'
            });
        });

        test('[RNStorage] setToken throws when access token is missing after read-back', async () => {
            RNStorage.prototype.setItem = jest.fn().mockResolvedValue(true);
            RNStorage.prototype.getItem = jest.fn().mockResolvedValue(false);

            await expect(
                Storage.setToken(fakeTokenResponse)
            ).rejects.toMatchObject({
                name: 'TokenPersistenceError',
                message:
                    'Access token was not found in secure storage after persist'
            });
        });

        test('[RNStorage] setToken throws when persisted access token does not match expected', async () => {
            RNStorage.prototype.setItem = jest.fn().mockResolvedValue(true);
            RNStorage.prototype.getItem = jest.fn().mockResolvedValue({
                username: 'kinde',
                password: JSON.stringify({
                    ...fakeTokenResponse,
                    access_token: 'different_access_token'
                })
            });

            await expect(
                Storage.setToken(fakeTokenResponse)
            ).rejects.toMatchObject({
                name: 'TokenPersistenceError',
                message:
                    'Persisted access token does not match the expected value'
            });
        });
    });

    describe('forceTokenRefresh', () => {
        test(`[RNStorage] Throws an error if no refresh token found in storage`, async () => {
            RNStorage.prototype.getItem = jest.fn().mockReturnValue({
                password: JSON.stringify({ refresh_token: undefined })
            });
            await expect(globalClient.forceTokenRefresh()).rejects.toThrow(
                'No refresh token available to perform token refresh.'
            );
        });

        test('[RNStorage] Stores newly fetched tokens in storage', async () => {
            keychainMock.storage.password = JSON.stringify(fakeTokenResponse);

            const formData = new FormData();
            const { refresh_token } = JSON.parse(keychainMock.storage.password);
            formData.append('client_id', configuration.clientId);
            formData.append('grant_type', 'refresh_token');
            formData.append('refresh_token', refresh_token);

            const newTokensResponse = {
                ...fakeTokenResponse,
                access_token: 'this_is_new_access_token',
                refresh_token: 'this_is_new_refresh_token',
                id_token: 'this_is_new_id_token'
            };
            global.fetch = jest.fn(() =>
                Promise.resolve({
                    json: () => Promise.resolve(newTokensResponse)
                })
            );

            await globalClient.forceTokenRefresh();
            expect(global.fetch).toHaveBeenCalled();
            expect(global.fetch.mock.calls[0][1].body).toEqual(formData);
            expect(keychainMock.storage.password).toBe(
                JSON.stringify(newTokensResponse)
            );
        });

        test('[RNStorage] returns null when token persist fails after refresh', async () => {
            keychainMock.storage.password = JSON.stringify(fakeTokenResponse);
            RNStorage.prototype.setItem = jest.fn().mockResolvedValue(false);

            const response = await globalClient.forceTokenRefresh();
            expect(response).toBe(null);
        });

        test(`[RNStorage] returns "null" in the event network call rejects`, async () => {
            RNStorage.prototype.getItem = jest.fn().mockReturnValue({
                password: JSON.stringify(fakeTokenResponse)
            });
            global.fetch = jest.fn(() =>
                Promise.resolve({
                    json: () => Promise.resolve({ error: 'error' })
                })
            );

            const response = await globalClient.forceTokenRefresh();
            expect(response).toBe(null);
            expect(global.fetch).toHaveBeenCalled();
        });

        test('[RNStorage] shares a single in-flight refresh across concurrent refresh calls', async () => {
            keychainMock.storage.password = JSON.stringify(fakeTokenResponse);

            const newTokensResponse = {
                ...fakeTokenResponse,
                access_token: 'this_is_new_access_token',
                refresh_token: 'this_is_new_refresh_token',
                id_token: 'this_is_new_id_token'
            };

            let resolveFetch;
            const fetchResponse = new Promise((resolve) => {
                resolveFetch = resolve;
            });

            global.fetch = jest.fn(() => fetchResponse);

            const firstRefresh = globalClient.forceTokenRefresh();
            const secondRefresh = globalClient.forceTokenRefresh();

            await flushPromises();
            await flushPromises();

            expect(global.fetch).toHaveBeenCalledTimes(1);

            resolveFetch({
                json: () => Promise.resolve(newTokensResponse)
            });

            await expect(
                Promise.all([firstRefresh, secondRefresh])
            ).resolves.toEqual([newTokensResponse, newTokensResponse]);
            expect(keychainMock.setItem).toHaveBeenCalledTimes(1);
            expect(keychainMock.storage.password).toBe(
                JSON.stringify(newTokensResponse)
            );
        });

        test('[RNStorage] shares the same refresh request between isAuthenticated and forceTokenRefresh', async () => {
            keychainMock.storage.password = JSON.stringify({
                ...fakeTokenResponse,
                access_token: ''
            });

            const newTokensResponse = {
                ...fakeTokenResponse,
                access_token: 'this_is_new_access_token',
                refresh_token: 'this_is_new_refresh_token',
                id_token: 'this_is_new_id_token'
            };

            let resolveFetch;
            const fetchResponse = new Promise((resolve) => {
                resolveFetch = resolve;
            });

            global.fetch = jest.fn(() => fetchResponse);

            const authenticatedPromise = globalClient.isAuthenticated;
            const refreshPromise = globalClient.forceTokenRefresh();

            await flushPromises();
            await flushPromises();

            expect(global.fetch).toHaveBeenCalledTimes(1);

            resolveFetch({
                json: () => Promise.resolve(newTokensResponse)
            });

            await expect(authenticatedPromise).resolves.toBe(true);
            await expect(refreshPromise).resolves.toEqual(newTokensResponse);
            expect(keychainMock.setItem).toHaveBeenCalledTimes(1);
        });

        test('[RNStorage] concurrent isAuthenticated calls share a single refresh request', async () => {
            keychainMock.storage.password = JSON.stringify({
                ...fakeTokenResponse,
                access_token: '',
                expires_in: 0
            });

            const newTokensResponse = {
                ...fakeTokenResponse,
                access_token: 'this_is_new_access_token',
                refresh_token: 'this_is_new_refresh_token',
                id_token: 'this_is_new_id_token'
            };

            let resolveFetch;
            const fetchResponse = new Promise((resolve) => {
                resolveFetch = resolve;
            });

            global.fetch = jest.fn(() => fetchResponse);

            const firstAuthenticatedPromise = globalClient.isAuthenticated;
            const secondAuthenticatedPromise = globalClient.isAuthenticated;

            await flushPromises();
            await flushPromises();

            expect(global.fetch).toHaveBeenCalledTimes(1);

            resolveFetch({
                json: () => Promise.resolve(newTokensResponse)
            });

            await expect(firstAuthenticatedPromise).resolves.toBe(true);
            await expect(secondAuthenticatedPromise).resolves.toBe(true);
            expect(keychainMock.setItem).toHaveBeenCalledTimes(1);
            expect(keychainMock.storage.password).toBe(
                JSON.stringify(newTokensResponse)
            );
        });

        test('[RNStorage] shares the same refresh request across SDK instances', async () => {
            keychainMock.storage.password = JSON.stringify(fakeTokenResponse);

            const secondClient = new KindeSDK(
                configuration.issuer,
                configuration.redirectUri,
                configuration.clientId,
                configuration.logoutRedirectUri
            );

            const newTokensResponse = {
                ...fakeTokenResponse,
                access_token: 'this_is_new_access_token',
                refresh_token: 'this_is_new_refresh_token',
                id_token: 'this_is_new_id_token'
            };

            let resolveFetch;
            const fetchResponse = new Promise((resolve) => {
                resolveFetch = resolve;
            });

            global.fetch = jest.fn(() => fetchResponse);

            const firstRefresh = globalClient.forceTokenRefresh();
            const secondRefresh = secondClient.forceTokenRefresh();

            await flushPromises();
            await flushPromises();

            expect(global.fetch).toHaveBeenCalledTimes(1);

            resolveFetch({
                json: () => Promise.resolve(newTokensResponse)
            });

            await expect(
                Promise.all([firstRefresh, secondRefresh])
            ).resolves.toEqual([newTokensResponse, newTokensResponse]);
            expect(keychainMock.setItem).toHaveBeenCalledTimes(1);
        });

        test('[RNStorage] does not share an in-flight refresh across different explicit refresh tokens', async () => {
            const firstTokensResponse = {
                ...fakeTokenResponse,
                access_token: 'first_access_token',
                refresh_token: 'first_new_refresh_token',
                id_token: 'first_new_id_token'
            };
            const secondTokensResponse = {
                ...fakeTokenResponse,
                access_token: 'second_access_token',
                refresh_token: 'second_new_refresh_token',
                id_token: 'second_new_id_token'
            };

            const resolveFetches = [];
            const setTokenSpy = jest
                .spyOn(Storage, 'setToken')
                .mockResolvedValue(undefined);
            global.fetch = jest.fn(
                () =>
                    new Promise((resolve) => {
                        resolveFetches.push(resolve);
                    })
            );

            try {
                const firstRefresh = globalClient.useRefreshToken(
                    'first_refresh_token'
                );
                const secondRefresh = globalClient.useRefreshToken(
                    'second_refresh_token'
                );

                await flushPromises();
                await flushPromises();

                expect(global.fetch).toHaveBeenCalledTimes(2);

                const firstRefreshToken = global.fetch.mock.calls[0][1].body[
                    Symbol.for('state')
                ].find((entry) => entry.key === 'refresh_token')?.value;
                const secondRefreshToken = global.fetch.mock.calls[1][1].body[
                    Symbol.for('state')
                ].find((entry) => entry.key === 'refresh_token')?.value;

                expect(firstRefreshToken).toBe('first_refresh_token');
                expect(secondRefreshToken).toBe('second_refresh_token');

                resolveFetches[0]({
                    json: () => Promise.resolve(firstTokensResponse)
                });
                resolveFetches[1]({
                    json: () => Promise.resolve(secondTokensResponse)
                });

                await expect(firstRefresh).resolves.toEqual(
                    firstTokensResponse
                );
                await expect(secondRefresh).resolves.toEqual(
                    secondTokensResponse
                );
                expect(setTokenSpy).toHaveBeenCalledTimes(2);
            } finally {
                setTokenSpy.mockRestore();
            }
        });
    });

    describe('API requests', () => {
        test('[RNStorage] request refreshes an expired token before attaching the Authorization header', async () => {
            keychainMock.storage.password = JSON.stringify({
                ...fakeTokenResponse,
                access_token: '',
                expires_in: 0
            });

            const refreshedTokensResponse = {
                ...fakeTokenResponse,
                access_token: 'this_is_new_access_token',
                refresh_token: 'this_is_new_refresh_token',
                id_token: 'this_is_new_id_token'
            };

            global.fetch = jest
                .fn()
                .mockResolvedValueOnce({
                    json: () => Promise.resolve(refreshedTokensResponse)
                })
                .mockResolvedValueOnce({
                    status: 200,
                    clone() {
                        return this;
                    }
                });

            await globalClient.request({
                path: '/test',
                method: 'GET',
                headers: {
                    'X-Test': '1'
                }
            });

            expect(global.fetch).toHaveBeenCalledTimes(2);
            expect(global.fetch.mock.calls[1][0]).toEqual(
                `${configuration.issuer}/test`
            );
            expect(global.fetch.mock.calls[1][1].headers).toEqual(
                expect.objectContaining({
                    Authorization: `Bearer ${refreshedTokensResponse.access_token}`,
                    'X-Test': '1'
                })
            );
        });

        test('[RNStorage] concurrent requests share a single refresh before attaching Authorization headers', async () => {
            keychainMock.storage.password = JSON.stringify({
                ...fakeTokenResponse,
                access_token: '',
                expires_in: 0
            });

            const refreshedTokensResponse = {
                ...fakeTokenResponse,
                access_token: 'this_is_new_access_token',
                refresh_token: 'this_is_new_refresh_token',
                id_token: 'this_is_new_id_token'
            };

            let resolveRefresh;
            const refreshResponse = new Promise((resolve) => {
                resolveRefresh = resolve;
            });

            global.fetch = jest
                .fn()
                .mockImplementationOnce(() => refreshResponse)
                .mockImplementation(() =>
                    Promise.resolve({
                        status: 200,
                        clone() {
                            return this;
                        }
                    })
                );

            const firstRequest = globalClient.request({
                path: '/test',
                method: 'GET',
                headers: {
                    'X-Test': '1'
                }
            });
            const secondRequest = globalClient.request({
                path: '/test-2',
                method: 'GET',
                headers: {
                    'X-Test': '2'
                }
            });

            await flushPromises();
            await flushPromises();

            expect(global.fetch).toHaveBeenCalledTimes(1);

            resolveRefresh({
                json: () => Promise.resolve(refreshedTokensResponse)
            });

            await Promise.all([firstRequest, secondRequest]);

            expect(global.fetch).toHaveBeenCalledTimes(3);
            expect(global.fetch.mock.calls[1][1].headers).toEqual(
                expect.objectContaining({
                    Authorization: `Bearer ${refreshedTokensResponse.access_token}`,
                    'X-Test': '1'
                })
            );
            expect(global.fetch.mock.calls[2][1].headers).toEqual(
                expect.objectContaining({
                    Authorization: `Bearer ${refreshedTokensResponse.access_token}`,
                    'X-Test': '2'
                })
            );
        });
    });

    describe('AuthBrowserOptions Deprecation Warnings', () => {
        const {
            warnDeprecatedAuthBrowserOptions,
            resetDeprecationWarningState,
            DEPRECATED_AUTH_BROWSER_OPTIONS
        } = require('../src/types/Auth');

        const originalDev = (global as { __DEV__: boolean }).__DEV__;

        beforeEach(() => {
            resetDeprecationWarningState();
            jest.spyOn(console, 'warn').mockImplementation(() => {});
            // Ensure we're in development mode for most tests
            (global as { __DEV__: boolean }).__DEV__ = true;
        });

        afterEach(() => {
            jest.restoreAllMocks();
            (global as { __DEV__: boolean }).__DEV__ = originalDev;
        });

        test('should not warn when no options are provided', () => {
            warnDeprecatedAuthBrowserOptions(undefined);
            expect(console.warn).not.toHaveBeenCalled();
        });

        test('should not warn in production mode (__DEV__ = false)', () => {
            (global as { __DEV__: boolean }).__DEV__ = false;
            warnDeprecatedAuthBrowserOptions({
                ephemeralWebSession: true,
                showTitle: true
            });
            expect(console.warn).not.toHaveBeenCalled();
        });

        test('should not warn when only active options are used', () => {
            warnDeprecatedAuthBrowserOptions({
                iosPrefersEphemeralSession: true,
                iosCustomBrowser: 'safari',
                androidAllowCustomBrowsers: ['chrome']
            });
            expect(console.warn).not.toHaveBeenCalled();
        });

        test('should warn when ephemeralWebSession is used without iosPrefersEphemeralSession', () => {
            warnDeprecatedAuthBrowserOptions({
                ephemeralWebSession: true
            });
            expect(console.warn).toHaveBeenCalledWith(
                expect.stringContaining('ephemeralWebSession')
            );
            expect(console.warn).toHaveBeenCalledWith(
                expect.stringContaining('iosPrefersEphemeralSession')
            );
        });

        test('should not warn about ephemeralWebSession when iosPrefersEphemeralSession is also set', () => {
            warnDeprecatedAuthBrowserOptions({
                ephemeralWebSession: true,
                iosPrefersEphemeralSession: true
            });
            // Should not warn about ephemeralWebSession specifically
            const calls = (console.warn as jest.Mock).mock.calls;
            const ephemeralSpecificWarning = calls.find(
                (call) =>
                    call[0].includes('ephemeralWebSession') &&
                    call[0].includes('Use `iosPrefersEphemeralSession`')
            );
            expect(ephemeralSpecificWarning).toBeUndefined();
        });

        test('should warn when deprecated options are used', () => {
            warnDeprecatedAuthBrowserOptions({
                showTitle: true,
                toolbarColor: '#ffffff'
            });
            expect(console.warn).toHaveBeenCalledWith(
                expect.stringContaining('showTitle')
            );
            expect(console.warn).toHaveBeenCalledWith(
                expect.stringContaining('toolbarColor')
            );
        });

        test('should only warn once per session for deprecated options', () => {
            warnDeprecatedAuthBrowserOptions({ showTitle: true });
            warnDeprecatedAuthBrowserOptions({ toolbarColor: '#fff' });

            // Count warnings about deprecated options (not ephemeralWebSession)
            const deprecatedWarnings = (
                console.warn as jest.Mock
            ).mock.calls.filter((call) => call[0].includes('will be ignored'));
            expect(deprecatedWarnings.length).toBe(1);
        });

        test('should only warn once per session for ephemeralWebSession', () => {
            warnDeprecatedAuthBrowserOptions({ ephemeralWebSession: true });
            warnDeprecatedAuthBrowserOptions({ ephemeralWebSession: true });

            // Count ephemeralWebSession warnings
            const ephemeralWarnings = (
                console.warn as jest.Mock
            ).mock.calls.filter((call) =>
                call[0].includes('Use `iosPrefersEphemeralSession`')
            );
            expect(ephemeralWarnings.length).toBe(1);
        });

        test('ephemeral and deprecated warnings use separate flags', () => {
            // First call with ephemeralWebSession
            warnDeprecatedAuthBrowserOptions({ ephemeralWebSession: true });
            // Second call with deprecated option
            warnDeprecatedAuthBrowserOptions({ showTitle: true });

            // Should have both warnings (separate flags)
            const ephemeralWarnings = (
                console.warn as jest.Mock
            ).mock.calls.filter((call) =>
                call[0].includes('Use `iosPrefersEphemeralSession`')
            );
            const deprecatedWarnings = (
                console.warn as jest.Mock
            ).mock.calls.filter((call) => call[0].includes('will be ignored'));

            expect(ephemeralWarnings.length).toBe(1);
            expect(deprecatedWarnings.length).toBe(1);
        });

        test('DEPRECATED_AUTH_BROWSER_OPTIONS should contain expected keys', () => {
            expect(DEPRECATED_AUTH_BROWSER_OPTIONS).toContain('animated');
            expect(DEPRECATED_AUTH_BROWSER_OPTIONS).toContain('showTitle');
            expect(DEPRECATED_AUTH_BROWSER_OPTIONS).toContain('toolbarColor');
            expect(DEPRECATED_AUTH_BROWSER_OPTIONS).toContain(
                'modalPresentationStyle'
            );
            expect(DEPRECATED_AUTH_BROWSER_OPTIONS).not.toContain(
                'iosPrefersEphemeralSession'
            );
            expect(DEPRECATED_AUTH_BROWSER_OPTIONS).not.toContain(
                'ephemeralWebSession'
            );
        });
    });
});
