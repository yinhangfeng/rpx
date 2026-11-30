import { afterEach, describe, expect, test } from 'bun:test'
import { chmod, copyFile, mkdir, mkdtemp, rm, writeFile } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import path from 'node:path'

const temporaryDirectories: string[] = []

afterEach(async () => {
  await Promise.all(temporaryDirectories.splice(0).map(directory => rm(directory, { recursive: true, force: true })))
})

async function createFixture() {
  const packageDir = await mkdtemp(path.join(tmpdir(), 'rpx-launcher-'))
  temporaryDirectories.push(packageDir)
  const binDir = path.join(packageDir, 'bin')
  const fakeBinDir = path.join(packageDir, 'fake-bin')
  await mkdir(binDir)
  await mkdir(fakeBinDir)
  await copyFile(path.resolve(import.meta.dir, '..', 'launcher.sh'), path.join(packageDir, 'launcher.sh'))
  await chmod(path.join(packageDir, 'launcher.sh'), 0o755)
  await writeFile(path.join(fakeBinDir, 'uname'), [
    '#!/usr/bin/env sh',
    'if [ "$1" = "-s" ]; then',
    "  printf '%s\\n' \"$TEST_OS\"",
    'else',
    "  printf '%s\\n' \"$TEST_ARCH\"",
    'fi',
    '',
  ].join('\n'), 'utf8')
  await chmod(path.join(fakeBinDir, 'uname'), 0o755)
  return { packageDir, binDir, fakeBinDir }
}

function launch(fixture: Awaited<ReturnType<typeof createFixture>>, os: string, arch: string, args: string[] = []) {
  return Bun.spawnSync([path.join(fixture.packageDir, 'launcher.sh'), ...args], {
    env: { ...process.env, PATH: `${fixture.fakeBinDir}:${process.env.PATH}`, TEST_OS: os, TEST_ARCH: arch },
    stdout: 'pipe',
    stderr: 'pipe',
  })
}

describe('rpx launcher', () => {
  for (const [os, arch, executable] of [
    ['Linux', 'x86_64', 'rpx-linux-x64'],
    ['Linux', 'aarch64', 'rpx-linux-arm64'],
    ['Darwin', 'x86_64', 'rpx-darwin-x64'],
    ['Darwin', 'arm64', 'rpx-darwin-arm64'],
  ] as const) {
    test(`selects ${executable} and forwards every argument`, async () => {
      const fixture = await createFixture()
      await writeFile(path.join(fixture.binDir, executable), "#!/usr/bin/env sh\nprintf '%s\\n' \"$*\"\n", 'utf8')
      await chmod(path.join(fixture.binDir, executable), 0o755)

      const result = launch(fixture, os, arch, ['serve', '--port', '8443'])

      expect(result.exitCode).toBe(0)
      expect(result.stdout.toString()).toBe('serve --port 8443\n')
    })
  }

  test('rejects unsupported platforms with a useful message', async () => {
    const fixture = await createFixture()
    const result = launch(fixture, 'FreeBSD', 'x86_64')

    expect(result.exitCode).not.toBe(0)
    expect(result.stderr.toString()).toContain('unsupported platform')
  })
})
