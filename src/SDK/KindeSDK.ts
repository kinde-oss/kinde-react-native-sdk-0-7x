import './polyfills';
import { jwtDecode } from 'jwt-decode';
import Url from 'url-parse';
import { UnAuthenticatedException } from '../common/exceptions/unauthenticated.exception';
import { UnexpectedException } from '../common/exceptions/unexpected.exception';
import {
    AdditionalParameters,
    FeatureFlag,
    OptionalFlag,
    OrgAdditionalParams,
    RegisterAdditionalParameters,
    TokenResponse
} from '../types/KindeSDK';
import { TokenType } from './Enums';
import AuthorizationCode from './OAuth/AuthorizationCode';
import Storage from './Storage';
import {
    checkAdditionalParameters,
    checkNotNull,
    convertObject2FormData,
    extractAccessTokenExpiry
} from './Utils';
import * as runtime from '../ApiClient';
import { FLAG_TYPE } from './constants';
import { AuthBrowserOptions } from '../types/Auth';
import { Linking } from 'react-native';
import {
    AcrValue,
    AuthenticationContext,
    AuthenticationContextRequirement,
    generatePortalUrl,
    hasAuthenticationContext as meetsAuthenticationContext,
    isStepUpSupported as discoverStepUpSupport,
    LoginMethodParams,
    MemoryStorage,
    readAuthenticationContext,
    setActiveStorage,
    StorageKeys,
    PortalPage,
    PromptTypes
} from '@kinde/js-utils';
import { version } from '../../package.json';
import type { StepUpOptions } from '../types/StepUp';
import { StepUpError } from '../common/exceptions/step-up.exception';
import type { StepUpAuthorization } from './OAuth/AuthorizationCode';

/** Clock skew allowed when comparing `auth_time` with this device's clock. */
const STEP_UP_CLOCK_SKEW_SECONDS = 30;

/**
 * js-utils bounds discovery at 30 s. This outer bound is a safety net in case
 * its own timeout never fires. (React Native 0.73 lacks `DOMException`, which
 * that timeout needs; the SDK polyfills it in `./polyfills`.)
 */
const DISCOVERY_TIMEOUT_MS = 35 * 1000;

type Claims = Record<string, unknown>;

const decodeClaims = (token: unknown): Claims | null => {
    if (typeof token !== 'string' || !token) return null;
    try {
        const claims = jwtDecode<Claims>(token);
        return claims && typeof claims === 'object' ? claims : null;
    } catch (_) {
        return null;
    }
};

const normalizeIssuer = (value: string) =>
    value.trim().replace(/\/+$/, '').toLowerCase();

const issuerMatches = (claim: unknown, issuer: string) =>
    typeof claim === 'string' &&
    claim !== '' &&
    normalizeIssuer(claim) === normalizeIssuer(issuer);

/**
 * Validates and normalises an `acr`/`maxAge` pair the same way for `stepUp`
 * and `hasAuthenticationContext`. `acr` is case-insensitive (as in js-utils);
 * `null` means "not set".
 * @throws {Error} with a message naming the bad value.
 */
const normalizeRequirement = (requirement: {
    acr?: unknown;
    maxAge?: unknown;
}): { acr?: AcrValue; maxAge?: number } => {
    const rawAcr = requirement.acr ?? undefined;
    const maxAge = requirement.maxAge ?? undefined;

    let acr: AcrValue | undefined;
    if (rawAcr !== undefined) {
        const lower =
            typeof rawAcr === 'string' ? rawAcr.trim().toLowerCase() : '';
        if (lower !== 'mfa' && lower !== 'phr') {
            throw new Error(
                `acr must be "mfa" or "phr". Received ${String(rawAcr)}.`
            );
        }
        acr = lower;
    }
    if (
        maxAge !== undefined &&
        (typeof maxAge !== 'number' || !Number.isInteger(maxAge) || maxAge < 0)
    ) {
        throw new Error(
            `maxAge must be a non-negative integer number of seconds. Received ${String(
                maxAge
            )}.`
        );
    }
    return { acr, maxAge: maxAge as number | undefined };
};

const withTimeout = <T>(
    promise: Promise<T>,
    timeoutMs: number,
    onTimeout: () => Error
): Promise<T> => {
    let timer: ReturnType<typeof setTimeout> | undefined;
    const timeout = new Promise<never>((_, reject) => {
        timer = setTimeout(() => reject(onTimeout()), timeoutMs);
    });
    const clear = () => {
        if (timer !== undefined) clearTimeout(timer);
    };
    return Promise.race([promise, timeout]).then(
        (value) => {
            clear();
            return value;
        },
        (error) => {
            clear();
            throw error;
        }
    );
};

class KindeSDK extends runtime.BaseAPI {
    public issuer: string;
    public redirectUri: string;
    public clientId: string;
    public logoutRedirectUri: string;
    public scope: string;
    public additionalParameters: Partial<
        Pick<Partial<LoginMethodParams> | AdditionalParameters, 'audience'>
    >;
    public authBrowserOptions?: AuthBrowserOptions;
    private readonly minimumTokenValiditySeconds = 10;
    private static refreshInFlight = new Map<string, Promise<TokenResponse>>();
    /**
     * Browser authorizations in progress, for the whole app: tokens are stored
     * once, and react-native-app-auth keeps only one pending authorization, so
     * starting another one would leave the first unsettled for good.
     * Sign-ins may overlap each other, as before; a step-up overlaps nothing.
     * Only the latest sign-in is tracked: an earlier one that a newer sign-in
     * replaced may never settle, and must not block step-up forever.
     */
    private static authorizationsInFlight: {
        signIn: object | null;
        stepUp: boolean;
    } = { signIn: null, stepUp: false };
    /**
     * Refresh tokens of sessions a step-up has replaced. A refresh that uses one
     * of them and finishes later must neither save its tokens nor clear storage.
     */
    private static supersededRefreshTokens = new Set<string>();
    /** How long a step-up waits for refreshes already in progress before saving. */
    private static stepUpRefreshWaitMs = 10 * 1000;
    /** Timeout for the step-up token request. */
    private static stepUpTokenTimeoutMs = 30 * 1000;

    /**
     * The constructor function takes in a bunch of parameters and sets them to the class properties
     * @param {string} issuer - The URL of the OIDC provider.
     * @param {string} redirectUri - The URI that the OIDC provider will redirect to after the user has
     * logged in.
     * @param {string} clientId - The client ID of your application.
     * @param {string} logoutRedirectUri - The URL to redirect to after logout.
     * @param {string} [scope=openid profile email offline] - The scope of the authentication. This is
     * a space-separated list of scopes.
     * @param {Omit<Partial<LoginMethodParams> | AdditionalParameters, 'audience'>} additionalParameters - AdditionalParameters = {}
     * @param {AuthBrowserOptions} [authBrowserOptions] - Authentication browser options.
     */
    constructor(
        issuer: string,
        redirectUri: string,
        clientId: string,
        logoutRedirectUri: string,
        scope: string = 'openid profile email offline',
        additionalParameters: Omit<
            Partial<LoginMethodParams> | AdditionalParameters,
            'audience'
        > = {},
        authBrowserOptions?: AuthBrowserOptions
    ) {
        const configuration = new runtime.Configuration({
            basePath: issuer
        });

        super(configuration);

        this.configuration = new runtime.Configuration({
            basePath: issuer,
            accessToken: async () => (await this.getValidAccessToken()) ?? ''
        });

        this.issuer = issuer;
        checkNotNull(this.issuer, 'Issuer');

        this.redirectUri = redirectUri;
        checkNotNull(this.redirectUri, 'Redirect URI');

        this.clientId = clientId;
        checkNotNull(this.clientId, 'Client Id');

        this.logoutRedirectUri = logoutRedirectUri;
        checkNotNull(this.logoutRedirectUri, 'Logout Redirect URI');

        this.additionalParameters =
            checkAdditionalParameters(additionalParameters);

        this.scope = scope;

        this.authBrowserOptions = authBrowserOptions;
        Linking.addEventListener('url', (event) => {
            this.handleDeepLink(event.url);
        });

        Linking.getInitialURL()
            .then((url) => {
                this.handleDeepLink(url);
            })
            .catch((error) => {
                console.warn('Failed to get initial URL:', error);
            });
    }

    /**
     * This function handles the deep link url that opens the app.
     * @param {string | null} url - The URL that triggered the deep link.
     */
    private handleDeepLink(url: string | null) {
        if (!url) return;

        const URLParsed = new Url(url, true);
        const { invitation_code: invitationCode } = URLParsed.query;

        if (!invitationCode) return;

        this.login({
            prompt: PromptTypes.create,
            invitationCode: invitationCode
        }).catch((error) => {
            console.warn('Failed to process invitation deep link:', error);
        });
    }

    /**
     * Registers a sign-in, unless a step-up is open: a sign-in would clear the
     * session the step-up belongs to and leave its browser request unsettled.
     * @returns A ticket to pass to `endSignIn()`, or `null` when the sign-in
     * must not start.
     */
    private beginSignIn(): object | null {
        if (KindeSDK.authorizationsInFlight.stepUp) {
            console.warn(
                'A step-up is in progress; the sign-in was not started.'
            );
            return null;
        }
        const ticket = {};
        KindeSDK.authorizationsInFlight.signIn = ticket;
        return ticket;
    }

    /** Releases the sign-in, unless a newer one has replaced it. */
    private endSignIn(ticket: object) {
        if (KindeSDK.authorizationsInFlight.signIn === ticket) {
            KindeSDK.authorizationsInFlight.signIn = null;
        }
    }

    /**
     * The function takes an object as an argument, and if the object is empty, it will use the default
     * object
     * @param {AdditionalParameters} additionalParameters - LoginAdditionalParameters = {}
     * @param {AuthBrowserOptions} [authBrowserOptions] - Authentication browser options.
     * @returns A promise that resolves to void.
     */
    async login(
        additionalParameters:
            Partial<LoginMethodParams> | AdditionalParameters = {},
        authBrowserOptions?: AuthBrowserOptions
    ): Promise<TokenResponse | null> {
        checkAdditionalParameters(additionalParameters);
        const ticket = this.beginSignIn();
        if (!ticket) return null;
        try {
            await this.cleanUp();
            const auth = new AuthorizationCode();
            const additionalParametersMerged = {
                ...this.additionalParameters,
                ...additionalParameters
            };
            const resolvedOptions =
                authBrowserOptions || this.authBrowserOptions;
            return await auth.authenticate(
                this,
                'login',
                additionalParametersMerged,
                resolvedOptions
            );
        } finally {
            this.endSignIn(ticket);
        }
    }

    /**
     * The `register` function is an asynchronous function that registers a user by authenticating
     * their authorization code and additional parameters.
     * @param {OrgAdditionalParams} additionalParameters - The `additionalParameters` parameter is an
     * optional object that can contain additional parameters for the registration process. It is of
     * type `RegisterAdditionalParameters`, which is a custom type that you may have defined elsewhere in your
     * code.
     * @param {AuthBrowserOptions} [authBrowserOptions] - Authentication browser options.
     * @returns a Promise that resolves to either a TokenResponse object or null.
     */
    async register(
        additionalParameters:
            Partial<LoginMethodParams> | RegisterAdditionalParameters = {},
        authBrowserOptions?: AuthBrowserOptions
    ): Promise<TokenResponse | null> {
        checkAdditionalParameters(additionalParameters);
        const ticket = this.beginSignIn();
        if (!ticket) return null;
        try {
            await this.cleanUp();

            const auth = new AuthorizationCode();
            const additionalParametersMerged = {
                ...this.additionalParameters,
                ...additionalParameters
            };

            const resolvedOptions =
                authBrowserOptions || this.authBrowserOptions;

            return await auth.authenticate(
                this,
                'registration',
                additionalParametersMerged,
                resolvedOptions
            );
        } finally {
            this.endSignIn(ticket);
        }
    }

    /**
     * This function creates an organization with additional parameters.
     * @param additionalParameters
     * @param {AuthBrowserOptions} [authBrowserOptions] - Authentication browser options.
     * @returns A promise that resolves to void.
     */
    createOrg(
        additionalParameters:
            | Omit<Partial<LoginMethodParams>, 'isCreateOrg'>
            | Omit<OrgAdditionalParams, 'is_create_org'> = {},
        authBrowserOptions?: AuthBrowserOptions
    ) {
        return this.register(
            { isCreateOrg: true, ...additionalParameters },
            authBrowserOptions
        );
    }

    /**
     * The `logout` function is an asynchronous function that performs cleanup tasks and then either
     * revokes the user's authorization or redirects them to a logout endpoint.
     * @param [isRevoke=false] - A boolean value indicating whether the logout should also revoke the
     * user's authorization.
     * @param {AuthBrowserOptions} [authBrowserOptions] - Authentication browser options.
     * @returns a boolean value. If the `isRevoke` parameter is `true`, it returns `true` if the revoke
     * request is successful, and `false` if there is an error. If the `isRevoke` parameter is `false`,
     * it returns `true` if the logout redirect is successful, and `false` if there is an error.
     */
    async logout(isRevoke = false, authBrowserOptions?: AuthBrowserOptions) {
        await this.cleanUp();

        if (isRevoke) {
            const payload = new URLSearchParams({
                client_id: this.clientId,
                redirect_uri: this.redirectUri,
                scope: this.scope,
                grant_type: 'authorization_code'
            });

            try {
                await this.request({
                    path: `/oauth2/revoke`,
                    method: 'POST',
                    headers: {},
                    body: convertObject2FormData(payload)
                });
                return true;
            } catch (error: any) {
                console.error(
                    'Something went wrong when trying to revoke token',
                    error.message
                );
                return false;
            }
        }

        // Kinde logout is the canonical way to clear the Kinde server session.
        // Keep parity with the previous SDK behavior by using /logout?redirect=... as primary.
        const URLParsed = Url(this.logoutEndpoint, true);
        URLParsed.query['redirect'] = this.logoutRedirectUri;

        const logoutUrl = URLParsed.toString();

        if (typeof (Linking as any).addEventListener !== 'function') {
            // Without URL event listeners, we cannot reliably detect logout completion.
            console.warn(
                'Linking.addEventListener is not available; logout redirect detection is not supported in this environment.'
            );
            return false;
        }

        try {
            const canOpen = await Linking.canOpenURL(logoutUrl);
            if (!canOpen) return false;

            const loggedOut = await new Promise<boolean>((resolve) => {
                let cleanup = () => {
                    // assigned below
                };

                const timeout = setTimeout(
                    () => {
                        cleanup();
                        resolve(false);
                    },
                    2 * 60 * 1000
                );

                const handler = (event: any) => {
                    const url = event?.url ? String(event.url) : '';
                    if (!url) return;
                    if (!url.startsWith(this.logoutRedirectUri)) return;
                    cleanup();
                    resolve(true);
                };

                const subscription = (Linking as any).addEventListener(
                    'url',
                    handler
                );

                cleanup = () => {
                    clearTimeout(timeout);
                    if (subscription?.remove) subscription.remove();
                    // Back-compat for older RN versions
                    if ((Linking as any).removeEventListener) {
                        try {
                            (Linking as any).removeEventListener(
                                'url',
                                handler
                            );
                        } catch (_) {
                            // ignore
                        }
                    }
                };

                // Open after listener is attached so we don't miss fast redirects.
                Linking.openURL(logoutUrl).catch((openError: any) => {
                    console.error(
                        'Something went wrong when trying to open logout URL',
                        openError?.message ?? String(openError)
                    );
                    cleanup();
                    resolve(false);
                });
            });

            return loggedOut;
        } catch (error: any) {
            console.error(
                'Something went wrong when trying to open logout URL',
                error?.message ?? String(error)
            );
            return false;
        }
    }

    /**
     * This function retrieves a token from a given URL using authorization code grant type and checks
     * for validity before doing so.
     * @param {string} [url] - The URL to fetch the token from. It is an optional parameter with a
     * default value of an empty string.
     * @returns The function `getToken` is returning a Promise that resolves to a `TokenResponse`
     * object.
     */
    async getToken(url?: string): Promise<TokenResponse> {
        // Checking for case token still valid or not
        try {
            if (await this.isAuthenticated) {
                const token = await Storage.getToken();
                return token!;
            }
        } catch (_) {}

        checkNotNull(url, 'URL');

        const URLParsed = new Url(url!, true);
        const {
            code,
            error,
            error_description: errorDescription
        } = URLParsed.query;

        if (error) {
            const msg = errorDescription ?? error;
            throw new UnAuthenticatedException(msg);
        }
        checkNotNull(code, 'code');

        const formData = new FormData();
        formData.append('code', code);
        formData.append('client_id', this.clientId);
        formData.append('grant_type', 'authorization_code');
        formData.append('redirect_uri', this.redirectUri);

        const state = Storage.getState();
        if (state) {
            formData.append('state', state);
        }
        const codeVerifier = Storage.getCodeVerifier();
        if (codeVerifier) {
            formData.append('code_verifier', codeVerifier);
        }

        return this.fetchToken(formData);
    }

    private isAccessTokenUsable(
        accessToken: string | null,
        minimumValiditySeconds: number
    ) {
        if (!accessToken) {
            return false;
        }

        try {
            const tokenExpiry = extractAccessTokenExpiry(accessToken);
            const currentTime = Math.floor(Date.now() / 1000);

            return tokenExpiry - currentTime > minimumValiditySeconds;
        } catch (_) {
            return false;
        }
    }

    /**
     * Returns a usable access token for API calls.
     * If the stored access token is missing or too close to expiry, this will
     * attempt a refresh before returning. When a usable token cannot be
     * produced, persisted auth state is cleared and `null` is returned.
     * @param {number} [minimumValiditySeconds] - Minimum remaining lifetime required for the token.
     * @returns {Promise<string | null>} A usable access token or `null` when the session cannot be recovered.
     */
    async getValidAccessToken(
        minimumValiditySeconds: number = this.minimumTokenValiditySeconds
    ): Promise<string | null> {
        const storedAccessToken = await Storage.getAccessToken();
        if (
            this.isAccessTokenUsable(storedAccessToken, minimumValiditySeconds)
        ) {
            return storedAccessToken;
        }

        const storedToken = await Storage.getToken();
        if (!storedToken?.refresh_token) {
            if (storedToken || storedAccessToken) {
                await Storage.clearAll();
            }
            return null;
        }

        const refreshResponse = await this.forceTokenRefresh();
        if (!refreshResponse) {
            const latestStoredToken = await Storage.getToken();
            const latestAccessToken = await Storage.getAccessToken();

            if (latestStoredToken || latestAccessToken) {
                await Storage.clearAll();
            }

            return null;
        }

        const refreshedAccessToken = await Storage.getAccessToken();
        if (
            this.isAccessTokenUsable(
                refreshedAccessToken,
                minimumValiditySeconds
            )
        ) {
            return refreshedAccessToken;
        }

        await Storage.clearAll();
        return null;
    }
    private createRefreshRequest(refreshToken: string): Promise<TokenResponse> {
        const formData = new FormData();
        formData.append('client_id', this.clientId);
        formData.append('grant_type', 'refresh_token');
        formData.append('refresh_token', refreshToken);
        return this.requestToken(
            formData,
            () => !KindeSDK.supersededRefreshTokens.has(refreshToken)
        );
    }

    /**
     * This function refreshes an access token using a refresh token.
     * @param {string} [refreshToken] - The refresh token value.
     * @returns The `useRefreshToken` function is returning the result of calling the `fetchToken`
     * function with a `FormData` object containing the necessary parameters for refreshing an access
     * token.
     */
    async useRefreshToken(refreshToken: string): Promise<TokenResponse> {
        const existingRefreshRequest =
            KindeSDK.refreshInFlight.get(refreshToken);

        if (existingRefreshRequest) {
            return existingRefreshRequest;
        }

        const refreshRequest = this.createRefreshRequest(refreshToken).then(
            (response) => {
                KindeSDK.refreshInFlight.delete(refreshToken);
                return response;
            },
            async (error: any) => {
                KindeSDK.refreshInFlight.delete(refreshToken);

                if (KindeSDK.supersededRefreshTokens.has(refreshToken)) {
                    // A step-up replaced this session while the refresh was
                    // running. Keep the new session and answer with it.
                    const current = await Storage.getToken();
                    if (current?.access_token) return current;
                    throw error;
                }

                if (error?.error === 'invalid_grant') {
                    await Storage.clearAll();
                }

                throw error;
            }
        );

        KindeSDK.refreshInFlight.set(refreshToken, refreshRequest);
        return refreshRequest;
    }

    /**
     * This function refreshes the access token using the current refresh token
     * in storage and updates the storage with new tokens.
     * @returns A Promise that resolves to `TokenResponse` if attempted refresh
     * succeeds or `null` in the event the attempted token refresh fails.
     */
    async forceTokenRefresh(): Promise<TokenResponse | null> {
        const currentToken = await Storage.getToken();
        if (!currentToken || !currentToken.refresh_token) {
            throw new Error(
                'No refresh token available to perform token refresh.'
            );
        }

        try {
            const response = await this.useRefreshToken(
                currentToken.refresh_token
            );
            if (!(await Storage.hasAccessToken())) {
                return null;
            }
            return response;
        } catch (error) {
            console.error('Failed to refresh token:', error);
            return null;
        }
    }

    /**
     * This function fetches a token from a server using a POST request with form data and stores it in
     * local storage.
     * @param {FormData} formData - FormData object containing the data to be sent in the request body.
     * This can include files, text, or a combination of both.
     * @returns A Promise that resolves to a TokenResponse object.
     */
    fetchToken(formData: FormData): Promise<TokenResponse> {
        return this.requestToken(formData);
    }

    /**
     * `fetchToken`, but `canPersist` is checked just before saving: when it
     * returns false the tokens are discarded and the promise rejects.
     */
    private requestToken(
        formData: FormData,
        canPersist?: () => boolean
    ): Promise<TokenResponse> {
        return new Promise(async (resolve, reject) => {
            const response = await fetch(this.tokenEndpoint, {
                method: 'POST',
                headers: {
                    'Content-Type': 'multipart/form-data',
                    'Kinde-SDK': `ReactNative/${version}`
                },
                body: formData
            });

            const dataResponse = await response.json();
            if (dataResponse.error) {
                reject(dataResponse);
                return;
            }

            if (canPersist && !canPersist()) {
                reject(
                    new Error(
                        'Token response discarded: the session was replaced by a step-up.'
                    )
                );
                return;
            }

            try {
                await Storage.setToken(dataResponse);
            } catch (error) {
                reject(error);
                return;
            }
            resolve(dataResponse);
        });
    }

    /**
     * It clears the session storage and sets the authentication status to unauthenticated
     * @returns The Storage.clear() method is being returned.
     */
    async cleanUp() {
        return Storage.clearAll();
    }

    /**
     * It returns the user profile from session storage
     * @returns The user profile object.
     */
    async getUserDetails() {
        return Storage.getUserProfile();
    }

    /**
     * It returns the claims of the token stored in Storage
     * @param {TokenType} [tokenType=accessToken] - The type of token to get the claims from.
     * @returns The claims of the token.
     */
    async getClaims(
        tokenType: TokenType = TokenType.ACCESS_TOKEN
    ): Promise<Record<string, any>> {
        if (![TokenType.ACCESS_TOKEN, TokenType.ID_TOKEN].includes(tokenType)) {
            throw new UnexpectedException('tokenType');
        }

        const token = await Storage.getTokenType(tokenType);
        if (!token) {
            throw new UnAuthenticatedException();
        }

        return jwtDecode(token);
    }

    /**
     * It returns the value of the claim with the given key name from the claims object of the given
     * token type
     * @param {string} keyName - The name of the claim you want to get.
     * @param {TokenType} [tokenType=accessToken] - This is the type of token you want to get the
     * claims from. It can be either 'accessToken' or 'idToken'.
     * @returns The value of the claim with the given key name.
     */
    async getClaim(
        keyName: string,
        tokenType: TokenType = TokenType.ACCESS_TOKEN
    ) {
        const claims = await this.getClaims(tokenType);

        if (!claims.hasOwnProperty(keyName)) {
            console.warn(
                `The claimed value of "${keyName}" does not exist in your token`
            );
        }

        return {
            name: keyName,
            value: claims[keyName] ?? null
        };
    }

    /**
     * It returns an object with the orgCode and permissions properties
     * @returns The orgCode and permissions of the user.
     */
    async getPermissions() {
        const claims = await this.getClaims();
        return {
            orgCode: claims['org_code'],
            permissions: claims['permissions']
        };
    }

    /**
     * It returns an object with the orgCode and a boolean value indicating whether the user has the
     * permission
     * @param {string} permission - The permission you want to check for.
     * @returns An object with two properties: orgCode and isGranted.
     */
    async getPermission(permission: string) {
        const allClaims = await this.getClaims();
        const permissions = allClaims['permissions'];
        return {
            orgCode: allClaims['org_code'],
            isGranted: permissions?.includes(permission)
        };
    }

    /**
     * It returns an object with a single property, `orgCode`, which is set to the value of the
     * `org_code` claim in the JWT
     * @returns An object with the orgCode property set to the value of the org_code claim.
     */
    async getOrganization() {
        const orgCode = (await this.getClaim('org_code')).value;
        return {
            orgCode
        };
    }

    /**
     * It returns an object with a property called orgCodes that contains the value of the org_codes
     * claim from the id_token
     * @returns The orgCodes claim from the id_token.
     */
    async getUserOrganizations() {
        const orgCodes = (await this.getClaim('org_codes', TokenType.ID_TOKEN))
            .value;
        return {
            orgCodes
        };
    }

    /**
     * This is an asynchronous function that retrieves an integer flag value by name, with an optional
     * default value.
     * @param {string} flagName - The name of the flag that you want to retrieve the value for.
     * @param {number} [defaultValue] - The defaultValue parameter is an optional parameter that
     * specifies the default value to be returned if the flag is not set or cannot be retrieved. If
     * this parameter is not provided, the function will return undefined.
     * @returns The `getIntegerFlag` function returns a Promise that resolves to the value of the
     * specified flag as a number. If the flag is not found, it returns the `defaultValue` parameter
     * (if provided) as a number.
     */
    async getIntegerFlag(flagName: string, defaultValue?: number) {
        return (await this.getFlag(flagName, { defaultValue }, 'i')).value;
    }

    /**
     * This is an asynchronous function that retrieves a boolean flag value by name, with an optional
     * default value.
     * @param {string} flagName - A string representing the name of the flag to retrieve.
     * @param {boolean} [defaultValue] - The defaultValue parameter is an optional parameter that
     * specifies the default value to be returned if the flag value is not found in the storage. If
     * this parameter is not provided and the flag value is not found, an error will be thrown.
     * @returns A boolean value is being returned. The value is obtained by calling the `getFlag`
     * method with the specified `flagName` and `defaultValue` (if provided) and passing the `'b'`
     * argument to indicate that the flag value should be interpreted as a boolean. The `await` keyword
     * is used to wait for the `getFlag` method to complete before accessing the `value` property
     */
    async getBooleanFlag(flagName: string, defaultValue?: boolean) {
        return (await this.getFlag(flagName, { defaultValue }, 'b')).value;
    }

    /**
     * This is an asynchronous function that retrieves a string flag value with an optional default
     * value.
     * @param {string} flagName - A string representing the name of the flag that needs to be
     * retrieved.
     * @param {string} [defaultValue] - The `defaultValue` parameter is an optional parameter that
     * specifies the default value to be returned if the flag is not set or cannot be retrieved. If
     * this parameter is not provided and the flag is not set or cannot be retrieved, an error will be
     * thrown.
     * @returns The `getStringFlag` function is returning a string value. It is using the `getFlag`
     * function to retrieve a flag value, and then returning the `value` property of the retrieved
     * flag. If no flag value is found, it will return the `defaultValue` parameter passed to the
     * function.
     */
    async getStringFlag(flagName: string, defaultValue?: string) {
        return (await this.getFlag(flagName, { defaultValue }, 's')).value;
    }

    /**
     * This function retrieves a feature flag and its value, with the option to provide a default value
     * and check its type.
     * @param {string} flagName - A string representing the name of the feature flag being requested.
     * @param {OptionalFlag} options - OptionalFlag is an interface that defines optional parameters
     * for the getFlag function. It may contain a defaultValue property, which is used as the default
     * value for the flag if it is not found in the feature flags. If no defaultValue is provided and
     * the flag is not found, an error will be thrown.
     * @param [flagType] - The type of the feature flag being requested. It is an optional parameter
     * and is used to validate if the requested flag type matches the actual flag type.
     * @returns an object with the following properties:
     * - code: a string representing the flag name
     * - type: a string representing the type of the flag
     * - value: the value of the flag
     * - is_default: a boolean indicating whether the default value was used for the flag
     */
    async getFlag(
        flagName: string,
        options: OptionalFlag = {},
        flagType?: FeatureFlag['t']
    ) {
        let isUsedDefault = false;
        let flag = await this.getFeatureFlags<FeatureFlag>(flagName);
        if (!flag) {
            isUsedDefault = true;
            flag = {
                v: options['defaultValue'],
                t: flagType
            };
        }

        if (!flag['v']) {
            throw new Error(
                `This flag '${flagName}' was not found, and no default value has been provided`
            );
        }

        const flagTypeParsed = FLAG_TYPE[flag['t']!];

        const requestType = FLAG_TYPE[flagType!];
        if (requestType !== undefined && flagTypeParsed !== requestType) {
            throw new Error(
                `Flag '${flagName}' is type ${flagTypeParsed} - requested type ${requestType}`
            );
        }

        return {
            code: flagName,
            type: flagTypeParsed,
            value: flag['v'],
            is_default: isUsedDefault
        };
    }

    /**
     * This is an asynchronous function that retrieves feature flags and returns either all flags or a
     * specific flag based on the input name.
     * @param {string} [name] - `name` is an optional parameter of type `string`. It is used to specify
     * the name of a specific feature flag to retrieve from the `flags` object. If `name` is not
     * provided, the entire `flags` object is returned.
     * @returns The function `getFeatureFlags` returns a Promise that resolves to a value of type `T`.
     * The value returned depends on the input parameter `name` and the value of the `flags` variable.
     * If `name` is provided and `flags` is not null or undefined, the function returns the value of
     * the property with the given name in the `flags` object. Otherwise, the function
     */
    async getFeatureFlags<T>(name?: string): Promise<T> {
        const flags = (await this.getClaim('feature_flags')).value;

        if (name && flags) {
            return flags[name];
        }

        return flags;
    }

    /**
     * This is a TypeScript function that checks if a user is authenticated by checking if their token
     * has expired or if a refresh token can be used to obtain a new token.
     * @returns A promise is being returned, which resolves to a boolean value indicating whether the
     * user is authenticated or not. The function uses asynchronous operations to check if the user's
     * authentication token is still valid, and if not, it tries to use a refresh token to obtain a new
     * token.
     */
    get isAuthenticated() {
        return (async () => {
            return Boolean(await this.getValidAccessToken(0));
        })();
    }

    /**
     * Creates a portal URL for the user to access the Kinde portal.
     * @param {string} domain - The domain to use for the portal URL.
     * @param {string} returnUrl - The URL to return to after leaving the portal.
     * @param {PortalPage} [subNav] - Optional sub-navigation path in the portal.
     * @returns A promise that resolves to an object containing the portal URL.
     * @throws Error if no active session is found.
     */
    async createPortalUrl(
        domain: string,
        returnUrl: string,
        subNav?: PortalPage
    ): Promise<{ url: URL }> {
        const token = await Storage.getTokenType(TokenType.ACCESS_TOKEN);

        if (!token) {
            throw new Error('No active session found.');
        }

        const storage = new MemoryStorage();
        await storage.setSessionItem(StorageKeys.accessToken, token);
        setActiveStorage(storage);

        return await generatePortalUrl({
            domain,
            returnUrl,
            subNav
        });
    }

    /**
     * Asks the signed-in user for a stronger (`acr`) or more recent (`maxAge`)
     * authentication without ending their session (RFC 9470), for example
     * before a sensitive action.
     *
     * The session is replaced only on success. In every other case the new
     * tokens are discarded and the existing session stays in place. If saving
     * fails it rejects with `token_persistence_failed`; the previous session is
     * put back unless that write fails too. While a step-up is open,
     * `login()`/`register()` resolve `null` without starting, and a step-up
     * cannot start while a sign-in is open (`step_up_in_progress`).
     * `iosCustomBrowser` is ignored: a separate browser app cannot report a cancel.
     *
     * @param {StepUpOptions} options - `acr`, `maxAge` (at least one), and optional
     * `orgCode` (defaults to the current organization), `loginHint`, `lang` and `audience`.
     * @param {AuthBrowserOptions} [authBrowserOptions] - Authentication browser options.
     * With an ephemeral browser session the user has to sign in fully.
     * @returns The new tokens, or `null` if the user cancelled.
     * @throws `UnmetAuthenticationRequirementsError` when Kinde cannot collect the
     * requested context (do not retry or send the user to login), `LoginRequiredError`,
     * or `StepUpError` for anything else (see its `code`).
     */
    async stepUp(
        options: StepUpOptions,
        authBrowserOptions?: AuthBrowserOptions
    ): Promise<TokenResponse | null> {
        const request = this.validateStepUpOptions(options);

        const inFlight = KindeSDK.authorizationsInFlight;
        if (inFlight.stepUp || inFlight.signIn !== null) {
            throw new StepUpError(
                'step_up_in_progress',
                inFlight.stepUp
                    ? 'Another step-up is already in progress.'
                    : 'A sign-in is in progress.'
            );
        }
        inFlight.stepUp = true;

        try {
            // Any clearAll() from here on (logout(), a failed refresh, or
            // KindeProvider signing the user out) means the session this
            // step-up belongs to has ended, even if the same user's tokens
            // are written back afterwards (e.g. by a refresh that was running).
            const generation = Storage.getSessionGeneration();
            const session = await Storage.getToken();
            const subject = this.sessionSubject(session);
            if (!session?.access_token || !subject) {
                throw new StepUpError(
                    'no_session',
                    'Step-up needs a signed-in user.'
                );
            }

            const currentOrgCode = decodeClaims(session.access_token)?.[
                'org_code'
            ];
            const authorization = await new AuthorizationCode().stepUp(
                this,
                {
                    ...request,
                    orgCode:
                        request.orgCode ??
                        (typeof currentOrgCode === 'string' && currentOrgCode
                            ? currentOrgCode
                            : undefined),
                    audience:
                        request.audience ??
                        (this.additionalParameters.audience as
                            string | string[] | undefined)
                },
                authBrowserOptions || this.authBrowserOptions
            );
            if (!authorization) return null;

            const tokens = await this.exchangeStepUpCode(authorization);
            this.validateStepUpTokens(tokens, authorization, {
                subject,
                hasRefreshToken: Boolean(session.refresh_token)
            });
            await this.saveStepUpTokens(tokens, subject, generation);
            return tokens;
        } finally {
            KindeSDK.authorizationsInFlight.stepUp = false;
        }
    }

    /**
     * The authentication context (`acr`, `amr`, `auth_time`) of the stored
     * session, read from its tokens. This runs on the device and is for UI only:
     * the backend must check `acr` and `auth_time` on the verified access token.
     *
     * `authTime` is `null` when step-up is not supported or discovery fails,
     * because `auth_time` cannot be trusted then. Does not refresh or clear the session.
     * @returns The context, or `null` when there is no stored session.
     */
    async getAuthenticationContext(): Promise<AuthenticationContext | null> {
        return this.readStoredAuthenticationContext(true);
    }

    /**
     * Whether the stored session meets `requirement`. `phr` meets an `mfa`
     * requirement, and a `maxAge` check fails when `authTime` is unknown.
     * This runs on the device and is for UI only: the backend must check `acr`
     * and `auth_time` on the verified access token. Does not refresh or clear the session.
     * @param {AuthenticationContextRequirement} requirement - `acr` and/or `maxAge` (seconds).
     */
    async hasAuthenticationContext(
        requirement: AuthenticationContextRequirement
    ): Promise<boolean> {
        if (!requirement || typeof requirement !== 'object') {
            throw new TypeError('A requirement object is required.');
        }
        // Same validation as stepUp(), so one requirement object works for both.
        const normalized = normalizeRequirement(requirement);

        const context = await this.readStoredAuthenticationContext(
            normalized.maxAge !== undefined
        );
        if (!context) return false;

        const now = Math.floor(Date.now() / 1000);
        // For maxAge > 0, the same clock rule as stepUp(): auth_time may be up
        // to the skew older than maxAge allows, and any amount ahead of this
        // device's clock (js-utils alone rejects an auth_time even a second in
        // the future). For maxAge 0 this means "within the skew of now";
        // stepUp() instead means "since this step-up started".
        const authTime =
            context.authTime === null
                ? null
                : Math.min(context.authTime + STEP_UP_CLOCK_SKEW_SECONDS, now);
        return meetsAuthenticationContext(
            { ...context, authTime },
            normalized,
            now
        );
    }

    /**
     * Whether this Kinde environment supports step-up: its
     * `/.well-known/openid-configuration` lists `acr_values_supported`.
     * The answer is cached by js-utils.
     * @throws When the discovery document cannot be read.
     */
    async isStepUpSupported(): Promise<boolean> {
        return withTimeout(
            discoverStepUpSupport(this.issuer),
            DISCOVERY_TIMEOUT_MS,
            () =>
                new Error(
                    `Timed out reading the OpenID configuration from ${this.issuer}.`
                )
        );
    }

    private validateStepUpOptions(options: StepUpOptions): StepUpOptions {
        const invalid = (message: string) =>
            new StepUpError('invalid_options', message);

        if (!options || typeof options !== 'object') {
            throw invalid('stepUp requires an options object.');
        }
        let acr: AcrValue | undefined;
        let maxAge: number | undefined;
        try {
            ({ acr, maxAge } = normalizeRequirement(options));
        } catch (error: any) {
            throw invalid(error.message);
        }
        if (acr === undefined && maxAge === undefined) {
            throw invalid('stepUp requires acr or maxAge.');
        }
        for (const key of ['orgCode', 'loginHint', 'lang'] as const) {
            const value = options[key];
            if (value != null && typeof value !== 'string') {
                throw invalid(`${key} must be a string.`);
            }
        }
        const { audience } = options;
        if (
            audience != null &&
            typeof audience !== 'string' &&
            !(
                Array.isArray(audience) &&
                audience.every((value) => typeof value === 'string')
            )
        ) {
            throw invalid('audience must be a string or an array of strings.');
        }

        return {
            acr,
            maxAge,
            // Blank values mean "not set", so the current organization is kept.
            orgCode: options.orgCode?.trim() || undefined,
            loginHint: options.loginHint?.trim() || undefined,
            lang: options.lang?.trim() || undefined,
            audience:
                (Array.isArray(audience)
                    ? audience.length
                        ? audience
                        : undefined
                    : audience?.trim()) || undefined
        };
    }

    /** The `sub` of a stored session, from its ID token or else its access token. */
    private sessionSubject(session: TokenResponse | null): string | null {
        if (!session) return null;
        const subject =
            decodeClaims(session.id_token)?.['sub'] ??
            decodeClaims(session.access_token)?.['sub'];
        return typeof subject === 'string' && subject ? subject : null;
    }

    /**
     * Exchanges a step-up authorization code. Unlike `getToken`/`fetchToken`,
     * this neither returns the stored token nor saves anything, and it settles
     * on network errors and on timeout.
     */
    private async exchangeStepUpCode(
        authorization: StepUpAuthorization
    ): Promise<TokenResponse> {
        const formData = new FormData();
        formData.append('code', authorization.authorizationCode);
        formData.append('client_id', this.clientId);
        formData.append('grant_type', 'authorization_code');
        formData.append('redirect_uri', this.redirectUri);
        formData.append('code_verifier', authorization.codeVerifier);

        const controller =
            typeof AbortController === 'function'
                ? new AbortController()
                : null;
        const exchange = (async () => {
            const response = await fetch(this.tokenEndpoint, {
                method: 'POST',
                headers: {
                    'Content-Type': 'multipart/form-data',
                    'Kinde-SDK': `ReactNative/${version}`
                },
                body: formData,
                ...(controller ? { signal: controller.signal } : {})
            });

            let body: any;
            try {
                body = await response.json();
            } catch (error) {
                throw new StepUpError(
                    'token_exchange_failed',
                    `The token endpoint did not return JSON (status ${response.status}).`,
                    { cause: error }
                );
            }

            if (
                !response.ok ||
                !body ||
                typeof body !== 'object' ||
                body.error
            ) {
                const description =
                    body?.error_description ?? body?.error ?? null;
                throw new StepUpError(
                    'token_exchange_failed',
                    `The step-up token request failed (status ${response.status})${
                        description ? `: ${description}` : '.'
                    }`,
                    { errorDescription: description }
                );
            }
            return body as TokenResponse;
        })();

        try {
            return await withTimeout(
                exchange,
                KindeSDK.stepUpTokenTimeoutMs,
                () => {
                    controller?.abort();
                    return new StepUpError(
                        'token_exchange_failed',
                        'The step-up token request timed out.'
                    );
                }
            );
        } catch (error: any) {
            if (error instanceof StepUpError) throw error;
            throw new StepUpError(
                'token_exchange_failed',
                `The step-up token request failed: ${
                    error?.message ?? String(error)
                }`,
                { cause: error }
            );
        } finally {
            // Settle any late rejection after a timeout.
            exchange.catch(() => undefined);
        }
    }

    /**
     * Checks the new tokens against the request and the current user, before
     * anything is saved. Signatures are not verified here, as elsewhere in this
     * SDK: the tokens come straight from Kinde's token endpoint over TLS.
     */
    private validateStepUpTokens(
        tokens: TokenResponse,
        authorization: StepUpAuthorization,
        current: { subject: string; hasRefreshToken: boolean }
    ) {
        const invalid = (message: string) =>
            new StepUpError('token_validation_failed', message);

        if (
            typeof tokens.access_token !== 'string' ||
            !tokens.access_token ||
            typeof tokens.id_token !== 'string' ||
            !tokens.id_token
        ) {
            throw invalid(
                'Step-up did not return both an access token and an ID token.'
            );
        }
        if (current.hasRefreshToken && !tokens.refresh_token) {
            throw invalid(
                'Step-up did not return a replacement refresh token.'
            );
        }

        const claims = decodeClaims(tokens.id_token);
        if (!claims) {
            throw invalid(
                'Step-up returned an ID token that cannot be decoded.'
            );
        }
        if (claims['nonce'] !== authorization.nonce) {
            throw invalid('Step-up ID token nonce does not match the request.');
        }
        if (!issuerMatches(claims['iss'], this.issuer)) {
            throw invalid('Step-up ID token was not issued by this issuer.');
        }
        const audience = claims['aud'];
        const audiences = Array.isArray(audience) ? audience : [audience];
        if (!audiences.includes(this.clientId)) {
            throw invalid(
                'Step-up ID token audience does not include this client.'
            );
        }
        if (claims['sub'] !== current.subject) {
            throw invalid(
                'Step-up ID token belongs to a different user than the current session.'
            );
        }

        if (authorization.orgCode !== null) {
            const orgCode = decodeClaims(tokens.access_token)?.['org_code'];
            if (orgCode !== authorization.orgCode) {
                throw invalid(
                    'Step-up access token is for a different organization than the one requested.'
                );
            }
        }

        if (authorization.acr) {
            const context = readAuthenticationContext({ idToken: claims });
            if (
                !context ||
                !meetsAuthenticationContext(context, {
                    acr: authorization.acr
                })
            ) {
                throw invalid(
                    `Step-up did not meet the requested authentication context (${authorization.acr}).`
                );
            }
        }

        if (authorization.maxAge !== null) {
            const now = Math.floor(Date.now() / 1000);
            // 0 asks for a new authentication, not a zero-second-old one.
            const earliest =
                authorization.maxAge === 0
                    ? authorization.startedAt
                    : now - authorization.maxAge;
            const authTime = claims['auth_time'];
            // No upper bound: a device clock behind Kinde's makes a fresh
            // auth_time look like the future, and the nonce already ties these
            // tokens to this request. The lower bound uses this device's clock,
            // so a device clock more than the skew ahead of Kinde's fails here.
            if (
                typeof authTime !== 'number' ||
                !Number.isFinite(authTime) ||
                authTime < earliest - STEP_UP_CLOCK_SKEW_SECONDS
            ) {
                throw invalid(
                    'Step-up ID token auth_time is missing or older than the requested maxAge.'
                );
            }
        }
    }

    /**
     * Saves validated step-up tokens, unless the user signed out or switched
     * accounts meanwhile. Refreshes of the replaced session are told to keep
     * their hands off the new tokens.
     */
    private async saveStepUpTokens(
        tokens: TokenResponse,
        subject: string,
        generation: number
    ) {
        await this.waitForRefreshesInFlight();

        const previous = await Storage.getToken();
        if (
            Storage.getSessionGeneration() !== generation ||
            !previous?.access_token ||
            this.sessionSubject(previous) !== subject
        ) {
            throw new StepUpError(
                'session_changed',
                'The user signed out, or another user signed in, during the step-up. The new tokens were discarded.'
            );
        }

        // The new refresh token must stay usable, even if Kinde returned the same one.
        if (tokens.refresh_token) {
            KindeSDK.supersededRefreshTokens.delete(tokens.refresh_token);
        }
        const replacedRefreshToken =
            previous.refresh_token &&
            previous.refresh_token !== tokens.refresh_token
                ? previous.refresh_token
                : undefined;
        if (replacedRefreshToken) {
            KindeSDK.supersededRefreshTokens.add(replacedRefreshToken);
        }

        // If storage was cleared while saving (for example by logout()), the
        // user signed out: whatever was written must not sign them back in.
        const throwIfSignedOut = async () => {
            if (Storage.getSessionGeneration() === generation) return;
            try {
                await Storage.clearAll();
            } catch (clearError) {
                console.error(
                    'Could not clear the step-up tokens after the user signed out.',
                    clearError
                );
            }
            throw new StepUpError(
                'session_changed',
                'The user signed out while the step-up tokens were being saved. The new tokens were discarded.'
            );
        };

        let saveError: any = null;
        try {
            await Storage.setToken(tokens);
        } catch (error) {
            saveError = error;
        }
        await throwIfSignedOut();
        if (!saveError) return;

        let restoreError: unknown = null;
        try {
            await Storage.setToken(previous);
        } catch (error) {
            restoreError = error;
        }
        await throwIfSignedOut();

        // Decide from what storage holds, not from which write threw: a write
        // can land and then fail its read-back.
        let stored: TokenResponse | null = null;
        try {
            stored = await Storage.getToken();
        } catch (_) {}
        if (stored?.access_token === tokens.access_token) {
            // The step-up tokens were saved after all.
            return;
        }
        // The old session is still in use (or storage cannot be read): its
        // refresh token must keep working, or the next refresh signs the user out.
        if (replacedRefreshToken) {
            KindeSDK.supersededRefreshTokens.delete(replacedRefreshToken);
        }
        if (restoreError) {
            console.error(
                'Could not restore the previous session after the step-up tokens failed to save.',
                restoreError
            );
        }
        throw new StepUpError(
            'token_persistence_failed',
            `Could not save the step-up tokens: ${
                saveError?.message ?? String(saveError)
            }`,
            { cause: saveError }
        );
    }

    /** Lets refreshes already running finish first, for a bounded time. */
    private async waitForRefreshesInFlight() {
        const pending = Array.from(KindeSDK.refreshInFlight.values()).map(
            (refresh) =>
                refresh.then(
                    () => undefined,
                    () => undefined
                )
        );
        if (!pending.length) return;

        let timer: ReturnType<typeof setTimeout> | undefined;
        await Promise.race([
            Promise.all(pending),
            new Promise<void>((resolve) => {
                timer = setTimeout(resolve, KindeSDK.stepUpRefreshWaitMs);
            })
        ]);
        if (timer !== undefined) clearTimeout(timer);
    }

    /**
     * Builds the authentication context from the stored tokens with js-utils'
     * pure helpers (js-utils' own storage does not hold this SDK's tokens).
     * @param trustAuthTime - When true, `authTime` is kept only if the token
     * issuer is this issuer and discovery says step-up is supported.
     */
    private async readStoredAuthenticationContext(
        trustAuthTime: boolean
    ): Promise<AuthenticationContext | null> {
        const session = await Storage.getToken();
        if (!session) return null;

        const idToken = decodeClaims(session.id_token);
        const accessToken = decodeClaims(session.access_token);
        const context = readAuthenticationContext({ idToken, accessToken });
        if (!context || !trustAuthTime || context.authTime === null) {
            return context;
        }

        let supported = false;
        if (
            issuerMatches(idToken?.['iss'] ?? accessToken?.['iss'], this.issuer)
        ) {
            try {
                supported = await this.isStepUpSupported();
            } catch (_) {
                supported = false;
            }
        }
        return supported ? context : { ...context, authTime: null };
    }

    get authorizationEndpoint(): string {
        return `${this.issuer}/oauth2/auth`;
    }

    get tokenEndpoint(): string {
        return `${this.issuer}/oauth2/token`;
    }

    get logoutEndpoint(): string {
        return `${this.issuer}/logout`;
    }
}

export default KindeSDK;
