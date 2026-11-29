import { defineConfig } from 'tsdown';

export default defineConfig({
  entry: {
    index: 'src/index.ts',
    lib: 'src/lib.ts',
    'mcp/stdio': 'src/mcp/stdio.ts',
    cli: 'src/cli/index.ts',
  },
  format: ['esm'],
  dts: { entry: ['src/lib.ts'] },
  clean: true,
  platform: 'node',
  target: 'node22',
  // Dependencies stay in node_modules; the Docker image copies them.
  external: [/^[^./]/],
});
