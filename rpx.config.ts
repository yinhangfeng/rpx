import type { ProjectSitesConfig } from './packages/rpx/src/types'

const config: ProjectSitesConfig = {
  sites: [
    {
      id: 'rpx-docs',
      to: 'rpx.localhost',
      cwd: '.',
      command: ['bun', 'run', 'dev:docs'],
    },
  ],
}

export default config
