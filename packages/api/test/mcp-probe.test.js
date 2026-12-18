// @ts-check

import assert from 'node:assert/strict';
import { spawn } from 'node:child_process';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { describe, it } from 'node:test';

const { probeMcpCapability, resolveProbeTimeoutMs } = await import('../dist/routes/mcp-probe.js');

function makeCapability(command, args = []) {
  return {
    id: 'tool',
    type: 'mcp',
    enabled: true,
    source: 'external',
    mcpServer: { command, args },
  };
}

describe('resolveProbeTimeoutMs', () => {
  it('uses explicit override when provided', () => {
    const cap = makeCapability('node', ['dist/index.js']);
    assert.equal(resolveProbeTimeoutMs(cap, 4321), 4321);
  });

  it('uses default timeout for normal node-based server', () => {
    const cap = makeCapability('node', ['dist/index.js']);
    assert.equal(resolveProbeTimeoutMs(cap), 2500);
  });

  it('uses slow-start timeout for npx servers', () => {
    const cap = makeCapability('npx', ['-y', '@playwright/mcp@latest']);
    assert.equal(resolveProbeTimeoutMs(cap), 7000);
  });

  it('uses slow-start timeout for pnpm dlx servers', () => {
    const cap = makeCapability('pnpm', ['dlx', '@modelcontextprotocol/server-filesystem']);
    assert.equal(resolveProbeTimeoutMs(cap), 7000);
  });

  it('uses slow-start timeout for package runners that fetch on first use', () => {
    for (const [command, args] of [
      ['uvx', ['some-python-mcp-package']],
      ['uv', ['run', 'some-python-mcp-package']],
      ['uv', ['tool', 'run', 'some-python-mcp-package']],
      ['uv', ['tool', '--no-cache', 'run', 'some-python-mcp-package']],
      ['uv', ['tool', '--cache-dir', '/tmp/uv-cache', 'run', 'some-python-mcp-package']],
      ['uv', ['--no-cache', 'tool', '--offline', 'run', 'some-python-mcp-package']],
      ['uv', ['--no-cache', 'run', 'some-python-mcp-package']],
      ['uv', ['--cache-dir', '/tmp/uv-cache', 'run', 'some-python-mcp-package']],
      ['uv', ['--color=never', '--offline', 'tool', 'run', 'some-python-mcp-package']],
      ['uv', ['--project=/repo', 'run', 'some-python-mcp-package']],
      ['bunx', ['some-mcp-package']],
      ['bun', ['x', 'some-mcp-package']],
      ['bun', ['--silent', 'x', 'some-mcp-package']],
      ['bun', ['--quiet', 'x', 'some-mcp-package']],
      ['bun', ['-q', 'x', 'some-mcp-package']],
      ['bun', ['--smol', 'x', 'some-mcp-package']],
      ['pipx', ['run', 'some-python-mcp-package']],
      ['pipx', ['-q', 'run', 'some-python-mcp-package']],
      ['pipx', ['-qq', 'run', 'some-python-mcp-package']],
      ['pipx', ['--quiet', 'run', 'some-python-mcp-package']],
      ['pipx', ['--verbose', 'run', 'some-python-mcp-package']],
      ['pipx', ['-vv', 'run', 'some-python-mcp-package']],
      ['pipx', ['--global', 'run', 'some-python-mcp-package']],
      [String.raw`C:\Tools\uvx.exe`, ['some-python-mcp-package']],
      ['/usr/local/bin/bunx', ['some-mcp-package']],
    ]) {
      assert.equal(resolveProbeTimeoutMs(makeCapability(command, args)), 7000, `${command} ${args.join(' ')}`);
    }
  });

  it('does not slow down plain uv/pipx commands without a package-run subcommand', () => {
    assert.equal(resolveProbeTimeoutMs(makeCapability('uv', ['--version'])), 2500);
    assert.equal(resolveProbeTimeoutMs(makeCapability('uv', ['--offline', '--version'])), 2500);
    assert.equal(resolveProbeTimeoutMs(makeCapability('uv', ['tool', '--offline', 'install'])), 2500);
    assert.equal(resolveProbeTimeoutMs(makeCapability('bun', ['--silent', 'run', 'pkg'])), 2500);
    assert.equal(resolveProbeTimeoutMs(makeCapability('bun', ['--cwd', '/tmp', 'x', 'pkg'])), 2500);
    assert.equal(resolveProbeTimeoutMs(makeCapability('bun', ['X', 'pkg'])), 2500);
    assert.equal(resolveProbeTimeoutMs(makeCapability('bun', ['--silent', 'X', 'pkg'])), 2500);
    assert.equal(resolveProbeTimeoutMs(makeCapability('pipx', ['list'])), 2500);
    assert.equal(resolveProbeTimeoutMs(makeCapability('pipx', ['-q', 'list'])), 2500);
    assert.equal(resolveProbeTimeoutMs(makeCapability('pipx', ['--global', 'list'])), 2500);
  });

  it('uses slow-start timeout for docker mcp gateway run', () => {
    const cap = makeCapability('docker', ['mcp', 'gateway', 'run']);
    assert.equal(resolveProbeTimeoutMs(cap), 7000);
  });
});

describe('probeMcpCapability', () => {
  it('does not retain the MCP SDK default request timer after a failed probe', async () => {
    const script = `
      const { probeMcpCapability } = await import('./dist/routes/mcp-probe.js');
      const result = await probeMcpCapability(
        {
          id: 'exits-before-initialize',
          type: 'mcp',
          enabled: true,
          source: 'external',
          mcpServer: {
            command: process.execPath,
            args: ['--eval', 'process.exit(0)'],
          },
        },
        { projectRoot: process.cwd(), timeoutMs: 100 },
      );
      if (result.connectionStatus !== 'disconnected') process.exitCode = 2;
    `;
    const child = spawn(process.execPath, ['--input-type=module', '--eval', script], {
      cwd: process.cwd(),
      env: { ...process.env, NODE_ENV: 'test', LOG_LEVEL: 'silent' },
      stdio: ['ignore', 'ignore', 'pipe'],
    });
    let stderr = '';
    child.stderr.setEncoding('utf8');
    child.stderr.on('data', (chunk) => {
      stderr += chunk;
    });

    const exit = await new Promise((resolve, reject) => {
      const timer = setTimeout(() => {
        child.kill('SIGKILL');
        reject(new Error(`failed probe retained an active handle past 1500ms: ${stderr}`));
      }, 1500);
      child.once('exit', (code, signal) => {
        clearTimeout(timer);
        resolve({ code, signal });
      });
      child.once('error', (error) => {
        clearTimeout(timer);
        reject(error);
      });
    });

    assert.deepEqual(exit, { code: 0, signal: null }, stderr);
  });

  it('returns unknown when pencil resolver-backed capability cannot resolve a local binary', async () => {
    const originalBin = process.env.PENCIL_MCP_BIN;
    const originalApp = process.env.PENCIL_MCP_APP;
    process.env.PENCIL_MCP_BIN = join(tmpdir(), `missing-pencil-${Date.now()}`);
    delete process.env.PENCIL_MCP_APP;

    try {
      const result = await probeMcpCapability(
        {
          id: 'pencil',
          type: 'mcp',
          enabled: true,
          source: 'external',
          mcpServer: { command: '', args: [], resolver: 'pencil' },
        },
        { projectRoot: process.cwd() },
      );

      assert.deepEqual(result, { connectionStatus: 'unknown' });
    } finally {
      if (originalBin === undefined) delete process.env.PENCIL_MCP_BIN;
      else process.env.PENCIL_MCP_BIN = originalBin;
      if (originalApp === undefined) delete process.env.PENCIL_MCP_APP;
      else process.env.PENCIL_MCP_APP = originalApp;
    }
  });
});

describe('HTTP MCP probe diagnostics', () => {
  const cap = {
    id: 'synthetic',
    type: 'mcp',
    enabled: true,
    source: 'external',
    mcpServer: { transport: 'streamableHttp', url: 'https://demo.invalid/mcp' },
  };

  for (const [status, expected] of [
    [401, 'HTTP 401: MCP authentication required'],
    [403, 'HTTP 403: MCP access denied'],
    [429, 'HTTP 429'],
    [502, 'HTTP 502'],
  ]) {
    it(`exposes only a safe status for HTTP ${status}`, async (t) => {
      const calls = [];
      t.mock.method(globalThis, 'fetch', async (_url, init) => {
        calls.push(JSON.parse(init.body).method);
        return new Response('<html>synthetic-service-body</html>', {
          status: Number(status),
          headers: { 'www-authenticate': 'Bearer realm="synthetic-service-realm"' },
        });
      });
      const result = await probeMcpCapability(cap, { projectRoot: process.cwd() });
      assert.deepEqual(result, { connectionStatus: 'disconnected', error: expected, tools: [] });
      assert.deepEqual(calls, ['initialize']);
    });
  }

  it('hides JSON-RPC messages and does not infer an HTTP code from remote text', async (t) => {
    const calls = [];
    t.mock.method(globalThis, 'fetch', async (_url, init) => {
      const { id, method } = JSON.parse(init.body);
      calls.push(method);
      const error = { code: 401, message: 'HTTP 401: synthetic RPC error' };
      return Response.json({ jsonrpc: '2.0', id, error });
    });
    const result = await probeMcpCapability(cap, { projectRoot: process.cwd() });
    assert.deepEqual(result, { connectionStatus: 'disconnected', error: 'MCP HTTP probe failed', tools: [] });
    assert.deepEqual(calls, ['initialize']);
  });

  it('distinguishes a broken network from a rejected login', async (t) => {
    t.mock.method(globalThis, 'fetch', async () => {
      throw new TypeError('fetch failed');
    });
    const result = await probeMcpCapability(cap, { projectRoot: process.cwd() });
    assert.equal(result.error, 'fetch failed');
  });

  it('reports a timeout without returning remote content', async (t) => {
    t.mock.method(globalThis, 'fetch', () => new Promise(() => {}));
    const result = await probeMcpCapability(cap, { projectRoot: process.cwd(), timeoutMs: 125 });
    assert.equal(result.connectionStatus, 'disconnected');
    assert.match(result.error ?? '', /^Probe timeout/);
  });

  function listResponse(id, status) {
    if (status === 401) return new Response('synthetic-service-body', { status });
    const tools = [{ name: 'ping', inputSchema: { type: 'object' } }];
    return Response.json({ jsonrpc: '2.0', id, result: { tools } });
  }

  for (const status of [200, 401]) {
    it(`probes tools/list once and handles HTTP ${status} after initialization`, async (t) => {
      const calls = [];
      t.mock.method(globalThis, 'fetch', async (_url, init) => {
        if (init.method === 'GET') return new Response(null, { status: 405 });
        const { id, method, params } = JSON.parse(init.body);
        calls.push(method);
        if (method === 'initialize') {
          const result = {
            protocolVersion: params.protocolVersion,
            serverInfo: { name: 'synthetic', version: '1.0' },
            capabilities: { tools: {} },
          };
          return Response.json({ jsonrpc: '2.0', id, result });
        }
        if (method === 'notifications/initialized') return new Response(null, { status: 202 });
        return listResponse(id, status);
      });
      const result = await probeMcpCapability(cap, { projectRoot: process.cwd() });
      assert.deepEqual(calls, ['initialize', 'notifications/initialized', 'tools/list']);
      if (status === 401) {
        assert.equal(result.error, 'HTTP 401: MCP authentication required');
        assert.equal(result.connectionStatus, 'disconnected');
        assert.deepEqual(result.tools, []);
      } else {
        assert.equal(result.connectionStatus, 'connected');
        assert.deepEqual(
          result.tools?.map((t) => t.name),
          ['ping'],
        );
      }
    });
  }
});
