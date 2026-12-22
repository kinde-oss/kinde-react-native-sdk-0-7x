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
    StepUpRequiredError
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
    const { idClaims = {}, ...rest } = overrides;
    return {
        access_token: jwt({
            sub: SUB,
            iss: issuer,
            aud: [],
            org_code: ORG,
            exp: nowSeconds() + 3600,
            acr: sent.acr_values ?? undefined,
            tag: 'stepped_up'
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
            audience: 'a,b'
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
        ['acr in another case', { acr: 'MFA' }],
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

    test('allows 30 seconds of clock skew on auth_time', async () => {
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

    test('on the generic iOS error, keeping its code and description', async () => {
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
            'auth_time too far in the future',
            { idClaims: { auth_time: nowSeconds() + 600 } },
            { maxAge: 300 }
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

    test('allows 30 seconds of clock skew, not more', async () => {
        const sdk = createSdk();

        signIn(sessionTokens({ idClaims: { auth_time: nowSeconds() + 25 } }));
        await expect(sdk.hasAuthenticationContext({ maxAge: 0 })).resolves.toBe(
            true
        );

        signIn(sessionTokens({ idClaims: { auth_time: nowSeconds() + 120 } }));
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

test('exports the step-up error classes', () => {
    expect(new StepUpRequiredError({ acr: 'mfa' }).acr).toBe('mfa');
    expect(new StepUpError('no_session', 'x')).toBeInstanceOf(Error);
});
