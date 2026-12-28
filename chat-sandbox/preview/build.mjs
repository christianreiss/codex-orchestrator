// Bundles one React component or one Mermaid drawing into a page that needs nothing else.
// usage: build.mjs react|mermaid <file>; the page goes to stdout, a mistake in the source to stderr.
import { readFile } from 'node:fs/promises';
import { dirname, join } from 'node:path';
import { fileURLToPath } from 'node:url';
import { build } from 'esbuild';

const here = dirname(fileURLToPath(import.meta.url)), [kind, file] = process.argv.slice(2);
const source = await readFile(file, 'utf8');
const ENTRIES = {
  react: `import { createElement } from 'react'; import { createRoot } from 'react-dom/client'; import App from 'document';
createRoot(document.getElementById('root')).render(createElement(App));`,
  mermaid: `import mermaid from 'mermaid'; import text from 'document';
const dark = matchMedia('(prefers-color-scheme: dark)').matches;
mermaid.initialize({ startOnLoad: false, securityLevel: 'strict', theme: dark ? 'dark' : 'default' });
mermaid.render('drawing', text).then(({ svg }) => { document.getElementById('root').innerHTML = svg; }, (error) => { document.getElementById('root').textContent = String(error?.message ?? error); });`,
};
if (!ENTRIES[kind]) throw new Error('unknown kind');
const result = await build({
  stdin: { contents: ENTRIES[kind], resolveDir: here, loader: 'js' },
  bundle: true, write: false, format: 'iife', minify: true, legalComments: 'none', logLevel: 'silent', target: 'es2022', jsx: 'automatic',
  define: { 'process.env.NODE_ENV': '"production"' }, nodePaths: [join(here, 'node_modules')],
  plugins: [{
    name: 'document',
    setup(build) {
      build.onResolve({ filter: /^document$/ }, () => ({ path: 'document', namespace: 'document' }));
      build.onLoad({ filter: /.*/, namespace: 'document' }, () => ({ contents: source, loader: kind === 'react' ? 'tsx' : 'text', resolveDir: here }));
      // Only the libraries that are named, never a file of the image.
      build.onResolve({ filter: /.*/, namespace: 'document' }, (args) => (/^[@a-z][\w@/.-]*$/i.test(args.path) && !args.path.includes('..') ? undefined : { errors: [{ text: `"${args.path}" cannot be imported here` }] }));
    },
  }],
}).catch((error) => {
  console.error((error.errors ?? [error]).slice(0, 5).map((item) => `${item.location ? `line ${item.location.line}: ` : ''}${item.text ?? item.message}`).join('\n'));
  process.exit(1);
});
const script = result.outputFiles[0].text.replaceAll('</script', '<\\/script');
process.stdout.write(`<!doctype html><html><head><meta charset="utf-8"><meta name="viewport" content="width=device-width, initial-scale=1"><style>:root{color-scheme:light dark}body{margin:0;font-family:system-ui,sans-serif}#root{min-height:100vh}${kind === 'mermaid' ? '#root{display:grid;place-items:center;padding:1rem;box-sizing:border-box}svg{max-width:100%;height:auto}' : ''}</style></head><body><div id="root"></div><script>${script}</script></body></html>`);
