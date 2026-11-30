#!/usr/bin/env bun

/** Trust the one daemon-owned RPX Root CA; never resurrect legacy per-flow CAs. */
import { execFileSync } from 'node:child_process'
import fs from 'node:fs'
import os from 'node:os'
import { canonicalRpxRootCaPath, resolveRpxTrustAnchor } from './rpx-ca-paths'

const colors = {
  reset: '\x1B[0m',
  red: '\x1B[31m',
  green: '\x1B[32m',
  yellow: '\x1B[33m',
  blue: '\x1B[34m',
  cyan: '\x1B[36m',
  bold: '\x1B[1m',
}
const home = os.homedir()
const anchor = resolveRpxTrustAnchor(home, fs.existsSync)
const expected = canonicalRpxRootCaPath(home)

function commandExists(command) {
  try {
    execFileSync('sh', ['-c', 'command -v "$1"', 'sh', command], { stdio: 'ignore' })
    return true
  }
  catch {
    return false
  }
}

console.log(`${colors.blue}${colors.bold}===== RPX Certificate Trust Helper =====${colors.reset}`)
if (!anchor) {
  console.error(`${colors.red}Unified RPX Root CA not found: ${expected}${colors.reset}`)
  console.error(`${colors.yellow}Start or restart the rpx daemon first; do not install legacy certificates from ~/.stacks/ssl.${colors.reset}`)
  process.exit(1)
}

console.log(`${colors.cyan}Trusting the unified RPX Root CA: ${anchor}${colors.reset}`)
console.log(`${colors.yellow}Never copy or install the adjacent rpx-root-ca.key private key.${colors.reset}`)

try {
  if (os.platform() === 'darwin') {
    execFileSync('sudo', ['security', 'add-trusted-cert', '-d', '-r', 'trustRoot', '-k', '/Library/Keychains/System.keychain', anchor], { stdio: 'inherit' })
  }
  else if (os.platform() === 'linux') {
    if (commandExists('update-ca-certificates')) {
      const certDir = '/usr/local/share/ca-certificates/rpx'
      execFileSync('sudo', ['mkdir', '-p', certDir], { stdio: 'inherit' })
      execFileSync('sudo', ['cp', anchor, `${certDir}/rpx-root-ca.crt`], { stdio: 'inherit' })
      execFileSync('sudo', ['update-ca-certificates'], { stdio: 'inherit' })
    }
    else if (commandExists('update-ca-trust')) {
      const certDir = '/etc/pki/ca-trust/source/anchors'
      execFileSync('sudo', ['mkdir', '-p', certDir], { stdio: 'inherit' })
      execFileSync('sudo', ['cp', anchor, `${certDir}/rpx-root-ca.crt`], { stdio: 'inherit' })
      execFileSync('sudo', ['update-ca-trust', 'extract'], { stdio: 'inherit' })
    }
    else {
      throw new Error('neither update-ca-certificates nor update-ca-trust is available')
    }
  }
  else if (os.platform() === 'win32') {
    execFileSync('certutil', ['-addstore', '-f', 'ROOT', anchor], { stdio: 'inherit' })
  }
  else {
    throw new Error(`automatic trust is unsupported on ${os.platform()}; install ${anchor} in your system trust store`)
  }
  console.log(`${colors.green}Unified RPX Root CA trusted. Restart the browser before retrying HTTPS.${colors.reset}`)
}
catch (error) {
  console.error(`${colors.red}Failed to trust ${anchor}: ${error.message}${colors.reset}`)
  process.exit(1)
}
