# Kinde React Native SDK 0.7x

The Kinde SDK for React Native SDK 0.7x.

You can also use the React Native 0.7x starter kit [here](https://github.com/kinde-starter-kits/kinde-react-native-starter-kit-0-7x).

[![PRs Welcome](https://img.shields.io/badge/PRs-welcome-brightgreen.svg?style=flat-square)](https://makeapullrequest.com) [![Kinde Docs](https://img.shields.io/badge/Kinde-Docs-eee?style=flat-square)](https://kinde.com/docs/developer-tools) [![Kinde Community](https://img.shields.io/badge/Kinde-Community-eee?style=flat-square)](https://thekindecommunity.slack.com)

## Requirements

| Platform | Minimum Version |
| -------- | --------------- |
| iOS      | 12.0+           |
| Android  | API 23+         |

> [!NOTE]
>
> - **iOS:** 12.0+ is required due to the dependency on `react-native-app-auth`, which uses [AppAuth-iOS 2.0.0](https://github.com/openid/AppAuth-iOS/releases/tag/2.0.0). If your app targets iOS versions below 12.0, you will need to update your deployment target.
> - **Android:** API 23+ is required due to the dependency on `react-native-keychain`, which has a minimum SDK version of [23](https://github.com/oblador/react-native-keychain/blob/v10.0.0/android/gradle.properties#L14).

## Development

### Example app

To run the included example app (CocoaPods/Bundler/Ruby setup and run steps), see: [example/README.md](example/README.md)

### Initial set up

1. Clone the repository to your machine:

    ```bash
    git clone https://github.com/kinde-oss/kinde-react-native-sdk-0-7x
    ```

2. Go into the project:

    ```bash
    cd kinde-react-native-sdk-0-7x
    ```

3. Install the dependencies:

    ```bash
    npm install
    ```

### How to build

Implement your modifications and then execute the below command to compile the SDK:

```bash
npm run build
```

### How to add the SDK into an already existing project

1. Go to the project's root directory, then execute the below command:
    ```bash
    npm pack <path-to-sdk-folder>
    // e.g
    npm pack ~/Documents/Projects/kinde-react-native-sdk-0-7x
    ```
2. Update the `package.json` file

```json
{
  ...
  "dependencies": {
    "@kinde-oss/react-native-sdk-0-7x": "file:kinde-oss-react-native-sdk-0-7x-<version>.tgz",
    ...
  }
  ...
}
```

### How to test

To test the SDK, you just need to run the command:

```bash
npm run test;
```

## Documentation

For details on integrating this SDK into your project, head over to the [Kinde docs](https://kinde.com/docs/) and see the [React Native SDK 0.7x](https://kinde.com/docs/developer-tools/react-native-sdk/) doc 👍🏼.

### Step-up authentication

Step-up asks a signed-in user for a stronger (`acr`: `mfa`, or `phr` for phishing-resistant) or more recent (`maxAge`, in seconds) authentication before a sensitive action, without ending their session ([RFC 9470](https://www.rfc-editor.org/rfc/rfc9470)).

```ts
import {
    StepUpError,
    UnmetAuthenticationRequirementsError
} from '@kinde-oss/react-native-sdk-0-7x';

const requirement = { acr: 'mfa', maxAge: 300 } as const;

// 1. Check. If it already holds, skip straight to the API call.
if (!(await client.hasAuthenticationContext(requirement))) {
    try {
        // 2. Step up. Resolves with the new tokens, or null if the user cancelled.
        const tokens = await client.stepUp(requirement);
        if (!tokens) return; // cancelled: the session is unchanged
    } catch (error) {
        if (error instanceof UnmetAuthenticationRequirementsError) {
            // Kinde could not collect the factor (for example, none is enrolled).
            // This is final: do not retry or send the user to login.
        } else if (error instanceof StepUpError) {
            // See error.code, e.g. 'step_up_not_supported' or 'token_exchange_failed'.
        }
        return;
    }
}

// 3. Call the API.
await fetch('https://api.example.com/transfer', {
    method: 'POST',
    headers: { Authorization: `Bearer ${await client.getValidAccessToken()}` }
});
```

- `stepUp` resolves `null` when the user cancels and rejects for everything else. Unless it succeeds, the existing session is left exactly as it was.
- `phr` meets an `mfa` requirement. `maxAge: 0` asks the user to authenticate again now.
- `stepUp` defaults `orgCode` to the organization in the current access token, and `audience` to the one the SDK was configured with.
- `isStepUpSupported()` reads `/.well-known/openid-configuration`. When the environment does not support step-up, `acr` is rejected and a `maxAge`-only step-up asks for a full sign-in instead. `getAuthenticationContext()` then reports `authTime: null`, so a `maxAge` check stays `false`.
- **Platform difference:** on Android, Kinde's `unmet_authentication_requirements` and `login_required` errors reject with `UnmetAuthenticationRequirementsError` and `LoginRequiredError`. On iOS, `react-native-app-auth` only reports the standard OAuth error codes, so they arrive as a `StepUpError` with code `authorization_failed`, the native code (such as `authentication_failed`) in `nativeCode`, and Kinde's description in `errorDescription`.
- With an ephemeral browser session (`iosPrefersEphemeralSession`), the browser has no Kinde session to build on, so the user has to sign in fully, not just provide the missing factor.
- `stepUp` needs the `react-native-app-auth` native module. Unlike `login`, it has no system-browser fallback.

> **These checks run on the device and are for UI only.** `hasAuthenticationContext()` and `getAuthenticationContext()` read the stored tokens without verifying them. Your backend must check `acr` and `auth_time` on the verified access token for every sensitive request, and answer with an RFC 9470 `insufficient_user_authentication` challenge when they don't meet the requirement. `StepUpRequiredError` is exported for that case.

## Publishing

The core team handles publishing.

## Contributing

Please refer to Kinde’s [contributing guidelines](https://github.com/kinde-oss/.github/blob/489e2ca9c3307c2b2e098a885e22f2239116394a/CONTRIBUTING.md).

## License

By contributing to Kinde, you agree that your contributions will be licensed under its MIT License.
