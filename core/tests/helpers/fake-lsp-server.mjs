// Minimal real stdio JSON-RPC 2.0 LSP server used exclusively by LSP integration tests.
// Implements Content-Length framing, initialize/initialized, didOpen/didChange,
// definition, references, implementation, hover, publishDiagnostics, shutdown, and exit.
import { createRequire } from 'node:module';

const require = createRequire(import.meta.url);
const { resolve } = require('node:path');
const { pathToFileURL } = require('node:url');

let buffer = Buffer.alloc(0);
const SEP = Buffer.from('\r\n\r\n', 'ascii');
const docs = new Map();
const mode = process.argv[2] ?? 'normal';

function send(msg) {
  const body = Buffer.from(JSON.stringify(msg), 'utf8');
  const header = Buffer.from(`Content-Length: ${body.length}\r\n\r\n`, 'ascii');
  process.stdout.write(Buffer.concat([header, body]));
}

function publishDiagnostics(uri, text, version) {
  if (mode === 'no-diagnostics') return;
  const diagnostics = [];
  const lines = text.split('\n');
  for (let line = 0; line < lines.length; line += 1) {
    const col = lines[line].indexOf('ERROR_HERE');
    if (col >= 0) {
      diagnostics.push({
        range: {
          start: { line, character: col },
          end: { line, character: col + 'ERROR_HERE'.length },
        },
        severity: 1,
        source: 'mock-lsp',
        code: 'E001',
        message: `Found ERROR_HERE on line ${line + 1}`,
      });
    }
  }
  send({
    jsonrpc: '2.0',
    method: 'textDocument/publishDiagnostics',
    params: mode === 'versionless-diagnostics' ? { uri, diagnostics } : { uri, version, diagnostics },
  });
}

function publishManyDiagnostics(uri, version, count) {
  const diagnostics = Array.from({ length: count }, (_, i) => ({
    range: { start: { line: i, character: 0 }, end: { line: i, character: 1 } },
    severity: 1,
    source: 'mock-lsp',
    code: `E${String(i + 1).padStart(3, '0')}`,
    message: `Diagnostic ${i + 1}`,
  }));
  send({
    jsonrpc: '2.0',
    method: 'textDocument/publishDiagnostics',
    params: { uri, version, diagnostics },
  });
}

function handleMessage(msg) {
  if (msg.method === 'initialize') {
    const reply = () => send({
      jsonrpc: '2.0',
      id: msg.id,
      result: {
        capabilities: {
          textDocumentSync: 1,
          definitionProvider: true,
          referencesProvider: true,
          implementationProvider: true,
          hoverProvider: true,
        },
      },
    });
    if (mode === 'slow-init') {
      setTimeout(reply, 400).unref();
    } else {
      reply();
    }
    return;
  }
  if (msg.method === 'initialized') {
    return;
  }
  if (msg.method === 'textDocument/didOpen') {
    const { uri, text, version } = msg.params.textDocument;
    docs.set(uri, { text, version });
    if (mode === 'many-diagnostics') publishManyDiagnostics(uri, version, 205);
    else publishDiagnostics(uri, text, version);
    return;
  }
  if (msg.method === 'textDocument/didChange') {
    const { uri, version } = msg.params.textDocument;
    const text = msg.params.contentChanges?.[0]?.text ?? '';
    docs.set(uri, { text, version });
    if (mode === 'slow-diagnostics') {
      setTimeout(() => publishDiagnostics(uri, text, version), 3000).unref();
    } else if (mode === 'many-diagnostics') {
      publishManyDiagnostics(uri, version, 205);
    } else {
      publishDiagnostics(uri, text, version);
    }
    return;
  }
  if (msg.method === 'textDocument/definition') {
    if (mode === 'oversized-frame') {
      process.stdout.write('Content-Length: 99999999\r\n\r\n{}');
      return;
    }
    if (mode === 'hang') {
      return;
    }
    const { uri } = msg.params.textDocument;
    send({
      jsonrpc: '2.0',
      id: msg.id,
      result: [{
        uri,
        range: { start: { line: 0, character: 9 }, end: { line: 0, character: 14 } },
      }],
    });
    return;
  }
  if (msg.method === 'textDocument/references') {
    const { uri } = msg.params.textDocument;
    const includeDecl = msg.params.context?.includeDeclaration === true;
    const results = [
      ...(includeDecl ? [{ uri, range: { start: { line: 0, character: 9 }, end: { line: 0, character: 14 } } }] : []),
      { uri, range: { start: { line: 2, character: 0 }, end: { line: 2, character: 5 } } },
    ];
    // Include an out-of-boundary real file URI when provided via env, or fallback.
    const outsideRef = process.env.LIGULE_FAKE_LSP_OUTSIDE_FILE || resolve('/nonexistent-outside-root/secret.ts');
    results.push({
      uri: pathToFileURL(outsideRef).toString(),
      range: { start: { line: 0, character: 0 }, end: { line: 0, character: 1 } },
    });
    send({ jsonrpc: '2.0', id: msg.id, result: results });
    return;
  }
  if (msg.method === 'textDocument/implementation') {
    const { uri } = msg.params.textDocument;
    send({
      jsonrpc: '2.0',
      id: msg.id,
      result: [{
        uri,
        range: { start: { line: 1, character: 6 }, end: { line: 1, character: 16 } },
      }],
    });
    return;
  }
  if (msg.method === 'textDocument/hover') {
    send({
      jsonrpc: '2.0',
      id: msg.id,
      result: {
        contents: { kind: 'markdown', value: '`function greet(name: string): string`' },
        range: { start: msg.params.position, end: { line: msg.params.position.line, character: msg.params.position.character + 5 } },
      },
    });
    return;
  }
  if (msg.method === 'shutdown') {
    send({ jsonrpc: '2.0', id: msg.id, result: null });
    return;
  }
  if (msg.method === 'exit') {
    process.exit(0);
  }
  if (msg.id !== undefined) {
    send({ jsonrpc: '2.0', id: msg.id, error: { code: -32601, message: `Unknown method: ${msg.method}` } });
  }
}

process.stdin.on('data', (chunk) => {
  buffer = Buffer.concat([buffer, chunk]);
  while (true) {
    const idx = buffer.indexOf(SEP);
    if (idx === -1) break;
    const header = buffer.subarray(0, idx).toString('ascii');
    const match = /Content-Length:\s*(\d+)/i.exec(header);
    if (!match) break;
    const len = Number(match[1]);
    const end = idx + SEP.length + len;
    if (buffer.length < end) break;
    const raw = buffer.subarray(idx + SEP.length, end).toString('utf8');
    buffer = buffer.subarray(end);
    handleMessage(JSON.parse(raw));
  }
});
