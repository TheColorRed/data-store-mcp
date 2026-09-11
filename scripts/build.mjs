import esbuild from 'esbuild';
import { mkdirSync, rmSync } from 'node:fs';
import { builtinModules, createRequire } from 'node:module';

const production = process.argv.includes('--production');
const watch = process.argv.includes('--watch');
const nodeBuiltinNames = builtinModules.filter(module => !module.startsWith('node:'));
const nodeBuiltins = [...nodeBuiltinNames, ...nodeBuiltinNames.map(module => `node:${module}`)];
const nodeBuiltinTrailingSlash = new RegExp(`^(?:${nodeBuiltinNames.join('|')})/$`);
const require = createRequire(import.meta.url);

const config = {
  bundle: true,
  format: 'esm',
  minify: production,
  sourcemap: !production,
  sourcesContent: false,
  platform: 'node',
  external: ['vscode', ...nodeBuiltins],
  logLevel: 'warning',
  plugins: [
    {
      name: 'resolve-punycode-trailing-slash',
      setup(build) {
        build.onResolve({ filter: /^punycode\/$/ }, () => ({ path: require.resolve('punycode/punycode.js') }));
        build.onResolve({ filter: nodeBuiltinTrailingSlash }, args => ({ path: args.path.slice(0, -1), external: true }));
      },
    },
  ],
};

const buildOptions = [
  {
    ...config,
    entryPoints: ['src/extension.ts'],
    outfile: 'out/extension.js',
  },
  {
    ...config,
    format: 'cjs',
    entryPoints: ['src/mcp/server.ts'],
    outfile: 'out/mcp/server.cjs',
  },
];

if (watch) {
  const contexts = await Promise.all(buildOptions.map(options => esbuild.context(options)));
  await Promise.all(contexts.map(context => context.watch()));
} else {
  rmSync('out', { recursive: true, force: true });
  mkdirSync('out', { recursive: true });
  await esbuild.build(buildOptions[0]);
  await esbuild.build(buildOptions[1]);
}