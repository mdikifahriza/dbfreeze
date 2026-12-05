import { defineConfig } from 'tsup'

export default defineConfig([
  {
    entry: { index: 'src/index.ts' },
    format: ['esm', 'cjs'],
    dts: true,
    target: 'node18',
    platform: 'node',
    clean: false,
    sourcemap: false,
    splitting: false,
  },
  {
    entry: { cli: 'src/cli.ts' },
    format: ['cjs'],
    target: 'node18',
    platform: 'node',
    clean: false,
    external: ['tsx', 'tsx/cjs'],
  },
])
