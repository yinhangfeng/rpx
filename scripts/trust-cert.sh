#!/usr/bin/env bash
set -euo pipefail

CA_CERT="${HOME:?HOME must be set}/.stacks/rpx/ca/rpx-root-ca.crt"
printf '===== RPX Certificate Trust Helper =====\n'
if [[ ! -f "$CA_CERT" ]]; then
  printf 'Unified RPX Root CA not found: %s\n' "$CA_CERT" >&2
  printf 'Start or restart the rpx daemon first. Do not install legacy CA files from ~/.stacks/ssl.\n' >&2
  exit 1
fi

printf 'Trust exactly this public Root CA: %s\n' "$CA_CERT"
printf 'Never copy or install the adjacent rpx-root-ca.key private key.\n'

case "$(uname -s)" in
  Darwin*)
    printf 'sudo security add-trusted-cert -d -r trustRoot -k /Library/Keychains/System.keychain %q\n' "$CA_CERT"
    ;;
  Linux*)
    if command -v update-ca-certificates >/dev/null 2>&1; then
      printf 'sudo mkdir -p /usr/local/share/ca-certificates/rpx && sudo cp %q /usr/local/share/ca-certificates/rpx/rpx-root-ca.crt && sudo update-ca-certificates\n' "$CA_CERT"
    elif command -v update-ca-trust >/dev/null 2>&1; then
      printf 'sudo mkdir -p /etc/pki/ca-trust/source/anchors && sudo cp %q /etc/pki/ca-trust/source/anchors/rpx-root-ca.crt && sudo update-ca-trust extract\n' "$CA_CERT"
    else
      printf 'Install %s into the system Root CA store using your distribution documentation.\n' "$CA_CERT"
    fi
    ;;
  MINGW*|CYGWIN*|MSYS*)
    printf 'certutil -addstore -f "ROOT" "%s"\n' "$CA_CERT"
    ;;
  *)
    printf 'Import %s into the system Root CA store.\n' "$CA_CERT"
    ;;
esac
printf 'Restart the browser after trusting the CA.\n'
