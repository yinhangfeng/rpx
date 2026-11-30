# Install

Installing `rpx` is easy. Simply pull it in via your package manager of choice, or download the binary directly.

## Package Managers

Install the standalone CLI from npm:

```sh
npm install --global @vuact/rpx
```

The package-manager installation uses a bundled standalone CLI binary on
Linux and macOS (x64 and arm64), so Bun is not required to run `rpx`. Importing
`@vuact/rpx` as a JavaScript library still requires the Bun runtime.

Read more about how to use it in the [Usage](/usage) section of the documentation or check out the [Bun Plugin](/features/bun-plugin) documentation.

## Binaries

Choose the binary that matches your platform and architecture:

::: code-group

```sh [macOS (arm64)]
# Download the binary
curl -L https://github.com/stacksjs/rpx/releases/download/v0.9.1/rpx-darwin-arm64 -o rpx

# Make it executable
chmod +x rpx

# Move it to your PATH
mv rpx /usr/local/bin/rpx
```

```sh [macOS (x64)]
# Download the binary
curl -L https://github.com/stacksjs/rpx/releases/download/v0.9.1/rpx-darwin-x64 -o rpx

# Make it executable
chmod +x rpx

# Move it to your PATH
mv rpx /usr/local/bin/rpx
```

```sh [Linux (arm64)]
# Download the binary
curl -L https://github.com/stacksjs/rpx/releases/download/v0.9.1/rpx-linux-arm64 -o rpx

# Make it executable
chmod +x rpx

# Move it to your PATH
mv rpx /usr/local/bin/rpx
```

```sh [Linux (x64)]
# Download the binary
curl -L https://github.com/stacksjs/rpx/releases/download/v0.9.1/rpx-linux-x64 -o rpx

# Make it executable
chmod +x rpx

# Move it to your PATH
mv rpx /usr/local/bin/rpx
```

```sh [Windows (x64)]
# Download the binary
curl -L https://github.com/stacksjs/rpx/releases/download/v0.9.1/rpx-windows-x64.exe -o rpx.exe

# Move it to your PATH (adjust the path as needed)
move rpx.exe C:\Windows\System32\rpx.exe
```

::: tip
You can also find the `rpx` binaries in GitHub [releases](https://github.com/stacksjs/rpx/releases).
:::
