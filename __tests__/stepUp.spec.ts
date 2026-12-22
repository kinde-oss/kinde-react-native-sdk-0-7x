// @ts-nocheck
//
// Step-up tests. Unlike index.spec.ts, jwt-decode, Storage and js-utils are
// real here: tokens are unsigned JWTs and the keychain is an in-memory store.

import { authorize } from 'react-native-app-auth';
import { Linking, NativeModules } from 'react-native';
import * as Keychain from 'react-native-keychain';
import {
    KindeSDK,
    Storage,
    StepUpError,
    UnmetAuthenticationRequirementsError,
    LoginRequiredError,
    StepUpRequiredError,
    parseStepUpChallenge,
    stepUpRequiredFromResponse
} from '../src';

const nodeCrypto = require('crypto');

if (typeof globalThis.crypto?.getRandomValues !== 'function') {
    Object.defineProperty(globalThis, 'crypto', {
        value: { getRandomValues: (arr) => nodeCrypto.randomFillSync(arr) }
    });
}

const mockKeychain = { password: null };

jest.mock('react-native-keychain', () => ({
    getGenericPassword: jest.fn(async () =>
        mockKeychain.password
            ? { username: 'kinde', password: mockKeychain.password }
            : false
    ),
    setGenericPassword: jest.fn(async (_username, password) => {
        mockKeychain.password = password;
        return true;
    }),
    resetGenericPassword: jest.fn(async () => {
        mockKeychain.password = null;
        return true;
    })
}));

jest.mock('react-native-app-auth', () => ({
    authorize: jest.fn()
}));

jest.mock('react-native', () => ({
    NativeModules: { RNAppAuth: {} },
    Linking: {
        canOpenURL: jest.fn().mockResolvedValue(true),
        openURL: jest.fn().mockResolvedValue(true),
        addEventListener: jest.fn(() => ({ remove: jest.fn() })),
        removeEventListener: jest.fn(),
        getInitialURL: jest.fn().mockResolvedValue(null)
    }
}));

class FormDataMock {
    constructor() {
        this.entries = [];
    }
    append(key, value) {
        this.entries.push([key, value]);
    }
    get(key) {
        const entry = this.entries.find(([k]) => k === key);
        return entry ? entry[1] : null;
    }
}
global.FormData = FormDataMock;

// Each issuer has its own js-utils discovery cache entry.
const SUPPORTED = 'https://supported.kinde.com';
const UNSUPPORTED = 'https://unsupported.kinde.com';
const FAILING = 'https://failing.kinde.com';
// Kinde's "plan does not include step-up" state: claims listed, no acr_values_supported.
const PLAN_LIMITED = 'https://plan-limited.kinde.com';

const CLIENT_ID = 'client_123';
const REDIRECT_URI = 'myapp://callback';
const SUB = 'kp_user_1';
const ORG = 'org_current';

const nowSeconds = () => Math.floor(Date.now() / 1000);

const base64url = (value) =>
    Buffer.from(JSON.stringify(value)).toString('base64url');
const jwt = (payload) =>
    `${base64url({ alg: 'none', typ: 'JWT' })}.${base64url(payload)}.sig`;

const sessionTokens = ({
    issuer = SUPPORTED,
    sub = SUB,
    refreshToken = 'refresh_old',
    exp = nowSeconds() + 3600,
    idClaims = {}
} = {}) => ({
    access_token: jwt({
        sub,
        iss: issuer,
        aud: [],
        org_code: ORG,
        exp,
        tag: 'old'
    }),
    id_token: jwt({
        sub,
        iss: issuer,
        aud: [CLIENT_ID],
        auth_time: nowSeconds() - 3600,
        ...idClaims
    }),
    ...(refreshToken ? { refresh_token: refreshToken } : {}),
    scope: 'openid profile email offline',
    token_type: 'bearer',
    expires_in: 3600
});

const lastAuthorizeParams = () =>
    authorize.mock.calls[authorize.mock.calls.length - 1][0]
        .additionalParameters;

/** Tokens the token endpoint returns for a step-up; defaults satisfy the request. */
const stepUpTokens = (issuer, overrides = {}) => {
    const sent = lastAuthorizeParams();
    const { idClaims = {}, accessClaims = {}, ...rest } = overrides;
    return {
        access_token: jwt({
            sub: SUB,
            iss: issuer,
            aud: [],
            org_code: sent.org_code ?? ORG,
            exp: nowSeconds() + 3600,
            acr: sent.acr_values ?? undefined,
            tag: 'stepped_up',
            ...accessClaims
        }),
        id_token: jwt({
            sub: SUB,
            iss: issuer,
            aud: [CLIENT_ID],
            nonce: sent.nonce,
            acr: sent.acr_values ?? undefined,
            amr: ['pwd', 'otp'],
            auth_time: nowSeconds(),
            ...idClaims
        }),
        refresh_token: 'refresh_stepped_up',
        scope: 'openid profile email offline',
        token_type: 'bearer',
        expires_in: 3600,
        ...rest
    };
};

const jsonResponse = (body, status = 200) => ({
    ok: status >= 200 && status < 300,
    status,
    json: async () => body
});

let tokenEndpoint;
let tokenCalls;

const installFetch = () => {
    tokenCalls = [];
    global.fetch = jest.fn(async (url, init) => {
        if (url.endsWith('/.well-known/openid-configuration')) {
            const origin = url.replace('/.well-known/openid-configuration', '');
            if (origin === FAILING) return jsonResponse({}, 503);
            if (origin === PLAN_LIMITED) {
                return jsonResponse({
                    issuer: origin,
                    claims_supported: ['sub', 'acr', 'amr', 'auth_time']
                });
            }
            return jsonResponse(
                origin === UNSUPPORTED
                    ? { issuer: origin }
                    : { issuer: origin, acr_values_supported: ['mfa', 'phr'] }
            );
        }
        if (url.endsWith('/oauth2/token')) {
            tokenCalls.push(init.body);
            return tokenEndpoint(url, init);
        }
        throw new Error(`Unexpected fetch: ${url}`);
    });
};

const createSdk = (issuer = SUPPORTED, additionalParameters = {}) =>
    new KindeSDK(
        issuer,
        REDIRECT_URI,
        CLIENT_ID,
        REDIRECT_URI,
        'openid profile email offline',
        additionalParameters
    );

const signIn = (tokens = sessionTokens()) => {
    mockKeychain.password = JSON.stringify(tokens);
    return mockKeychain.password;
};

const storedTokens = () =>
    mockKeychain.password ? JSON.parse(mockKeychain.password) : null;

const tokenRequests = () =>
    tokenCalls.filter(
        (body) => body.get('grant_type') === 'authorization_code'
    );

const deferred = () => {
    let resolve;
    let reject;
    const promise = new Promise((res, rej) => {
        resolve = res;
        reject = rej;
    });
    return { promise, resolve, reject };
};

const flush = async (times = 5) => {
    for (let i = 0; i < times; i += 1) {
        await new Promise((resolve) => setImmediate(resolve));
    }
};

const defaultTimeouts = {
    wait: KindeSDK.stepUpRefreshWaitMs,
    token: KindeSDK.stepUpTokenTimeoutMs
};

beforeEach(() => {
    jest.clearAllMocks();
    mockKeychain.password = null;
    NativeModules.RNAppAuth = {};
    KindeSDK.stepUpRefreshWaitMs = defaultTimeouts.wait;
    KindeSDK.stepUpTokenTimeoutMs = defaultTimeouts.token;
    // Tests reuse refresh token strings; real ones are unique.
    KindeSDK.supersededRefreshTokens.clear();
    KindeSDK.authorizationsInFlight = { signIn: null, stepUp: false };
    installFetch();
    tokenEndpoint = async () => jsonResponse(stepUpTokens(SUPPORTED));
    authorize.mockImplementation(async () => ({
        authorizationCode: 'step_up_code',
        codeVerifier: 'step_up_verifier'
    }));
    jest.spyOn(console, 'warn').mockImplementation(() => undefined);
    jest.spyOn(console, 'error').mockImplementation(() => undefined);
});

afterEach(() => {
    jest.restoreAllMocks();
});

describe('stepUp: authorization request', () => {
    test.each([
        ['acr only', { acr: 'mfa' }, { acr_values: 'mfa' }, ['max_age']],
        ['maxAge only', { maxAge: 300 }, { max_age: '300' }, ['acr_values']],
        ['maxAge: 0', { maxAge: 0 }, { max_age: '0' }, ['acr_values']],
        [
            'acr and maxAge',
            { acr: 'phr', maxAge: 60 },
            { acr_values: 'phr', max_age: '60' },
            []
        ]
    ])('%s', async (_name, options, expected, absent) => {
        signIn();
        const sdk = createSdk();

        await sdk.stepUp(options);

        const params = lastAuthorizeParams();
        expect(params).toEqual({
            supports_reauth: 'true',
            nonce: expect.any(String),
            state: expect.any(String),
            org_code: ORG,
            ...expected
        });
        for (const key of [...absent, 'prompt']) {
            expect(params).not.toHaveProperty(key);
        }
        for (const value of Object.values(params)) {
            expect(typeof value).toBe('string');
        }
        expect(authorize).toHaveBeenCalledWith(
            expect.objectContaining({
                clientId: CLIENT_ID,
                redirectUrl: REDIRECT_URI,
                scopes: ['openid', 'profile', 'email', 'offline'],
                serviceConfiguration: {
                    authorizationEndpoint: `${SUPPORTED}/oauth2/auth`,
                    tokenEndpoint: `${SUPPORTED}/oauth2/token`
                },
                usePKCE: true,
                useNonce: true,
                skipCodeExchange: true
            })
        );
    });

    test('stays in the current organization unless orgCode is given, and passes optional parameters', async () => {
        signIn();
        const sdk = createSdk(SUPPORTED, { audience: 'https://api.example' });

        await sdk.stepUp({ acr: 'mfa' });
        expect(lastAuthorizeParams()).toMatchObject({
            org_code: ORG,
            audience: 'https://api.example'
        });

        await sdk.stepUp({
            acr: 'mfa',
            orgCode: 'org_other',
            loginHint: 'user@example.com',
            lang: 'fr',
            audience: ['a', 'b']
        });
        expect(lastAuthorizeParams()).toMatchObject({
            org_code: 'org_other',
            login_hint: 'user@example.com',
            lang: 'fr',
            audience: 'a b'
        });
    });

    test('sends a fresh nonce on every step-up', async () => {
        signIn();
        const sdk = createSdk();

        await sdk.stepUp({ acr: 'mfa' });
        const first = lastAuthorizeParams().nonce;
        await sdk.stepUp({ acr: 'mfa' });
        const second = lastAuthorizeParams().nonce;

        expect(first).toEqual(expect.any(String));
        expect(first.length).toBeGreaterThanOrEqual(16);
        expect(second).not.toEqual(first);
    });
});

describe('stepUp: rejected before a browser opens', () => {
    test.each([
        ['no acr or maxAge', {}],
        ['null acr and maxAge', { acr: null, maxAge: null }],
        ['unknown acr', { acr: 'otp' }],
        ['acr list', { acr: 'mfa phr' }],
        ['non-string acr', { acr: 1 }],
        ['negative maxAge', { maxAge: -1 }],
        ['fractional maxAge', { maxAge: 1.5 }],
        ['string maxAge', { maxAge: '300' }],
        ['NaN maxAge', { maxAge: NaN }],
        ['non-string orgCode', { acr: 'mfa', orgCode: 5 }]
    ])('invalid options: %s', async (_name, options) => {
        const before = signIn();
        const sdk = createSdk();

        const error = await sdk.stepUp(options).catch((e) => e);

        expect(error).toBeInstanceOf(StepUpError);
        expect(error.code).toBe('invalid_options');
        expect(authorize).not.toHaveBeenCalled();
        expect(global.fetch).not.toHaveBeenCalled();
        expect(mockKeychain.password).toBe(before);
    });

    test('no stored session', async () => {
        const sdk = createSdk();

        await expect(sdk.stepUp({ acr: 'mfa' })).rejects.toMatchObject({
            code: 'no_session'
        });
        expect(authorize).not.toHaveBeenCalled();
        expect(mockKeychain.password).toBeNull();
    });

    test('login() and register() do not start while a step-up is open', async () => {
        const before = signIn();
        const sdk = createSdk();
        const pending = deferred();
        authorize.mockImplementationOnce(() => pending.promise);

        const steppingUp = sdk.stepUp({ acr: 'mfa' });
        await flush();

        // e.g. an invitation deep link arriving while the step-up sheet is open
        await expect(sdk.login()).resolves.toBeNull();
        await expect(sdk.register()).resolves.toBeNull();
        expect(authorize).toHaveBeenCalledTimes(1);
        expect(Keychain.resetGenericPassword).not.toHaveBeenCalled();
        expect(mockKeychain.password).toBe(before);

        pending.resolve({
            authorizationCode: 'step_up_code',
            codeVerifier: 'step_up_verifier'
        });
        await expect(steppingUp).resolves.not.toBeNull();
    });

    test('a step-up does not start while a sign-in is open', async () => {
        signIn();
        const sdk = createSdk();
        const pending = deferred();
        authorize.mockImplementationOnce(() => pending.promise);

        const signingIn = sdk.login();
        await flush();

        await expect(sdk.stepUp({ acr: 'mfa' })).rejects.toMatchObject({
            code: 'step_up_in_progress'
        });
        expect(authorize).toHaveBeenCalledTimes(1);

        pending.reject(
            Object.assign(new Error('User cancelled flow'), {
                code: 'authentication_error'
            })
        );
        await expect(signingIn).resolves.toBeNull();
    });

    test('every way a sign-in ends releases the guard', async () => {
        const sdk = createSdk();
        const stepUpWorks = async () => {
            signIn();
            authorize.mockImplementationOnce(async () => ({
                authorizationCode: 'step_up_code',
                codeVerifier: 'step_up_verifier'
            }));
            await expect(sdk.stepUp({ acr: 'mfa' })).resolves.not.toBeNull();
        };
        const cancel = Object.assign(new Error('User cancelled flow'), {
            code: 'authentication_error'
        });

        // login() resolves null (cancel)
        authorize.mockImplementationOnce(async () => {
            throw cancel;
        });
        await expect(sdk.login()).resolves.toBeNull();
        await stepUpWorks();

        // login() and register() reject (clearing storage fails)
        for (const method of ['login', 'register', 'createOrg']) {
            Keychain.resetGenericPassword.mockImplementationOnce(async () => {
                throw new Error('Keystore unavailable');
            });
            await expect(sdk[method]()).rejects.toThrow('Keystore unavailable');
            await stepUpWorks();
        }

        // login() with invalid parameters never registers a sign-in
        await expect(sdk.login('nope')).rejects.toThrow();
        await stepUpWorks();
    });

    test('a sign-in replaced by a newer one does not block step-up when it never settles', async () => {
        const sdk = createSdk();
        // react-native-app-auth 8.3-8.4 on Android keeps only the latest
        // authorize() promise, so the first one is never settled.
        authorize.mockImplementationOnce(() => new Promise(() => undefined));
        const abandoned = sdk.login();
        await flush();
        authorize.mockImplementationOnce(async () => {
            throw Object.assign(new Error('User cancelled flow'), {
                code: 'authentication_error'
            });
        });
        await expect(sdk.login()).resolves.toBeNull();

        signIn();
        await expect(sdk.stepUp({ acr: 'mfa' })).resolves.not.toBeNull();
        expect(abandoned).toBeInstanceOf(Promise);
    });

    test('login() works again after a step-up fails', async () => {
        signIn();
        const sdk = createSdk();
        tokenEndpoint = async () => {
            throw new TypeError('Network request failed');
        };
        await expect(sdk.stepUp({ acr: 'mfa' })).rejects.toMatchObject({
            code: 'token_exchange_failed'
        });

        tokenEndpoint = async () => jsonResponse(sessionTokens());
        authorize.mockImplementationOnce(async () => ({
            authorizationCode: 'login_code',
            codeVerifier: 'login_verifier'
        }));
        await expect(sdk.login()).resolves.not.toBeNull();
        expect(authorize).toHaveBeenCalledTimes(2);
    });

    test('a second step-up while one is running', async () => {
        signIn();
        const sdk = createSdk();
        const otherSdk = createSdk();
        const pending = deferred();
        authorize.mockImplementationOnce(() => pending.promise);

        const first = sdk.stepUp({ acr: 'mfa' });
        await flush();

        await expect(otherSdk.stepUp({ acr: 'mfa' })).rejects.toMatchObject({
            code: 'step_up_in_progress'
        });
        expect(authorize).toHaveBeenCalledTimes(1);

        pending.resolve({
            authorizationCode: 'step_up_code',
            codeVerifier: 'step_up_verifier'
        });
        await expect(first).resolves.toMatchObject({
            refresh_token: 'refresh_stepped_up'
        });

        // Allowed again once the first has finished.
        await expect(sdk.stepUp({ acr: 'mfa' })).resolves.not.toBeNull();
    });

    test('acr on an environment without step-up support', async () => {
        const before = signIn(sessionTokens({ issuer: UNSUPPORTED }));
        const sdk = createSdk(UNSUPPORTED);

        const error = await sdk
            .stepUp({ acr: 'mfa', maxAge: 60 })
            .catch((e) => e);

        expect(error).toBeInstanceOf(StepUpError);
        expect(error.code).toBe('step_up_not_supported');
        expect(error.message).toBe(
            'Step-up is not supported on this environment.'
        );
        expect(authorize).not.toHaveBeenCalled();
        expect(mockKeychain.password).toBe(before);
    });

    test('discovery request failed', async () => {
        const before = signIn(sessionTokens({ issuer: FAILING }));
        const sdk = createSdk(FAILING);

        await expect(sdk.stepUp({ maxAge: 60 })).rejects.toMatchObject({
            code: 'discovery_failed'
        });
        expect(authorize).not.toHaveBeenCalled();
        expect(mockKeychain.password).toBe(before);
    });

    test('react-native-app-auth is not linked: no system-browser fallback', async () => {
        const before = signIn();
        NativeModules.RNAppAuth = undefined;
        const sdk = createSdk();

        await expect(sdk.stepUp({ acr: 'mfa' })).rejects.toMatchObject({
            code: 'app_auth_unavailable'
        });
        expect(authorize).not.toHaveBeenCalled();
        expect(Linking.openURL).not.toHaveBeenCalled();
        expect(mockKeychain.password).toBe(before);
    });
});

describe('stepUp: maxAge on an environment without step-up support', () => {
    test('sends prompt=login without max_age and accepts the new sign-in', async () => {
        signIn(sessionTokens({ issuer: UNSUPPORTED }));
        const sdk = createSdk(UNSUPPORTED);
        tokenEndpoint = async () =>
            jsonResponse(
                stepUpTokens(UNSUPPORTED, {
                    idClaims: { auth_time: undefined }
                })
            );

        const tokens = await sdk.stepUp({ maxAge: 60 });

        const params = lastAuthorizeParams();
        expect(params.prompt).toBe('login');
        expect(params).not.toHaveProperty('max_age');
        expect(params).not.toHaveProperty('acr_values');
        expect(params.supports_reauth).toBe('true');
        expect(storedTokens()).toEqual(tokens);

        // auth_time cannot be trusted here, so a maxAge check stays false.
        expect((await sdk.getAuthenticationContext()).authTime).toBeNull();
        await expect(
            sdk.hasAuthenticationContext({ maxAge: 600 })
        ).resolves.toBe(false);
    });
});

describe('stepUp: success', () => {
    test('exchanges the code although the current session is still valid, and replaces the tokens', async () => {
        signIn();
        const sdk = createSdk();
        await expect(sdk.isAuthenticated).resolves.toBe(true);
        Storage.setCodeVerifier('login_verifier');

        const tokens = await sdk.stepUp({ acr: 'mfa', maxAge: 300 });

        expect(tokenRequests()).toHaveLength(1);
        const [request] = global.fetch.mock.calls.filter(([url]) =>
            url.endsWith('/oauth2/token')
        );
        expect(request[0]).toBe(`${SUPPORTED}/oauth2/token`);
        expect(request[1]).toMatchObject({
            method: 'POST',
            headers: {
                'Content-Type': 'multipart/form-data',
                'Kinde-SDK': expect.stringMatching(/^ReactNative\//)
            }
        });
        expect(request[1].body.entries).toEqual([
            ['code', 'step_up_code'],
            ['client_id', CLIENT_ID],
            ['grant_type', 'authorization_code'],
            ['redirect_uri', REDIRECT_URI],
            ['code_verifier', 'step_up_verifier']
        ]);

        expect(tokens.refresh_token).toBe('refresh_stepped_up');
        expect(storedTokens()).toEqual(tokens);
        // The PKCE verifier is not written to Storage.
        expect(Storage.getCodeVerifier()).toBe('login_verifier');
        expect(Linking.openURL).not.toHaveBeenCalled();

        await expect(
            sdk.hasAuthenticationContext({ acr: 'mfa', maxAge: 300 })
        ).resolves.toBe(true);
    });

    test('phr satisfies an mfa request', async () => {
        signIn();
        const sdk = createSdk();
        tokenEndpoint = async () =>
            jsonResponse(stepUpTokens(SUPPORTED, { idClaims: { acr: 'phr' } }));

        await expect(sdk.stepUp({ acr: 'mfa' })).resolves.not.toBeNull();
    });

    test('maxAge: 0 accepts an authentication since the step-up started', async () => {
        signIn();
        const sdk = createSdk();

        await expect(sdk.stepUp({ maxAge: 0 })).resolves.not.toBeNull();
        await expect(sdk.hasAuthenticationContext({ maxAge: 0 })).resolves.toBe(
            true
        );
    });

    test('acr is case-insensitive, and one requirement object works for both calls', async () => {
        signIn();
        const sdk = createSdk();
        const requirement = { acr: 'MFA', maxAge: 300 };

        await expect(sdk.stepUp(requirement)).resolves.not.toBeNull();
        expect(lastAuthorizeParams().acr_values).toBe('mfa');
        await expect(sdk.hasAuthenticationContext(requirement)).resolves.toBe(
            true
        );
    });

    test('accepts auth_time from a Kinde clock well ahead of the device', async () => {
        signIn();
        const sdk = createSdk();
        tokenEndpoint = async () =>
            jsonResponse(
                stepUpTokens(SUPPORTED, {
                    idClaims: { auth_time: nowSeconds() + 600 }
                })
            );

        await expect(sdk.stepUp({ maxAge: 60 })).resolves.not.toBeNull();
        // ...and a check straight afterwards agrees.
        await expect(
            sdk.hasAuthenticationContext({ maxAge: 60 })
        ).resolves.toBe(true);
    });

    test.each([
        ['maxAge 300, 20 s past the limit', 300, -320, true],
        ['maxAge 300, 40 s past the limit', 300, -340, false],
        ['maxAge 0, 25 s before the step-up', 0, -25, true],
        ['maxAge 0, 35 s before the step-up', 0, -35, false]
    ])(
        'allows 30 seconds of clock skew on auth_time (%s)',
        async (_name, maxAge, offset, accepted) => {
            signIn();
            const sdk = createSdk();
            tokenEndpoint = async () =>
                jsonResponse(
                    stepUpTokens(SUPPORTED, {
                        idClaims: { auth_time: nowSeconds() + offset }
                    })
                );

            const result = sdk.stepUp({ maxAge });

            if (accepted) {
                await expect(result).resolves.not.toBeNull();
                if (maxAge > 0) {
                    // hasAuthenticationContext applies the same rule.
                    await expect(
                        sdk.hasAuthenticationContext({ maxAge })
                    ).resolves.toBe(true);
                }
            } else {
                await expect(result).rejects.toMatchObject({
                    code: 'token_validation_failed'
                });
            }
        }
    );

    test('a blank orgCode keeps the current organization', async () => {
        signIn();
        const sdk = createSdk();

        await expect(
            sdk.stepUp({ acr: 'mfa', orgCode: '  ', loginHint: '' })
        ).resolves.not.toBeNull();
        expect(lastAuthorizeParams().org_code).toBe(ORG);
        expect(lastAuthorizeParams()).not.toHaveProperty('login_hint');
    });

    test('ignores iosCustomBrowser, which cannot report a cancel', async () => {
        signIn();
        const sdk = createSdk();

        await sdk.stepUp({ acr: 'mfa' }, { iosCustomBrowser: 'chrome' });

        expect(authorize.mock.calls[0][0].iosCustomBrowser).toBeUndefined();
    });

    test('stays in a different organization when one is requested', async () => {
        signIn();
        const sdk = createSdk();

        await expect(
            sdk.stepUp({ acr: 'mfa', orgCode: 'org_other' })
        ).resolves.not.toBeNull();
        expect(lastAuthorizeParams().org_code).toBe('org_other');
    });

    test('accepts an auth_time slightly ahead of the device clock', async () => {
        signIn();
        const sdk = createSdk();
        tokenEndpoint = async () =>
            jsonResponse(
                stepUpTokens(SUPPORTED, {
                    idClaims: { auth_time: nowSeconds() + 20 }
                })
            );

        await expect(sdk.stepUp({ maxAge: 0 })).resolves.not.toBeNull();
        // A check straight afterwards passes although auth_time is ahead of this clock.
        await expect(
            sdk.hasAuthenticationContext({ maxAge: 60 })
        ).resolves.toBe(true);
    });

    test('a session without a refresh token does not need one back', async () => {
        signIn(sessionTokens({ refreshToken: null }));
        const sdk = createSdk();
        tokenEndpoint = async () => {
            const { refresh_token, ...tokens } = stepUpTokens(SUPPORTED);
            return jsonResponse(tokens);
        };

        await expect(sdk.stepUp({ acr: 'mfa' })).resolves.not.toBeNull();
    });

    test('uses the browser options it is given', async () => {
        signIn();
        const sdk = createSdk();

        await sdk.stepUp(
            { acr: 'mfa' },
            {
                iosPrefersEphemeralSession: true,
                androidAllowCustomBrowsers: ['chrome', 'nope']
            }
        );

        expect(authorize).toHaveBeenCalledWith(
            expect.objectContaining({
                iosPrefersEphemeralSession: true,
                androidAllowCustomBrowsers: ['chrome']
            })
        );
    });
});

describe('stepUp: the stored session is unchanged', () => {
    const rejectAuthorize = (error) => () => {
        authorize.mockImplementation(async () => {
            throw error;
        });
    };
    const nativeError = (code, message) =>
        Object.assign(new Error(message), { code });

    test('when the user cancels (resolves null)', async () => {
        const before = signIn();
        rejectAuthorize(
            nativeError('authentication_error', 'User cancelled flow')
        )();
        const sdk = createSdk();

        await expect(sdk.stepUp({ acr: 'mfa' })).resolves.toBeNull();
        expect(mockKeychain.password).toBe(before);
        expect(tokenRequests()).toHaveLength(0);
        expect(Linking.openURL).not.toHaveBeenCalled();
    });

    test.each([
        [
            'unmet_authentication_requirements',
            UnmetAuthenticationRequirementsError
        ],
        ['login_required', LoginRequiredError]
    ])('on %s (Android passes the code through)', async (code, ErrorClass) => {
        const before = signIn();
        rejectAuthorize(nativeError(code, 'No factor could be collected'))();
        const sdk = createSdk();

        const error = await sdk
            .stepUp({ acr: 'phr', maxAge: 120 })
            .catch((e) => e);

        expect(error).toBeInstanceOf(ErrorClass);
        expect(error.error).toBe(code);
        expect(error.errorDescription).toBe('No factor could be collected');
        expect(error.acr).toBe('phr');
        expect(error.maxAge).toBe(120);
        expect(mockKeychain.password).toBe(before);
        expect(Linking.openURL).not.toHaveBeenCalled();
        expect(authorize).toHaveBeenCalledTimes(1);
    });

    test('on a generic native error with no OAuth details, keeping its code and description', async () => {
        const before = signIn();
        rejectAuthorize(
            nativeError(
                'authentication_failed',
                'The user does not meet the authentication requirements'
            )
        )();
        const sdk = createSdk();

        const error = await sdk.stepUp({ acr: 'mfa' }).catch((e) => e);

        expect(error).toBeInstanceOf(StepUpError);
        expect(error).not.toBeInstanceOf(UnmetAuthenticationRequirementsError);
        expect(error.code).toBe('authorization_failed');
        expect(error.nativeCode).toBe('authentication_failed');
        expect(error.errorDescription).toBe(
            'The user does not meet the authentication requirements'
        );
        expect(mockKeychain.password).toBe(before);
        expect(Linking.openURL).not.toHaveBeenCalled();
        expect(authorize).toHaveBeenCalledTimes(1);
    });

    test.each([
        [
            'network failure',
            async () => {
                throw new TypeError('Network request failed');
            }
        ],
        [
            'a body that is not JSON',
            async () => ({
                ok: true,
                status: 200,
                json: async () => {
                    throw new SyntaxError('Unexpected token <');
                }
            })
        ],
        [
            'an error response',
            async () =>
                jsonResponse(
                    {
                        error: 'invalid_grant',
                        error_description: 'Code expired'
                    },
                    400
                )
        ],
        [
            'a non-2xx response without an error field',
            async () => jsonResponse({}, 500)
        ]
    ])('on %s at the token endpoint', async (_name, handler) => {
        const before = signIn();
        tokenEndpoint = handler;
        const sdk = createSdk();

        const error = await sdk.stepUp({ acr: 'mfa' }).catch((e) => e);

        expect(error).toBeInstanceOf(StepUpError);
        expect(error.code).toBe('token_exchange_failed');
        expect(mockKeychain.password).toBe(before);
    });

    test('on a token request timeout', async () => {
        const before = signIn();
        KindeSDK.stepUpTokenTimeoutMs = 20;
        let signal;
        tokenEndpoint = (_url, init) => {
            signal = init.signal;
            return new Promise(() => undefined);
        };
        const sdk = createSdk();

        await expect(sdk.stepUp({ acr: 'mfa' })).rejects.toMatchObject({
            code: 'token_exchange_failed',
            message: 'The step-up token request timed out.'
        });
        expect(signal.aborted).toBe(true);
        expect(mockKeychain.password).toBe(before);
    });

    test.each([
        [
            'wrong nonce',
            { idClaims: { nonce: 'not-the-nonce' } },
            { acr: 'mfa' }
        ],
        ['wrong sub', { idClaims: { sub: 'kp_someone_else' } }, { acr: 'mfa' }],
        [
            'wrong issuer',
            { idClaims: { iss: 'https://evil.example' } },
            { acr: 'mfa' }
        ],
        ['wrong audience', { idClaims: { aud: ['other'] } }, { acr: 'mfa' }],
        ['wrong acr', { idClaims: { acr: 'mfa' } }, { acr: 'phr' }],
        ['missing acr', { idClaims: { acr: undefined } }, { acr: 'mfa' }],
        [
            'stale auth_time',
            { idClaims: { auth_time: nowSeconds() - 600 } },
            { maxAge: 300 }
        ],
        [
            'missing auth_time',
            { idClaims: { auth_time: undefined } },
            { maxAge: 300 }
        ],
        [
            'auth_time from before a maxAge: 0 step-up',
            { idClaims: { auth_time: nowSeconds() - 120 } },
            { maxAge: 0 }
        ],
        [
            'an access token for another organization',
            { accessClaims: { org_code: 'org_other' } },
            { acr: 'mfa' }
        ],
        [
            'an access token without the requested organization',
            { accessClaims: { org_code: undefined } },
            { acr: 'mfa' }
        ],
        ['missing ID token', { id_token: undefined }, { acr: 'mfa' }],
        ['missing access token', { access_token: undefined }, { acr: 'mfa' }],
        ['missing refresh token', { refresh_token: undefined }, { acr: 'mfa' }]
    ])('on %s', async (_name, overrides, options) => {
        const before = signIn();
        tokenEndpoint = async () =>
            jsonResponse(stepUpTokens(SUPPORTED, overrides));
        const sdk = createSdk();

        const error = await sdk.stepUp(options).catch((e) => e);

        expect(error).toBeInstanceOf(StepUpError);
        expect(error.code).toBe('token_validation_failed');
        expect(tokenRequests()).toHaveLength(1);
        expect(mockKeychain.password).toBe(before);
        expect(Keychain.setGenericPassword).not.toHaveBeenCalled();
        expect(Keychain.resetGenericPassword).not.toHaveBeenCalled();
    });

    test('when saving and restoring both fail, the old refresh token keeps working', async () => {
        const before = signIn();
        Keychain.setGenericPassword
            .mockImplementationOnce(async () => false)
            .mockImplementationOnce(async () => false);
        const sdk = createSdk();

        await expect(sdk.stepUp({ acr: 'mfa' })).rejects.toMatchObject({
            code: 'token_persistence_failed'
        });
        expect(mockKeychain.password).toBe(before);

        // A later refresh with the old refresh token is saved, not discarded.
        const refreshed = {
            ...sessionTokens({ refreshToken: 'refresh_rotated' }),
            access_token: jwt({ sub: SUB, exp: nowSeconds() + 3600 })
        };
        tokenEndpoint = async () => jsonResponse(refreshed);
        await expect(sdk.forceTokenRefresh()).resolves.toEqual(refreshed);
        expect(storedTokens()).toEqual(refreshed);
    });

    test('when the step-up write lands but its read-back fails, the step-up succeeds', async () => {
        signIn();
        Keychain.setGenericPassword
            .mockImplementationOnce(async (_username, password) => {
                mockKeychain.password = password;
                Keychain.getGenericPassword.mockImplementationOnce(async () => {
                    throw new Error('Keystore read failed');
                });
                return true;
            })
            // The restore of the previous session fails too.
            .mockImplementationOnce(async () => false);
        const sdk = createSdk();

        const tokens = await sdk.stepUp({ acr: 'mfa' });

        expect(tokens.refresh_token).toBe('refresh_stepped_up');
        expect(storedTokens()).toEqual(tokens);
    });

    test('when saving fails, the previous tokens are put back', async () => {
        const before = signIn();
        Keychain.setGenericPassword.mockImplementationOnce(async () => false);
        const sdk = createSdk();

        await expect(sdk.stepUp({ acr: 'mfa' })).rejects.toMatchObject({
            code: 'token_persistence_failed'
        });
        expect(mockKeychain.password).toBe(before);
    });
});

// Error shapes as react-native-app-auth delivers them to JS (8.4.1 to 9.1.0,
// React Native 0.73 bridge and 0.89 bridgeless).
const iosError = ({
    code = 'authentication_failed',
    message,
    domain,
    userInfo
}) => Object.assign(new Error(message), { code, domain, userInfo });
/** Stands for "the state this request sent"; filled in when authorize() rejects. */
const SENT_STATE = 'SENT_STATE';
const iosOAuthError = (
    error,
    description,
    { state = SENT_STATE, code = 'authentication_failed' } = {}
) =>
    iosError({
        code,
        message: description,
        domain: 'org.openid.appauth.oauth_authorization',
        userInfo: {
            OIDOAuthErrorResponseErrorKey: {
                error,
                error_description: description,
                state
            },
            NSLocalizedDescription: `${error}: ${description}`
        }
    });
const iosCancel = (message, underlyingCode = '1') =>
    iosError({
        message,
        domain: 'org.openid.appauth.general',
        userInfo: {
            NSUnderlyingError: {
                code: underlyingCode,
                message: 'underlying error',
                domain: 'com.apple.AuthenticationServices.WebAuthenticationSession',
                userInfo: null
            },
            nativeError: 'The operation couldn’t be completed.'
        }
    });
const androidError = (code, message) =>
    Object.assign(new Error(message), { code, userInfo: null });
/** Makes authorize() reject with `error`, echoing the sent state like Kinde does. */
const rejectAuthorizeWith = (error) =>
    authorize.mockImplementation(async (config) => {
        const response = error.userInfo?.OIDOAuthErrorResponseErrorKey;
        if (response?.state === SENT_STATE) {
            response.state = config.additionalParameters?.state;
        }
        throw error;
    });

describe('stepUp: errors are classified from the native structure', () => {
    const failWith = rejectAuthorizeWith;

    test.each([
        [
            'iOS unmet_authentication_requirements',
            iosOAuthError(
                'unmet_authentication_requirements',
                'The requested authentication context could not be met'
            ),
            UnmetAuthenticationRequirementsError,
            SENT_STATE
        ],
        [
            'iOS login_required',
            iosOAuthError('login_required', 'User authentication is required'),
            LoginRequiredError,
            SENT_STATE
        ],
        [
            'Android unmet_authentication_requirements without a description',
            androidError(
                'unmet_authentication_requirements',
                'unmet_authentication_requirements'
            ),
            UnmetAuthenticationRequirementsError,
            ''
        ],
        [
            'iOS error whose description mentions cancelling',
            iosOAuthError(
                'unmet_authentication_requirements',
                'The user cancelled passkey setup'
            ),
            UnmetAuthenticationRequirementsError,
            SENT_STATE
        ]
    ])('%s', async (_name, error, ErrorClass, state) => {
        const before = signIn();
        failWith(error);
        const sdk = createSdk();

        const rejection = await sdk
            .stepUp({ acr: 'mfa', maxAge: 60 })
            .catch((e) => e);

        expect(rejection).toBeInstanceOf(ErrorClass);
        expect(rejection.errorDescription).toBe(
            error.userInfo?.OIDOAuthErrorResponseErrorKey?.error_description ??
                error.message
        );
        expect(rejection.state).toBe(
            state === SENT_STATE ? lastAuthorizeParams().state : state
        );
        expect(rejection.acr).toBe('mfa');
        expect(rejection.maxAge).toBe(60);
        expect(mockKeychain.password).toBe(before);
    });

    test.each([
        [
            'iOS',
            iosOAuthError('access_denied', 'Request was cancelled by policy', {
                code: 'access_denied'
            }),
            'access_denied'
        ],
        [
            'Android',
            androidError('access_denied', 'Request was cancelled by policy'),
            'access_denied'
        ],
        [
            'iOS without userInfo',
            iosError({
                message:
                    'The requested authentication context could not be met',
                domain: 'org.openid.appauth.oauth_authorization',
                userInfo: null
            }),
            null
        ]
    ])(
        'other OAuth errors reject with their code, never as a cancel (%s)',
        async (_name, error, oauthError) => {
            signIn();
            failWith(error);
            const sdk = createSdk();

            const rejection = await sdk.stepUp({ acr: 'mfa' }).catch((e) => e);

            expect(rejection).toBeInstanceOf(StepUpError);
            expect(rejection.code).toBe('authorization_failed');
            expect(rejection.oauthError).toBe(oauthError);
            expect(rejection).not.toBeInstanceOf(
                UnmetAuthenticationRequirementsError
            );
        }
    );

    test('an iOS error redirect for a different request is not treated as final', async () => {
        signIn();
        rejectAuthorizeWith(
            iosOAuthError(
                'unmet_authentication_requirements',
                'The requested authentication context could not be met',
                { state: 'another_request' }
            )
        );
        const sdk = createSdk();

        const rejection = await sdk.stepUp({ acr: 'mfa' }).catch((e) => e);

        expect(rejection).not.toBeInstanceOf(
            UnmetAuthenticationRequirementsError
        );
        expect(rejection).toMatchObject({
            code: 'authorization_failed',
            oauthError: 'unmet_authentication_requirements'
        });
    });

    test('an iOS error redirect without a state is not treated as final', async () => {
        signIn();
        rejectAuthorizeWith(
            iosOAuthError(
                'unmet_authentication_requirements',
                'The requested authentication context could not be met',
                { state: null }
            )
        );
        const sdk = createSdk();

        const rejection = await sdk.stepUp({ acr: 'mfa' }).catch((e) => e);

        expect(rejection).not.toBeInstanceOf(
            UnmetAuthenticationRequirementsError
        );
        expect(rejection).toMatchObject({
            code: 'authorization_failed',
            oauthError: 'unmet_authentication_requirements'
        });
        expect(rejection.message).toMatch(/without a state/);
    });

    test("react-native-app-auth 8.5+/9.x iOS 'No foreground window' is neither a cancel nor an OAuth error", async () => {
        signIn();
        rejectAuthorizeWith(
            iosError({
                message:
                    'No foreground window is available to present authorization.',
                domain: 'RCTErrorDomain',
                userInfo: null
            })
        );
        const sdk = createSdk();

        await expect(sdk.stepUp({ acr: 'mfa' })).rejects.toMatchObject({
            code: 'authorization_failed',
            oauthError: null,
            nativeCode: 'authentication_failed'
        });
    });

    test('an iOS state mismatch raised by AppAuth is not a Kinde error', async () => {
        signIn();
        rejectAuthorizeWith(
            iosError({
                message: 'State mismatch, expecting abc but got xyz',
                domain: 'org.openid.appauth.oauth_authorization',
                userInfo: {
                    code: 'abc',
                    state: 'xyz',
                    NSLocalizedDescription:
                        'State mismatch, expecting abc but got xyz'
                }
            })
        );
        const sdk = createSdk();

        await expect(sdk.stepUp({ acr: 'mfa' })).rejects.toMatchObject({
            code: 'authorization_failed',
            oauthError: null
        });
    });

    test.each([
        [
            'iOS in English',
            iosCancel(
                'The operation couldn’t be completed. (org.openid.appauth.general error -3.)'
            )
        ],
        [
            'iOS in German',
            iosCancel(
                'Der Vorgang konnte nicht abgeschlossen werden. (org.openid.appauth.general-Fehler -3.)'
            )
        ],
        ['Android', androidError('authentication_error', 'User cancelled flow')]
    ])('a user cancel resolves null (%s)', async (_name, error) => {
        const before = signIn();
        failWith(error);
        const sdk = createSdk();

        await expect(sdk.stepUp({ acr: 'mfa' })).resolves.toBeNull();
        expect(mockKeychain.password).toBe(before);
    });

    test.each([
        [
            'iOS presentation context problem',
            iosCancel('The operation couldn’t be completed.', '2')
        ],
        [
            'Android programmatic cancel',
            androidError(
                'authentication_error',
                'Flow cancelled programmatically'
            )
        ],
        [
            'Android browser not found',
            androidError('browser_not_found', 'No browser available')
        ]
    ])('other native failures reject (%s)', async (_name, error) => {
        signIn();
        failWith(error);
        const sdk = createSdk();

        await expect(sdk.stepUp({ acr: 'mfa' })).rejects.toMatchObject({
            code: 'authorization_failed',
            oauthError: null,
            nativeCode: error.code
        });
    });
});

describe('stepUp: the session changes part-way', () => {
    test('logout during the step-up discards the new tokens', async () => {
        signIn();
        const sdk = createSdk();
        authorize.mockImplementation(async () => {
            await sdk.cleanUp();
            return {
                authorizationCode: 'step_up_code',
                codeVerifier: 'step_up_verifier'
            };
        });

        await expect(sdk.stepUp({ acr: 'mfa' })).rejects.toMatchObject({
            code: 'session_changed'
        });
        expect(mockKeychain.password).toBeNull();
    });

    test('logout while the code is exchanged discards the new tokens', async () => {
        signIn();
        const sdk = createSdk();
        tokenEndpoint = async () => {
            await Storage.clearAll();
            return jsonResponse(stepUpTokens(SUPPORTED));
        };

        await expect(sdk.stepUp({ acr: 'mfa' })).rejects.toMatchObject({
            code: 'session_changed'
        });
        expect(mockKeychain.password).toBeNull();
    });

    test('logout while the tokens are being saved: no restore, nothing left behind', async () => {
        signIn();
        const sdk = createSdk();
        // The write lands, then logout clears storage before the read-back.
        Keychain.setGenericPassword.mockImplementationOnce(
            async (_username, password) => {
                mockKeychain.password = password;
                await sdk.cleanUp();
                return true;
            }
        );

        await expect(sdk.stepUp({ acr: 'mfa' })).rejects.toMatchObject({
            code: 'session_changed'
        });
        expect(mockKeychain.password).toBeNull();
        // The previous session was not written back.
        expect(Keychain.setGenericPassword).toHaveBeenCalledTimes(1);
    });

    test('logout during the restore of the previous session: nothing is put back', async () => {
        signIn();
        const sdk = createSdk();
        Keychain.setGenericPassword
            .mockImplementationOnce(async () => false)
            .mockImplementationOnce(async (_username, password) => {
                await Storage.clearAll();
                mockKeychain.password = password;
                return true;
            });

        await expect(sdk.stepUp({ acr: 'mfa' })).rejects.toMatchObject({
            code: 'session_changed'
        });
        expect(mockKeychain.password).toBeNull();
    });

    test('logout during a restore that then fails: nothing is left behind', async () => {
        signIn();
        const sdk = createSdk();
        Keychain.setGenericPassword
            .mockImplementationOnce(async () => false)
            .mockImplementationOnce(async (_username, password) => {
                await Storage.clearAll();
                mockKeychain.password = password;
                Keychain.getGenericPassword.mockImplementationOnce(async () => {
                    throw new Error('Keystore read failed');
                });
                return true;
            });

        await expect(sdk.stepUp({ acr: 'mfa' })).rejects.toMatchObject({
            code: 'session_changed'
        });
        expect(mockKeychain.password).toBeNull();
    });

    test('logout while the save reads the current session is noticed', async () => {
        signIn();
        const sdk = createSdk();
        // Reads: 1. stepUp() checks the session; 2. the save re-reads it.
        Keychain.getGenericPassword
            .mockImplementationOnce(async () => ({
                username: 'kinde',
                password: mockKeychain.password
            }))
            .mockImplementationOnce(async () => {
                const current = {
                    username: 'kinde',
                    password: mockKeychain.password
                };
                // Logout starts after the value was read.
                Storage.clearAll();
                return current;
            });

        await expect(sdk.stepUp({ acr: 'mfa' })).rejects.toMatchObject({
            code: 'session_changed'
        });
        await flush();
        expect(mockKeychain.password).toBeNull();
    });

    test('logout that clears storage just before the write lands: the write is undone', async () => {
        signIn();
        const sdk = createSdk();
        Keychain.setGenericPassword.mockImplementationOnce(
            async (_username, password) => {
                await Storage.clearAll();
                mockKeychain.password = password;
                return true;
            }
        );

        await expect(sdk.stepUp({ acr: 'mfa' })).rejects.toMatchObject({
            code: 'session_changed'
        });
        expect(mockKeychain.password).toBeNull();
    });

    test('logout during the step-up, then a running refresh writes the same user back: the step-up is discarded', async () => {
        signIn();
        const sdk = createSdk();
        const refresh = deferred();
        tokenEndpoint = (_url, init) =>
            init.body.get('grant_type') === 'refresh_token'
                ? refresh.promise
                : Promise.resolve(jsonResponse(stepUpTokens(SUPPORTED)));
        const rewritten = {
            ...sessionTokens({ refreshToken: 'refresh_rewritten' }),
            access_token: jwt({
                sub: SUB,
                iss: SUPPORTED,
                org_code: ORG,
                exp: nowSeconds() + 3600,
                tag: 'rewritten'
            })
        };

        const refreshing = sdk.forceTokenRefresh();
        await flush();
        authorize.mockImplementation(async () => {
            await sdk.cleanUp();
            // On main, a refresh that finishes after logout() still saves its
            // tokens (out of scope here); the step-up must not build on them.
            refresh.resolve(jsonResponse(rewritten));
            await refreshing;
            return {
                authorizationCode: 'step_up_code',
                codeVerifier: 'step_up_verifier'
            };
        });

        await expect(sdk.stepUp({ acr: 'mfa' })).rejects.toMatchObject({
            code: 'session_changed'
        });
        expect(storedTokens()).toEqual(rewritten);
    });

    test('switching account during the step-up keeps the other account', async () => {
        signIn();
        const sdk = createSdk();
        const otherAccount = JSON.stringify(
            sessionTokens({ sub: 'kp_user_2', refreshToken: 'refresh_user_2' })
        );
        authorize.mockImplementation(async () => {
            mockKeychain.password = otherAccount;
            return {
                authorizationCode: 'step_up_code',
                codeVerifier: 'step_up_verifier'
            };
        });

        await expect(sdk.stepUp({ acr: 'mfa' })).rejects.toMatchObject({
            code: 'session_changed'
        });
        expect(mockKeychain.password).toBe(otherAccount);
    });
});

describe('stepUp and token refresh', () => {
    const refreshedOldSession = () => ({
        ...sessionTokens({ refreshToken: 'refresh_rotated' }),
        access_token: jwt({
            sub: SUB,
            iss: SUPPORTED,
            org_code: ORG,
            exp: nowSeconds() + 3600,
            tag: 'refreshed'
        })
    });

    const routeTokenEndpoint = (refreshResponse) => {
        tokenEndpoint = (_url, init) =>
            init.body.get('grant_type') === 'refresh_token'
                ? refreshResponse()
                : Promise.resolve(jsonResponse(stepUpTokens(SUPPORTED)));
    };

    test('waits for a refresh already in progress, then saves the step-up tokens', async () => {
        signIn();
        const sdk = createSdk();
        const refresh = deferred();
        routeTokenEndpoint(() => refresh.promise);

        const refreshing = sdk.forceTokenRefresh();
        await flush();
        const steppingUp = sdk.stepUp({ acr: 'mfa' });
        await flush(20);

        // Still waiting for the refresh before saving.
        expect(JSON.parse(mockKeychain.password).refresh_token).toBe(
            'refresh_old'
        );

        refresh.resolve(jsonResponse(refreshedOldSession()));
        await expect(refreshing).resolves.toMatchObject({
            refresh_token: 'refresh_rotated'
        });
        const tokens = await steppingUp;

        expect(storedTokens()).toEqual(tokens);
        expect(tokens.refresh_token).toBe('refresh_stepped_up');
    });

    test('a refresh that finishes after a completed step-up neither overwrites nor clears it', async () => {
        signIn();
        KindeSDK.stepUpRefreshWaitMs = 10;
        const sdk = createSdk();
        const refresh = deferred();
        routeTokenEndpoint(() => refresh.promise);

        const refreshing = sdk.forceTokenRefresh();
        await flush();
        const tokens = await sdk.stepUp({ acr: 'mfa' });
        expect(storedTokens()).toEqual(tokens);

        refresh.resolve(jsonResponse(refreshedOldSession()));

        // The refresh answers with the session that replaced it.
        await expect(refreshing).resolves.toEqual(tokens);
        expect(storedTokens()).toEqual(tokens);
        expect(Keychain.resetGenericPassword).not.toHaveBeenCalled();
        await expect(sdk.getValidAccessToken()).resolves.toBe(
            tokens.access_token
        );
    });

    test('a refresh rejected with invalid_grant after a completed step-up does not clear it', async () => {
        signIn();
        KindeSDK.stepUpRefreshWaitMs = 10;
        const sdk = createSdk();
        const refresh = deferred();
        routeTokenEndpoint(() => refresh.promise);

        const refreshing = sdk.useRefreshToken('refresh_old');
        await flush();
        const tokens = await sdk.stepUp({ acr: 'mfa' });

        refresh.resolve(jsonResponse({ error: 'invalid_grant' }, 400));

        await expect(refreshing).resolves.toEqual(tokens);
        expect(storedTokens()).toEqual(tokens);
        expect(Keychain.resetGenericPassword).not.toHaveBeenCalled();
    });

    test('a step-up that returns the same refresh token can still be refreshed', async () => {
        signIn();
        const sdk = createSdk();
        tokenEndpoint = async () =>
            jsonResponse(
                stepUpTokens(SUPPORTED, { refresh_token: 'refresh_old' })
            );
        await sdk.stepUp({ acr: 'mfa' });
        const refreshed = refreshedOldSession();
        routeTokenEndpoint(() => Promise.resolve(jsonResponse(refreshed)));

        await expect(sdk.forceTokenRefresh()).resolves.toEqual(refreshed);
        expect(storedTokens()).toEqual(refreshed);
    });

    test('refreshing the stepped-up session works as before', async () => {
        signIn();
        const sdk = createSdk();
        await sdk.stepUp({ acr: 'mfa' });
        const refreshed = refreshedOldSession();
        routeTokenEndpoint(() => Promise.resolve(jsonResponse(refreshed)));

        await expect(sdk.forceTokenRefresh()).resolves.toEqual(refreshed);
        expect(storedTokens()).toEqual(refreshed);
        const refreshCall = tokenCalls.find(
            (body) => body.get('grant_type') === 'refresh_token'
        );
        expect(refreshCall.get('refresh_token')).toBe('refresh_stepped_up');
    });
});

describe('authentication context', () => {
    test('is read from the stored tokens', async () => {
        const authTime = nowSeconds() - 100;
        signIn(
            sessionTokens({
                idClaims: {
                    acr: 'mfa',
                    amr: ['pwd', 'otp'],
                    auth_time: authTime
                }
            })
        );
        const sdk = createSdk();

        await expect(sdk.getAuthenticationContext()).resolves.toEqual({
            acr: 'mfa',
            amr: ['pwd', 'otp'],
            authTime
        });
        await expect(
            sdk.hasAuthenticationContext({ acr: 'mfa', maxAge: 300 })
        ).resolves.toBe(true);
        await expect(
            sdk.hasAuthenticationContext({ maxAge: 60 })
        ).resolves.toBe(false);
        await expect(
            sdk.hasAuthenticationContext({ acr: 'phr' })
        ).resolves.toBe(false);
    });

    test('phr meets an mfa requirement', async () => {
        signIn(sessionTokens({ idClaims: { acr: 'phr' } }));
        const sdk = createSdk();

        await expect(
            sdk.hasAuthenticationContext({ acr: 'mfa' })
        ).resolves.toBe(true);
    });

    test('there is no context without a session', async () => {
        const sdk = createSdk();

        await expect(sdk.getAuthenticationContext()).resolves.toBeNull();
        await expect(
            sdk.hasAuthenticationContext({ acr: 'mfa' })
        ).resolves.toBe(false);
    });

    test.each([
        ['step-up is not supported', UNSUPPORTED, UNSUPPORTED],
        ['discovery fails', FAILING, FAILING],
        [
            'the token issuer is not this issuer',
            SUPPORTED,
            'https://other.kinde.com'
        ]
    ])('authTime is null when %s', async (_name, issuer, tokenIssuer) => {
        signIn(
            sessionTokens({
                issuer: tokenIssuer,
                idClaims: { acr: 'mfa', auth_time: nowSeconds() }
            })
        );
        const sdk = createSdk(issuer);

        await expect(sdk.getAuthenticationContext()).resolves.toMatchObject({
            acr: 'mfa',
            authTime: null
        });
        await expect(
            sdk.hasAuthenticationContext({ maxAge: 600 })
        ).resolves.toBe(false);
        await expect(
            sdk.hasAuthenticationContext({ acr: 'mfa' })
        ).resolves.toBe(true);
    });

    test('uses the same clock rule as stepUp: 30 s of skew on age, any amount ahead', async () => {
        const sdk = createSdk();

        signIn(sessionTokens({ idClaims: { auth_time: nowSeconds() + 25 } }));
        await expect(sdk.hasAuthenticationContext({ maxAge: 0 })).resolves.toBe(
            true
        );

        signIn(sessionTokens({ idClaims: { auth_time: nowSeconds() + 900 } }));
        await expect(sdk.hasAuthenticationContext({ maxAge: 0 })).resolves.toBe(
            true
        );

        signIn(sessionTokens({ idClaims: { auth_time: nowSeconds() - 620 } }));
        await expect(
            sdk.hasAuthenticationContext({ maxAge: 600 })
        ).resolves.toBe(true);

        signIn(sessionTokens({ idClaims: { auth_time: nowSeconds() - 640 } }));
        await expect(
            sdk.hasAuthenticationContext({ maxAge: 600 })
        ).resolves.toBe(false);
    });

    test('rejects an invalid requirement', async () => {
        signIn();
        const sdk = createSdk();

        await expect(
            sdk.hasAuthenticationContext({ acr: 'otp' })
        ).rejects.toThrow();
        await expect(
            sdk.hasAuthenticationContext({ maxAge: -5 })
        ).rejects.toThrow();
    });

    test('does not refresh or clear an expired session', async () => {
        const before = signIn(
            sessionTokens({
                exp: nowSeconds() - 60,
                idClaims: { acr: 'mfa' }
            })
        );
        const sdk = createSdk();

        await expect(sdk.getAuthenticationContext()).resolves.toMatchObject({
            acr: 'mfa'
        });
        await expect(
            sdk.hasAuthenticationContext({ acr: 'mfa', maxAge: 7200 })
        ).resolves.toBe(true);
        expect(tokenCalls).toHaveLength(0);
        expect(Keychain.resetGenericPassword).not.toHaveBeenCalled();
        expect(mockKeychain.password).toBe(before);
    });

    test('isStepUpSupported reads discovery', async () => {
        await expect(createSdk(SUPPORTED).isStepUpSupported()).resolves.toBe(
            true
        );
        await expect(createSdk(UNSUPPORTED).isStepUpSupported()).resolves.toBe(
            false
        );
        await expect(createSdk(FAILING).isStepUpSupported()).rejects.toThrow();
    });
});

describe('login after a native error', () => {
    const failWith = rejectAuthorizeWith;

    test.each([
        [
            'Android',
            androidError(
                'unmet_authentication_requirements',
                'The requested authentication context could not be met'
            )
        ],
        [
            'iOS',
            iosOAuthError(
                'unmet_authentication_requirements',
                'The requested authentication context could not be met'
            )
        ]
    ])(
        'does not send the user through Kinde again after an OAuth error (%s)',
        async (_name, error) => {
            failWith(error);
            const sdk = createSdk();

            await expect(sdk.login({ acrValues: ['mfa'] })).resolves.toBeNull();
            expect(authorize).toHaveBeenCalledTimes(1);
            expect(Linking.canOpenURL).not.toHaveBeenCalled();
            expect(Linking.openURL).not.toHaveBeenCalled();
        }
    );

    test('does not fall back after an iOS OAuth error whose userInfo was dropped', async () => {
        failWith(
            iosError({
                message:
                    'The requested authentication context could not be met',
                domain: 'org.openid.appauth.oauth_authorization',
                userInfo: null
            })
        );
        const sdk = createSdk();

        await expect(sdk.login()).resolves.toBeNull();
        expect(Linking.canOpenURL).not.toHaveBeenCalled();
    });

    test('still falls back after an iOS state mismatch raised by AppAuth', async () => {
        failWith(
            iosError({
                message: 'State mismatch, expecting abc but got xyz',
                domain: 'org.openid.appauth.oauth_authorization',
                userInfo: { code: 'abc', state: 'xyz' }
            })
        );
        Linking.canOpenURL.mockResolvedValueOnce(false);
        const sdk = createSdk();

        await expect(sdk.login()).resolves.toBeNull();
        expect(Linking.canOpenURL).toHaveBeenCalledTimes(1);
    });

    test('an error after authorize() (keychain) keeps its previous handling', async () => {
        authorize.mockImplementation(async () => ({
            authorizationCode: 'login_code',
            codeVerifier: 'login_verifier'
        }));
        tokenEndpoint = async () => jsonResponse(sessionTokens());
        Keychain.setGenericPassword.mockImplementationOnce(async () => {
            throw Object.assign(new Error('Could not encrypt data'), {
                code: 'E_CRYPTO_FAILED'
            });
        });
        Linking.canOpenURL.mockResolvedValueOnce(false);
        const sdk = createSdk();

        await expect(sdk.login()).resolves.toBeNull();
        // Not mistaken for an OAuth error: the fallback is still tried, as before.
        expect(Linking.canOpenURL).toHaveBeenCalledTimes(1);
    });

    test('register() does not fall back after an OAuth error either', async () => {
        failWith(
            androidError(
                'unmet_authentication_requirements',
                'The requested authentication context could not be met'
            )
        );
        const sdk = createSdk();

        await expect(sdk.register({ acrValues: 'mfa' })).resolves.toBeNull();
        expect(authorize).toHaveBeenCalledTimes(1);
        expect(Linking.canOpenURL).not.toHaveBeenCalled();
    });

    test("still falls back after iOS 'No foreground window'", async () => {
        failWith(
            iosError({
                message:
                    'No foreground window is available to present authorization.',
                domain: 'RCTErrorDomain',
                userInfo: null
            })
        );
        Linking.canOpenURL.mockResolvedValueOnce(false);
        const sdk = createSdk();

        await expect(sdk.login()).resolves.toBeNull();
        expect(Linking.canOpenURL).toHaveBeenCalledTimes(1);
    });

    test('a non-English iOS cancel resolves null without the fallback', async () => {
        failWith(
            iosCancel(
                'Der Vorgang konnte nicht abgeschlossen werden. (org.openid.appauth.general-Fehler -3.)'
            )
        );
        const sdk = createSdk();

        await expect(sdk.login()).resolves.toBeNull();
        expect(Linking.canOpenURL).not.toHaveBeenCalled();
    });

    test('still falls back to the system browser when the native module fails', async () => {
        failWith(new TypeError("Cannot read property 'authorize' of null"));
        Linking.canOpenURL.mockResolvedValueOnce(false);
        const sdk = createSdk();

        await expect(sdk.login()).resolves.toBeNull();
        expect(Linking.canOpenURL).toHaveBeenCalledTimes(1);
    });
});

describe('login parameters', () => {
    beforeEach(() => {
        tokenEndpoint = async () => jsonResponse(sessionTokens());
    });

    test('passes acrValues and maxAge through, including maxAge: 0', async () => {
        const sdk = createSdk();

        await sdk.login({ acrValues: ['mfa', 'phr'], maxAge: 0 });
        expect(lastAuthorizeParams()).toEqual({
            prompt: 'login',
            acr_values: 'mfa phr',
            max_age: '0'
        });

        await sdk.register({ acrValues: 'mfa', maxAge: 300 });
        expect(lastAuthorizeParams()).toEqual({
            prompt: 'create',
            acr_values: 'mfa',
            max_age: '300'
        });
    });

    test.each([
        ['login', 'login'],
        ['register', 'create']
    ])(
        'keeps acrValues and maxAge when mixed with snake_case keys (%s)',
        async (method, prompt) => {
            const sdk = createSdk(SUPPORTED, { org_code: 'org_x' });

            await sdk[method]({ acrValues: ['mfa', 'phr'], maxAge: 0 });

            expect(lastAuthorizeParams()).toEqual({
                prompt,
                org_code: 'org_x',
                acr_values: 'mfa phr',
                max_age: '0'
            });
        }
    );

    test('the system-browser fallback keeps acrValues and maxAge with snake_case keys', async () => {
        authorize.mockImplementation(async () => {
            throw new TypeError("Cannot read property 'authorize' of null");
        });
        Linking.canOpenURL.mockResolvedValueOnce(false);
        const sdk = createSdk(SUPPORTED, { org_code: 'org_x' });

        await expect(
            sdk.login({ acrValues: ['mfa'], maxAge: 0 })
        ).resolves.toBeNull();

        const url = Linking.canOpenURL.mock.calls[0][0];
        expect(url).toMatch(/[?&]acr_values=mfa(&|$)/);
        expect(url).toMatch(/[?&]max_age=0(&|$)/);
        expect(url).toMatch(/[?&]org_code=org_x(&|$)/);
    });

    test('requests without them are unchanged', async () => {
        const sdk = createSdk();

        await sdk.login();
        expect(lastAuthorizeParams()).toEqual({ prompt: 'login' });

        await sdk.login({ orgCode: 'org_x', lang: 'en' });
        expect(lastAuthorizeParams()).toEqual({
            prompt: 'login',
            org_code: 'org_x',
            lang: 'en'
        });
    });
});

describe('plan without step-up (claims listed, no acr_values_supported)', () => {
    test('is treated like step-up turned off (documented known limitation)', async () => {
        const authTime = nowSeconds() - 60;
        signIn(
            sessionTokens({
                issuer: PLAN_LIMITED,
                idClaims: { acr: 'mfa', auth_time: authTime }
            })
        );
        const sdk = createSdk(PLAN_LIMITED);

        await expect(sdk.isStepUpSupported()).resolves.toBe(false);
        await expect(sdk.stepUp({ acr: 'mfa' })).rejects.toMatchObject({
            code: 'step_up_not_supported'
        });
        expect(authorize).not.toHaveBeenCalled();
        await expect(sdk.getAuthenticationContext()).resolves.toMatchObject({
            acr: 'mfa',
            authTime: null
        });
        await expect(
            sdk.hasAuthenticationContext({ maxAge: 600 })
        ).resolves.toBe(false);
    });
});

describe('RFC 9470 challenge helpers', () => {
    const response = (status, header) => ({
        status,
        headers: {
            get: (name) =>
                name.toLowerCase() === 'www-authenticate' ? header : null
        }
    });
    const challenge =
        'Bearer error="insufficient_user_authentication", error_description="A different authentication level is required", acr_values="mfa", max_age="300"';

    test('turn a 401 challenge into a StepUpRequiredError', () => {
        const error = stepUpRequiredFromResponse(response(401, challenge));

        expect(error).toBeInstanceOf(StepUpRequiredError);
        expect(error).toMatchObject({ acr: 'mfa', maxAge: 300 });
        expect(parseStepUpChallenge(response(401, challenge))).toEqual({
            acr: 'mfa',
            maxAge: 300,
            errorDescription: 'A different authentication level is required'
        });
    });

    test('return null for any other response', () => {
        expect(
            stepUpRequiredFromResponse(
                response(401, 'Bearer error="invalid_token"')
            )
        ).toBeNull();
        expect(stepUpRequiredFromResponse(response(403, challenge))).toBeNull();
    });
});

test('exports the step-up error classes', () => {
    expect(new StepUpRequiredError({ acr: 'mfa' }).acr).toBe('mfa');
    expect(new StepUpError('no_session', 'x')).toBeInstanceOf(Error);
});
