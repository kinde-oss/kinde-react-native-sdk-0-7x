// @ts-nocheck
//
// React Native 0.73 has no global DOMException. @kinde/js-utils builds its
// 30-second discovery timeout with `new DOMException(...)`, so without the
// SDK's polyfill a slow discovery request throws a ReferenceError in a timer.

jest.mock('react-native-keychain', () => ({
    getGenericPassword: jest.fn(async () => false),
    setGenericPassword: jest.fn(async () => true),
    resetGenericPassword: jest.fn(async () => true)
}));

jest.mock('react-native-app-auth', () => ({ authorize: jest.fn() }));

jest.mock('react-native', () => ({
    NativeModules: { RNAppAuth: {} },
    Linking: {
        addEventListener: jest.fn(() => ({ remove: jest.fn() })),
        getInitialURL: jest.fn().mockResolvedValue(null)
    }
}));

const ISSUER = 'https://slow-discovery.kinde.com';

describe('without a global DOMException (React Native 0.73)', () => {
    const originalDOMException = globalThis.DOMException;

    beforeEach(() => {
        delete globalThis.DOMException;
        jest.useFakeTimers();
    });

    afterEach(() => {
        jest.useRealTimers();
        globalThis.DOMException = originalDOMException;
    });

    test('a discovery request slower than 30 s rejects cleanly, and a later one works', async () => {
        let KindeSDK;
        jest.isolateModules(() => {
            ({ KindeSDK } = require('../src'));
        });
        expect(typeof globalThis.DOMException).toBe('function');

        let attempts = 0;
        global.fetch = jest.fn((_url, init) => {
            attempts += 1;
            if (attempts === 1) {
                // Stalls until js-utils aborts it.
                return new Promise((_, reject) => {
                    init.signal.addEventListener('abort', () =>
                        reject(init.signal.reason)
                    );
                });
            }
            return Promise.resolve({
                ok: true,
                status: 200,
                json: async () => ({ acr_values_supported: ['mfa', 'phr'] })
            });
        });

        const sdk = new KindeSDK(ISSUER, 'app://cb', 'client', 'app://cb');
        const first = sdk.isStepUpSupported().then(
            () => 'resolved',
            (error) => error
        );

        await jest.advanceTimersByTimeAsync(30 * 1000);

        const error = await first;
        expect(error).toBeInstanceOf(globalThis.DOMException);
        expect(error.name).toBe('TimeoutError');

        expect(error.code).toBe(23);
        expect(globalThis.DOMException.TIMEOUT_ERR).toBe(23);
        class AbortError extends globalThis.DOMException {}
        const abort = new AbortError('stop', 'AbortError');
        expect(abort).toBeInstanceOf(AbortError);
        expect(abort).toBeInstanceOf(globalThis.DOMException);
        expect(abort.code).toBe(globalThis.DOMException.ABORT_ERR);

        // js-utils keeps a failed discovery for 30 s, then tries again.
        await jest.advanceTimersByTimeAsync(31 * 1000);
        await expect(sdk.isStepUpSupported()).resolves.toBe(true);
        expect(attempts).toBe(2);
    });
});
