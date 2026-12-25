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

The SDK's React Native peer requirement remains **>= 0.73**. Development tooling
and the native examples use **React Native 0.89.0 / React 19.3.0** and the New
Architecture, requiring **iOS 15.1+ / Android API 24+** for the examples.
Consumers must also meet the platform requirements of their own React Native version.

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

### Portal return URLs with custom schemes

When `createPortalUrl` receives a custom-scheme return URL (for example,
`myapp://callback`), install `react-native-url-polyfill` and import its
automatic setup from your app entry point before using the SDK:

```bash
npm install react-native-url-polyfill
```

```js
import 'react-native-url-polyfill/auto';
```

React Native's built-in `URL` implementation may not expose custom-scheme
hosts as required by portal URL validation. Apps with an existing
WHATWG-compliant `URL` implementation do not need an additional polyfill.

### How to test

To test the SDK, you just need to run the command:

```bash
npm run test;
```

## Documentation

For details on integrating this SDK into your project, head over to the [Kinde docs](https://kinde.com/docs/) and see the [React Native SDK 0.7x](https://kinde.com/docs/developer-tools/react-native-sdk/) doc 👍🏼.

## Publishing

The core team handles publishing.

## Contributing

Please refer to Kinde’s [contributing guidelines](https://github.com/kinde-oss/.github/blob/489e2ca9c3307c2b2e098a885e22f2239116394a/CONTRIBUTING.md).

## License

By contributing to Kinde, you agree that your contributions will be licensed under its MIT License.
