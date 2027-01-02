import { lstatSync, readFileSync } from 'node:fs';
import Ajv from 'ajv/dist/2020.js';
import { isAgentHandoffCaller } from '../../domain/agent-handoff/cli-command-policy.js';
import { parseStrictArgs } from '../../operations/args.js';
import { assertAgentWorkspacePath } from '../../services/agent-workspace-path.js';
import { schemaForSubcommand } from './command-schemas.js';

const ajv = new Ajv({strict:false,allErrors:true});
const MAX_INPUT_BYTES = 2 * 1024 * 1024;

/**
 * Validate a command input against the schema published for its subcommand.
 * Both input styles — a JSON request file and flags parsed into the same shape —
 * go through here, so a flag-based command cannot drift from `schema`.
 */
export function validateCommandInput(command, subcommand, input) {
  const validate=ajv.compile(schemaForSubcommand(command,subcommand).input_schema);
  if(!validate(input))throw Object.assign(new TypeError('Invalid command input'),{code:'INVALID_ARGUMENT',details:validate.errors||null});
  return input;
}

function rejectDuplicateFields(raw, all) {
  const stack = [];
  for (let i = 0; i < raw.length; i += 1) {
    if (raw[i] === '"') {
      const start = i++;
      while (i < raw.length && raw[i] !== '"') i += raw[i] === '\\' ? 2 : 1;
      const seen = stack.at(-1);
      if (seen && (all || stack.length === 1)) {
        let next = i + 1;
        while (/\s/.test(raw[next] ?? '') && next < raw.length) next += 1;
        if (raw[next] === ':') {
          const field = JSON.parse(raw.slice(start, i + 1));
          if (seen.has(field)) throw Object.assign(new TypeError('Duplicate JSON field'), { code: 'INVALID_ARGUMENT' });
          seen.add(field);
        }
      }
    } else if (raw[i] === '{') stack.push(new Set());
    else if (raw[i] === '[') stack.push(null);
    else if (raw[i] === '}' || raw[i] === ']') stack.pop();
  }
}

async function readJsonStdin() {
  const chunks = [];
  let bytes = 0;
  for await (const chunk of process.stdin) {
    bytes += chunk.length;
    if (bytes > MAX_INPUT_BYTES) throw new TypeError('Input exceeds 2 MiB');
    chunks.push(chunk);
  }
  return Buffer.concat(chunks, bytes).toString('utf8');
}

export async function readCommandJsonRequest(argv, { rejectDuplicateKeys = false } = {}) {
  const spec=parseStrictArgs(argv,{options:{'--input':{type:'string'},'--agent-json':{type:'boolean'}},positionals:[]});
  const file=spec.values['--input'];
  if (!file || (file === '-' && process.stdin.isTTY)) throw new TypeError('--input <json|-> is required');
  let effectiveFile = file;
  if (file !== '-') {
    if (isAgentHandoffCaller()) {
      const guard = assertAgentWorkspacePath(file, {
        kind: 'input',
        onError: (_reason, message) => Object.assign(new TypeError(message), { code: 'INPUT_PATH_FORBIDDEN' }),
      });
      if (guard?.canonicalPath) effectiveFile = guard.canonicalPath;
    }
    const stat = lstatSync(effectiveFile);
    if (stat.isSymbolicLink() || !stat.isFile() || stat.size > MAX_INPUT_BYTES) {
      throw new TypeError('Input must be a JSON file <= 2 MiB');
    }
  }
  const raw = file === '-' ? await readJsonStdin() : readFileSync(effectiveFile, 'utf8');
  if (Buffer.byteLength(raw) > MAX_INPUT_BYTES) throw new TypeError('Input exceeds 2 MiB');
  let input;
  try {
    input=JSON.parse(raw);
    if (rejectDuplicateKeys) rejectDuplicateFields(raw, rejectDuplicateKeys === 'all');
  } catch (error) {
    if (rejectDuplicateKeys && error instanceof SyntaxError) {
      throw Object.assign(new TypeError('Invalid JSON request'), { code: 'INVALID_ARGUMENT' });
    }
    throw error;
  }
  return { input, raw };
}

export async function readCommandJson(command, subcommand, argv, options) {
  const { input } = await readCommandJsonRequest(argv, options);
  return validateCommandInput(command, subcommand, input);
}
