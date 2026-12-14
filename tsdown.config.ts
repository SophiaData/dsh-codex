import { defineConfig } from 'tsdown'
export default defineConfig({ entry: { index: 'src/index.ts', route: 'src/route.ts' }, outDir: 'lib', format: 'esm', dts: true, sourcemap: true, clean: true, deps: { neverBundle: [/^@deepseek-ai\//] } })
