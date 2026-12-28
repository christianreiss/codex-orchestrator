import type { RegistrationInput } from './shared.js';
import type { ToolDeps } from '../mcp-tools.js';

export const BROWSER_TOOL_PREFIX = 'browser_';

/** The built-in browser: `browser_*`. Listed only while the module and the host's switch are on. */
export function browserTools(deps: Pick<ToolDeps, 'browser'>): RegistrationInput[] {
  if (!deps.browser) return [];
  const browser = deps.browser;
  const task = { type: 'string', description: 'Task id from browser_run.' };
  const wait = { type: 'integer', minimum: 0, maximum: 25, description: 'Seconds to wait for the result (default 20).' };
  return [
    {
      definition: {
        name: 'browser_run',
        description:
          'Run a Playwright script in the fleet\'s shared browser, which keeps its logins. `code` is the body of an async function with `page`, `context`, `expect`, `neo`, `Buffer` and `files`; `await` every call and `return` a JSON value. Read skill://fleet-browser before the first call. Leave `task` out to open a task and pass the returned id from then on: your tabs stay open between calls, and you see only your own. Look, act, look again: `return await page.ariaSnapshot()` lists elements with refs, `await page.getByRef("e41").click()` acts on one. A returned screenshot arrives as a picture. status `running` means: call browser_result. status `unknown` means the script may have acted: look before you repeat it.',
        inputSchema: {
          type: 'object',
          properties: {
            code: { type: 'string', description: 'JavaScript, the body of an async function (max 512 KiB).' },
            task,
            name: { type: 'string', description: 'What the new task is for, shown to the operator (max 120 characters).' },
            files: { type: 'object', additionalProperties: { type: 'string' }, description: 'Files for the script: name → transfer id from `cxx transfer put`. In the script `files.<name>` goes straight into `setInputFiles`.' },
            timeout_seconds: { type: 'integer', minimum: 1, maximum: 900, description: 'Limit of the script (default 300).' },
            wait_seconds: wait,
            request_id: { type: 'string', description: 'UUID; reuse it when you repeat an uncertain call, so the script runs once.' },
          },
          additionalProperties: false,
          required: ['code'],
        },
      },
      handler: (args, host) => browser.run(args, host),
    },
    {
      definition: {
        name: 'browser_result',
        description: 'Wait for a browser_run that was still running and return its result. Results are kept for ten minutes after the script ends.',
        inputSchema: { type: 'object', properties: { run_id: { type: 'string' }, wait_seconds: wait }, additionalProperties: false, required: ['run_id'] },
      },
      handler: (args, host) => browser.result(args, host),
    },
    {
      definition: {
        name: 'browser_fill',
        description:
          'Type credentials from the fleet secret store into fields of your open page. The values go straight from the store into the browser and are not returned to you; use this instead of secret_get for a login form. `origin` is the address the form must be on, taken from the page you mean to sign in to: another one is refused. `ref` comes from your latest snapshot. It does not submit the form.',
        inputSchema: {
          type: 'object',
          properties: {
            task,
            origin: { type: 'string', description: 'For example https://example.org' },
            tab: { type: 'integer', description: '`page.tabId`, needed when the task has several tabs.' },
            fields: {
              type: 'array', minItems: 1, maxItems: 16,
              items: {
                type: 'object',
                properties: {
                  ref: { type: 'string', description: 'Ref of the input, such as e6.' },
                  secret: { type: 'string', description: 'Slug from secret_list.' },
                  keys: { type: 'boolean', description: 'Type key by key, for one-time-code fields.' },
                },
                additionalProperties: false,
                required: ['ref', 'secret'],
              },
            },
          },
          additionalProperties: false,
          required: ['task', 'origin', 'fields'],
        },
      },
      handler: (args, host, engine) => browser.fill(args, host, engine ?? null),
    },
    {
      definition: {
        name: 'browser_download',
        description: 'Put a file that a browser_run downloaded into the transfer pool and return its transfer id (status `running` for a large one: call again with the same arguments); fetch it with `cxx transfer get ID --output FILE`. In the script, wait for the `download` event and `await download.path()` before you return.',
        inputSchema: {
          type: 'object',
          properties: {
            run_id: { type: 'string' },
            index: { type: 'integer', minimum: 0, description: 'Needed when the run downloaded several files.' },
            ttl_seconds: { type: 'integer', minimum: 60, description: 'How long the file stays in the pool (default 3600).' },
          },
          additionalProperties: false,
          required: ['run_id'],
        },
      },
      handler: (args, host) => browser.download(args, host),
    },
    {
      definition: {
        name: 'browser_close',
        description: 'Close a browser task and its tabs. Do this when you are done; logins stay.',
        inputSchema: { type: 'object', properties: { task }, additionalProperties: false, required: ['task'] },
      },
      handler: (args, host) => browser.close(args, host),
    },
  ];
}
